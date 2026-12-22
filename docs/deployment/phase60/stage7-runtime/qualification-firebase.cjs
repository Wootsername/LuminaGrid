'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createHash, randomUUID } = require('node:crypto');
const { inspectDeviceAuthzJwt } = require('../../../../backend/ingestion-phase22n/src/phase22-ingestion-backend.cjs');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { manilaMonthKey } = require('../../../../backend/energy-service.js');
const { prepareNodeUpdate, stableJson } = require('../multi-node-write-guard.cjs');
const { DEFAULT_NODE_CATALOG } = require('../multi-node-registry.cjs');
const { bounded } = require('../../phase58b/pilot-firebase.cjs');
const { SID } = require('./qualification-store.cjs');

const loadSdk = createRequire(path.resolve(__dirname, '../../../../backend/ingestion-phase7/package.json'));
const PROJECT = 'luminagrid-cf8c4';
const ORIGIN = 'https://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app';
const UID = DEFAULT_NODE_CATALOG[SID].expectedUid;
const READ_MS = 4_000;
const UPDATE_MS = 7_000;
const WORKER_OP_MS = 8_000;

function integrity(message) {
  return Object.assign(new Error(message), { code: 'GLOBAL_SECURITY_VIOLATION' });
}

function createAtomicWriter({ getIdentity, update }) {
  return {
    async dispatch(sid, changes, beforeDispatch, signal) {
      if (sid !== SID) throw integrity('Unexpected writer SID');
      const readingKeys = Object.keys(changes).filter(key => key.startsWith(`sensor_reading/${SID}/`));
      if (readingKeys.length !== 1) throw integrity('Invalid writer reading path');
      const row = changes[readingKeys[0]];
      const expected = prepareNodeUpdate(SID, row, null);
      if (stableJson(changes) !== stableJson(expected) || Object.keys(changes).length !== 2) {
        throw integrity('Invalid atomic writer scope');
      }
      const identity = await bounded(() => getIdentity(), READ_MS);
      if (identity.uid !== UID || typeof identity.token !== 'string' || !identity.token) {
        throw integrity('Firebase writer UID mismatch');
      }
      signal?.throwIfAborted();
      beforeDispatch();
      const timeout = AbortSignal.timeout(UPDATE_MS);
      await update(identity.token, changes, signal ? AbortSignal.any([signal, timeout]) : timeout);
    },
  };
}

function trustedReader(db) {
  const read = async name => bounded(async () => (await db.ref(name).once('value')).val(), READ_MS);
  const heartbeat = sid => {
    if (sid !== SID) throw integrity('Unexpected heartbeat SID');
    return read(`streetlight/${SID}/last_seen`);
  };
  return {
    read, heartbeat,
    async pair(sid, id) {
      if (sid !== SID || !/^r_\d+_[a-f0-9]+$/.test(id)) throw integrity('Unexpected reconciliation path');
      const [row, stamp] = await Promise.all([read(`sensor_reading/${SID}/${id}`), heartbeat(sid)]);
      return { row, heartbeat: stamp };
    },
  };
}

function openTrustedFirebase(file) {
  const admin = require('../../../../backend/node_modules/firebase-admin');
  const credential = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (credential.type !== 'service_account' || credential.project_id !== PROJECT ||
      credential.client_email !== `luminagrid-workers@${PROJECT}.iam.gserviceaccount.com`) {
    throw integrity('Unexpected trusted worker account');
  }
  const app = admin.initializeApp({
    projectId: PROJECT, databaseURL: ORIGIN, credential: admin.credential.cert(credential),
  }, `phase60-worker-${randomUUID()}`);
  const db = app.database();
  return {
    app, db, reader: trustedReader(db),
    async close() { db.goOffline(); await app.delete(); },
  };
}

async function openDeviceWriter(file, trusted) {
  const appSdk = loadSdk('firebase/app');
  const authSdk = loadSdk('firebase/auth');
  const creds = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (creds.expectedUid !== UID || ![creds.apiKey, creds.deviceEmail, creds.devicePassword].every(v => typeof v === 'string' && v)) {
    throw integrity('Unexpected Node 2 credential configuration');
  }
  const app = appSdk.initializeApp({
    apiKey: creds.apiKey, projectId: PROJECT, authDomain: `${PROJECT}.firebaseapp.com`,
  }, `phase60-node2-${randomUUID()}`);
  const close = () => appSdk.deleteApp(app);
  try {
    const auth = authSdk.initializeAuth(app, { persistence: authSdk.inMemoryPersistence });
    const { user } = await bounded(() => authSdk.signInWithEmailAndPassword(auth, creds.deviceEmail, creds.devicePassword), UPDATE_MS);
    async function getIdentity() {
      const token = await user.getIdToken();
      inspectDeviceAuthzJwt(token, { projectId: PROJECT, expectedUid: UID, requireRs256: true, nowMs: Date.now() });
      const verified = await trusted.app.auth().verifyIdToken(token);
      if (user.uid !== UID || verified.uid !== UID || verified.firebase?.sign_in_provider !== 'password') {
        throw integrity('Wrong credential identity');
      }
      return { uid: verified.uid, token };
    }
    const [, mapping, role] = await Promise.all([
      bounded(getIdentity, READ_MS), trusted.reader.read(`device_authz/${UID}`), trusted.reader.read(`authz/${UID}`),
    ]);
    if (role !== null || mapping?.node_id !== 'node002' || mapping?.streetlight_key !== SID || mapping?.status !== 'Active') {
      throw integrity('Unexpected live Node 2 authorization');
    }
    const writer = createAtomicWriter({ getIdentity, async update(token, changes, signal) {
      const url = new URL('/.json', ORIGIN);
      url.searchParams.set('auth', token);
      url.searchParams.set('print', 'silent');
      const response = await fetch(url, {
        method: 'PATCH', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes),
      });
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw integrity('Firebase writer authorization denied');
      if (!response.ok) throw new Error('Firebase atomic update unconfirmed');
    } });
    return { ...writer, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function readQualificationSnapshot(credentialFile, now = Date.now()) {
  const trusted = openTrustedFirebase(credentialFile);
  try {
    const { access_token: token } = await bounded(() => trusted.app.options.credential.getAccessToken(), UPDATE_MS);
    async function read(name) {
      const response = await fetch(new URL(`/${name}.json`, ORIGIN), {
        headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(READ_MS),
      });
      if (!response.ok) throw new Error(`Read-only snapshot HTTP ${response.status}`);
      return response.json();
    }
    const month = manilaMonthKey(now);
    const paths = ['streetlight', 'sensor_reading', 'fault_report', 'notification', 'counter', 'user', 'device_authz', 'authz',
      'system_config', 'energy_monthly', 'backend_state/fault', 'backend_state/energy', '.settings/rules'];
    const values = Object.fromEntries(await Promise.all(paths.map(async key => [key, await read(key)])));
    const hash = value => createHash('sha256').update(stableJson(value)).digest('hex');
    const inventory = bag => Object.fromEntries(Object.entries(bag || {}).map(([key, value]) => [key, hash(value)]));
    const exceptTwo = bag => Object.fromEntries(Object.entries(bag || {}).filter(([key]) => key !== SID));
    const nodes = values.streetlight || {};
    const readings = values.sensor_reading || {};
    const records = values.fault_report || {};
    const faultState = values['backend_state/fault'] || {};
    const energyState = values['backend_state/energy'] || {};
    const monthly = values.energy_monthly || {};
    const latestReading = Object.values(readings[SID] || {}).filter(row => Number.isFinite(protocol.utc(row?.timestamp)))
      .sort((a, b) => protocol.utc(b.timestamp) - protocol.utc(a.timestamp) || String(b.reading_id).localeCompare(String(a.reading_id)))[0];
    const displayedMonth = monthly[month] && { ...monthly[month],
      nodes: Object.fromEntries(Object.entries(monthly[month].nodes || {}).filter(([, node]) => node != null)) };
    return {
      observedUtc: new Date(now).toISOString(), project: PROJECT, sid: SID, month,
      deviceMapping: values.device_authz?.[UID] ?? null, deviceHasUserRole: Boolean(values.authz?.[UID]),
      activeUsers: Object.values(values.user || {}).filter(user => user?.status === 'Active').length,
      system: { heartbeatTimeoutMinutes: values.system_config?.heartbeat_timeout_minutes,
        energyRatePerKwh: values.system_config?.energy_rate_per_kwh }, counter: values.counter, ruleDigest: hash(values['.settings/rules']),
      node2: nodes[SID], latestReading, readingCount: Object.keys(readings[SID] || {}).length, readingInventory: inventory(readings[SID]),
      faultCount: Object.keys(records).length, pendingNode2Faults: Object.values(records).filter(f =>
        String(f?.streetlight_id) === SID && f.status === 'Pending').map(f => ({ id: f.fault_id, type: f.fault_type })),
      f569: records.f569 ?? null, f570: records.f570 ?? null, faultInventory: inventory(records),
      notificationCount: Object.keys(values.notification || {}).length, notificationInventory: inventory(values.notification),
      faultState: faultState.nodes?.[SID] ?? null, energyCursor: energyState[SID] ?? null,
      energyClaims: inventory(energyState.processed?.[SID]), energyMonth: displayedMonth ?? null,
      preserved: {
        otherStreetlights: hash(exceptTwo(nodes)), otherReadings: hash(exceptTwo(readings)),
        otherFaultNodes: hash(exceptTwo(faultState.nodes)),
        otherFaultEvents: hash(Object.fromEntries(Object.entries(faultState.events || {}).filter(([key]) => !key.startsWith(`${SID}|`)))),
        otherEnergyCursors: hash(exceptTwo({ ...energyState, processed: undefined })),
        otherEnergyClaims: hash(exceptTwo(energyState.processed)),
        otherEnergyMonths: hash(Object.fromEntries(Object.entries(monthly).filter(([key]) => key !== month))),
        siblingMonthlyEnergy: hash(exceptTwo(monthly[month]?.nodes)),
        deviceAuthorizations: hash(values.device_authz),
      },
    };
  } finally { await trusted.close(); }
}

module.exports = { createAtomicWriter, openDeviceWriter, openTrustedFirebase, readQualificationSnapshot, trustedReader, integrity, UID, READ_MS, WORKER_OP_MS };
