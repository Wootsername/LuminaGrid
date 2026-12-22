'use strict';

// LuminaGrid — Phase 22D-1 Offline Firebase SDK Device-Authz WSS Writer Binding.
//
// Completes the missing wssWriteTransport SDK binding strictly inside backend/ingestion-phase22/
// using the pinned Firebase JS SDK (firebase/app + firebase/database 1.1.6) and preserving
// ALL Phase 20K production exclusion guards (transport-guard.cjs, REAL_STAGING_PERMITTED = false).
//
// MANDATORY SAFETY & SCOPE GUARANTEES:
// 1. Production connectivity is DISABLED BY DEFAULT (PRODUCTION_CONNECTIVITY_PERMITTED = false).
// 2. Preserves Phase 20K createTransportGuard() BEFORE firebase/database is loaded:
//    - Blocks luminagrid-cf8c4 and all non-loopback hosts.
//    - Enforces standing no-token-in-URL restriction on every WebSocket/HTTP request.
//    - Blocks firebase-admin / service-account environment variables.
// 3. Strictly Node 1 ONLY (sid === '1'):
//    - Permits write-only set() ONLY to:
//        * sensor_reading/1/{reading_id}
//        * streetlight/1/last_seen
//    - Rejects any write outside Node 1 or to any other path.
// 4. ZERO firebase-admin imports, ZERO real credentials, ZERO uncontrolled token renewal.

const path = require('node:path');
const { createRequire } = require('node:module');
const {
  STAGING_WRITER_MODES,
  isProductionFirebaseTarget,
} = require('../../ingestion-phase20/staging-writer/config.cjs');
const {
  REAL_STAGING_PERMITTED,
  installTransportGuard,
} = require('../../ingestion-phase20/staging-writer/transport-guard.cjs');
const { StorageFault } = require('../../ingestion-phase7/src/firebase-adapter.cjs');
const {
  Phase22BackendError,
  assertNoTokenInUrl,
  validateReadingAgainstProductionRules,
  createDeviceAuthzTokenSession,
  createPhase22FirebaseStorageAdapter,
} = require('./phase22-ingestion-backend.cjs');

const PHASE7_PKG = path.resolve(__dirname, '../../ingestion-phase7/package.json');
const loadPhase7 = createRequire(PHASE7_PKG);

const PRODUCTION_CONNECTIVITY_PERMITTED = false;
const NODE1_SID = '1';
const NODE1_READING_PATH_RE = /^sensor_reading\/1\/r_[0-9]+_[a-f0-9]+$/;
const NODE1_HEARTBEAT_PATH = 'streetlight/1/last_seen';
const CLEANUP_TIMEOUT_MS = 250;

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

// Builds a Phase 20K-guarded offline emulator WSS writer binding for Node 1 ONLY.
// MUST be invoked in a process where firebase/database has not yet been loaded so
// Phase 20K transport-guard.cjs hooks faye-websocket before SDK initialization.
function createOfflineEmulatorNode1DeviceAuthzWriter({
  projectId = 'demo-luminagrid-phase22d-node1',
  emulatorHost = '127.0.0.1',
  emulatorPort,
  expectedUid = 'device-node001',
  refreshTokenProvider,
  refreshMarginMs = 300_000,
  maxRenewals = 8,
  operationTimeoutMs = 4000,
  clock = Date.now,
  wsMockFactory = undefined,
} = {}) {
  if (PRODUCTION_CONNECTIVITY_PERMITTED !== false || REAL_STAGING_PERMITTED !== false) {
    throw new Phase22BackendError('trust_boundary_violation', 'Production connectivity must remain disabled');
  }
  if (isProductionFirebaseTarget(projectId) || isProductionFirebaseTarget(emulatorHost)) {
    throw new Phase22BackendError('production_firebase_forbidden', 'Production Firebase targets are forbidden');
  }
  if (emulatorHost !== '127.0.0.1' || !Number.isInteger(emulatorPort) || emulatorPort < 1 || emulatorPort > 65535) {
    throw new Phase22BackendError('emulator_loopback_required', 'Offline emulator writer requires 127.0.0.1:<port>');
  }
  if (!/^demo-[a-z0-9-]{1,60}$/.test(projectId)) {
    throw new Phase22BackendError('demo_project_id_required', 'Offline emulator requires demo-* projectId');
  }

  // Step 1: Install Phase 20K Transport Guard BEFORE loading firebase/database!
  const guardConfig = {
    enabled: true,
    mode: STAGING_WRITER_MODES.OFFLINE_LOOPBACK,
    node: { logicalNode: 'node001', sid: NODE1_SID, streetlightId: 1 },
    firebase: {
      projectId,
      namespace: projectId,
      databaseHost: emulatorHost,
      databasePort: emulatorPort,
      protocol: 'ws:',
      allowedShardHosts: [],
      appCheckRequired: false,
      authApiKey: 'test-only-phase22d-emulator-key',
      authHosts: ['127.0.0.1'],
    },
    transport: {
      operationTimeoutMs,
      allowRedirects: false,
      allowProxies: false,
      minTlsVersion: 'TLSv1.2',
      requireTlsVerification: true,
      allowRestFallback: false,
      allowLongPollFallback: false,
      allowReconnectSessionParams: false,
    },
  };

  const guard = installTransportGuard(guardConfig, {
    wsMockFactory,
  });

  // Step 2: Load pinned firebase/app + firebase/database AFTER Phase 20K guard installation!
  let appSdk;
  let dbSdk;
  try {
    appSdk = loadPhase7('firebase/app');
    dbSdk = loadPhase7('firebase/database');
    guard.configureFirebaseDatabase(dbSdk);
  } catch (err) {
    guard.uninstall();
    throw err;
  }

  // Step 3: Create controlled, in-memory-only Node 1 token session (requireRs256 = false for emulator mock JWT).
  const tokenSession = createDeviceAuthzTokenSession({
    sid: NODE1_SID,
    expectedUid,
    projectId,
    refreshTokenProvider,
    refreshMarginMs,
    maxRenewals,
    requireRs256: false,
    clock,
  });

  const diagnostics = {
    sessionsOpened: 0,
    sessionsClosed: 0,
    writesSucceeded: 0,
    permissionDenials: 0,
    timeoutsOrAborts: 0,
  };
  let closed = false;
  let sessionTail = Promise.resolve();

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

  async function executeGuardedSdkOp(authFrameToken, fn) {
    if (closed) throw new StorageFault('unavailable');
    guard.registerSensitiveToken(authFrameToken);
    return runSerialized(async () => {
      if (closed) throw new StorageFault('unavailable');
      const sessionId = ++diagnostics.sessionsOpened;
      const appName = `phase22d-node1-emu-${process.pid}-${sessionId}`;
      const databaseURL = `http://${emulatorHost}:${emulatorPort}?ns=${projectId}`;
      assertNoTokenInUrl(databaseURL);

      const app = appSdk.initializeApp({ projectId, databaseURL }, appName);
      let db = null;
      let timer = null;
      let abandoned = false;

      try {
        db = dbSdk.getDatabase(app);
        // Authenticates via Firebase RTDB WebSocket auth frame (ZERO token in URL!).
        dbSdk.connectDatabaseEmulator(db, emulatorHost, emulatorPort, {
          mockUserToken: authFrameToken,
        });

        const workPromise = Promise.resolve().then(() => fn(db));
        workPromise.catch(() => {});

        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            abandoned = true;
            diagnostics.timeoutsOrAborts++;
            try { dbSdk.goOffline(db); } catch {}
            guard.abortActiveSockets();
            reject(new StorageFault('ambiguous'));
          }, operationTimeoutMs);
          timer.unref();
        });

        const outcome = await Promise.race([workPromise, timeoutPromise]);
        if (abandoned || closed) {
          throw new StorageFault('ambiguous');
        }
        return outcome;
      } catch (error) {
        if (error instanceof StorageFault) throw error;
        if (isPermissionDeniedError(error)) {
          diagnostics.permissionDenials++;
          throw new StorageFault('permission');
        }
        diagnostics.timeoutsOrAborts++;
        throw new StorageFault('ambiguous');
      } finally {
        clearTimeout(timer);
        abandoned = true;
        try { if (db) dbSdk.goOffline(db); } catch {}
        guard.abortActiveSockets();
        await boundedPromise(appSdk.deleteApp(app), CLEANUP_TIMEOUT_MS);
        diagnostics.sessionsClosed++;
      }
    });
  }

  // Real pinned Firebase SDK write-only WSS transport callback plugged into Phase 22D adapter.
  async function wssWriteTransport({ wssUrl, authFrameToken, leafPath, value }) {
    assertNoTokenInUrl(wssUrl);
    assertNode1WritableLeafPath(leafPath);
    try {
      await executeGuardedSdkOp(authFrameToken, async db => {
        await dbSdk.set(dbSdk.ref(db, leafPath), value);
      });
      diagnostics.writesSucceeded++;
      return { ok: true };
    } catch (error) {
      if (error instanceof StorageFault && error.kind === 'permission') {
        return { ok: false, code: 'permission_denied' };
      }
      throw error;
    }
  }

  // Underlying Phase 22D storage adapter restricted strictly to Node 1 (sid === '1').
  const innerAdapter = createPhase22FirebaseStorageAdapter({
    writerMode: 'device-authz-wss',
    allowLiveProductionWrites: true, // guarded strictly to 127.0.0.1 demo emulator by Phase 20K guard
    databaseHost: emulatorHost,
    databaseNamespace: projectId,
    tokenSessionsBySid: { [NODE1_SID]: tokenSession },
    wssWriteTransport,
  });

  return Object.freeze({
    productionConnectivityPermitted: PRODUCTION_CONNECTIVITY_PERMITTED,
    realStagingPermitted: REAL_STAGING_PERMITTED,
    readPermissionRequired: false,
    tokenSession,
    guard,
    diagnostics: () => Object.freeze({
      ...diagnostics,
      tokenSession: tokenSession.diagnostics(),
      guardActiveSockets: guard.activeSocketCount(),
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
    // Test helper to verify that the emulator's published Rules deny reads or cross-node writes directly.
    async rawEmulatorProbeWrite(leafPath, value) {
      const token = await tokenSession.getValidToken();
      return executeGuardedSdkOp(token, async db => {
        await dbSdk.set(dbSdk.ref(db, leafPath), value);
      });
    },
    async rawEmulatorProbeRead(leafPath) {
      const token = await tokenSession.getValidToken();
      return executeGuardedSdkOp(token, async db => {
        const snap = await dbSdk.get(dbSdk.ref(db, leafPath));
        return snap.val();
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      tokenSession.revoke();
      guard.abortActiveSockets();
      guard.uninstall();
    },
  });
}

module.exports = {
  PRODUCTION_CONNECTIVITY_PERMITTED,
  NODE1_SID,
  assertNode1WritableLeafPath,
  createOfflineEmulatorNode1DeviceAuthzWriter,
};
