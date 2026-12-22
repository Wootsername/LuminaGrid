'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { createRequire } = require('node:module');
const { createHash, randomBytes } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { before, after, test } = require('node:test');
const { PilotStore } = require('../../phase58b/pilot-store.cjs');
const { QualificationStore } = require('../stage7-runtime/qualification-store.cjs');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { DEFAULT_NODE_CATALOG, createNodeRegistry } = require('../multi-node-registry.cjs');
const { startStage10, watchStage10Origin, startSecureStaging, archiveExitedLock } = require('./pilot-runtime-stage10.cjs');
const { watchOriginProcess } = require('./windows-stage10.cjs');
const { LIMITS, HISTORY_SOURCES } = require('./stage10-store.cjs');
const { PROJECT, LOOPBACK, ORIGIN_PORT } = require('./emulator-firebase.cjs');
const { stableJson } = require('../multi-node-write-guard.cjs');

const sdk = createRequire(path.resolve(__dirname, '../../../../backend/ingestion-phase7/package.json'));
const rules = require('../../phase58/readiness-readonly.json').projection;
const ids = ['1', '2'];
const entries = ids.map(sid => ({ sid, expectedUid: `synthetic-stage10-${sid}`, hmacKey: Buffer.alloc(32, 40 + Number(sid)) }));
const boundary = Date.parse('2026-11-30T16:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const runtime = require.resolve('./pilot-runtime-stage10.cjs');
let temp;
let env;
let child;
let emulatorPort;

function packet(sid, time, opts = {}) {
  const node = DEFAULT_NODE_CATALOG[sid];
  const rowSid = Number(opts.rowSid ?? sid);
  const current = opts.current ?? Number(sid);
  const row = { streetlight_id: rowSid, timestamp: iso(opts.sampleTime ?? time),
    reading_id: opts.readingId || `r_${time}_${randomBytes(4).toString('hex')}`, voltage: 12, current,
    power_consumption: 12 * current, ambient_light: 1, light_status: current >= 0.5 ? 'ON' : 'OFF' };
  const route = opts.route || protocol.PATH;
  const payload = route === protocol.PATH ? protocol.canonicalPayload(row) : JSON.stringify({
    probe: 'phase22n_connectivity', streetlight_id: rowSid, timestamp: iso(time),
  });
  const raw = Buffer.from(opts.raw || payload);
  const meta = { method: 'POST', path: route, audience: protocol.AUDIENCE, deviceId: node?.deviceId || 'lg22-node005',
    keyId: node?.keyId || 'k_node005_v1', version: '1', timestamp: iso(time),
    requestId: opts.requestId || randomBytes(16).toString('hex'), nonce: opts.nonce || randomBytes(16).toString('hex') };
  meta.signature = protocol.mac(opts.key || Buffer.alloc(32, 40 + Number(sid)), meta, protocol.sha(raw));
  return { meta, raw, row };
}

function post({ meta, raw }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: LOOPBACK, port: ORIGIN_PORT, path: meta.path, method: 'POST', agent: false,
      signal: AbortSignal.timeout(9_000), headers: { 'content-type': 'application/json', 'content-length': raw.length, 'x-forwarded-proto': 'https',
        'x-lg-device-id': meta.deviceId, 'x-lg-key-id': meta.keyId, 'x-lg-key-version': meta.version,
        'x-lg-timestamp': meta.timestamp, 'x-lg-request-id': meta.requestId, 'x-lg-nonce': meta.nonce, 'x-lg-signature': meta.signature },
    }, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(raw);
  });
}

function seeded(epoch) {
  const streetlight = Object.fromEntries(['1', '2', '3', '4', '5'].map(sid => [sid, {
    streetlight_id: Number(sid), pole_number: `P-00${sid}`, latitude: 10.31, longitude: 123.89, barangay: 'Fixture',
    status: 'Offline', installation_date: '2026-10-01', last_seen: iso(epoch - 60_000),
  }]));
  const f = (n, sid, status = 'Pending') => ({ fault_id: `f${n}`, streetlight_id: Number(sid), fault_type: 'Bulb Fault', status,
    detected_at: iso(epoch - 500_000) });
  return {
    streetlight,
    device_authz: Object.fromEntries(entries.map(n => [n.expectedUid, { node_id: DEFAULT_NODE_CATALOG[n.sid].logicalNode,
      streetlight_key: n.sid, status: 'Active' }])),
    sensor_reading: Object.fromEntries(['1', '2', '3', '4', '5'].map(sid => [sid, { r_100_aaaa: {
      ...packet(sid, epoch - 60_000, { readingId: 'r_100_aaaa' }).row,
    } }])),
    fault_report: { f501: f(501, '1'), f502: f(502, '2'), f503: f(503, '3', 'Resolved') },
    notification: { n500: { notification_id: 'n500', user_id: 'u501', fault_id: 'f503', notification_type: 'Resolution',
      status: 'Read', sent_at: iso(epoch - 3_000) } },
    user: { u501: { user_id: 'u501', status: 'Active' }, u502: { user_id: 'u502', status: 'Active' },
      u503: { user_id: 'u503', status: 'Deactivated' } },
    counter: { fault: 503, notification: 500, untouched: 2 },
    system_config: { heartbeat_timeout_minutes: 10, energy_rate_per_kwh: 13.6 },
    energy_monthly: { '2026-10': { total_kwh: 1.23, nodes: { 3: { streetlight_id: 3, total_kwh: 1.23 } } } },
    backend_state: { energy: { 3: { last_timestamp: iso(epoch - 60_000), last_power_w: 36 } } },
  };
}

async function root() {
  let data;
  await env.withSecurityRulesDisabled(async context => { data = (await context.database().ref().get()).val(); });
  return data;
}

async function setup(t, { epoch = boundary - 10_000, state = seeded(epoch), runId = 'stage10-demo' } = {}) {
  const directory = fs.mkdtempSync(path.join(temp, 'run-'));
  await env.withSecurityRulesDisabled(async context => context.database().ref().set(state));
  const previous = ids.map(sid => packet(sid, epoch - 10_000));
  const history = HISTORY_SOURCES.map((name, index) => {
    const file = path.join(directory, `${name}.synthetic.sqlite`);
    const node = DEFAULT_NODE_CATALOG[ids[index]];
    const ledger = index === 0 ? new PilotStore(file) : new QualificationStore(file);
    try {
      ledger.provision(node);
      const prior = previous[index];
      const args = [prior.meta, protocol.parseBody(prior.raw), { sid: node.sid }, epoch, 'stage10-fixture-prior', () => ({})];
      const receipt = index === 0 ? ledger.admit(...args) : ledger.admit(node, ...args);
      ledger.confirm(receipt.record);
      if (index === 0) {
        const started = ledger.workerClaim('stage10-fixture-prior', () => ({}));
        ledger.workerDone(started.seq);
      } else {
        const entry = ledger.workerCandidate('stage10-fixture-prior');
        ledger.markStarted(entry.seq);
        for (const step of ['fault', 'energy']) {
          ledger.step(entry.seq, step, 'plan', { fixture: step });
          ledger.step(entry.seq, step, 'proof', { fixture: step });
        }
      }
    } finally { ledger.close(); }
    return { name, file, hash: hash(file) };
  });
  let now = epoch;
  let elapsed = 0;
  const events = [];
  const options = { mode: 'emulator', runId, directory, history, emulatorPort, entries, clock: () => now,
    monotonic: () => elapsed, log: record => events.push(record) };
  let session;
  const start = async overrides => { session = await startStage10({ ...options, ...overrides }); return session; };
  const close = async () => { if (session) { const value = session; session = null; await value.shutdown(); } };
  t.after(async () => {
    await close();
    for (const record of events.filter(record => record.kind === 'worker_failed')) t.diagnostic(JSON.stringify(record));
    for (const file of history) assert.equal(hash(file.file), file.hash, 'Legacy snapshot changed');
  });
  return { directory, state, options, events, previous, start, close, tick(ms) { now += ms; elapsed += ms; },
    tickElapsed(ms) { elapsed += ms; }, time: () => now };
}

async function eventually(check, timeout = 6_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = check(); if (value) return value; await delay(25); }
  throw new Error('Emulator condition did not converge');
}

async function crashed(configuration, watchOptions) {
  const child = spawn(process.execPath, [__filename, '--crash-fixture', Buffer.from(JSON.stringify(configuration)).toString('base64')],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  const watching = watchOptions && watchStage10Origin(watchOptions, child);
  if (watching) watching.catch(() => {});
  const exited = once(child, 'exit');
  const reached = once(child, 'message', { signal: AbortSignal.timeout(12_000) }).then(([value]) => value);
  try { assert.equal(await Promise.race([reached, exited]), configuration.crashAt); }
  finally { child.kill('SIGKILL'); await exited; }
  if (watching) return watching;
  const file = path.join(configuration.directory, 'origin.lock');
  const lock = JSON.parse(fs.readFileSync(file));
  assert.throws(() => process.kill(lock.pid, 0), { code: 'ESRCH' });
  fs.renameSync(file, path.join(configuration.directory, 'origin-crashed.lock'));
}

if (process.argv[2] === '--crash-fixture') {
  const configuration = JSON.parse(Buffer.from(process.argv[3], 'base64'));
  const { crashAt, crashPath, sid, time, ...options } = configuration;
  const checkpoint = async (name, info) => {
    if (name === crashAt && (!crashPath || info.path === crashPath)) {
      process.send(name);
      await new Promise(() => {}); // The parent stops the child at this checkpoint.
    }
  };
  (async () => {
    await startStage10({ ...options, entries, clock: () => time, checkpoint });
    try { await post(packet(sid, time)); } catch { /* Parent observes the process exit. */ }
  })().catch(error => { console.error(error); process.exit(1); });
} else if (process.argv[2] === '--windows-origin-fixture') {
  const configuration = JSON.parse(Buffer.from(process.argv[3], 'base64'));
  const { blockedWorker, ...options } = configuration;
  const send = message => { if (process.connected) process.send(message); };
  let unblock;
  const held = new Promise(resolve => { unblock = resolve; });
  (async () => {
    const run = await startStage10({ ...options, entries, controllerAlive: () => process.connected,
      checkpoint: async phase => {
        if (phase === 'before-worker' && blockedWorker) { send({ kind: 'worker-held' }); await held; }
      } });
    const heartbeat = setInterval(() => send({ kind: 'heartbeat', status: run.summary() }), 100);
    process.on('message', async message => {
      if (message === 'pause-watchdog') { clearInterval(heartbeat); return; }
      if (message === 'release-worker') { unblock(); return; }
      if (message === 'close') {
        clearInterval(heartbeat);
        unblock();
        await run.shutdown();
        send({ kind: 'released' });
        process.disconnect();
      }
    });
    send({ kind: 'ready', status: run.summary() });
  })().catch(error => { console.error(error); process.exitCode = 1; process.disconnect(); });
} else {
  before(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-stage10-'));
    const java = process.env.LUMINAGRID_TEST_JAVA || 'C:/Program Files/Android/openjdk/jdk-21.0.8/bin/java.exe';
    const jar = process.env.LUMINAGRID_TEST_RTDB_JAR || path.join(os.homedir(), '.cache/firebase/emulators/firebase-database-emulator-v4.11.2.jar');
    assert.ok(fs.existsSync(java) && fs.existsSync(jar), 'Local Java and a cached Firebase database emulator are required');
    const probe = net.createServer().listen(0, LOOPBACK);
    await once(probe, 'listening');
    emulatorPort = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    child = spawn(java, ['-jar', jar, '--host', LOOPBACK, '--port', String(emulatorPort), '--single_project_mode', 'Error'],
      { cwd: temp, env: { SystemRoot: process.env.SystemRoot, TEMP: temp, TMP: temp }, stdio: 'ignore', windowsHide: true });
    await (async () => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (child.exitCode !== null) break;
        try {
          if ((await fetch(`http://${LOOPBACK}:${emulatorPort}/.json?ns=${PROJECT}`,
            { signal: AbortSignal.timeout(200), redirect: 'error' })).ok) return;
        } catch { /* Wait for the loopback listener. */ }
        await delay(75);
      }
      throw new Error('Local database emulator failed to start');
    })();
    env = await sdk('@firebase/rules-unit-testing').initializeTestEnvironment({ projectId: PROJECT,
      database: { host: LOOPBACK, port: emulatorPort, rules: JSON.stringify(rules) } });
  }, { timeout: 15_000 });

  after(async () => {
    try { await env?.cleanup(); }
    finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit'); child.kill(); await exited;
      }
      if (temp) {
        assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(os.tmpdir()));
        assert.match(path.basename(temp), /^lg-stage10-[a-zA-Z0-9]+$/);
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }
  });

  async function watchFixture(t, f, blockedWorker, timing) {
    const child = spawn(process.execPath, [__filename, '--windows-origin-fixture',
      Buffer.from(JSON.stringify({ ...f.options, blockedWorker })).toString('base64')],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
    const state = { summary: null, workerHeld: false };
    child.on('message', message => { if (message.kind === 'worker-held') state.workerHeld = true; });
    const closed = watchOriginProcess(child, async (pid, normal) => {
      if (normal) return null;
      const lock = path.join(f.directory, 'origin.lock');
      if (fs.existsSync(lock)) archiveExitedLock(f.directory, f.options.runId, pid);
      return startSecureStaging(createNodeRegistry(entries), f.directory, f.options.runId);
    }, status => { state.summary = status; }, timing);
    closed.catch(() => {});
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      const staging = await closed;
      await staging?.close();
    });
    await eventually(() => state.summary?.mode === 'admitting');
    return { process: child, state, closed };
  }

  test('Windows watchdog restores secure staging after missing heartbeats', async t => {
    const f = await setup(t, { epoch: Date.now() });
    const active = await watchFixture(t, f, false, { silenceMs: 500 });
    active.process.send('pause-watchdog');
    await active.closed;
    assert.equal((await post(packet('1', Date.now()))).body.code, 'staging_telemetry_disabled');
    assert.equal((await post(packet('2', Date.now()))).body.code, 'staging_telemetry_disabled');
    assert.equal((await post(packet('1', Date.now(), { route: '/v1/device/staging-probe' }))).status, 200);
    assert.equal(stableJson(await root()), stableJson(f.state));
  });

  test('Windows stop, emergency, and clean process release keep staging admissions closed', async t => {
    const f = await setup(t, { epoch: Date.now() });
    const active = await watchFixture(t, f, false);
    fs.writeFileSync(path.join(f.directory, `${f.options.runId}.stop`), 'fixture');
    await eventually(() => active.state.summary?.settled);
    assert.equal(active.state.summary.reason, 'operator_stop');
    assert.equal((await post(packet('1', Date.now()))).status, 403);
    active.process.send('close');
    assert.equal(await active.closed, null);
    const second = await setup(t, { epoch: Date.now(), runId: 'stage10-fixture-emergency' });
    const emergency = await watchFixture(t, second, false);
    fs.writeFileSync(path.join(second.directory, `${second.options.runId}.emergency`), 'fixture');
    await eventually(() => emergency.state.summary?.settled);
    assert.equal(emergency.state.summary.emergency, true);
    assert.equal((await post(packet('2', Date.now()))).status, 403);
    emergency.process.send('close');
    assert.equal(await emergency.closed, null);
    assert.equal(stableJson(await root()), stableJson(second.state));
  });

  test('a Windows origin fail-closes when its controller IPC disconnects', async t => {
    const f = await setup(t, { epoch: Date.now() });
    const active = await watchFixture(t, f, false, { silenceMs: 2_000 });
    active.process.disconnect();
    await delay(200);
    assert.equal((await post(packet('1', Date.now()))).body.code, 'staging_telemetry_disabled');
    await active.closed;
    assert.equal((await post(packet('2', Date.now()))).status, 403);
    assert.equal(stableJson(await root()), stableJson(f.state));
  });

  test('independent Windows origin enforces the real 180-second admission and 30-second drain limits',
    { timeout: 226_000, skip: process.env.STAGE10_TEST_REAL_DEADLINES !== '1' }, async t => {
      const f = await setup(t, { epoch: Date.now() });
      const active = await watchFixture(t, f, true);
      const started = performance.now();
      assert.equal((await post(packet('1', Date.now()))).status, 200);
      await eventually(() => active.state.workerHeld);
      await eventually(() => active.state.summary?.reason === 'admission_deadline', 184_000);
      const elapsed = performance.now() - started;
      assert.ok(elapsed >= 178_500 && elapsed <= 181_500, `Deadline observed at ${elapsed}ms`);
      assert.equal((await post(packet('2', Date.now()))).status, 403);
      await eventually(() => active.state.summary?.emergency && active.state.summary.settled, 34_000);
      const drain = performance.now() - started - elapsed;
      assert.ok(drain >= 28_500 && drain <= 31_500, `Drain deadline observed after ${drain}ms`);
      assert.equal(active.state.summary.unresolved, 1);
      assert.equal((await root()).fault_report.f501.status, 'Pending');
      active.process.send('release-worker');
      active.process.send('close');
      assert.equal(await active.closed, null);
      t.diagnostic(JSON.stringify({ admissionMs: Math.round(elapsed), drainMs: Math.round(drain),
        stagedHttp: 403, lateWorkerWrites: 0 }));
    });

  test('production entry point and non-emulator inputs are rejected', async t => {
    const f = await setup(t);
    assert.equal(spawnSync(process.execPath, [runtime, 'production'], { encoding: 'utf8' }).status, 1);
    await assert.rejects(f.start({ mode: 'production' }), /only explicit offline/);
    await assert.rejects(f.start({ entries: [{ ...entries[0], expectedUid: 'non-synthetic-uid' }, entries[1]] }), /synthetic allowlist/);
    await assert.rejects(f.start({ emulatorPort: 'https://example.invalid' }), /loopback emulator port/);
    assert.equal(stableJson(await root()), stableJson(f.state));
  });

  test('an existing startup cutoff leaves neither a listener nor an open qualification run', async t => {
    const f = await setup(t);
    fs.writeFileSync(path.join(f.directory, `${f.options.runId}.emergency`), 'fixture');
    await assert.rejects(f.start(), /Admission cancelled before startup/);
    assert.equal(fs.existsSync(path.join(f.directory, 'origin.lock')), false);
    await assert.rejects(post(packet('1', f.time())), { code: 'ECONNREFUSED' });
    assert.equal(stableJson(await root()), stableJson(f.state));
  });

  test('exclusive owner lock and occupied port reject startup without changing Firebase', async t => {
    const first = await setup(t);
    const run = await first.start();
    assert.equal(run.address.port, ORIGIN_PORT);
    await assert.rejects(startStage10(first.options), { code: 'EEXIST' });
    const otherDirectory = fs.mkdtempSync(path.join(temp, 'conflict-'));
    await assert.rejects(startStage10({ ...first.options, directory: otherDirectory }), { code: 'EADDRINUSE' });
    assert.equal(fs.existsSync(path.join(otherDirectory, 'origin.lock')), false);
    assert.equal(stableJson(await root()), stableJson(first.state));
  });

  test('signed cross-SID, wrong HMAC, stale, future, malformed, and SID 3/4/5 requests cause no write', async t => {
    const f = await setup(t);
    const run = await f.start();
    assert.equal((await post(packet('1', f.time(), { rowSid: 2 }))).body.code, 'cross_node_denied');
    assert.equal((await post(packet('2', f.time(), { rowSid: 1 }))).body.code, 'cross_node_denied');
    assert.equal((await post(packet('2', f.time(), { key: entries[0].hmacKey }))).status, 401);
    const malformed = packet('1', f.time(), { raw: '{' });
    assert.equal((await post(malformed)).status, 422);
    assert.equal((await post(packet('1', f.time(), { sampleTime: f.time() - 120_000 }))).status, 422);
    assert.equal((await post(packet('1', f.time() - 121_000, { sampleTime: f.time() }))).body.code, 'stale_timestamp');
    assert.equal((await post(packet('2', f.time() + 16_000))).body.code, 'stale_timestamp');
    for (const sid of ['3', '4', '5']) {
      assert.equal((await post(packet(sid, f.time()))).status, 403);
      assert.equal((await post(packet('1', f.time(), { rowSid: sid }))).status, 403);
    }
    assert.equal(run.summary().admitted, 0);
    assert.equal(stableJson(await root()), stableJson(f.state));
  });

  test('loopback RTDB rules reject opposite UIDs, SID 3/4/5, mixed patches, and privileged paths', async t => {
    const f = await setup(t);
    const make = sdk('@firebase/util').createMockUserToken;
    async function denied(token, changes) {
      const url = new URL(`http://${LOOPBACK}:${emulatorPort}/.json?ns=${PROJECT}`);
      url.searchParams.set('auth', token);
      const res = await fetch(url, { method: 'PATCH', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(changes) });
      const result = await res.text();
      assert.ok([401, 403].includes(res.status), `Expected rule denial, HTTP ${res.status}: ${result}`);
    }
    for (const node of entries) {
      const token = make({ sub: node.expectedUid, user_id: node.expectedUid }, PROJECT);
      const own = packet(node.sid, f.time()).row;
      for (const other of ['1', '2', '3', '4', '5'].filter(sid => sid !== node.sid)) {
        const sample = packet(other, f.time()).row;
        await denied(token, { [`sensor_reading/${other}/${sample.reading_id}`]: sample, [`streetlight/${other}/last_seen`]: sample.timestamp });
        await denied(token, { [`sensor_reading/${node.sid}/${own.reading_id}`]: own, [`streetlight/${other}/last_seen`]: sample.timestamp });
      }
      for (const root of ['fault_report/f900', 'counter/fault', 'notification/n900', 'energy_monthly/2026-11',
        `streetlight/${node.sid}/status`, `backend_state/energy/${node.sid}`]) await denied(token, { [root]: 'invalid' });
    }
    assert.equal(stableJson(await root()), stableJson(f.state));
  });

  test('independent Firebase UID mappings are required before the origin can admit', async t => {
    const state = seeded(boundary - 10_000);
    state.device_authz[entries[1].expectedUid].streetlight_key = '1';
    const f = await setup(t, { state });
    await assert.rejects(f.start(), /SID and UID binding failed/);
    assert.equal(fs.existsSync(path.join(f.directory, 'origin.lock')), false);
  });

  test('prior Phase 58B/59B and Stage 7/8 ledgers block historical requests, nonces and reading identifiers', async t => {
    const f = await setup(t);
    const run = await f.start();
    assert.deepEqual(run.imported.map(x => x.count), [1, 1]);
    assert.deepEqual(run.protectedReadings, { 1: 1, 2: 1 });
    for (const [i, previous] of f.previous.entries()) {
      const sid = ids[i];
      assert.equal((await post(previous)).body.code, 'previous_runtime_replay');
      for (const override of [{ requestId: previous.meta.requestId }, { nonce: previous.meta.nonce }, { readingId: previous.row.reading_id }]) {
        assert.equal((await post(packet(sid, f.time(), override))).body.code, 'previous_runtime_replay');
      }
      assert.equal((await post(packet(sid, f.time(), { readingId: 'r_100_aaaa' }))).body.code, 'previous_runtime_replay');
    }
    assert.equal(run.summary().admitted, 0);
    assert.equal(stableJson(await root()), stableJson(f.state));
  });

  test('missing or misbound historical snapshots fail closed', async t => {
    const f = await setup(t);
    await assert.rejects(f.start({ history: f.options.history.slice(0, 1) }), /Incomplete replay inventory/);
    const [one, two] = f.options.history;
    await assert.rejects(f.start({ history: [{ ...one, file: two.file, hash: two.hash }, { ...two, file: one.file, hash: one.hash }] }), /required device/);
    await assert.rejects(f.start({ history: [{ ...one, hash: two.hash }, two] }), /snapshot digest mismatch/);
    const incomplete = path.join(f.directory, 'stage8-incomplete.sqlite');
    fs.copyFileSync(two.file, incomplete);
    const ledger = new QualificationStore(incomplete);
    try { ledger.db.exec('UPDATE phase60_qualification_proof SET energy_proof=NULL'); }
    finally { ledger.close(); }
    await assert.rejects(f.start({ history: [one, { ...two, file: incomplete, hash: hash(incomplete) }] }), /unresolved worker proof/);
    assert.equal(stableJson(await root()), stableJson(f.state));
  });

  test('simultaneous nodes resolve their faults, serialize shared counters, split Manila month energy and stop at four', { timeout: 20_000 }, async t => {
    const f = await setup(t);
    const run = await f.start();
    const first = ids.map(sid => packet(sid, f.time()));
    assert.deepEqual((await Promise.all(first.map(post))).map(r => r.status), [200, 200]);
    await eventually(() => run.summary().qualified === 2);
    const duplicate = await post(first[0]);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.replay, true);
    f.tick(20_000);
    assert.equal((await post(packet('1', f.time(), { requestId: first[0].meta.requestId }))).body.code, 'idempotency_conflict');
    assert.equal((await post(packet('1', f.time(), { nonce: first[0].meta.nonce }))).body.code, 'replay_denied');
    assert.equal((await post(packet('1', f.time(), { readingId: first[0].row.reading_id }))).body.code, 'reading_conflict');
    const second = ids.map(sid => packet(sid, f.time()));
    assert.equal((await post(second[0])).status, 200);
    await eventually(() => run.summary().qualified === 3);
    assert.equal((await post(packet('1', f.time() + 1000))).body.code, 'node_slot_limit');
    assert.equal((await post(second[1])).status, 200);
    const close = await run.stop();
    assert.equal(close.reason, 'admission_count');
    assert.deepEqual([close.admitted, close.qualified, close.unresolved], [4, 4, 0]);
    assert.deepEqual(close.bySid, { 1: { admitted: 2, halted: null }, 2: { admitted: 2, halted: null } });
    assert.equal((await post(packet('2', f.time() + 2000))).body.code, 'staging_telemetry_disabled');
    assert.equal((await post(packet('1', Date.now(), { route: '/v1/device/staging-probe' }))).status, 200);
    assert.equal((await post(packet('2', Date.now(), { route: '/v1/device/staging-probe' }))).status, 200);
    const after = await root();
    for (const [index, sid] of ids.entries()) {
      assert.equal(after.streetlight[sid].status, 'Active');
      assert.equal(after.streetlight[sid].last_seen, second[index].row.timestamp);
      assert.deepEqual(after.sensor_reading[sid][first[index].row.reading_id], first[index].row);
      assert.deepEqual(after.sensor_reading[sid][second[index].row.reading_id], second[index].row);
      assert.equal(after.fault_report[`f50${sid}`].status, 'Resolved');
      assert.deepEqual(after.sensor_reading[sid].r_100_aaaa, f.state.sensor_reading[sid].r_100_aaaa);
      assert.equal(Object.keys(after.backend_state.energy.processed[sid]).length, 1);
    }
    assert.deepEqual(after.counter, { fault: 503, notification: 504, untouched: 2 });
    assert.deepEqual(Object.keys(after.notification).sort(), ['n500', 'n501', 'n502', 'n503', 'n504']);
    for (const [month, day] of [['2026-11', '2026-11-30'], ['2026-12', '2026-12-01']]) {
      const value = after.energy_monthly[month];
      assert.equal(value.nodes[1].total_kwh, 0.000033);
      assert.equal(value.nodes[2].total_kwh, 0.000067);
      assert.equal(value.today[day], 0.0001);
      assert.equal(value.total_kwh, 0.0001);
      assert.equal(Object.keys(value._applied).length, 2);
    }
    assert.deepEqual(after.energy_monthly['2026-10'], f.state.energy_monthly['2026-10']);
    assert.deepEqual(after.fault_report.f503, f.state.fault_report.f503);
    assert.deepEqual(after.notification.n500, f.state.notification.n500);
    for (const sid of ['3', '4', '5']) {
      assert.deepEqual(after.streetlight[sid], f.state.streetlight[sid]);
      assert.deepEqual(after.sensor_reading[sid], f.state.sensor_reading[sid]);
    }
    const worker = f.events.filter(e => e.kind === 'worker_start' || e.kind === 'worker_verified');
    assert.deepEqual(worker.map(e => e.kind), Array.from({ length: 4 }, () => ['worker_start', 'worker_verified']).flat());
    t.diagnostic(JSON.stringify({ admitted: close.admitted, qualified: close.qualified, unresolved: close.unresolved,
      novemberKwh: after.energy_monthly['2026-11'].total_kwh, decemberKwh: after.energy_monthly['2026-12'].total_kwh,
      workerOrder: worker.filter(e => e.kind === 'worker_start').map(e => e.sid), cutoff: close.reason }));
  });

  test('Manila midnight within one month preserves both daily allocations in one interval', async t => {
    const f = await setup(t, { epoch: boundary - 86_400_000 - 10_000 });
    const run = await f.start();
    assert.equal((await post(packet('1', f.time()))).status, 200);
    await eventually(() => run.summary().qualified === 1);
    f.tick(20_000);
    assert.equal((await post(packet('1', f.time()))).status, 200);
    assert.equal((await run.stop()).qualified, 2);
    const month = (await root()).energy_monthly['2026-11'];
    assert.equal(month.today['2026-11-29'], 0.000033);
    assert.equal(month.today['2026-11-30'], 0.000033);
    assert.equal(month.total_kwh, 0.000066);
    assert.equal(Object.keys(month._applied).length, 1);
  });

  test('concurrent new faults allocate unique IDs and repeated samples create no duplicate faults or notices', async t => {
    const epoch = boundary - 60_000;
    const state = seeded(epoch);
    delete state.fault_report.f501;
    delete state.fault_report.f502;
    const f = await setup(t, { epoch, state });
    const run = await f.start();
    assert.deepEqual((await Promise.all(ids.map(sid => post(packet(sid, f.time(), { current: 0.2 }))))).map(r => r.status), [200, 200]);
    await eventually(() => run.summary().qualified === 2);
    f.tick(20_000);
    assert.deepEqual((await Promise.all(ids.map(sid => post(packet(sid, f.time(), { current: 0.2 }))))).map(r => r.status), [200, 200]);
    const final = await run.stop();
    assert.deepEqual([final.qualified, final.unresolved], [4, 0]);
    const after = await root();
    assert.deepEqual(after.counter, { fault: 505, notification: 504, untouched: 2 });
    assert.deepEqual(Object.values(after.fault_report).filter(row => row.status === 'Pending').map(row => row.streetlight_id).sort(), [1, 2]);
    assert.deepEqual(Object.values(after.notification).filter(row => row.notification_type === 'Fault Alert').map(row => row.fault_id).sort(),
      ['f504', 'f504', 'f505', 'f505']);
  });

  test('a new Stage 10 window cannot redispatch a receipt from the prior Stage 10 ledger', async t => {
    const f = await setup(t);
    const initial = await f.start();
    const accepted = packet('2', f.time());
    assert.equal((await post(accepted)).status, 200);
    assert.equal((await initial.stop()).qualified, 1);
    await f.close();
    f.tick(20_000);
    const before = await root();
    const next = await f.start({ runId: 'stage10-next' });
    assert.equal((await post(accepted)).body.replay, true);
    assert.equal((await post(packet('2', f.time(), { nonce: accepted.meta.nonce }))).body.code, 'replay_denied');
    assert.equal((await post(packet('2', f.time(), { readingId: accepted.row.reading_id }))).body.code, 'previous_runtime_replay');
    assert.equal((await post(packet('2', f.time(), { requestId: accepted.meta.requestId }))).body.code, 'idempotency_conflict');
    assert.equal(next.summary().admitted, 0);
    assert.deepEqual(await root(), before);
  });

  test('origin exit automatically restores staging and reconciles an undispatched intent as ABSENT', async t => {
    const f = await setup(t);
    const recovered = await crashed({ ...f.options, sid: '1', time: f.time(), crashAt: 'before-device-patch' }, f.options);
    t.after(() => recovered.shutdown());
    const summary = recovered.summary();
    assert.deepEqual([summary.admitted, summary.qualified, summary.unresolved], [1, 0, 0]);
    assert.deepEqual(summary.receipts.map(r => [r.outcome, r.worker, r.sent, r.proof]), [['ABSENT', 'WAITING', 0, null]]);
    assert.equal((await post(packet('1', f.time()))).status, 403);
    assert.equal(stableJson(await root()), stableJson(f.state));
  });

  test('origin watchdog credits a completed worker from authoritative readback after a crash without replay', async t => {
    const f = await setup(t);
    const recovered = await crashed({ ...f.options, sid: '1', time: f.time(), crashAt: 'worker-after-write',
      crashPath: 'backend_state/energy/1' }, f.options);
    t.after(() => recovered.shutdown());
    const summary = recovered.summary();
    assert.deepEqual([summary.admitted, summary.qualified, summary.unresolved], [1, 1, 0]);
    assert.equal(summary.receipts[0].proof.faultEvent, '1|1');
    assert.equal((await root()).counter.notification, 502);
    assert.equal((await post(packet('2', f.time()))).status, 403);
  });

  test('per-node unknown delivery fail-closes one SID while the sibling finishes, and an absent attempted write remains held', async t => {
    const f = await setup(t);
    const run = await f.start({ checkpoint: async (phase, info) => {
      if (phase === 'device-patch-attempted' && info.sid === '1') throw new Error('fixture ambiguous dispatch');
    } });
    assert.equal((await post(packet('1', f.time()))).status, 503);
    assert.equal((await post(packet('1', f.time() + 1000))).status, 503);
    assert.equal((await post(packet('2', f.time()))).status, 200);
    const status = await run.stop();
    assert.equal(status.emergency, false);
    assert.deepEqual(status.receipts.map(r => [r.sid, r.outcome, r.worker]), [['1', 'HOLD', 'WAITING'], ['2', 'CONFIRMED', 'DONE']]);
    assert.deepEqual((await root()).sensor_reading[1], f.state.sensor_reading[1]);
    await f.close();
    const recovered = await f.start({ recovery: 'verify' });
    assert.equal(recovered.summary().unresolved, 1);
    assert.equal(recovered.summary().qualified, 1);
    t.diagnostic(JSON.stringify({ sid1: 'HOLD', sid2: 'CONFIRMED/DONE', telemetryRedispatched: 0 }));
  });

  test('local pre-worker failure isolates one SID and keeps its confirmed receipt unqualified', async t => {
    const f = await setup(t);
    const run = await f.start({ checkpoint: async (phase, info) => {
      if (phase === 'before-worker' && info.sid === '1') throw new Error('fixture worker prerequisite');
    } });
    assert.deepEqual((await Promise.all(ids.map(sid => post(packet(sid, f.time()))))).map(r => r.status), [200, 200]);
    await eventually(() => run.summary().qualified === 1);
    const close = await run.stop();
    assert.equal(close.emergency, false);
    assert.equal(close.unresolved, 1);
    assert.equal(close.bySid['1'].halted, 'worker_unverified');
    assert.equal(close.receipts.find(r => r.sid === '1').proof, null);
  });

  test('partial shared worker failure cuts off the whole origin and preserves incomplete proof', async t => {
    const f = await setup(t);
    const run = await f.start({ checkpoint: async (phase, info) => {
      if (phase === 'worker-after-write' && info.path === '/') throw new Error('fixture lost worker response');
    } });
    assert.equal((await post(packet('1', f.time()))).status, 200);
    await eventually(() => run.summary().emergency);
    const close = await run.stop();
    assert.deepEqual([close.qualified, close.unresolved], [0, 1]);
    assert.equal((await root()).backend_state.fault.nodes[1].phase, 'pending');
    assert.equal((await post(packet('2', f.time() + 1000))).body.code, 'staging_telemetry_disabled');
    await f.close();
    const recovered = await f.start({ recovery: 'verify' });
    assert.deepEqual([recovered.summary().qualified, recovered.summary().unresolved], [0, 1]);
  });

  test('monotonic 180-second cutoff drains workers and a 30-second bound denies a late operation', async t => {
    const f = await setup(t);
    let release;
    let held = false;
    const pause = new Promise(resolve => { release = resolve; });
    const run = await f.start({ checkpoint: async phase => { if (phase === 'before-worker') { held = true; await pause; } } });
    t.after(() => release());
    assert.equal((await post(packet('1', f.time()))).status, 200);
    await eventually(() => held);
    f.tickElapsed(LIMITS.admissionMs);
    assert.equal((await post(packet('2', f.time()))).body.code, 'staging_telemetry_disabled');
    f.tickElapsed(LIMITS.drainMs);
    await eventually(() => run.summary().emergency);
    release();
    const close = await run.stop();
    assert.equal(close.reason, 'admission_deadline');
    assert.equal(close.unresolved, 1);
    assert.equal((await root()).fault_report.f501.status, 'Pending');
  });

  test('emergency marker closes both admissions before dispatch and restores staging', async t => {
    const f = await setup(t);
    const run = await f.start();
    fs.writeFileSync(path.join(f.directory, `${f.options.runId}.emergency`), 'fixture');
    assert.equal((await post(packet('1', f.time()))).body.code, 'staging_telemetry_disabled');
    assert.equal((await post(packet('2', f.time()))).body.code, 'staging_telemetry_disabled');
    assert.equal((await run.stop()).emergency, true);
    assert.equal(stableJson(await root()), stableJson(f.state));
  });

  test('actual process crash after atomic commit reconciles in staging and completes the worker once', { timeout: 20_000 }, async t => {
    const f = await setup(t);
    await crashed({ ...f.options, sid: '2', time: f.time(), crashAt: 'after-atomic-update' });
    const snapshot = await root();
    const recovered = await f.start({ recovery: 'resume' });
    const close = recovered.summary();
    assert.deepEqual([close.admitted, close.qualified, close.unresolved], [1, 1, 0]);
    assert.equal(close.receipts[0].outcome, 'CONFIRMED');
    assert.deepEqual((await root()).sensor_reading, snapshot.sensor_reading);
    assert.equal((await root()).counter.notification, 502);
    assert.equal((await post(packet('1', f.time()))).status, 403);
    await f.close();
    const repeated = await f.start({ recovery: 'verify' });
    assert.equal(repeated.summary().qualified, 1);
    assert.equal((await root()).counter.notification, 502);
    t.diagnostic(JSON.stringify({ recovered: close.receipts[0], unchangedTelemetry: true, repeatedNotifications: 0 }));
  });

  test('actual process crash between split-month commits resumes idempotently with no duplicate interval', { timeout: 20_000 }, async t => {
    const epoch = boundary + 10_000;
    const state = seeded(epoch);
    state.backend_state.energy[2] = { last_timestamp: iso(boundary - 10_000), last_reading_id: 'r_8_abcd', last_power_w: 24 };
    const f = await setup(t, { epoch, state });
    await crashed({ ...f.options, sid: '2', time: f.time(), crashAt: 'worker-after-write', crashPath: 'energy_monthly/2026-11' });
    const partial = await root();
    assert.equal(partial.energy_monthly['2026-11'].total_kwh, 0.000067);
    assert.equal(partial.energy_monthly['2026-12'], undefined);
    const recovered = await f.start({ recovery: 'resume' });
    const after = await root();
    assert.deepEqual([recovered.summary().qualified, recovered.summary().unresolved], [1, 0]);
    assert.deepEqual(after.energy_monthly['2026-11'], partial.energy_monthly['2026-11']);
    assert.equal(after.energy_monthly['2026-12'].total_kwh, 0.000067);
    assert.equal(Object.keys(after.backend_state.energy.processed[2]).length, 1);
    assert.deepEqual(after.sensor_reading, partial.sensor_reading);
    t.diagnostic(JSON.stringify({ novemberBeforeRecovery: 0.000067, novemberAfterRecovery: 0.000067,
      decemberAfterRecovery: 0.000067, claims: 1, unresolved: 0 }));
  });

  test('revoking one runtime UID mapping closes that SID without blocking the authenticated sibling', async t => {
    const f = await setup(t);
    const run = await f.start();
    await env.withSecurityRulesDisabled(context => context.database().ref(`device_authz/${entries[0].expectedUid}/status`).set('Disabled'));
    assert.equal((await post(packet('1', f.time()))).status, 503);
    assert.equal((await post(packet('1', f.time() + 1000))).body.code, 'node_halted_for_reconciliation');
    assert.equal((await post(packet('2', f.time()))).status, 200);
    const result = await run.stop();
    assert.equal(result.emergency, false);
    assert.deepEqual(result.receipts.map(r => [r.sid, r.outcome, r.worker]), [['1', 'HOLD', 'WAITING'], ['2', 'CONFIRMED', 'DONE']]);
    const after = await root();
    assert.deepEqual(after.sensor_reading[1], f.state.sensor_reading[1]);
    assert.equal(after.streetlight[1].last_seen, f.state.streetlight[1].last_seen);
  });
}
