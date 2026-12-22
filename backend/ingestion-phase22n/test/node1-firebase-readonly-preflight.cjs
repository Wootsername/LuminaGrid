'use strict';

// LuminaGrid — Phase 22N Standalone Read-Only Firebase SDK Preflight (Node 1).
//
// STRICT READ-ONLY GUARANTEE:
// - Does NOT import or invoke set(), update(), push(), remove(), or runTransaction().
// - Does NOT import firebase-admin or use any service account key.
// - Never prints passwords, emails, API keys, ID tokens, refresh tokens, or raw JSON.
// - Verifies:
//     1) Local credential file schema (%LOCALAPPDATA%\LuminaGrid\phase22n\runtime\node1-firebase-auth.json)
//     2) Live Firebase Authentication (signInWithEmailAndPassword) via pinned firebase 13.4.0 SDK
//     3) Authenticated UID === expectedUid + RS256 JWT claim verification (inspectDeviceAuthzJwt)
//     4) Authenticated Firebase RTDB WSS connection to luminagrid-cf8c4 via .info/connected + .info/serverTimeOffset
//     5) Read-only probe of /device_authz/{uid} (correctly classifying PERMISSION_DENIED as expected for a protected path)
// - Explicitly distinguishes authenticated WSS transport connectivity from RTDB write-rule authorization.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const {
  PRODUCTION_DB_HOST,
  assertNoTokenInUrl,
  inspectDeviceAuthzJwt,
} = require('../src/phase22-ingestion-backend.cjs');
const {
  PRODUCTION_PROJECT_ID,
  PRODUCTION_DB_NAMESPACE,
} = require('../src/production-node1-wss-writer.cjs');
const {
  DEFAULT_FIREBASE_AUTH_FILE,
} = require('../src/run-phase22n-ingress.cjs');

const PHASE7_PKG = path.resolve(__dirname, '../../ingestion-phase7/package.json');
const loadPhase7 = createRequire(PHASE7_PKG);

const DEFAULT_AUTH_TIMEOUT_MS = 12000;
const DEFAULT_WSS_TIMEOUT_MS = 15000;
const DEFAULT_PROBE_TIMEOUT_MS = 8000;
const CLEANUP_TIMEOUT_MS = 1500;

function parseArgs(argv) {
  const opts = {
    authFile: DEFAULT_FIREBASE_AUTH_FILE,
    timeoutMs: DEFAULT_WSS_TIMEOUT_MS,
    probeDeviceAuthz: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--firebase-auth-file') opts.authFile = argv[++i];
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (a === '--skip-device-authz-probe') opts.probeDeviceAuthz = false;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node node1-firebase-readonly-preflight.cjs [--firebase-auth-file <path>] [--timeout-ms 15000] [--skip-device-authz-probe]');
      process.exit(0);
    } else {
      throw new Error(`UNKNOWN_ARG:${a}`);
    }
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 2000 || opts.timeoutMs > 60000) {
    throw new Error('INVALID_TIMEOUT_MS');
  }
  return opts;
}

function boundedRace(promise, ms, timeoutCode) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutCode)), ms);
    timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function boundedCleanup(promise, ms) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise(resolve => {
      timer = setTimeout(resolve, ms);
      timer.unref();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isPermissionDeniedError(err) {
  if (!err) return false;
  const text = `${err.code || ''} ${err.message || ''}`;
  return /permission[_ -]?denied/i.test(text);
}

function sanitizeErrorCode(err) {
  if (!err) return 'UNKNOWN_ERROR';
  if (typeof err.code === 'string' && /^[A-Za-z0-9_./-]{1,64}$/.test(err.code)) {
    return err.code;
  }
  if (typeof err.message === 'string') {
    const first = err.message.split(/[\r\n:]/)[0].trim();
    if (/^[A-Za-z0-9_./-]{1,64}$/.test(first)) return first;
  }
  return 'RUNTIME_ERROR';
}

function inspectJwtDeviceClaimSafely(idToken) {
  try {
    const parts = String(idToken).split('.');
    if (parts.length !== 3) return { hasDeviceClaim: false, deviceClaimValue: 'UNPARSEABLE' };
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (Object.prototype.hasOwnProperty.call(claims, 'device')) {
      return { hasDeviceClaim: true, deviceClaimValue: String(claims.device) };
    }
    return { hasDeviceClaim: false, deviceClaimValue: 'ABSENT' };
  } catch {
    return { hasDeviceClaim: false, deviceClaimValue: 'UNPARSEABLE' };
  }
}

function loadValidatedCredentials(authFile) {
  if (!authFile || !fs.existsSync(authFile)) {
    throw new Error('AUTH_FILE_MISSING');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  } catch {
    throw new Error('AUTH_FILE_INVALID_JSON');
  }
  const apiKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
  const expectedUid = typeof parsed.expectedUid === 'string' ? parsed.expectedUid.trim() : '';
  const deviceEmail = typeof parsed.deviceEmail === 'string' ? parsed.deviceEmail.trim() : '';
  const devicePassword = typeof parsed.devicePassword === 'string' ? parsed.devicePassword : '';
  if (!apiKey || !expectedUid || !deviceEmail || !devicePassword) {
    throw new Error('AUTH_FILE_MISSING_REQUIRED_FIELDS');
  }
  return { apiKey, expectedUid, deviceEmail, devicePassword };
}

function observeInfoConnected(dbSdk, db, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsub = null;
    let timer = null;
    let observations = 0;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (typeof unsub === 'function') {
        try { unsub(); } catch {}
      }
      if (err) reject(err);
      else resolve(val);
    };

    timer = setTimeout(() => {
      finish(new Error('RTDB_INFO_CONNECTED_TIMEOUT'));
    }, timeoutMs);
    timer.unref();

    const connectedRef = dbSdk.ref(db, '.info/connected');
    unsub = dbSdk.onValue(
      connectedRef,
      snap => {
        observations++;
        if (snap && snap.val() === true) {
          finish(null, { connected: true, observations });
        }
      },
      err => {
        finish(err || new Error('RTDB_INFO_CONNECTED_ERROR'));
      },
    );
  });
}

async function runReadOnlyPreflight(opts) {
  const startedMs = Date.now();
  const firebasePkg = loadPhase7('firebase/package.json');
  const appSdk = loadPhase7('firebase/app');
  const authSdk = loadPhase7('firebase/auth');
  const dbSdk = loadPhase7('firebase/database');

  const databaseURL = `https://${PRODUCTION_DB_HOST}`;
  assertNoTokenInUrl(databaseURL);

  const report = {
    sdkVersion: firebasePkg.version || 'unknown',
    projectId: PRODUCTION_PROJECT_ID,
    databaseHost: PRODUCTION_DB_HOST,
    databaseNamespace: PRODUCTION_DB_NAMESPACE,
    credentialFileLoad: 'FAIL',
    firebaseAuthSignIn: 'FAIL',
    uidMatch: 'FAIL',
    jwtClaimsVerified: 'FAIL',
    jwtHasDeviceClaim: 'UNKNOWN',
    jwtTtlSec: -1,
    rtdbWssConnected: 'FAIL',
    rtdbServerTimeOffsetMs: null,
    deviceAuthzReadProbe: 'SKIPPED',
    rtdbWritesAttempted: 0,
    writeRulesProven: 'NO',
    overallStatus: 'FAIL',
    errorCode: 'NONE',
    elapsedMs: 0,
  };

  let creds;
  try {
    creds = loadValidatedCredentials(opts.authFile);
    report.credentialFileLoad = 'PASS';
  } catch (err) {
    report.errorCode = sanitizeErrorCode(err);
    report.elapsedMs = Date.now() - startedMs;
    return report;
  }

  const appName = `lg22n-node1-readonly-preflight-${process.pid}-${Date.now()}`;
  let app = null;
  let auth = null;
  let db = null;

  try {
    app = appSdk.initializeApp(
      {
        apiKey: creds.apiKey,
        authDomain: `${PRODUCTION_PROJECT_ID}.firebaseapp.com`,
        databaseURL,
        projectId: PRODUCTION_PROJECT_ID,
      },
      appName,
    );
    auth = authSdk.getAuth(app);
    db = dbSdk.getDatabase(app);

    // 1. Authenticate with Firebase Auth (email/password)
    const userCred = await boundedRace(
      authSdk.signInWithEmailAndPassword(auth, creds.deviceEmail, creds.devicePassword),
      DEFAULT_AUTH_TIMEOUT_MS,
      'FIREBASE_AUTH_TIMEOUT',
    );
    if (!userCred || !userCred.user) {
      throw new Error('FIREBASE_AUTH_NO_USER');
    }
    report.firebaseAuthSignIn = 'PASS';

    // 2. Verify UID matches expectedUid
    if (userCred.user.uid !== creds.expectedUid) {
      throw new Error('UID_MISMATCH');
    }
    report.uidMatch = 'PASS';

    // 3. Verify RS256 ID token JWT claims using production writer's inspectDeviceAuthzJwt()
    const idToken = await boundedRace(
      userCred.user.getIdToken(false),
      DEFAULT_AUTH_TIMEOUT_MS,
      'ID_TOKEN_FETCH_TIMEOUT',
    );
    const jwtMeta = inspectDeviceAuthzJwt(idToken, {
      projectId: PRODUCTION_PROJECT_ID,
      expectedUid: creds.expectedUid,
      nowMs: Date.now(),
      requireRs256: true,
    });
    report.jwtClaimsVerified = 'PASS';
    report.jwtTtlSec = Math.max(0, Math.floor((jwtMeta.expMs - Date.now()) / 1000));
    const deviceClaimInfo = inspectJwtDeviceClaimSafely(idToken);
    report.jwtHasDeviceClaim = deviceClaimInfo.hasDeviceClaim
      ? `YES(${deviceClaimInfo.deviceClaimValue})`
      : 'NO';

    // 4. Observe authenticated RTDB WSS connection via .info/connected (strictly read-only)
    const connRes = await observeInfoConnected(dbSdk, db, opts.timeoutMs);
    if (!connRes || connRes.connected !== true) {
      throw new Error('RTDB_NOT_CONNECTED');
    }
    report.rtdbWssConnected = 'PASS';

    // 5. Read .info/serverTimeOffset (strictly read-only SDK internal node) to confirm live WSS sync
    try {
      const offsetSnap = await boundedRace(
        dbSdk.get(dbSdk.ref(db, '.info/serverTimeOffset')),
        DEFAULT_PROBE_TIMEOUT_MS,
        'RTDB_SERVER_OFFSET_TIMEOUT',
      );
      if (offsetSnap && typeof offsetSnap.val() === 'number') {
        report.rtdbServerTimeOffsetMs = offsetSnap.val();
      }
    } catch {
      report.rtdbServerTimeOffsetMs = null;
    }

    // 6. Optional strictly read-only probe of /device_authz/{uid}:
    //    Protected path is normally .read: false; PERMISSION_DENIED is EXPECTED and NOT a failure.
    if (opts.probeDeviceAuthz) {
      try {
        const authzSnap = await boundedRace(
          dbSdk.get(dbSdk.ref(db, `device_authz/${creds.expectedUid}`)),
          DEFAULT_PROBE_TIMEOUT_MS,
          'DEVICE_AUTHZ_READ_TIMEOUT',
        );
        const v = authzSnap ? authzSnap.val() : null;
        if (v && typeof v === 'object') {
          const st = v.status === 'Active' ? 'Active' : 'OTHER';
          const sk = v.streetlight_key === '1' ? '1' : 'OTHER';
          report.deviceAuthzReadProbe = `READ_ALLOWED(status=${st},streetlight_key=${sk})`;
        } else {
          report.deviceAuthzReadProbe = 'READ_ALLOWED_NULL';
        }
      } catch (probeErr) {
        if (isPermissionDeniedError(probeErr)) {
          report.deviceAuthzReadProbe = 'PERMISSION_DENIED_EXPECTED_PROTECTED_PATH';
        } else {
          report.deviceAuthzReadProbe = `PROBE_ERROR(${sanitizeErrorCode(probeErr)})`;
        }
      }
    }

    report.overallStatus = 'PASS';
  } catch (err) {
    report.errorCode = sanitizeErrorCode(err);
  } finally {
    creds.apiKey = '';
    creds.deviceEmail = '';
    creds.devicePassword = '';
    if (db) {
      try { dbSdk.goOffline(db); } catch {}
    }
    if (auth) {
      await boundedCleanup(authSdk.signOut(auth), CLEANUP_TIMEOUT_MS);
    }
    if (app) {
      await boundedCleanup(appSdk.deleteApp(app), CLEANUP_TIMEOUT_MS);
    }
    report.elapsedMs = Date.now() - startedMs;
  }

  return report;
}

function printSanitizedReport(r) {
  console.log('=== NODE1 FIREBASE READ-ONLY SDK PREFLIGHT ===');
  console.log(`SDK_VERSION=${r.sdkVersion}`);
  console.log(`TARGET_PROJECT=${r.projectId}`);
  console.log(`TARGET_DATABASE_HOST=${r.databaseHost}`);
  console.log(`CREDENTIAL_FILE_LOAD=${r.credentialFileLoad}`);
  console.log(`FIREBASE_AUTH_SIGNIN=${r.firebaseAuthSignIn}`);
  console.log(`AUTH_UID_MATCH=${r.uidMatch}`);
  console.log(`JWT_RS256_CLAIMS=${r.jwtClaimsVerified}`);
  console.log(`JWT_DEVICE_CUSTOM_CLAIM=${r.jwtHasDeviceClaim}`);
  console.log(`JWT_TTL_SEC=${r.jwtTtlSec}`);
  console.log(`RTDB_WSS_INFO_CONNECTED=${r.rtdbWssConnected}`);
  console.log(`RTDB_SERVER_TIME_OFFSET_MS=${r.rtdbServerTimeOffsetMs === null ? 'UNAVAILABLE' : r.rtdbServerTimeOffsetMs}`);
  console.log(`DEVICE_AUTHZ_READ_PROBE=${r.deviceAuthzReadProbe}`);
  console.log(`RTDB_WRITES_ATTEMPTED=${r.rtdbWritesAttempted}`);
  console.log('RTDB_WRITE_RULES_PROVEN=NO (read-only preflight; .info/connected proves authenticated WSS connectivity only, not RTDB write-rule authorization)');
  console.log(`ELAPSED_MS=${r.elapsedMs}`);
  console.log(`ERROR_CODE=${r.errorCode}`);
  console.log(`NODE1_FIREBASE_READONLY_PREFLIGHT=${r.overallStatus}`);
}

if (require.main === module) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`PREFLIGHT_ARG_ERROR=${sanitizeErrorCode(err)}`);
    process.exit(1);
  }
  runReadOnlyPreflight(opts)
    .then(rep => {
      printSanitizedReport(rep);
      process.exit(rep.overallStatus === 'PASS' ? 0 : 1);
    })
    .catch(err => {
      console.error(`NODE1_FIREBASE_READONLY_PREFLIGHT=FAIL (${sanitizeErrorCode(err)})`);
      process.exit(1);
    });
}

module.exports = {
  runReadOnlyPreflight,
};
