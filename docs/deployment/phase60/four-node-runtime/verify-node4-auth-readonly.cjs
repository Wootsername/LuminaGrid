'use strict';
// Exact existing-account sign-in and self-lookup. No Auth enumeration or RTDB writes.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { randomUUID, createHash } = require('node:crypto');
const { openTrustedFirebase } = require('../stage7-runtime/qualification-firebase.cjs');
const { getJson, regular, RULE_DIGEST } = require('../stage10-runtime/production-readiness.cjs');
const { stableJson } = require('../multi-node-write-guard.cjs');
const { inspectDeviceAuthzJwt } = require('../../../../backend/ingestion-phase22n/src/phase22-ingestion-backend.cjs');
const sdk = createRequire(path.resolve(__dirname, '../../../../backend/ingestion-phase7/package.json'));
const projectId = 'luminagrid-cf8c4';
const forbidden = new Set(['4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2', 'AUTxrmpmUka9R9w0SX42AlMdAc42',
  'DMSNaGGlVlXi9YEfSQ6LuSIIqBv1']);

async function verify(base) {
  const file = path.join(base, 'phase22n', 'runtime', 'node4-firebase-auth.json');
  const { apiKey, deviceEmail, devicePassword, expectedUid } = JSON.parse(fs.readFileSync(regular(file), 'utf8'));
  if (![apiKey, deviceEmail, devicePassword].every(value => typeof value === 'string' && value.length > 0)) {
    throw new Error('node4_credential_fields_invalid');
  }
  const appSdk = sdk('firebase/app');
  const authSdk = sdk('firebase/auth');
  const app = appSdk.initializeApp({ apiKey, projectId, authDomain: `${projectId}.firebaseapp.com` }, `node4-readonly-${randomUUID()}`);
  let trusted;
  try {
    const auth = authSdk.initializeAuth(app, { persistence: authSdk.inMemoryPersistence });
    const { user } = await authSdk.signInWithEmailAndPassword(auth, deviceEmail, devicePassword);
    const token = await user.getIdToken();
    inspectDeviceAuthzJwt(token, { projectId, expectedUid: user.uid, requireRs256: true, nowMs: Date.now() });
    if (forbidden.has(user.uid) || (expectedUid && expectedUid !== user.uid)) throw new Error('node4_uid_identity_mismatch');
    const lookupUrl = new URL('https://identitytoolkit.googleapis.com/v1/accounts:lookup');
    lookupUrl.searchParams.set('key', apiKey);
    const lookup = await fetch(lookupUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(9_000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: token }) });
    if (!lookup.ok) { await lookup.body?.cancel(); throw new Error('node4_self_lookup_failed'); }
    const { users } = await lookup.json();
    if (users?.length !== 1 || users[0].localId !== user.uid || users[0].disabled === true) {
      throw new Error('node4_account_disabled_or_mismatched');
    }
    trusted = openTrustedFirebase(regular(path.join(base, 'credentials', 'luminagrid-workers-sa.json')));
    const verified = await trusted.app.auth().verifyIdToken(token);
    if (verified.uid !== user.uid || verified.firebase?.sign_in_provider !== 'password') {
      throw new Error('node4_token_verification_failed');
    }
    const { access_token: accessToken } = await trusted.app.options.credential.getAccessToken();
    const [mapping, rules] = await Promise.all([
      getJson(`device_authz/${user.uid}`, { trusted: accessToken }),
      getJson('.settings/rules', { trusted: accessToken }),
    ]);
    const own = await getJson(`device_authz/${user.uid}`, { device: token });
    const rulesDigest = rules.http === 200 ? createHash('sha256').update(stableJson(rules.value)).digest('hex') : null;
    return { uid: user.uid, signIn: true, tokenVerified: true, selfLookup: true,
      mappingHttp: mapping.http, mapping: mapping.value && {
        node_id: mapping.value.node_id ?? null, streetlight_key: mapping.value.streetlight_key ?? null,
        status: mapping.value.status ?? null,
      }, ownMappingRead: own.http === 200 && stableJson(own.value) === stableJson(mapping.value),
      rulesDigestMatchesFrozen: rulesDigest === RULE_DIGEST };
  } finally { await trusted?.close(); await appSdk.deleteApp(app); }
}

if (require.main === module) {
  if (process.argv.length !== 3 || process.argv[2] !== 'read-only' ||
      ['FIREBASE_DATABASE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_DATABASE_URL', 'FIREBASE_SERVICE_ACCOUNT',
        'GOOGLE_APPLICATION_CREDENTIALS', 'GCLOUD_PROJECT'].some(name => process.env[name])) {
    console.error('read_only_gate_failed'); process.exitCode = 1;
  } else {
    verify(path.join(process.env.LOCALAPPDATA, 'LuminaGrid')).then(result => console.log(JSON.stringify(result)))
      .catch(error => { console.error(/^node4_[a-z_]+$/.test(error.message || '') ? error.message : 'node4_readonly_verification_failed'); process.exitCode = 1; });
  }
}
module.exports = { verify };
