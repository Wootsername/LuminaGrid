'use strict';

// LuminaGrid — Phase 22N Least-Privilege Node 1 Production Firebase WSS Writer.
//
// Bridges Phase 7 Engine { ensureReading, ensureHeartbeat } to Firebase RTDB for
// Node 1 ONLY (sid === '1') using the pinned Firebase JS SDK (firebase/app +
// firebase/auth + firebase/database) over encrypted WSS auth frames.
//
// SECURITY INVARIANTS:
// 1. ZERO firebase-admin imports, ZERO service account keys, ZERO admin claims.
// 2. ZERO tokens in URLs (enforced by assertNoTokenInUrl on every connection).
// 3. Strictly Node 1 ONLY: permits write-only set() ONLY to:
//      - sensor_reading/1/r_<digits>_<hex>
//      - streetlight/1/last_seen
// 4. Production writes are DISABLED BY DEFAULT and require BOTH:
//      allowLiveProductionWrites === true AND env LUMINAGRID_ALLOW_LIVE_NODE1_WRITES === '1'
//    (unless explicitly targeting a local 127.0.0.1 demo emulator for testing).
// 5. Validates the Firebase Auth RS256 ID token JWT claims (aud, iss, sub === expectedUid,
//    no admin/super_admin claim) before permitting any write.

const path = require('node:path');
const { createRequire } = require('node:module');
const { StorageFault } = require('../../ingestion-phase7/src/firebase-adapter.cjs');
const {
  PRODUCTION_DB_HOST,
  Phase22BackendError,
  assertNoTokenInUrl,
  validateReadingAgainstProductionRules,
  inspectDeviceAuthzJwt,
  createDeviceAuthzTokenSession,
  createPhase22FirebaseStorageAdapter,
} = require('./phase22-ingestion-backend.cjs');

const PHASE7_PKG = path.resolve(__dirname, '../../ingestion-phase7/package.json');
const loadPhase7 = createRequire(PHASE7_PKG);

const PRODUCTION_PROJECT_ID = 'luminagrid-cf8c4';
const PRODUCTION_DB_NAMESPACE = 'luminagrid-cf8c4-default-rtdb';
const NODE1_SID = '1';
const NODE1_READING_PATH_RE = /^sensor_reading\/1\/r_[0-9]+_[a-f0-9]+$/;
const NODE1_HEARTBEAT_PATH = 'streetlight/1/last_seen';
const CLEANUP_TIMEOUT_MS = 350;

function isPermissionDeniedError(error) {
  if (!error) return false;
  const text = `${error.code || ''} ${error.message || ''}`;
  return /permission[_ -]?denied/i.test(text);
}

function boundedPromise(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise(resolve => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function assertNode1WritableLeafPath(leafPath) {
  if (typeof leafPath !== 'string') {
    throw new StorageFault('conflict');
  }
  if (leafPath === NODE1_HEARTBEAT_PATH || NODE1_READING_PATH_RE.test(leafPath)) {
    return leafPath;
  }
  throw new StorageFault('conflict');
}

function createProductionNode1DeviceAuthzWriter({
  allowLiveProductionWrites = false,
  projectId = PRODUCTION_PROJECT_ID,
  databaseHost = PRODUCTION_DB_HOST,
  databaseNamespace = PRODUCTION_DB_NAMESPACE,
  apiKey = null,
  expectedUid = null,
  deviceEmail = null,
  devicePassword = null,
  emulatorPort = null,
  emulatorRefreshTokenProvider = null,
  operationTimeoutMs = 8000,
  refreshMarginMs = 300_000,
  maxRenewals = 24,
  clock = Date.now,
  assertLeafWrite = () => {},
} = {}) {
  const isEmulator = Number.isInteger(emulatorPort) && emulatorPort >= 1 && emulatorPort <= 65535;

  if (isEmulator) {
    if (databaseHost !== '127.0.0.1' || !/^demo-[a-z0-9-]{1,60}$/.test(projectId)) {
      throw new Phase22BackendError(
        'invalid_emulator_target',
        'Emulator mode requires databaseHost=127.0.0.1 and projectId=demo-*',
      );
    }
    if (typeof emulatorRefreshTokenProvider !== 'function') {
      throw new Phase22BackendError('missing_token_provider', 'Emulator mode requires emulatorRefreshTokenProvider');
    }
  } else {
    // Live production target: strict double opt-in required!
    if (allowLiveProductionWrites !== true || process.env.LUMINAGRID_ALLOW_LIVE_NODE1_WRITES !== '1') {
      throw new Phase22BackendError(
        'live_production_writes_blocked',
        'Production writes are disabled by default (requires allowLiveProductionWrites=true and LUMINAGRID_ALLOW_LIVE_NODE1_WRITES=1)',
      );
    }
    if (projectId !== PRODUCTION_PROJECT_ID || databaseHost !== PRODUCTION_DB_HOST) {
      throw new Phase22BackendError('unexpected_production_target', 'Only luminagrid-cf8c4 RTDB target is supported');
    }
    if (!apiKey || !expectedUid || !deviceEmail || !devicePassword) {
      throw new Phase22BackendError(
        'missing_node1_auth_credentials',
        'Live Node 1 writer requires apiKey, expectedUid, deviceEmail, and devicePassword for /device_authz/{uid}',
      );
    }
  }

  if (typeof expectedUid !== 'string' || !expectedUid) {
    throw new Phase22BackendError('invalid_device_uid', 'expectedUid is required');
  }

  const appSdk = loadPhase7('firebase/app');
  const dbSdk = loadPhase7('firebase/database');
  const authSdk = isEmulator ? null : loadPhase7('firebase/auth');

  const databaseURL = isEmulator
    ? `http://127.0.0.1:${emulatorPort}?ns=${encodeURIComponent(projectId)}`
    : `https://${databaseHost}`;
  assertNoTokenInUrl(databaseURL);

  const diagnostics = {
    mode: isEmulator ? 'emulator-device-authz-wss' : 'production-device-authz-wss',
    sid: NODE1_SID,
    expectedUid,
    writesSucceeded: 0,
    permissionDenials: 0,
    timeoutsOrAborts: 0,
    authSignIns: 0,
  };

  let closed = false;
  let sessionTail = Promise.resolve();
  let prodApp = null;
  let prodAuth = null;
  let prodDb = null;

  function runSerialized(task) {
    const prev = sessionTail;
    let release;
    const next = new Promise(resolve => { release = resolve; });
    sessionTail = prev.then(() => next, () => next);
    return prev.catch(() => {}).then(async () => {
      try {
        return await task();
      } finally {
        release();
      }
    });
  }

  async function ensureProductionSession() {
    if (closed) throw new StorageFault('unavailable');
    if (!prodApp) {
      const appName = `lg22n-node1-live-${process.pid}-${Date.now()}`;
      prodApp = appSdk.initializeApp({
        apiKey,
        authDomain: `${projectId}.firebaseapp.com`,
        databaseURL,
        projectId,
      }, appName);
      prodAuth = authSdk.getAuth(prodApp);
      prodDb = dbSdk.getDatabase(prodApp);
    }
    if (!prodAuth.currentUser) {
      const cred = await authSdk.signInWithEmailAndPassword(prodAuth, deviceEmail, devicePassword);
      diagnostics.authSignIns++;
      if (!cred || !cred.user || cred.user.uid !== expectedUid) {
        throw new StorageFault('credentials');
      }
    }
    const idToken = await prodAuth.currentUser.getIdToken(false);
    inspectDeviceAuthzJwt(idToken, {
      projectId,
      expectedUid,
      nowMs: clock(),
      requireRs256: true,
    });
    return { db: prodDb, idToken };
  }

  async function executeEmulatorWrite(authFrameToken, leafPath, value) {
    return runSerialized(async () => {
      if (closed) throw new StorageFault('unavailable');
      const appName = `lg22n-prodwriter-emu-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const app = appSdk.initializeApp({ projectId, databaseURL }, appName);
      let db = null;
      let timer = null;
      let abandoned = false;
      try {
        db = dbSdk.getDatabase(app);
        dbSdk.connectDatabaseEmulator(db, '127.0.0.1', emulatorPort, {
          mockUserToken: authFrameToken,
        });
        assertLeafWrite();
        const work = dbSdk.set(dbSdk.ref(db, leafPath), value);
        work.catch(() => {});
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            abandoned = true;
            diagnostics.timeoutsOrAborts++;
            try { dbSdk.goOffline(db); } catch {}
            reject(new StorageFault('ambiguous'));
          }, operationTimeoutMs);
          timer.unref();
        });
        await Promise.race([work, timeout]);
        if (abandoned || closed) throw new StorageFault('ambiguous');
      } finally {
        clearTimeout(timer);
        abandoned = true;
        try { if (db) dbSdk.goOffline(db); } catch {}
        await boundedPromise(appSdk.deleteApp(app), CLEANUP_TIMEOUT_MS);
      }
    });
  }

  async function executeProductionWrite(leafPath, value) {
    return runSerialized(async () => {
      const { db } = await ensureProductionSession();
      let timer = null;
      let abandoned = false;
      try {
        assertLeafWrite();
        const work = dbSdk.set(dbSdk.ref(db, leafPath), value);
        work.catch(() => {});
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            abandoned = true;
            diagnostics.timeoutsOrAborts++;
            reject(new StorageFault('ambiguous'));
          }, operationTimeoutMs);
          timer.unref();
        });
        await Promise.race([work, timeout]);
        if (abandoned || closed) throw new StorageFault('ambiguous');
      } finally {
        clearTimeout(timer);
        abandoned = true;
      }
    });
  }

  const tokenSession = createDeviceAuthzTokenSession({
    sid: NODE1_SID,
    expectedUid,
    projectId,
    refreshMarginMs,
    maxRenewals,
    requireRs256: !isEmulator,
    clock,
    refreshTokenProvider: isEmulator
      ? emulatorRefreshTokenProvider
      : async () => {
          const { idToken } = await ensureProductionSession();
          return idToken;
        },
  });

  async function wssWriteTransport({ wssUrl, authFrameToken, leafPath, value }) {
    assertNoTokenInUrl(wssUrl);
    assertNode1WritableLeafPath(leafPath);
    try {
      if (isEmulator) {
        await executeEmulatorWrite(authFrameToken, leafPath, value);
      } else {
        await executeProductionWrite(leafPath, value);
      }
      diagnostics.writesSucceeded++;
      return { ok: true };
    } catch (error) {
      if (error instanceof StorageFault && error.kind === 'permission') {
        diagnostics.permissionDenials++;
        return { ok: false, code: 'permission_denied' };
      }
      if (isPermissionDeniedError(error)) {
        diagnostics.permissionDenials++;
        return { ok: false, code: 'permission_denied' };
      }
      throw error;
    }
  }

  const innerAdapter = createPhase22FirebaseStorageAdapter({
    writerMode: 'device-authz-wss',
    allowLiveProductionWrites: true, // Gated above by double opt-in or local demo emulator check
    databaseHost,
    databaseNamespace: isEmulator ? projectId : databaseNamespace,
    tokenSessionsBySid: { [NODE1_SID]: tokenSession },
    wssWriteTransport,
  });

  return Object.freeze({
    isEmulator,
    readPermissionRequired: false,
    tokenSession,
    diagnostics: () => Object.freeze({
      ...diagnostics,
      tokenSession: tokenSession.diagnostics(),
    }),
    async ensureReading(sid, row) {
      if (sid !== NODE1_SID) throw new StorageFault('conflict');
      validateReadingAgainstProductionRules(NODE1_SID, row);
      return innerAdapter.ensureReading(NODE1_SID, row);
    },
    async ensureHeartbeat(sid, timestamp) {
      if (sid !== NODE1_SID) throw new StorageFault('conflict');
      return innerAdapter.ensureHeartbeat(NODE1_SID, timestamp);
    },
    async close() {
      if (closed) return;
      closed = true;
      tokenSession.revoke();
      if (prodDb) {
        try { dbSdk.goOffline(prodDb); } catch {}
        prodDb = null;
      }
      if (prodAuth) {
        try { await boundedPromise(authSdk.signOut(prodAuth), CLEANUP_TIMEOUT_MS); } catch {}
        prodAuth = null;
      }
      if (prodApp) {
        await boundedPromise(appSdk.deleteApp(prodApp), CLEANUP_TIMEOUT_MS);
        prodApp = null;
      }
    },
  });
}

module.exports = {
  PRODUCTION_PROJECT_ID,
  PRODUCTION_DB_NAMESPACE,
  NODE1_SID,
  assertNode1WritableLeafPath,
  createProductionNode1DeviceAuthzWriter,
};
