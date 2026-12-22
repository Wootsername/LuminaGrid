'use strict';

// LuminaGrid Phase 60B - Strictly Read-Only Node 2 Firebase Auth UID Verification.
// Signs in using %LOCALAPPDATA%\LuminaGrid\phase22n\runtime\node2-firebase-auth.json,
// inspects the RS256 ID token JWT, and confirms sub === AUTxrmpmUka9R9w0SX42AlMdAc42
// with non-admin least-privilege claims. Performs ZERO RTDB writes and NEVER logs secrets.

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { inspectDeviceAuthzJwt } = require('../../../backend/ingestion-phase22n/src/phase22-ingestion-backend.cjs');

const loadSdk = createRequire(path.resolve(__dirname, '../../../backend/ingestion-phase7/package.json'));
const PROJECT_ID = 'luminagrid-cf8c4';
const EXPECTED_NODE2_UID = 'AUTxrmpmUka9R9w0SX42AlMdAc42';
const AUTH_FILE = path.join(process.env.LOCALAPPDATA, 'LuminaGrid', 'phase22n', 'runtime', 'node2-firebase-auth.json');

async function main() {
  if (!fs.existsSync(AUTH_FILE)) {
    throw new Error('node2-firebase-auth.json not found');
  }
  const creds = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
  if (!creds.apiKey || !creds.deviceEmail || !creds.devicePassword) {
    throw new Error('node2-firebase-auth.json incomplete');
  }
  if (creds.expectedUid !== EXPECTED_NODE2_UID) {
    throw new Error('expectedUid does not match verified Node 2 /device_authz UID');
  }

  const appSdk = loadSdk('firebase/app');
  const authSdk = loadSdk('firebase/auth');
  const app = appSdk.initializeApp({
    apiKey: creds.apiKey,
    projectId: PROJECT_ID,
    authDomain: `${PROJECT_ID}.firebaseapp.com`,
  }, 'node2-auth-verify-' + randomUUID());

  try {
    const auth = authSdk.getAuth(app);
    const cred = await authSdk.signInWithEmailAndPassword(auth, creds.deviceEmail, creds.devicePassword);
    const token = await cred.user.getIdToken();
    const inspected = inspectDeviceAuthzJwt(token, {
      projectId: PROJECT_ID,
      expectedUid: EXPECTED_NODE2_UID,
      requireRs256: true,
      nowMs: Date.now(),
    });
    console.log(`NODE2_AUTH_UID_VERIFIED=PASS uid=${inspected.uid} sid=2 node=node002`);
  } finally {
    await appSdk.deleteApp(app);
  }
}

main().catch(err => {
  console.error(`NODE2_AUTH_UID_VERIFIED=FAIL (${err && err.code ? err.code : (err && err.message ? err.message : 'ERROR')})`);
  process.exit(1);
});
