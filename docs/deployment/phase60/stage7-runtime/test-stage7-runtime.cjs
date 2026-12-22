'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { Ledger } = require('../../../../backend/ingestion-phase7/src/ledger.cjs');
const { DEFAULT_NODE_CATALOG, createNodeRegistry } = require('../multi-node-registry.cjs');
const { checkOfflineForAuthorizedNodes } = require('../multi-node-worker.cjs');
const { prepareNodeUpdate } = require('../multi-node-write-guard.cjs');
const { createAtomicWriter, trustedReader, UID } = require('./qualification-firebase.cjs');
const { QualificationStore, SID, DEVICE, WINDOW_MS, LIMITS } = require('./qualification-store.cjs');
const { createSession, configuration, makeRouter, listenStaging, runOrigin, runChild, verifyLoopbackStaging } = require('./pilot-runtime-60.cjs');

const T0 = Date.parse('2026-11-27T15:19:00Z');
const RUN = 'stage7-offline';
const STAGING = '/v1/device/staging-probe';
const KEY = Buffer.alloc(32, 22);
const SIBLING_KEY = Buffer.alloc(32, 11);
const token = 'synthetic-device-token';
const temporary = [];
const stamp = instant => new Date(instant).toISOString();

function seed({ pending = true, recentEnergy = false } = {}) {
  return {
    streetlight: {
      1: { streetlight_id: 1, pole_number: 'P-001', status: 'Active', last_seen: stamp(T0) },
      2: { streetlight_id: 2, pole_number: 'P-002', status: pending ? 'Offline' : 'Active', last_seen: stamp(T0 - 700_000) },
      3: { streetlight_id: 3 }, 4: { streetlight_id: 4 }, 5: { streetlight_id: 5 },
    },
    device_authz: { [UID]: { status: 'Active', node_id: 'node002', streetlight_key: SID } },
    system_config: { heartbeat_timeout_minutes: 10, energy_rate_per_kwh: 13.6 },
    user: { admin: { status: 'Active' }, electrician: { status: 'Active' }, finance: { status: 'Active' },
      disabled: { status: 'Deactivated' } },
    counter: { fault: 582, notification: 429 },
    fault_report: {
      f501: { fault_id: 'f501', streetlight_id: 1, fault_type: 'Bulb Fault', status: 'Resolved' },
      ...(pending ? Object.fromEntries(['Bulb Fault', 'Node Offline'].map((type, n) => {
        const id = `f${569 + n}`;
        return [id, { fault_id: id, streetlight_id: 2, fault_type: type, status: 'Pending', detected_at: stamp(T0 - 800_000 + n) }];
      })) : {}),
    },
    backend_state: {
      fault: { nodes: { 1: { phase: 'applied', sequence: 4 }, 2: { phase: 'applied', sequence: 6 } } },
      energy: { 1: { last_reading_id: 'keep-node1' }, 2: { last_timestamp: stamp(T0 - (recentEnergy ? 45_000 : 800_000)),
        last_reading_id: 'r_0_a', last_power_w: 17.48 } },
    },
    energy_monthly: {
      '2026-10': { total_kwh: 0.011075 },
      '2026-11': { month: '2026-11', total_kwh: 0.006287, cost: 0.085503,
        nodes: { 1: { streetlight_id: 1, total_kwh: 0.006287, cost: 0.085503 } }, today: { '2026-11-27': 0.006287 } },
    },
    sensor_reading: { 1: { r_1_a: { preserve: true } } },
  };
}

function fakeDatabase(directory) {
  const file = path.join(directory, 'mock-database.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = value => fs.writeFileSync(file, JSON.stringify(value));
  const valueAt = (root, name) => name.split('/').filter(Boolean).reduce((value, part) => value?.[part], root) ?? null;
  function change(root, name, value) {
    const parts = name.split('/');
    if (!name) return value;
    let cursor = root;
    for (const segment of parts.slice(0, -1)) cursor = cursor[segment] ??= {};
    cursor[parts.at(-1)] = value;
    return root;
  }
  function writesAllowed(identity, changes, root) {
    const mapping = root.device_authz[identity];
    return mapping?.status === 'Active' && Object.entries(changes).every(([name, value]) => {
      const [, sid, id] = name.match(/^(?:sensor_reading|streetlight)\/([1-5])\/([^/]+)$/) || [];
      if (sid !== mapping.streetlight_key || !root.streetlight[sid]) return false;
      if (name.startsWith('streetlight/')) return id === 'last_seen' && typeof value === 'string';
      return valueAt(root, name) === null && value?.reading_id === id && String(value?.streetlight_id) === sid;
    });
  }
  const stats = { writer: 0, worker: 0 };
  const patches = [];
  let failure;
  const db = {
    ref(name = '') {
      const snapshot = () => ({ val: () => valueAt(read(), name) });
      const ref = {
        once: async () => snapshot(), orderByChild: () => ref, startAt: () => ref, endAt: () => ref, limitToLast: () => ref,
        async set(value) { if (failure?.(name)) throw new Error('mock_write_failed'); stats.worker++; write(change(read(), name, value)); },
        async transaction(updater) {
          if (failure?.(name)) throw new Error('mock_write_failed');
          const root = read();
          const result = updater(structuredClone(valueAt(root, name)));
          if (result !== undefined) { stats.worker++; write(change(root, name, result)); }
          return { committed: result !== undefined, snapshot: snapshot() };
        },
      };
      return ref;
    },
  };
  return { db, read, write, stats, patches, writesAllowed, setFailure: fn => { failure = fn; },
    update(identity, changes) {
      assert.equal(identity, token);
      const root = read();
      assert.ok(writesAllowed(UID, changes, root), 'Fixture denies write');
      for (const [name, val] of Object.entries(changes)) change(root, name, val);
      write(root);
      patches.push(changes);
      stats.writer++;
    },
  };
}

function request({ n = 1, at = T0, sid = 2, device = DEVICE, key = KEY, mode = 'normal', nonce, id, route = protocol.PATH } = {}) {
  const row = { streetlight_id: sid, reading_id: `r_${n}_abcd`, timestamp: stamp(at), voltage: 11.65,
    current: mode === 'normal' ? 1.5 : 0, power_consumption: mode === 'normal' ? 17.48 : 0,
    ambient_light: 1, light_status: mode === 'normal' ? 'ON' : 'OFF' };
  const meta = { method: 'POST', path: route, audience: protocol.AUDIENCE, deviceId: device,
    keyId: device === DEVICE ? 'k_node002_v1' : 'k_node001_v1', version: '1', timestamp: row.timestamp,
    nonce: nonce || randomBytes(16).toString('hex'), requestId: id || randomBytes(16).toString('hex') };
  const body = Buffer.from(route === STAGING ? JSON.stringify({ probe: 'phase22n_connectivity',
    streetlight_id: sid, timestamp: row.timestamp }) : protocol.canonicalPayload(row));
  meta.signature = protocol.mac(key, meta, protocol.sha(body));
  return { meta, body, row };
}

function send(port, { meta, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method: 'POST', path: meta.path,
      headers: { 'x-forwarded-proto': 'https', 'content-type': 'application/json', 'content-length': body.length,
        'x-lg-device-id': meta.deviceId, 'x-lg-key-id': meta.keyId, 'x-lg-key-version': meta.version,
        'x-lg-timestamp': meta.timestamp, 'x-lg-nonce': meta.nonce, 'x-lg-request-id': meta.requestId,
        'x-lg-signature': meta.signature } }, res => {
      const chunks = [];
      res.on('data', x => chunks.push(x));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function harness(directory, { checkpoint, initial, resume, update, getIdentity, firstTime = T0, healthyOnly } = {}) {
  const fixture = fakeDatabase(directory);
  if (!resume) fixture.write(initial || seed());
  const store = new QualificationStore(path.join(directory, 'receipts.sqlite'));
  const registry = createNodeRegistry([{ sid: SID, hmacKey: KEY }]);
  store.provisionNodes(registry);
  const run = resume ? store.run(RUN) : store.begin(RUN, T0);
  let wall = firstTime;
  let mono = firstTime - T0;
  let control;
  const writer = createAtomicWriter({ getIdentity: getIdentity || (async () => ({ uid: UID, token })),
    update: update ? (...args) => update(fixture, ...args) : fixture.update });
  const reader = trustedReader(fixture.db);
  const events = [];
  const session = createSession({ store, registry, run, writer, reader, db: fixture.db, checkpoint,
    clock: () => wall, monotonic: () => mono, readControl: () => control, report: event => events.push(event), healthyOnly });
  return { fixture, store, registry, session, reader, events, close() { registry.zeroSecrets(); store.close(); },
    tick(ms) { wall += ms; mono += ms; }, wall(value) { wall = value; }, control(value) { control = value; },
    post({ meta, body }) { return session.handle(meta, body); },
    async reconcile() { return store.reconcileDevice(registry.bySid(SID), reader.pair); },
  };
}

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-stage7-runtime-'));
  temporary.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of temporary) {
    const absolute = path.resolve(dir);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.match(path.basename(absolute), /^lg-stage7-runtime-[a-z0-9]+$/i);
    fs.rmSync(absolute, { recursive: true, force: true });
  }
});

function sibling(root) {
  return { streetlight: root.streetlight[1], row: root.sensor_reading[1], fault: root.fault_report.f501,
    faultState: root.backend_state.fault.nodes[1], cursor: root.backend_state.energy[1],
    monthly: root.energy_monthly['2026-11'].nodes[1], history: root.energy_monthly['2026-10'] };
}

if (process.argv[2] === 'origin-fixture-child') {
  const config = JSON.parse(process.argv[3]);
  const fixture = fakeDatabase(config.directory);
  runChild(config, {
    openTrusted: () => ({ reader: trustedReader(fixture.db), db: fixture.db, async close() {} }),
    openWriter: async () => ({ ...createAtomicWriter({ getIdentity: async () => ({ uid: UID, token }), update: fixture.update }), async close() {} }),
  }).catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { if (process.connected) process.disconnect(); });
} else if (process.argv[2] === 'crash-fixture') {
  const [, , , directory, stage] = process.argv;
  const h = harness(directory, { initial: seed({ recentEnergy: true }), checkpoint: async (name, target) => {
    if (stage === `${name}:${target}`) process.exit(86);
  } });
  (async () => { await h.post(request()); await h.session.pump(); h.close(); })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  test('production CLI refuses without Stage 8 authorization before opening credentials or the origin', () => {
    const env = { ...process.env, LOCALAPPDATA: '' };
    delete env.LUMINAGRID_PHASE60_STAGE8_APPROVED;
    const child = spawnSync(process.execPath, [require.resolve('./pilot-runtime-60.cjs'), 'origin', 'production', RUN, 'fake-approval'],
      { encoding: 'utf8', env, windowsHide: true });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /phase60_failed/);
    assert.throws(() => configuration('production', '../bad', 'fake-approval'), /Invalid Phase 60/);
  });

  test('isolated SID 2 atomic authorization rejects SIDs 1, 3, 4, and 5, wrong UID, role writes, and replay', async t => {
    const h = harness(temp());
    t.after(() => h.close());
    for (const sid of [1, 3, 4, 5]) {
      const r = request({ sid });
      assert.equal((await h.post(r)).body.code, 'cross_node_denied');
      assert.equal(h.fixture.writesAllowed(UID, { [`sensor_reading/${sid}/${r.row.reading_id}`]: r.row,
        [`streetlight/${sid}/last_seen`]: r.row.timestamp }, h.fixture.read()), false);
    }
    assert.equal((await h.post(request({ device: DEFAULT_NODE_CATALOG[1].deviceId, key: SIBLING_KEY }))).status, 403);
    assert.equal((await h.post(request({ key: SIBLING_KEY }))).status, 401);
    const r = request();
    assert.equal(h.fixture.writesAllowed(UID, prepareNodeUpdate(SID, r.row, null), h.fixture.read()), true);
    const writer = createAtomicWriter({ getIdentity: async () => ({ uid: DEFAULT_NODE_CATALOG[1].expectedUid, token }), update: h.fixture.update });
    await assert.rejects(writer.dispatch(SID, prepareNodeUpdate(SID, r.row, null), () => assert.fail('dispatch should never start')), /UID mismatch/);
    await assert.rejects(writer.dispatch(SID, { ...prepareNodeUpdate(SID, r.row, null), 'fault_report/f001': {} }, () => assert.fail()), /atomic writer scope/);
    assert.equal((await h.post(r)).status, 200);
    assert.deepEqual(Object.keys(h.fixture.patches[0]).sort(), ['sensor_reading/2/r_1_abcd', 'streetlight/2/last_seen']);
    assert.equal((await h.post(r)).body.replay, true);
    assert.equal((await h.post(request({ id: r.meta.requestId, n: 99 }))).body.code, 'idempotency_conflict');
    await h.session.pump();
    h.tick(45_000);
    assert.equal((await h.post(request({ nonce: r.meta.nonce, at: T0 + 45_000, n: 2 }))).body.code, 'replay_denied');
    assert.equal((await h.post(request({ at: T0 + 45_000 }))).body.code, 'reading_conflict');
    assert.equal(h.fixture.stats.writer, 1);
  });

  test('healthy-night two-receipt qualification resolves both faults, computes one shared interval and preserves Node 1', async t => {
    const h = harness(temp());
    t.after(() => h.close());
    const baseline = sibling(h.fixture.read());
    for (const index of [1, 2]) {
      const at = T0 + (index - 1) * 45_000;
      assert.equal((await h.post(request({ n: index, at }))).status, 200);
      await h.session.pump();
      if (index === 1) h.tick(45_000);
    }
    assert.equal((await h.post(request({ n: 3, at: T0 + 46_000 }))).status, 403);
    const status = await h.session.finalize();
    assert.equal(status.reason, 'slot_limit');
    assert.deepEqual([status.admitted, status.qualified, status.unresolved, status.telemetryOperations, status.workerOperations], [2, 2, 0, 2, 7]);
    assert.deepEqual(status.results[0].fault_proof.resolved, ['f569', 'f570']);
    assert.equal(status.results[0].fault_proof.notifications, 3);
    assert.equal(status.results[0].energy_proof.intervalKey, null);
    assert.ok(Math.abs(status.results[1].energy_proof.intervalKwh - 17.48 * 45_000 / 3_600_000 / 1000) < 1e-12);
    assert.deepEqual(status.results[1].energy_proof.months['2026-11'], { sid2Kwh: 0.000219, totalKwh: 0.006506 });
    const root = h.fixture.read();
    assert.equal(root.streetlight[2].status, 'Active');
    assert.equal(root.counter.fault, 582);
    assert.deepEqual(sibling(root), baseline);
  });

  test('isolated offline detection and fault creation prevent duplicate open faults', async t => {
    const h = harness(temp(), { initial: seed({ pending: false }) });
    t.after(() => h.close());
    const baseline = sibling(h.fixture.read());
    const [offline] = await checkOfflineForAuthorizedNodes({ db: h.fixture.db, sids: [SID], nowMs: T0 });
    assert.equal(offline.action, 'OFFLINE');
    assert.equal((await h.post(request({ mode: 'fault' }))).status, 200);
    await h.session.pump();
    assert.equal(h.session.snapshot().qualified, 1, JSON.stringify(h.events));
    h.tick(45_000);
    assert.equal((await h.post(request({ n: 2, at: T0 + 45_000, mode: 'fault' }))).status, 200);
    await h.session.pump();
    const result = await h.session.finalize();
    assert.equal(result.qualified, 2);
    assert.equal(result.unresolved, 0);
    const root = h.fixture.read();
    const sid2 = Object.values(root.fault_report).filter(f => f.streetlight_id === 2);
    assert.equal(sid2.filter(f => f.fault_type === 'Bulb Fault' && f.status === 'Pending').length, 1);
    assert.equal(sid2.filter(f => f.fault_type === 'Node Offline' && f.status === 'Resolved').length, 1);
    assert.deepEqual(sibling(root), baseline);
  });

  for (const [stage, outcome] of [
    ['telemetry-intent:2', 'ABSENT'], ['telemetry-ack:2', 'CONFIRMED'],
    ['worker-after-transaction:/', 'CONFIRMED'], ['worker-after-transaction:energy_monthly/2026-11', 'CONFIRMED'],
    ['worker-after-set:backend_state/energy/2', 'CONFIRMED'],
  ]) {
    test(`actual crash at ${stage} reconciles and never reapplies a completed write`, async t => {
      const directory = temp();
      const child = spawnSync(process.execPath, [__filename, 'crash-fixture', directory, stage], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
      assert.equal(child.status, 86, child.stderr);
      const h = harness(directory, { resume: true });
      t.after(() => h.close());
      await h.reconcile();
      await h.reconcile();
      const before = h.store.summary(RUN);
      assert.equal(before.results[0].outcome, outcome);
      assert.equal(before.qualified, 0);
      assert.equal(before.unresolved, Number(outcome === 'CONFIRMED'));
      if (outcome === 'CONFIRMED') {
        h.store.db.prepare("UPDATE phase60_receipts SET worker='SKIPPED' WHERE worker='WAITING'").run();
        assert.equal(h.store.summary(RUN).qualified, 0);
        await h.session.pump();
        const after = await h.session.finalize();
        assert.equal(after.qualified, 1, JSON.stringify(after));
        assert.equal(after.unresolved, 0);
        assert.equal(after.telemetryOperations, 1);
        assert.equal(h.fixture.stats.writer, 0);
        assert.equal(h.fixture.read().energy_monthly['2026-11'].nodes[2].total_kwh, 0.000219);
        if (stage.startsWith('worker-after-set:')) assert.equal(h.fixture.stats.worker, 0);
      }
    });
  }

  test('a dispatched timeout with an absent or contradictory pair remains HOLD through repeated read-only reconciliation', async t => {
    const h = harness(temp(), { update: async () => { throw new Error('lost_connection'); } });
    t.after(() => h.close());
    assert.equal((await h.post(request())).status, 503);
    for (let attempt = 0; attempt < 3; attempt++) await h.reconcile();
    const q = await h.session.finalize();
    assert.deepEqual([q.qualified, q.unresolved, q.results[0].outcome, q.telemetryOperations], [0, 1, 'HOLD', 1]);
    assert.equal(h.fixture.stats.writer + h.fixture.stats.worker, 0);
    assert.equal(h.session.canAdmit(), false);
    const root = h.fixture.read();
    root.streetlight[2].last_seen = stamp(T0);
    h.fixture.write(root);
    await h.reconcile();
    assert.equal(h.store.summary(RUN).results[0].outcome, 'HOLD');
  });

  test('the persistent worker operation cap survives a process reopen and blocks further writes', async t => {
    const directory = temp();
    let h = harness(directory);
    assert.equal((await h.post(request())).status, 200);
    const entry = h.store.workerCandidate(RUN);
    h.store.markStarted(entry.seq);
    for (let i = 0; i < LIMITS.worker; i++) h.store.reserveOperation(entry, 'worker', '/');
    h.close();
    h = harness(directory, { resume: true });
    t.after(() => h.close());
    await h.session.pump();
    const result = await h.session.finalize();
    assert.equal(result.workerOperations, LIMITS.worker);
    assert.equal(h.fixture.stats.worker, 0);
    assert.equal(result.qualified, 0);
    assert.equal(result.unresolved, 1);
    assert.equal(h.session.canAdmit(), false);
  });

  test('failure after fault proof holds partial work, with read-only shutdown and an isolated worker restart', async t => {
    const directory = temp();
    let h = harness(directory);
    h.fixture.setFailure(name => name === 'backend_state/energy/2');
    assert.equal((await h.post(request())).status, 200);
    await h.session.pump();
    const result = await h.session.finalize();
    assert.equal(result.reason, 'worker_unconfirmed');
    assert.equal(result.unresolved, 1);
    assert.equal(result.qualified, 0);
    assert.ok(result.results[0].fault_proof);
    assert.equal(result.results[0].energy_proof, null);
    const faultNotices = h.fixture.read().notification;
    h.close();
    h = harness(directory, { resume: true });
    t.after(() => h.close());
    await h.session.pump();
    assert.equal(h.store.summary(RUN).qualified, 1);
    assert.deepEqual(h.fixture.read().notification, faultNotices);
    assert.equal(h.fixture.stats.worker, 1);
  });

  test('normal stop and monotonic expiry close admission, drain an admitted worker, and keep secure staging available', async t => {
    const directory = temp();
    const h = harness(directory);
    t.after(() => h.close());
    const ledger = new Ledger(path.join(directory, 'staging.sqlite'));
    ledger.provision(h.registry.bySid(SID));
    const router = makeRouter();
    const origin = await listenStaging({ port: 0, node: h.registry.bySid(SID), secrets: h.registry.secretLookup(), ledger, onward: router.handle });
    t.after(async () => { await origin.close(); ledger.close(); });
    const port = origin.address.port;
    const fresh = request({ at: Date.now() });
    assert.equal((await send(port, fresh)).body.code, 'staging_telemetry_disabled');
    assert.equal((await send(port, request({ at: Date.now(), route: STAGING }))).status, 200);
    router.activate(h.session.handle);
    assert.equal((await send(port, request())).status, 200);
    h.tick(WINDOW_MS);
    h.wall(T0 + 10_000);
    assert.equal(h.session.canAdmit(), false);
    assert.equal(h.session.snapshot().reason, 'deadline');
    router.restore();
    await h.session.pump();
    const result = await h.session.finalize();
    assert.equal(result.qualified, 1);
    assert.equal(result.unresolved, 0);
    assert.equal((await send(port, fresh)).status, 403);
    assert.equal((await send(port, request({ at: Date.now(), route: STAGING }))).status, 200);
  });

  test('emergency and shared integrity failures preclude subsequent writer and worker operations', async t => {
    const h = harness(temp(), { getIdentity: async () => ({ uid: 'wrong', token }) });
    t.after(() => h.close());
    assert.equal((await h.post(request())).status, 503);
    const before = await h.session.finalize();
    assert.equal(before.reason, 'shared_integrity');
    assert.equal(before.telemetryOperations + before.workerOperations, 0);
    assert.equal(before.qualified, 0);
    assert.equal((await h.post(request({ n: 2 }))).status, 403);
  });

  test('production policy allows healthy-night only and rejects a second sample with a gap over 60 seconds', async t => {
    const h = harness(temp(), { healthyOnly: true });
    t.after(() => h.close());
    assert.equal((await h.post(request({ mode: 'fault' }))).body.code, 'healthy_night_required');
    assert.equal(h.fixture.stats.writer, 0);
    assert.equal((await h.post(request())).status, 200);
    await h.session.pump();
    h.tick(61_000);
    assert.equal((await h.post(request({ n: 2, at: T0 + 61_000 }))).body.code, 'second_sample_gap');
    const result = await h.session.finalize();
    assert.deepEqual([result.qualified, result.unresolved, result.telemetryOperations], [1, 0, 1]);
  });

  for (const action of ['operator_drain', 'emergency', 'worker_crash']) {
    test(`actual controller and separate worker restore the secured loopback origin after ${action}`, { timeout: 15_000 }, async t => {
      const directory = temp();
      const runDirectory = path.join(directory, 'runs', RUN);
      const config = { mode: 'production', runId: RUN, approval: 'offline-fixture', directory, runDirectory,
        owner: path.join(directory, 'owner'), status: path.join(runDirectory, 'status.json'),
        drain: path.join(runDirectory, 'stop.request'), emergency: path.join(runDirectory, 'emergency.request'),
        node1Session: path.join(directory, 'existing-node1-session'), ledger: path.join(directory, 'production.sqlite'),
        stagingLedger: path.join(directory, 'staging.sqlite'), hmac: path.join(directory, 'synthetic-key') };
      fs.writeFileSync(config.hmac, KEY.toString('hex'));
      const fixture = fakeDatabase(directory);
      fixture.write(seed());
      const abort = new AbortController();
      let port;
      let worker;
      const origin = runOrigin(config, {
        port: 0, signal: abort.signal, ready: address => { port = address.port; },
        spawnChild(command) {
          const child = fork(__filename, ['origin-fixture-child', JSON.stringify({ ...config, recovery: command === 'reconcile' })],
            { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
          if (command === 'worker') worker = child;
          return child;
        },
      });
      t.after(async () => { abort.abort(); await origin; });
      const status = () => fs.existsSync(config.status) ? JSON.parse(fs.readFileSync(config.status, 'utf8')) : {};
      async function waitFor(check) {
        for (let i = 0; i < 150; i++) {
          if (check()) return;
          await delay(35);
        }
        assert.fail(JSON.stringify(status()));
      }
      await waitFor(() => port && status().mode === 'production');
      await assert.rejects(verifyLoopbackStaging(port), /cutoff was not verified/);
      assert.equal((await send(port, request({ at: Date.now(), route: STAGING }))).status, 200);
      assert.equal((await send(port, request({ at: Date.now() }))).status, 200);
      if (action === 'operator_drain') fs.writeFileSync(config.drain, 'stop\n');
      if (action === 'emergency') fs.writeFileSync(config.emergency, 'stop\n');
      if (action === 'worker_crash') worker.kill();
      await waitFor(() => status().mode === 'staging');
      assert.deepEqual(await verifyLoopbackStaging(port), { httpStatus: 403, code: 'staging_telemetry_disabled' });
      assert.equal((await send(port, request({ n: 2, at: Date.now() }))).body.code, 'staging_telemetry_disabled');
      assert.equal((await send(port, request({ at: Date.now(), route: STAGING }))).status, 200);
      if (action === 'operator_drain') {
        assert.deepEqual([status().qualification.qualified, status().qualification.unresolved], [1, 0]);
      }
      if (action !== 'worker_crash') {
        await waitFor(() => worker.exitCode !== null);
        assert.equal(worker.exitCode, 0);
      }
      if (action === 'worker_crash') {
        await waitFor(() => status().reconciliation);
        assert.equal(status().reconciliation.admitted, 1);
        assert.equal(status().reconciliation.telemetryOperations, 1);
      }
      assert.equal(Object.keys(fixture.read().sensor_reading[2]).length, 1);
    });
  }
}
