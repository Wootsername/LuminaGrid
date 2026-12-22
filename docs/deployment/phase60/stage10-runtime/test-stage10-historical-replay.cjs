'use strict';

// Offline / emulator verification for Stage 10 Blocker 2 (Historical Replay Disposition).
// Proves against the unmodified Stage 10 runtime and loopback Firebase RTDB emulator that:
//   1. The four preserved Nov 27 SID 2 historical records with unverified signed provenance
//      cannot be replayed verbatim OR re-signed with fresh timestamps/requestId/nonce.
//   2. Any hypothetical unrecorded Nov 27 packet (unknown reading_id/requestId/nonce) is
//      blocked by signed timestamp validation, freshness limits (90s sample / 120s header),
//      authoritative heartbeat monotonicity, and the trusted host-clock cutoff.
//   3. Cross-route replay of a fresh signed /v1/device/staging-probe packet to
//      /v1/device/telemetry is rejected by HMAC canonical path binding (HTTP 401).
//   4. All four historical records remain untouched and receive zero qualification credit.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { createRequire } = require('node:module');
const { createHash, randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { before, after, test } = require('node:test');

const { PilotStore } = require('../../phase58b/pilot-store.cjs');
const { QualificationStore } = require('../stage7-runtime/qualification-store.cjs');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { DEFAULT_NODE_CATALOG } = require('../multi-node-registry.cjs');
const { startStage10 } = require('./pilot-runtime-stage10.cjs');
const { HISTORY_SOURCES } = require('./stage10-store.cjs');
const { PROJECT, LOOPBACK, ORIGIN_PORT } = require('./emulator-firebase.cjs');
const { stableJson } = require('../multi-node-write-guard.cjs');

const sdk = createRequire(path.resolve(__dirname, '../../../../backend/ingestion-phase7/package.json'));
const rules = require('../../phase58/readiness-readonly.json').projection;

const HISTORICAL_SID2_RECORDS = Object.freeze([
  { id: 'r_35978_c390fff', ts: '2026-11-27T11:42:01.000Z' },
  { id: 'r_46667_a4834721', ts: '2026-11-27T11:42:12.000Z' },
  { id: 'r_57355_25550ca8', ts: '2026-11-27T11:42:22.000Z' },
  { id: 'r_68004_2f924972', ts: '2026-11-27T11:42:33.000Z' },
]);
const STAGE8_LAST_SEEN = '2026-11-27T20:18:10.000Z';
const STAGE10_WINDOW_EPOCH = Date.parse('2026-11-27T22:30:00.000Z');

const ids = ['1', '2'];
const entries = ids.map(sid => ({
  sid,
  expectedUid: `synthetic-stage10-${sid}`,
  hmacKey: Buffer.alloc(32, 60 + Number(sid)),
}));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function makePacket(sid, headerIso, opts = {}) {
  const node = DEFAULT_NODE_CATALOG[sid];
  const row = {
    streetlight_id: Number(sid),
    timestamp: opts.sampleIso || headerIso,
    reading_id: opts.readingId || `r_${Date.parse(headerIso)}_${randomBytes(4).toString('hex')}`,
    voltage: 11.7,
    current: 1.18,
    power_consumption: 13.81,
    ambient_light: 1,
    light_status: 'ON',
  };
  const route = opts.route || protocol.PATH;
  const payload = route === protocol.PATH
    ? protocol.canonicalPayload(row)
    : JSON.stringify({ probe: 'phase22n_connectivity', streetlight_id: Number(sid), timestamp: headerIso });
  const raw = Buffer.from(payload);
  const meta = {
    method: 'POST',
    path: route,
    audience: protocol.AUDIENCE,
    deviceId: node.deviceId,
    keyId: node.keyId,
    version: '1',
    timestamp: headerIso,
    requestId: opts.requestId || randomBytes(16).toString('hex'),
    nonce: opts.nonce || randomBytes(16).toString('hex'),
  };
  const key = entries.find(e => e.sid === sid).hmacKey;
  meta.signature = protocol.mac(key, meta, protocol.sha(raw));
  return { meta, raw, row };
}

function post({ meta, raw }, pathOverride) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: LOOPBACK,
      port: ORIGIN_PORT,
      path: pathOverride || meta.path,
      method: 'POST',
      agent: false,
      signal: AbortSignal.timeout(9_000),
      headers: {
        'content-type': 'application/json',
        'content-length': raw.length,
        'x-forwarded-proto': 'https',
        'x-lg-device-id': meta.deviceId,
        'x-lg-key-id': meta.keyId,
        'x-lg-key-version': meta.version,
        'x-lg-timestamp': meta.timestamp,
        'x-lg-request-id': meta.requestId,
        'x-lg-nonce': meta.nonce,
        'x-lg-signature': meta.signature,
      },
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

let temp;
let env;
let child;
let emulatorPort;

before(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-stage10-replay-'));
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
    } catch { /* wait */ }
    await delay(75);
  }
  env = await sdk('@firebase/rules-unit-testing').initializeTestEnvironment({
    projectId: PROJECT,
    database: { host: LOOPBACK, port: emulatorPort, rules: JSON.stringify(rules) },
  });
}, { timeout: 15_000 });

after(async () => {
  try { await env?.cleanup(); }
  finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
});

async function root() {
  let data;
  await env.withSecurityRulesDisabled(async context => { data = (await context.database().ref().get()).val(); });
  return data;
}

function buildFixtureState(includeSid2Heartbeat = true) {
  const sid2Readings = {};
  for (const rec of HISTORICAL_SID2_RECORDS) {
    sid2Readings[rec.id] = {
      streetlight_id: 2,
      timestamp: rec.ts,
      reading_id: rec.id,
      voltage: 11.7,
      current: 1.18,
      power_consumption: 13.81,
      ambient_light: 1,
      light_status: 'ON',
    };
  }
  sid2Readings.r_1542823_ac64367a = {
    streetlight_id: 2,
    timestamp: STAGE8_LAST_SEEN,
    reading_id: 'r_1542823_ac64367a',
    voltage: 11.7,
    current: 1.18,
    power_consumption: 13.81,
    ambient_light: 1,
    light_status: 'ON',
  };
  const streetlight = Object.fromEntries(['1', '2', '3', '4', '5'].map(sid => [sid, {
    streetlight_id: Number(sid),
    pole_number: `P-00${sid}`,
    latitude: 10.31,
    longitude: 123.89,
    barangay: 'Fixture',
    status: 'Offline',
    installation_date: '2026-10-01',
    ...(sid === '2' && !includeSid2Heartbeat ? {} : { last_seen: STAGE8_LAST_SEEN }),
  }]));
  return {
    streetlight,
    device_authz: Object.fromEntries(entries.map(n => [n.expectedUid, {
      node_id: DEFAULT_NODE_CATALOG[n.sid].logicalNode,
      streetlight_key: n.sid,
      status: 'Active',
    }])),
    sensor_reading: {
      1: {
        r_100_aaaa: {
          streetlight_id: 1,
          timestamp: STAGE8_LAST_SEEN,
          reading_id: 'r_100_aaaa',
          voltage: 12,
          current: 1.5,
          power_consumption: 18,
          ambient_light: 1,
          light_status: 'ON',
        },
      },
      2: sid2Readings,
    },
    user: { u501: { user_id: 'u501', status: 'Active' } },
    counter: { fault: 570, notification: 432 },
    system_config: { heartbeat_timeout_minutes: 10, energy_rate_per_kwh: 13.6 },
  };
}

function buildHistorySnapshots(directory) {
  const prior = [
    makePacket('1', '2026-11-27T18:00:00.000Z', { readingId: 'r_100_aaaa' }),
    makePacket('2', STAGE8_LAST_SEEN, { readingId: 'r_1542823_ac64367a' }),
  ];
  return HISTORY_SOURCES.map((name, index) => {
    const file = path.join(directory, `${name}.sqlite`);
    const node = DEFAULT_NODE_CATALOG[ids[index]];
    const ledger = index === 0 ? new PilotStore(file) : new QualificationStore(file);
    try {
      ledger.provision(node);
      const p = prior[index];
      const ts = Date.parse(p.meta.timestamp);
      const args = [p.meta, protocol.parseBody(p.raw), { sid: node.sid }, ts, 'stage10-replay-fixture', () => ({})];
      const receipt = index === 0 ? ledger.admit(...args) : ledger.admit(node, ...args);
      ledger.confirm(receipt.record);
      if (index === 0) {
        const started = ledger.workerClaim('stage10-replay-fixture', () => ({}));
        ledger.workerDone(started.seq);
      } else {
        const entry = ledger.workerCandidate('stage10-replay-fixture');
        ledger.markStarted(entry.seq);
        for (const step of ['fault', 'energy']) {
          ledger.step(entry.seq, step, 'plan', { fixture: step });
          ledger.step(entry.seq, step, 'proof', { fixture: step });
        }
      }
    } finally { ledger.close(); }
    return { name, file, hash: hash(file), prior: prior[index] };
  });
}

test('Blocker 2: four preserved Nov 27 SID 2 records and any unrecorded historical packet cannot be replayed or redispatched', async t => {
  const directory = fs.mkdtempSync(path.join(temp, 'run-'));
  const baseline = buildFixtureState(true);
  await env.withSecurityRulesDisabled(async context => context.database().ref().set(baseline));
  const history = buildHistorySnapshots(directory);

  const run = await startStage10({
    mode: 'emulator',
    runId: 'stage10-replay-proof',
    directory,
    history: history.map(({ name, file, hash: digest }) => ({ name, file, hash: digest })),
    emulatorPort,
    entries,
    clock: () => STAGE10_WINDOW_EPOCH,
    monotonic: () => 0,
  });
  t.after(() => run.shutdown());

  // Verify all 4 historical SID 2 records + Stage 8 record were loaded into RTDB reading-ID protection.
  assert.equal(run.protectedReadings[2], 5);

  const nowIso = new Date(STAGE10_WINDOW_EPOCH).toISOString();

  // 1. Exact historical replay of all 4 Nov 27 SID 2 records (original Nov 27 timestamp, unknown requestId/nonce).
  for (const rec of HISTORICAL_SID2_RECORDS) {
    const historicalPkt = makePacket('2', rec.ts, { readingId: rec.id });
    const res = await post(historicalPkt);
    assert.ok([409, 422].includes(res.status), `Expected 409/422 for verbatim historical replay ${rec.id}, got ${res.status}`);
    assert.ok(['non_monotonic_timestamp', 'previous_runtime_replay', 'stale_timestamp'].includes(res.body.code),
      `Unexpected code ${res.body.code}`);
  }

  // 2. Re-signed replay of all 4 exact historical reading IDs with fresh current timestamps, new requestId, new nonce, and valid HMAC.
  for (const rec of HISTORICAL_SID2_RECORDS) {
    const resigned = makePacket('2', nowIso, { readingId: rec.id });
    const res = await post(resigned);
    assert.equal(res.status, 409, `Expected 409 previous_runtime_replay for re-signed ${rec.id}`);
    assert.equal(res.body.code, 'previous_runtime_replay');
  }

  // 3. Tampered timestamp attempt (captured Nov 27 signed packet with modified header or body timestamp, no HMAC key).
  const capturedNov27 = makePacket('2', '2026-11-27T11:42:20.000Z', { readingId: 'r_99999_deadbeef' });
  const tamperedHeader = { ...capturedNov27, meta: { ...capturedNov27.meta, timestamp: nowIso } };
  const resTamperedHeader = await post(tamperedHeader);
  assert.equal(resTamperedHeader.status, 401);
  assert.equal(resTamperedHeader.body.code, 'authentication_failed');

  const tamperedBodyRaw = Buffer.from(capturedNov27.raw.toString('utf8').replace('2026-11-27T11:42:20.000Z', nowIso));
  const resTamperedBody = await post({ meta: capturedNov27.meta, raw: tamperedBodyRaw });
  assert.equal(resTamperedBody.status, 401);
  assert.equal(resTamperedBody.body.code, 'authentication_failed');

  // 4. Hypothetical unrecorded Nov 27 packet (valid HMAC, unseen readingId/requestId/nonce, Nov 27 timestamp).
  const resUnrecordedNov27 = await post(capturedNov27);
  assert.equal(resUnrecordedNov27.status, 422);
  assert.equal(resUnrecordedNov27.body.code, 'non_monotonic_timestamp');

  // 5. Cross-route replay: fresh signed /v1/device/staging-probe re-submitted to /v1/device/telemetry.
  const freshProbe = makePacket('2', nowIso, { route: '/v1/device/staging-probe' });
  const resCrossRoute = await post(freshProbe, protocol.PATH);
  assert.equal(resCrossRoute.status, 401);
  assert.equal(resCrossRoute.body.code, 'authentication_failed');

  // 6. Prior Stage 8 ledger replay (requestId, nonce, readingId).
  const priorStage8 = history[1].prior;
  assert.equal((await post(makePacket('2', nowIso, { requestId: priorStage8.meta.requestId }))).body.code, 'previous_runtime_replay');
  assert.equal((await post(makePacket('2', nowIso, { nonce: priorStage8.meta.nonce }))).body.code, 'previous_runtime_replay');
  assert.equal((await post(makePacket('2', nowIso, { readingId: priorStage8.row.reading_id }))).body.code, 'previous_runtime_replay');

  // Verify zero admissions, zero qualification credit, zero RTDB mutation, all 4 historical records intact.
  const summary = run.summary();
  assert.deepEqual([summary.admitted, summary.qualified, summary.unresolved], [0, 0, 0]);
  assert.equal(stableJson(await root()), stableJson(baseline));
});

test('Blocker 2: trusted admission-time freshness cutoff blocks unseen historical packets even without RTDB heartbeat', async t => {
  const directory = fs.mkdtempSync(path.join(temp, 'run-nohb-'));
  const baseline = buildFixtureState(false); // No last_seen on SID 2, isolating the trusted-clock freshness cutoff.
  await env.withSecurityRulesDisabled(async context => context.database().ref().set(baseline));
  const history = buildHistorySnapshots(directory);

  const run = await startStage10({
    mode: 'emulator',
    runId: 'stage10-cutoff-proof',
    directory,
    history: history.map(({ name, file, hash: digest }) => ({ name, file, hash: digest })),
    emulatorPort,
    entries,
    clock: () => STAGE10_WINDOW_EPOCH,
    monotonic: () => 0,
  });
  t.after(() => run.shutdown());

  // Unseen Nov 27 packet (valid HMAC, unseen readingId/requestId/nonce) with no RTDB heartbeat at all:
  // still blocked by trusted host-clock freshness cutoff (sampleTime > 90s old / authTime > 120s old).
  const unseenNov27 = makePacket('2', '2026-11-27T11:42:20.000Z', { readingId: 'r_88888_cafe0001' });
  const resOld = await post(unseenNov27);
  assert.equal(resOld.status, 422);
  assert.equal(resOld.body.code, 'stale_timestamp');

  // Boundary check: sample 91s before window open (fresh header, stale sample) -> 422 stale_timestamp.
  const staleSampleIso = new Date(STAGE10_WINDOW_EPOCH - 91_000).toISOString();
  const nowIso = new Date(STAGE10_WINDOW_EPOCH).toISOString();
  const res91s = await post(makePacket('2', nowIso, { sampleIso: staleSampleIso, readingId: 'r_88888_cafe0002' }));
  assert.equal(res91s.status, 422);
  assert.equal(res91s.body.code, 'stale_timestamp');

  // Boundary check: header 121s before window open (stale header, fresh sample) -> 422 stale_timestamp.
  const staleHeaderIso = new Date(STAGE10_WINDOW_EPOCH - 121_000).toISOString();
  const res121s = await post(makePacket('2', staleHeaderIso, { sampleIso: nowIso, readingId: 'r_88888_cafe0003' }));
  assert.equal(res121s.status, 422);
  assert.equal(res121s.body.code, 'stale_timestamp');

  // Boundary check: future-dated sample (+16s) -> 422 stale_timestamp.
  const futureIso = new Date(STAGE10_WINDOW_EPOCH + 16_000).toISOString();
  const resFuture = await post(makePacket('2', nowIso, { sampleIso: futureIso, readingId: 'r_88888_cafe0004' }));
  assert.equal(resFuture.status, 422);
  assert.equal(resFuture.body.code, 'stale_timestamp');

  assert.deepEqual([run.summary().admitted, run.summary().qualified, run.summary().unresolved], [0, 0, 0]);
  assert.equal(stableJson(await root()), stableJson(baseline));
});
