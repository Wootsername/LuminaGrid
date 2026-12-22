'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createHash, randomUUID } = require('node:crypto');
const { DEFAULT_NODE_CATALOG, createNodeRegistry, isOrderedPhysicalSidSet } = require('../multi-node-registry.cjs');
const { stableJson } = require('../multi-node-write-guard.cjs');
const { openTrustedFirebase } = require('../stage7-runtime/qualification-firebase.cjs');
const { bounded } = require('../../phase58b/pilot-firebase.cjs');
const { inspectDeviceAuthzJwt } = require('../../../../backend/ingestion-phase22n/src/phase22-ingestion-backend.cjs');

const sdk = createRequire(path.resolve(__dirname, '../../../../backend/ingestion-phase7/package.json'));
const PROJECT = 'luminagrid-cf8c4';
const ORIGIN = 'https://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app';
const RULE_DIGEST = '3758abf57452b3e320efcac2f7d63ec5f7273d288640ebe44163acd2af926858';
const SIDS = Object.freeze(['1', '2', '3', '4']);
const UIDS = Object.freeze({
  '1': DEFAULT_NODE_CATALOG['1'].expectedUid,
  '2': DEFAULT_NODE_CATALOG['2'].expectedUid,
  '3': 'DMSNaGGlVlXi9YEfSQ6LuSIIqBv1',
  '4': 'zT8cq05weaPxqYiXUla4QxhVwRZ2',
});
const historical = Object.freeze(['r_35978_c390fff','r_46667_a4834721','r_57355_25550ca8','r_68004_2f924972']);
const hash = value => createHash('sha256').update(value).digest('hex');

function credentialPaths(base) {
  if (!base || !path.isAbsolute(base)) throw new Error('A fixed local credential directory is required');
  const runtime = path.join(base, 'phase22n', 'runtime');
  return { worker: path.join(base, 'credentials', 'luminagrid-workers-sa.json'), nodes: Object.fromEntries(SIDS.map(sid => [sid, {
    auth: path.join(runtime, `node${sid}-firebase-auth.json`),
    hmac: Number(sid) <= 2 ? path.join(runtime, `node${sid}-hmac.hex`) : path.join(base, `node${sid}`, 'credentials', `node${sid}-hmac.hex`),
  }])) };
}

function regular(file) {
  if (!fs.lstatSync(file).isFile() || fs.realpathSync(file).toLowerCase() !== path.resolve(file).toLowerCase()) {
    throw new Error('Credential path is not a fixed regular file');
  }
  return file;
}

function loadRegistry(files, sids = SIDS) {
  if (!isOrderedPhysicalSidSet(sids)) {
    throw new Error('Unsupported active SID scope');
  }
  const entries = [];
  try {
    for (const sid of sids) {
      const raw = fs.readFileSync(regular(files.nodes[sid].hmac), 'ascii').trim();
      if (!/^[\da-f]{64}$/i.test(raw)) throw new Error('Invalid HMAC format');
      entries.push({ sid, expectedUid: UIDS[sid], hmacKey: Buffer.from(raw, 'hex') });
    }
    return createNodeRegistry(entries);
  } finally { for (const entry of entries) entry.hmacKey.fill(0); }
}

async function openIdentity(file, node, trusted) {
  const appSdk = sdk('firebase/app');
  const authSdk = sdk('firebase/auth');
  const { expectedUid, apiKey, deviceEmail, devicePassword } = JSON.parse(fs.readFileSync(regular(file), 'utf8'));
  if (expectedUid !== node.expectedUid || ![apiKey, deviceEmail, devicePassword].every(value => typeof value === 'string' && value)) {
    throw new Error('Wrong configured device identity');
  }
  const app = appSdk.initializeApp({ apiKey, projectId: PROJECT, authDomain: `${PROJECT}.firebaseapp.com` }, `stage10-auth-${randomUUID()}`);
  const close = () => appSdk.deleteApp(app);
  try {
    const auth = authSdk.initializeAuth(app, { persistence: authSdk.inMemoryPersistence });
    const { user } = await bounded(() => authSdk.signInWithEmailAndPassword(auth, deviceEmail, devicePassword), 12_000);
    async function identity() {
      const token = await user.getIdToken();
      inspectDeviceAuthzJwt(token, { projectId: PROJECT, expectedUid, requireRs256: true, nowMs: Date.now() });
      const verified = await trusted.app.auth().verifyIdToken(token);
      if (user.uid !== expectedUid || verified.uid !== expectedUid || verified.firebase?.sign_in_provider !== 'password') {
        throw new Error('Device token does not match the assigned account');
      }
      const lookup = new URL('https://identitytoolkit.googleapis.com/v1/accounts:lookup');
      lookup.searchParams.set('key', apiKey);
      const response = await fetch(lookup, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(9_000),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: token }) });
      if (!response.ok) { await response.body?.cancel(); throw new Error('Device self-lookup failed'); }
      const { users } = await response.json();
      const account = users?.[0];
      const validSince = account?.validSince === undefined ? 0 : Number(account.validSince);
      if (users?.length !== 1 || account.localId !== expectedUid || account.disabled === true ||
          !Number.isFinite(validSince) || validSince > verified.auth_time) throw new Error('Device account state is invalid');
      return { uid: verified.uid, token, expiresUtc: new Date(verified.exp * 1000).toISOString() };
    }
    return { identity, close };
  } catch (error) { await close(); throw error; }
}

async function getJson(branch, auth) {
  const url = new URL(`/${branch}.json`, ORIGIN);
  if (auth.device) url.searchParams.set('auth', auth.device);
  const res = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(9_000),
    ...(auth.trusted && { headers: { Authorization: `Bearer ${auth.trusted}` } }) });
  if (!res.ok) {
    await res.body?.cancel();
    return { http: res.status, value: null };
  }
  return { http: res.status, value: await res.json() };
}

async function audit(base, activeSids = SIDS) {
  if (!isOrderedPhysicalSidSet(activeSids)) throw new Error('Invalid readiness SID scope');
  const report = { observedUtc: new Date().toISOString(), allowlist: SIDS, activeSids, excluded: ['5'], rules: null,
    distinctHmac: false, devices: {}, historicalCount: null };
  const files = credentialPaths(base);
  let registry;
  let trusted;
  try {
    registry = loadRegistry(files);
    report.distinctHmac = true;
    trusted = openTrustedFirebase(regular(files.worker));
    const { access_token: token } = await bounded(() => trusted.app.options.credential.getAccessToken(), 12_000);
    async function read(branch) {
      const res = await getJson(branch, { trusted: token });
      if (res.http !== 200) throw new Error(`Read-only Firebase HTTP ${res.http}`);
      return res.value;
    }
    const rules = await read('.settings/rules');
    const digest = hash(stableJson(rules));
    report.rules = { digest, matchesFrozen: digest === RULE_DIGEST, defaultWriteDeny: rules?.rules?.['.write'] === false };
    report.historicalCount = (await Promise.all(historical.map(id => read(`sensor_reading/2/${id}`)))).filter(Boolean).length;
    for (const sid of activeSids) {
      let device;
      const result = report.devices[sid] = { sid, auth: false, mapping: false, ownMappingRead: false, noOperatorRole: false,
        crossReadsDenied: false, pole: false, expiresUtc: null };
      try {
        const node = { ...DEFAULT_NODE_CATALOG[sid], expectedUid: UIDS[sid] };
        device = await openIdentity(files.nodes[sid].auth, node, trusted);
        const verified = await bounded(device.identity, 12_000);
        result.auth = true;
        result.expiresUtc = verified.expiresUtc;
        const mappingPath = `device_authz/${node.expectedUid}`;
        const [mapping, own, role, pole] = await Promise.all([read(mappingPath), getJson(mappingPath, { device: verified.token }),
          read(`authz/${node.expectedUid}`), read(`streetlight/${sid}`)]);
        result.mapping = mapping?.status === 'Active' && mapping.streetlight_key === sid && mapping.node_id === node.logicalNode;
        result.ownMappingRead = own.http === 200 && stableJson(own.value) === stableJson(mapping);
        result.noOperatorRole = role === null;
        result.pole = String(pole?.streetlight_id) === sid && pole.pole_number === node.poleNumber;
        const protectedBranches = [...SIDS.filter(other => other !== sid).map(other => `device_authz/${UIDS[other]}`),
          ...['1','2','3','4','5']
          .map(other => `streetlight/${other}/last_seen`)];
        result.crossReadsDenied = (await Promise.all(protectedBranches.map(branch => getJson(branch, { device: verified.token }))))
          .every(response => [401, 403].includes(response.http));
      } catch (error) {
        result.failure = safeError(error);
      } finally { await device?.close(); }
    }
  } catch (error) {
    report.failure = safeError(error);
  } finally {
    await trusted?.close();
    registry?.zeroSecrets();
  }
  report.pass = report.distinctHmac && report.rules?.matchesFrozen && report.rules.defaultWriteDeny && report.historicalCount === historical.length &&
    activeSids.every(sid => { const n = report.devices[sid];
      return n?.auth && n.mapping && n.ownMappingRead && n.noOperatorRole && n.crossReadsDenied && n.pole; });
  return report;
}

function safeError(error) {
  const code = error?.code || error?.cause?.code;
  if (/^[a-z][a-z0-9-]*\/[a-z0-9-]+$|^E[A-Z0-9_]+$|^(?:UND|CERT|ERR)_[A-Z0-9_]+$/.test(code || '')) return code;
  if (/^Read-only Firebase HTTP \d{3}$/.test(error?.message || '')) return error.message;
  return 'readiness_check_failed';
}

async function main() {
  if (![3,4].includes(process.argv.length) || process.argv[2] !== 'read-only' ||
      ['FIREBASE_DATABASE_EMULATOR_HOST','FIREBASE_AUTH_EMULATOR_HOST','FIREBASE_DATABASE_URL','FIREBASE_SERVICE_ACCOUNT','GCLOUD_PROJECT']
        .some(name => process.env[name])) throw new Error('Explicit read-only invocation and clean Firebase environment are required');
  const report = await audit(path.join(process.env.LOCALAPPDATA, 'LuminaGrid'), process.argv[3]?.split(','));
  console.log(JSON.stringify(report, null, 2));
  if (!report.pass) process.exitCode = 1;
}

if (require.main === module) main().catch(error => { console.error(safeError(error)); process.exitCode = 1; });
module.exports = { audit, credentialPaths, loadRegistry, openIdentity, getJson, regular, RULE_DIGEST, SIDS, UIDS, ORIGIN, historical };
