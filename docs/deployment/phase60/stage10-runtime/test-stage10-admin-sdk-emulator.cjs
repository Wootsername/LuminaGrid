'use strict';

// Stage 10 Offline Remediation Regression Suite (STAGE10-OFFLINE-REMEDIATION-20261128).
// Uses the ACTUAL backend/node_modules/firebase-admin SDK connected EXCLUSIVELY to the
// loopback Firebase Realtime Database Emulator (127.0.0.1, demo-luminagrid-stage10).
// Production Firebase access is mathematically impossible in this suite.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createHash, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { before, after, test } = require('node:test');

const admin = require('../../../../backend/node_modules/firebase-admin');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { trustedReader, READ_MS } = require('../stage7-runtime/qualification-firebase.cjs');
const { createNodeRegistry } = require('../multi-node-registry.cjs');
const { stableJson } = require('../multi-node-write-guard.cjs');
const { Stage10Store } = require('./stage10-store.cjs');
const { qualifyReceipt } = require('./stage10-workers.cjs');
const { createStage10AdminReader, resolveAdminRef } = require('./production-firebase.cjs');
const { reconcileConfirmedWorkerReceipt } = require('./reconcile-stage10-worker.cjs');
const { PROJECT, LOOPBACK } = require('./emulator-firebase.cjs');

const hashFile = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function assertLoopbackEmulatorOnly(projectId, databaseURL) {
  const parsed = new URL(databaseURL);
  if (projectId !== PROJECT || parsed.protocol !== 'http:' || parsed.hostname !== LOOPBACK ||
      parsed.searchParams.get('ns') !== PROJECT || /firebasedatabase\.app|firebaseio\.com|luminagrid-cf8c4/i.test(databaseURL)) {
    throw new Error('EMULATOR_ONLY_GUARD: Production Firebase access is forbidden in emulator tests');
  }
}

function openEmulatorAdminApp(port) {
  const databaseURL = `http://${LOOPBACK}:${port}/?ns=${PROJECT}`;
  assertLoopbackEmulatorOnly(PROJECT, databaseURL);
  const app = admin.initializeApp({
    projectId: PROJECT,
    databaseURL,
    // Synthetic emulator-only owner credential; zero production service accounts loaded.
    credential: { getAccessToken: async () => ({ access_token: 'owner', expires_in: 3600 }) },
  }, `stage10-admin-emu-${randomUUID()}`);
  const db = app.database();
  return {
    app,
    db,
    read: createStage10AdminReader(db),
    async close() {
      db.goOffline();
      await app.delete();
    },
  };
}

let temp;
let child;
let emulatorPort;
let adminSession;

before(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-stage10-admin-emu-'));
  const java = process.env.LUMINAGRID_TEST_JAVA || 'C:/Program Files/Android/openjdk/jdk-21.0.8/bin/java.exe';
  const jar = process.env.LUMINAGRID_TEST_RTDB_JAR || path.join(os.homedir(), '.cache/firebase/emulators/firebase-database-emulator-v4.11.2.jar');
  assert.ok(fs.existsSync(java) && fs.existsSync(jar), 'Local Java and cached Firebase RTDB emulator are required');

  const probe = net.createServer().listen(0, LOOPBACK);
  await once(probe, 'listening');
  emulatorPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  child = spawn(java, ['-jar', jar, '--host', LOOPBACK, '--port', String(emulatorPort), '--single_project_mode', 'Error'],
    { cwd: temp, env: { SystemRoot: process.env.SystemRoot, TEMP: temp, TMP: temp }, stdio: 'ignore', windowsHide: true });

  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) break;
    try {
      if ((await fetch(`http://${LOOPBACK}:${emulatorPort}/.json?ns=${PROJECT}`,
        { signal: AbortSignal.timeout(200), redirect: 'error' })).ok) break;
    } catch { /* wait for loopback listener */ }
    await delay(75);
  }
  adminSession = openEmulatorAdminApp(emulatorPort);
}, { timeout: 15_000 });

after(async () => {
  try { await adminSession?.close(); }
  finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('emulator-only guard makes production Firebase access impossible during Admin SDK tests', () => {
  assert.throws(
    () => assertLoopbackEmulatorOnly('luminagrid-cf8c4', 'https://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app'),
    /EMULATOR_ONLY_GUARD/,
  );
  assert.throws(
    () => assertLoopbackEmulatorOnly(PROJECT, 'https://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app/?ns=demo-luminagrid-stage10'),
    /EMULATOR_ONLY_GUARD/,
  );
  assert.throws(
    () => assertLoopbackEmulatorOnly(PROJECT, `http://192.168.1.5:${emulatorPort}/?ns=${PROJECT}`),
    /EMULATOR_ONLY_GUARD/,
  );
  assert.equal(READ_MS, 4_000, 'READ_MS must remain unchanged at 4000ms (not increased as a workaround)');
});

test('reproduces exact live01 worker_unverified failure on legacy trustedReader and verifies fixed production adapter root/child reads', async () => {
  const row = {
    streetlight_id: 2,
    reading_id: 'r_2208204_941c3497',
    timestamp: '2026-11-28T15:16:25.000Z',
    voltage: 11.44,
    current: 1.152,
    power_consumption: 13.18,
    ambient_light: 1,
    light_status: 'ON',
  };
  await adminSession.db.ref().set({
    streetlight: { 2: { streetlight_id: 2, pole_number: 'P-002', status: 'Active', last_seen: row.timestamp } },
    sensor_reading: { 2: { [row.reading_id]: row } },
    system_config: { heartbeat_timeout_minutes: 10, energy_rate_per_kwh: 13.6 },
    backend_state: {
      fault: { nodes: { 2: { event_key: '2|39', phase: 'applied', sequence: 39 } } },
      energy: { 2: { last_power_w: 12.84, last_reading_id: 'r_1542823_ac64367a', last_timestamp: '2026-11-27T20:17:56.000Z' } },
    },
  });

  // 1. Reproduce the exact live01 failure via legacy Stage 7/8 trustedReader (preserved untouched).
  const legacyReader = trustedReader(adminSession.db);
  await assert.rejects(() => legacyReader.read(''), /invalid path = ""/);

  // 2. Verify fixed Stage 10 production adapter root and child references & reads via real firebase-admin SDK.
  assert.equal(resolveAdminRef(adminSession.db, '').key, null);
  assert.equal(resolveAdminRef(adminSession.db, '/').key, null);
  assert.equal(resolveAdminRef(adminSession.db).key, null);
  assert.equal(resolveAdminRef(adminSession.db, 'streetlight/2').key, '2');
  assert.equal(resolveAdminRef(adminSession.db, '/streetlight/2/last_seen').key, 'last_seen');

  const rootEmpty = await adminSession.read('');
  const rootSlash = await adminSession.read('/');
  assert.equal(stableJson(rootEmpty), stableJson(rootSlash));
  assert.equal(rootEmpty.streetlight['2'].last_seen, row.timestamp);
  assert.deepEqual(await adminSession.read(`sensor_reading/2/${row.reading_id}`), row);
  assert.equal(await adminSession.read('streetlight/2/last_seen'), row.timestamp);
});

test('real firebase-admin SDK executes full worker planning, fault resolution, notifications, energy integration and receipt qualification', async t => {
  const dir = fs.mkdtempSync(path.join(temp, 'worker-'));
  const store = new Stage10Store(path.join(dir, 'stage10.sqlite'));
  const registry = createNodeRegistry(['1', '2'].map(sid => ({
    sid, expectedUid: `synthetic-stage10-${sid}`, hmacKey: Buffer.alloc(32, 30 + Number(sid)),
  })));
  t.after(() => { store.close(); registry.zeroSecrets(); });
  store.provisionNodes(registry);

  const t1 = Date.parse('2026-11-28T15:16:25.000Z');
  const t2 = t1 + 40_000;
  const row1 = {
    streetlight_id: 2, reading_id: 'r_2208204_941c3497', timestamp: new Date(t1).toISOString(),
    voltage: 11.44, current: 1.152, power_consumption: 13.18, ambient_light: 1, light_status: 'ON',
  };
  const row2 = {
    streetlight_id: 2, reading_id: 'r_2248204_abcd1234', timestamp: new Date(t2).toISOString(),
    voltage: 11.50, current: 1.160, power_consumption: 13.34, ambient_light: 1, light_status: 'ON',
  };

  await adminSession.db.ref().set({
    streetlight: {
      1: { streetlight_id: 1, pole_number: 'P-001', status: 'Active', last_seen: '2026-11-26T19:08:14.000Z' },
      2: { streetlight_id: 2, pole_number: 'P-002', status: 'Faulty', last_seen: row1.timestamp },
    },
    sensor_reading: { 2: { [row1.reading_id]: row1 } },
    fault_report: {
      f583: { fault_id: 'f583', streetlight_id: 2, fault_type: 'Bulb Fault', status: 'Pending', detected_at: '2026-11-28T15:00:00.000Z' },
    },
    notification: {
      n432: { notification_id: 'n432', user_id: 'u001', fault_id: 'f583', notification_type: 'Fault Alert', status: 'Read', sent_at: '2026-11-28T15:00:00.000Z' },
    },
    user: {
      u001: { user_id: 'u001', status: 'Active' },
      u002: { user_id: 'u002', status: 'Active' },
      u003: { user_id: 'u003', status: 'Deactivated' },
    },
    counter: { fault: 583, notification: 432 },
    system_config: { heartbeat_timeout_minutes: 10, energy_rate_per_kwh: 13.6 },
    energy_monthly: {
      '2026-11': {
        month: '2026-11',
        total_kwh: 0.006443,
        cost: 0.087625,
        nodes: {
          1: { streetlight_id: 1, total_kwh: 0.006287, cost: 0.085503 },
          2: { streetlight_id: 2, total_kwh: 0.000156, cost: 0.002122 },
        },
        today: { '2026-11-28': 0.000156 },
      },
    },
    backend_state: {
      fault: { nodes: { 2: { event_key: '2|39', phase: 'applied', sequence: 39 } } },
      energy: { 2: { last_power_w: 12.84, last_reading_id: 'r_1542823_ac64367a', last_timestamp: '2026-11-27T20:17:56.000Z' } },
    },
  });

  const node2 = registry.bySid('2');
  store.begin('stage10-admin-sdk-test', t1);
  const admitRow = (row, reqId, nonce, nowMs) => {
    const body = protocol.canonicalPayload(row);
    const meta = { method: 'POST', path: protocol.PATH, audience: protocol.AUDIENCE, deviceId: node2.deviceId,
      keyId: node2.keyId, version: '1', timestamp: row.timestamp, requestId: reqId, nonce, signature: 'a'.repeat(64) };
    const r = store.admit(node2, meta, { row, body, digest: protocol.sha(body) }, { sid: '2' }, nowMs, 'stage10-admin-sdk-test', () => ({}));
    store.markSent({ device_id: node2.deviceId, request_id: reqId });
    store.confirm(r.record);
  };

  // Wave 1: resolves f583, notifies u001 & u002, seeds energy cursor (zero integration across ~19h gap).
  admitRow(row1, '1'.repeat(32), 'a'.repeat(32), t1);
  const entry1 = store.takeWorker('stage10-admin-sdk-test', false, []);
  const proof1 = await qualifyReceipt({
    entry: entry1, store, firebase: { db: adminSession.db, read: adminSession.read },
    gate: { readOnly: false, now: () => t1, touchShared: () => {}, check: () => {} },
    signal: new AbortController().signal, checkpoint: async () => {},
  });
  assert.equal(proof1.status, 'Active');
  assert.deepEqual(proof1.resolved, ['f583']);
  assert.deepEqual(proof1.notices, ['n433', 'n434']);
  assert.equal(proof1.intervalKey, null);

  // Wave 2 (+40s): healthy no-op fault, integrates 40s trapezoidal energy (avg 13.26 W * 40 / 3600000 = 0.000147 kWh).
  await adminSession.db.ref().update({
    [`sensor_reading/2/${row2.reading_id}`]: row2,
    'streetlight/2/last_seen': row2.timestamp,
  });
  admitRow(row2, '2'.repeat(32), 'b'.repeat(32), t2);
  const entry2 = store.takeWorker('stage10-admin-sdk-test', false, []);
  const proof2 = await qualifyReceipt({
    entry: entry2, store, firebase: { db: adminSession.db, read: adminSession.read },
    gate: { readOnly: false, now: () => t2, touchShared: () => {}, check: () => {} },
    signal: new AbortController().signal, checkpoint: async () => {},
  });
  assert.equal(proof2.status, 'Active');
  assert.equal(proof2.faultEvent, null);
  assert.equal(proof2.intervalKey, `2:${t1}:${t2}`);
  assert.equal(proof2.months['2026-11'].sidKwh, 0.000303); // 0.000156 + 0.000147
  assert.equal(proof2.months['2026-11'].totalKwh, 0.00659); // 0.006443 + 0.000147
  assert.equal(store.unfinishedAll().length, 0);

  const afterRoot = await adminSession.read('');
  assert.equal(afterRoot.fault_report.f583.status, 'Resolved');
  assert.equal(afterRoot.counter.notification, 434);
  assert.equal(afterRoot.backend_state.energy['2'].last_reading_id, row2.reading_id);
  assert.equal(afterRoot.energy_monthly['2026-11'].today['2026-11-28'], 0.000303);
});

test('Priority 3: protected copy of actual live01 stage10.sqlite reconciles seq=1 idempotently without telemetry redispatch or invalid energy', async t => {
  const liveLedger = path.join(process.env.LOCALAPPDATA, 'LuminaGrid', 'phase60-stage10', 'stage10.sqlite');
  const liveSnapshotPath = path.resolve(__dirname, '../stage10-evidence/stage10-20261128-live01-after.json');
  assert.ok(fs.existsSync(liveLedger), 'Actual live01 stage10.sqlite is required');
  assert.ok(fs.existsSync(liveSnapshotPath), 'Actual live01-after.json baseline is required');

  const originalHashBefore = hashFile(liveLedger);
  const workDir = fs.mkdtempSync(path.join(temp, 'reconcile-live01-'));
  const protectedCopy = path.join(workDir, 'stage10.copy.sqlite');
  fs.copyFileSync(liveLedger, protectedCopy);

  // Seed emulator with exact sanitized live01-after.json state (zero production access).
  const snap = JSON.parse(fs.readFileSync(liveSnapshotPath, 'utf8'));
  const seeded = {
    streetlight: {
      1: snap.branches['streetlight/1'],
      2: snap.branches['streetlight/2'],
      3: snap.branches['streetlight/3'],
      4: snap.branches['streetlight/4'],
      5: snap.branches['streetlight/5'],
    },
    sensor_reading: {
      1: { r_2002692_bf7f21ee: snap.branches['sensor_reading/1'].r_2002692_bf7f21ee },
      2: {
        r_1542823_ac64367a: snap.branches['sensor_reading/2'].r_1542823_ac64367a,
        r_2208204_941c3497: snap.branches['sensor_reading/2'].r_2208204_941c3497,
      },
      3: snap.branches['sensor_reading/3'],
      4: snap.branches['sensor_reading/4'],
      5: snap.branches['sensor_reading/5'],
    },
    fault_report: snap.branches.fault_report,
    notification: snap.branches.notification,
    counter: snap.branches.counter,
    energy_monthly: snap.branches.energy_monthly,
    backend_state: snap.branches.backend_state,
    user: snap.branches.user,
    system_config: snap.branches.system_config,
  };
  await adminSession.db.ref().set(seeded);
  const beforeReconcile = await adminSession.read('');

  const store = new Stage10Store(protectedCopy);
  t.after(() => store.close());

  // Confirm initial unresolved live01 state in the protected ledger copy.
  assert.equal(store.unfinishedAll().length, 1);
  assert.equal(store.isHalted('stage10-20261128-live01', '2'), 'worker_unverified');

  const target = {
    store,
    firebase: { db: adminSession.db, read: adminSession.read },
    runId: 'stage10-20261128-live01',
    seq: 1,
    requestId: '324fdfff4d7dd553953d4fd718259db8',
    readingId: 'r_2208204_941c3497',
    sid: '2',
  };

  // Pass 1: Bounded worker-only reconciliation (no gateway, no device writer, no telemetry PATCH).
  const first = await reconcileConfirmedWorkerReceipt(target);
  assert.equal(first.alreadyQualified, false);
  assert.equal(first.qualified, true);
  assert.equal(first.unresolved, 0);
  assert.equal(first.proof.status, 'Active');
  assert.equal(first.proof.faultEvent, null);
  assert.deepEqual(first.proof.resolved, []);
  assert.deepEqual(first.proof.notices, []);
  assert.equal(first.proof.intervalKey, null);
  assert.deepEqual(first.proof.months, {});
  assert.equal(store.isHalted('stage10-20261128-live01', '2'), undefined);

  const afterPass1 = await adminSession.read('');

  // Zero duplicate telemetry / heartbeat writes; zero fault/notification/counter/monthly-energy mutation.
  assert.equal(stableJson(afterPass1.sensor_reading), stableJson(beforeReconcile.sensor_reading));
  assert.equal(stableJson(afterPass1.streetlight), stableJson(beforeReconcile.streetlight));
  assert.equal(stableJson(afterPass1.fault_report), stableJson(beforeReconcile.fault_report));
  assert.equal(stableJson(afterPass1.notification), stableJson(beforeReconcile.notification));
  assert.equal(stableJson(afterPass1.counter), stableJson(beforeReconcile.counter));
  assert.equal(stableJson(afterPass1.energy_monthly), stableJson(beforeReconcile.energy_monthly));
  assert.equal(stableJson(afterPass1.backend_state.fault), stableJson(beforeReconcile.backend_state.fault));
  assert.equal(stableJson(afterPass1.backend_state.energy.processed), stableJson(beforeReconcile.backend_state.energy.processed));
  assert.equal(stableJson(afterPass1.backend_state.energy['1']), stableJson(beforeReconcile.backend_state.energy['1']));

  // ONLY backend_state/energy/2 cursor advanced cleanly to r_2208204_941c3497 (zero invalid energy across ~19h gap).
  assert.deepEqual(afterPass1.backend_state.energy['2'], {
    last_reading_id: 'r_2208204_941c3497',
    last_timestamp: '2026-11-28T15:16:25.000Z',
    last_power_w: 13.18,
  });

  // Pass 2 & Pass 3: Strictly idempotent repeated recovery -> zero Firebase writes.
  const second = await reconcileConfirmedWorkerReceipt(target);
  assert.equal(second.alreadyQualified, true);
  assert.equal(second.qualified, true);
  assert.equal(second.unresolved, 0);
  assert.equal(stableJson(await adminSession.read('')), stableJson(afterPass1));

  const third = await reconcileConfirmedWorkerReceipt(target);
  assert.equal(third.alreadyQualified, true);
  assert.equal(third.unresolved, 0);
  assert.equal(stableJson(await adminSession.read('')), stableJson(afterPass1));

  // Verify the actual original production stage10.sqlite was NEVER mutated.
  assert.equal(hashFile(liveLedger), originalHashBefore, 'Original stage10.sqlite must remain untouched');
});
