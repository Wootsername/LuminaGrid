'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');
const { createRequire } = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { PilotStore } = require('../../phase58b/pilot-store.cjs');
const { QualificationStore } = require('../stage7-runtime/qualification-store.cjs');
const { Stage10Store } = require('../stage10-runtime/stage10-store.cjs');
const { HISTORY_SOURCES, LIMITS, Stage10Store: FourNodeStore } = require('./four-node-store.cjs');
const { startStage10 } = require('./pilot-runtime-four-node.cjs');
const { PROJECT, LOOPBACK, openEmulator } = require('../stage10-runtime/emulator-firebase.cjs');
const { reconcileConfirmedWorkerReceipt } = require('../stage10-runtime/reconcile-stage10-worker.cjs');
const { createNodeRegistry, DEFAULT_NODE_CATALOG } = require('../multi-node-registry.cjs');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const sdk = createRequire(path.resolve(__dirname, '../../../../backend/ingestion-phase7/package.json'));
const rules = require('../../phase58/readiness-readonly.json').projection;
const ids = ['1', '2', '3', '4'];
const entries = ids.map(sid => ({ sid, expectedUid: `synthetic-stage10-${sid}`, hmacKey: Buffer.alloc(32, Number(sid) + 30) }));
const stamp = Date.parse('2026-11-29T01:00:00.000Z');
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function post(port, sid, at = stamp, opts = {}) {
  const node = DEFAULT_NODE_CATALOG[sid];
  const row = { streetlight_id: Number(opts.rowSid || sid), timestamp: new Date(at).toISOString(),
    reading_id: opts.readingId || `r_${at}_${randomBytes(4).toString('hex')}`, voltage: opts.voltage ?? 12, current: opts.current ?? 1.2,
    power_consumption: opts.power ?? 14.4, ambient_light: opts.ambient ?? 1, light_status: opts.light ?? 'ON' };
  const raw = Buffer.from(opts.raw || protocol.canonicalPayload(row));
  const meta = { method: 'POST', path: protocol.PATH, audience: protocol.AUDIENCE, deviceId: node.deviceId,
    keyId: node.keyId, version: '1', timestamp: row.timestamp,
    requestId: opts.requestId || randomBytes(16).toString('hex'), nonce: opts.nonce || randomBytes(16).toString('hex') };
  meta.signature = protocol.mac(opts.wrongKey ? Buffer.alloc(32, 0) : entries[Number(sid) - 1].hmacKey,
    meta, protocol.sha(raw));
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: LOOPBACK, port, path: protocol.PATH, method: 'POST', agent: false,
      signal: AbortSignal.timeout(12_000), headers: { 'content-type': 'application/json', 'content-length': raw.length,
        'x-forwarded-proto': 'https', 'x-lg-device-id': meta.deviceId, 'x-lg-key-id': meta.keyId,
        'x-lg-key-version': meta.version, 'x-lg-timestamp': meta.timestamp, 'x-lg-request-id': meta.requestId,
        'x-lg-nonce': meta.nonce, 'x-lg-signature': meta.signature } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) }));
    });
    req.on('error', reject); req.end(raw);
  });
}

test('four-node emulator qualifies two signed readings per SID, serializes workers, and preserves SID 5', { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-four-node-'));
  const java = process.env.LUMINAGRID_TEST_JAVA || 'C:/Program Files/Android/openjdk/jdk-21.0.8/bin/java.exe';
  const jar = process.env.LUMINAGRID_TEST_RTDB_JAR || path.join(os.homedir(), '.cache/firebase/emulators/firebase-database-emulator-v4.11.2.jar');
  assert.ok(fs.existsSync(java) && fs.existsSync(jar));
  const probe = net.createServer().listen(0, LOOPBACK); await once(probe, 'listening');
  const emulatorPort = probe.address().port; await new Promise(done => probe.close(done));
  const child = spawn(java, ['-jar', jar, '--host', LOOPBACK, '--port', String(emulatorPort), '--single_project_mode', 'Error'],
    { cwd: dir, env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir }, stdio: 'ignore', windowsHide: true });
  let env, run;
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { ready = (await fetch(`http://${LOOPBACK}:${emulatorPort}/.json?ns=${PROJECT}`,
        { signal: AbortSignal.timeout(200) })).ok; } catch {}
      if (ready) break;
      await delay(75);
    }
    assert.ok(ready, 'Emulator did not start');
    env = await sdk('@firebase/rules-unit-testing').initializeTestEnvironment({ projectId: PROJECT,
      database: { host: LOOPBACK, port: emulatorPort, rules: JSON.stringify(rules) } });
    const original = Object.fromEntries(ids.map(sid => [sid, { streetlight_id: Number(sid), pole_number: `P-00${sid}`,
      barangay: 'Fixture', latitude: 10.31, longitude: 123.89, installation_date: '2026-10-01',
      status: 'Active', last_seen: new Date(stamp - 60_000).toISOString() }]));
    const seed = { streetlight: { ...original, 5: { streetlight_id: 5, pole_number: 'P-005', status: 'Offline' } },
      device_authz: Object.fromEntries(entries.map(entry => [entry.expectedUid,
        { node_id: DEFAULT_NODE_CATALOG[entry.sid].logicalNode, streetlight_key: entry.sid, status: 'Active' }])),
      sensor_reading: { 5: { r_100_aaaa: { streetlight_id: 5, timestamp: new Date(stamp - 60_000).toISOString() } } },
      fault_report: { f501: { fault_id: 'f501', streetlight_id: 3, fault_type: 'Bulb Fault',
        status: 'Pending', detected_at: new Date(stamp - 600_000).toISOString() } },
      notification: {}, user: { u501: { user_id: 'u501', status: 'Active' } },
      counter: { fault: 501, notification: 0 },
      system_config: { heartbeat_timeout_minutes: 10, energy_rate_per_kwh: 13.6 }, backend_state: { fault: { nodes: {} }, energy: {} } };
    await env.withSecurityRulesDisabled(context => context.database().ref().set(seed));
    const mockToken = sdk('@firebase/util').createMockUserToken;
    for (const entry of entries) {
      const token = mockToken({ sub: entry.expectedUid, user_id: entry.expectedUid }, PROJECT);
      const own = { streetlight_id: Number(entry.sid), timestamp: new Date(stamp - 45_000).toISOString(),
        reading_id: `r_${stamp - 45_000}_cafe${entry.sid}`, voltage: 12, current: 1.2,
        power_consumption: 14.4, ambient_light: 1, light_status: 'ON' };
      const other = ids.find(sid => sid !== entry.sid);
      const write = async changes => {
        const url = new URL(`http://${LOOPBACK}:${emulatorPort}/.json?ns=${PROJECT}`);
        url.searchParams.set('auth', token);
        const response = await fetch(url, { method: 'PATCH', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(changes) });
        await response.body?.cancel();
        return response.status;
      };
      assert.equal(await write({ [`sensor_reading/${entry.sid}/${own.reading_id}`]: own,
        [`streetlight/${entry.sid}/last_seen`]: own.timestamp }), 200);
      assert.ok([401, 403].includes(await write({ [`sensor_reading/${other}/${own.reading_id}`]:
        { ...own, streetlight_id: Number(other) }, [`streetlight/${other}/last_seen`]: own.timestamp })));
    }
    await env.withSecurityRulesDisabled(context => context.database().ref().set(seed));
    const history = [];
    for (const [i, name] of HISTORY_SOURCES.entries()) {
      const file = path.join(dir, `${name}.sqlite`);
      const store = i === 0 ? new PilotStore(file) : i === 1 ? new QualificationStore(file) : new Stage10Store(file);
      try {
        if (i < 2) store.provision(DEFAULT_NODE_CATALOG[String(i + 1)]);
        else { const registry = createNodeRegistry(entries.slice(0, 2)); store.provisionNodes(registry); registry.zeroSecrets(); }
      } finally { store.close(); }
      history.push({ name, file, hash: sha(file) });
    }
    assert.deepEqual([LIMITS.perNode, LIMITS.total], [2, 8]);
    run = await startStage10({ mode: 'emulator', port: 0, runId: 'four-node-fixture', directory: dir,
      entries, history, emulatorPort, clock: () => stamp });
    for (const sid of ids) assert.equal(run.summary().bySid[sid].connectivity.state, 'OK');
    const denied = await post(run.address.port, '4', stamp, { rowSid: '3' });
    assert.equal(denied.status, 403);
    assert.equal((await post(run.address.port, '4', stamp, { rowSid: '5' })).status, 403);
    assert.equal((await post(run.address.port, '3', stamp, { wrongKey: true })).status, 401);
    assert.ok((await post(run.address.port, '2', stamp - 200_000)).status >= 400);
    assert.ok((await post(run.address.port, '2', stamp + 200_000)).status >= 400);
    assert.ok((await post(run.address.port, '2', stamp, { raw: '{"bad":1}' })).status >= 400);
    const fixed = { readingId: `r_${stamp - 30_000}_aaaabbbb`, requestId: 'a'.repeat(32), nonce: 'b'.repeat(32) };
    const replies = await Promise.all(ids.map(sid => post(run.address.port, sid, stamp - 30_000, sid === '1' ? fixed : {})));
    assert.deepEqual(replies.map(x => x.status), [200, 200, 200, 200], JSON.stringify({ replies, status: run.summary() }));
    for (let attempt = 0; attempt < 300 && run.summary().qualified < 4; attempt++) await delay(25);
    assert.equal(run.summary().qualified, 4, JSON.stringify(run.summary()));
    const replay = await post(run.address.port, '1', stamp - 30_000, fixed);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.request_id, replies[0].body.request_id);
    assert.equal(replay.body.replay, true);
    assert.equal(run.summary().admitted, 4);
    const second = await Promise.all(ids.map(sid => post(run.address.port, sid, stamp)));
    assert.deepEqual(second.map(x => x.status), [200, 200, 200, 200], JSON.stringify({ second, status: run.summary() }));
    assert.equal((await post(run.address.port, '4', stamp)).status >= 400, true);
    const done = await run.stop();
    assert.deepEqual([done.admitted, done.qualified, done.unresolved], [8, 8, 0]);
    let after;
    await env.withSecurityRulesDisabled(async context => { after = (await context.database().ref().get()).val(); });
    assert.deepEqual(after.streetlight[5], seed.streetlight[5]);
    assert.deepEqual(after.sensor_reading[5], seed.sensor_reading[5]);
    assert.equal(after.fault_report.f501.status, 'Resolved');
    assert.equal(Object.keys(after.notification || {}).length, 1);
    for (const sid of ids) {
      assert.equal(Object.keys(after.sensor_reading[sid]).length, 2);
      assert.equal(done.bySid[sid].admitted, 2);
      assert.equal(after.streetlight[sid].status, 'Active');
    }
    const month = after.energy_monthly['2026-11'];
    assert.ok(month.total_kwh > 0);
    assert.equal(Object.keys(month.nodes).length, 4);
    assert.equal(Math.round(month.total_kwh * 1e6),
      Object.values(month.nodes).reduce((sum, node) => sum + Math.round(node.total_kwh * 1e6), 0));

    await run.shutdown();
    run = null;
    await env.withSecurityRulesDisabled(context => context.database().ref().set(seed));
    const scopedDir = path.join(dir, 'node34-run');
    fs.mkdirSync(scopedDir);
    run = await startStage10({ mode: 'emulator', port: 0, runId: 'node34-fixture', directory: scopedDir,
      entries, history, emulatorPort, clock: () => stamp, activeSids: ['3', '4'] });
    assert.deepEqual(Object.keys(run.summary().bySid), ['3', '4']);
    assert.equal((await post(run.address.port, '1', stamp - 30_000)).status, 403);
    assert.equal((await post(run.address.port, '2', stamp - 30_000)).status, 403);
    const scopeFirst = await Promise.all(['3', '4'].map(sid => post(run.address.port, sid, stamp - 30_000)));
    assert.deepEqual(scopeFirst.map(item => item.status), [200, 200]);
    for (let attempt = 0; attempt < 300 && run.summary().qualified < 2; attempt++) await delay(25);
    assert.equal(run.summary().qualified, 2);
    const scopeSecond = await Promise.all(['3', '4'].map(sid => post(run.address.port, sid, stamp)));
    assert.deepEqual(scopeSecond.map(item => item.status), [200, 200]);
    const scoped = await run.stop();
    assert.deepEqual([scoped.admitted, scoped.qualified, scoped.unresolved], [4, 4, 0]);
    assert.equal(scoped.reason, 'admission_count');
    let scopedAfter;
    await env.withSecurityRulesDisabled(async context => { scopedAfter = (await context.database().ref().get()).val(); });
    assert.deepEqual(scopedAfter.sensor_reading?.['1'] ?? null, seed.sensor_reading?.['1'] ?? null);
    assert.deepEqual(scopedAfter.sensor_reading?.['2'] ?? null, seed.sensor_reading?.['2'] ?? null);
    assert.deepEqual(scopedAfter.streetlight['1'], seed.streetlight['1']);
    assert.deepEqual(scopedAfter.streetlight['2'], seed.streetlight['2']);
    assert.equal(Object.keys(scopedAfter.sensor_reading['3']).length, 2);
    assert.equal(Object.keys(scopedAfter.sensor_reading['4']).length, 2);

    await run.shutdown();
    run = null;
    await env.withSecurityRulesDisabled(context => context.database().ref().set(seed));
    const singleDir = path.join(dir, 'node4-drain');
    fs.mkdirSync(singleDir);
    let releaseWorker;
    const holdWorker = new Promise(resolve => { releaseWorker = resolve; });
    run = await startStage10({ mode: 'emulator', port: 0, runId: 'node4-drain-fixture', directory: singleDir,
      entries, history, emulatorPort, clock: () => stamp, activeSids: ['4'],
      checkpoint: async kind => { if (kind === 'before-worker') await holdWorker; } });
    try {
      assert.equal((await post(run.address.port, '4', stamp)).status, 200);
      const draining = run.summary();
      assert.equal(draining.reason, 'admission_count');
      assert.equal(draining.emergency, false);
      assert.equal(draining.qualified, 0);
      assert.equal((await post(run.address.port, '4', stamp)).status, 403);
    } finally {
      releaseWorker();
    }
    const single = await run.stop();
    assert.deepEqual([single.admitted, single.qualified, single.unresolved, single.emergency], [1, 1, 0, false]);

    await run.shutdown();
    run = null;
    const recoverDir = path.join(dir, 'node4-recovery');
    fs.mkdirSync(recoverDir);
    const recoveryRun = 'node4-recovery-fixture';
    const recoveryStamp = stamp + 2_689_000;
    // Keep the already applied fault state and earlier energy cursor from the single-SID run.
    let unblock;
    const blocked = new Promise(resolve => { unblock = resolve; });
    run = await startStage10({ mode: 'emulator', port: 0, runId: recoveryRun, directory: recoverDir,
      entries, history, emulatorPort, clock: () => recoveryStamp, activeSids: ['4'],
      checkpoint: async kind => { if (kind === 'before-worker') await blocked; } });
    let interrupted;
    try {
      assert.equal((await post(run.address.port, '4', recoveryStamp)).status, 200);
      interrupted = run.stop({ hard: true, why: 'fixture_emergency' });
    } finally { unblock(); }
    const pending = await interrupted;
    assert.deepEqual([pending.admitted, pending.qualified, pending.unresolved], [1, 0, 1]);
    await run.shutdown();
    run = null;
    const receipt = pending.receipts[0];
    const store = new FourNodeStore(path.join(recoverDir, 'four-node.sqlite'));
    const firebase = openEmulator(emulatorPort);
    try {
      const before = await firebase.read('');
      let writes = 0;
      const target = { firebase, store, runId: recoveryRun, seq: receipt.seq,
        requestId: receipt.request_id, readingId: receipt.readingId, sid: '4',
        checkpoint: async kind => { if (kind === 'worker-after-write') writes++; } };
      const first = await reconcileConfirmedWorkerReceipt(target);
      assert.equal(first.alreadyQualified, false);
      assert.equal(first.unresolved, 0);
      assert.deepEqual(first.proof, { status: 'Active', faultEvent: null, resolved: [], notices: [], intervalKey: null, months: {} });
      assert.equal(writes, 1);
      const after = await firebase.read('');
      assert.equal(after.backend_state.energy['4'].last_reading_id, receipt.readingId);
      const expected = structuredClone(before);
      expected.backend_state.energy['4'] = after.backend_state.energy['4'];
      assert.deepEqual(after, expected);
      const again = await reconcileConfirmedWorkerReceipt(target);
      assert.equal(again.alreadyQualified, true);
      assert.equal(again.unresolved, 0);
      assert.equal(writes, 1);
      assert.deepEqual(await firebase.read(''), after);
    } finally { store.close(); await firebase.close(); }

    const operateDir = path.join(dir, 'normal-operation');
    fs.mkdirSync(operateDir);
    await env.withSecurityRulesDisabled(context => context.database().ref().set(seed));
    let now = stamp;
    run = await startStage10({ mode: 'emulator', port: 0, operating: true, runId: 'four-node-operation-fixture',
      directory: operateDir, entries, history, emulatorPort, clock: () => now, monotonic: () => now });
    for (const [index, offset] of [0, 45_000, 90_000, 190_000, 235_000, 280_000].entries()) {
      now = stamp + offset;
      const responses = await Promise.all(ids.map(sid => post(run.address.port, sid, now,
        index === 0 && sid === '4' ? { voltage: 0, current: 0.03, power: 0, ambient: 0, light: 'OFF' } :
          index === 1 && sid === '4' ? { current: 0.2, power: 2.4, light: 'OFF' } : {})));
      assert.deepEqual(responses.map(item => item.status), [200, 200, 200, 200], JSON.stringify(responses));
      for (let attempt = 0; attempt < 300 && run.summary().qualified < (index + 1) * 4; attempt++) await delay(25);
      assert.equal(run.summary().qualified, (index + 1) * 4, JSON.stringify(run.summary()));
      assert.equal(run.summary().mode, 'admitting');
    }
    assert.equal(run.summary().receipts.length, 20);
    now += 1_000;
    const tooFast = await post(run.address.port, '4', now);
    assert.equal(tooFast.status, 429);
    const operated = await run.stop();
    assert.deepEqual([operated.admitted, operated.qualified, operated.unresolved, operated.emergency], [24,24,0,false]);
    assert.equal((await post(run.address.port, '4', now)).status, 403);
    let operationalRoot;
    await env.withSecurityRulesDisabled(async context => { operationalRoot = (await context.database().ref().get()).val(); });
    assert.ok(Object.values(operationalRoot.fault_report).some(f => f.streetlight_id === 4 && f.status === 'Resolved'));
    assert.ok(Object.values(operationalRoot.notification).some(n => n.notification_type === 'Fault Alert'));
    assert.ok(Object.values(operationalRoot.notification).some(n => n.notification_type === 'Resolution'));
    assert.ok(operationalRoot.energy_monthly['2026-11'].total_kwh > 0);
    assert.deepEqual(operationalRoot.streetlight['5'], seed.streetlight['5']);

    await run.shutdown();
    run = null;
    const subsetDir = path.join(dir, 'node34-operation');
    fs.mkdirSync(subsetDir);
    const subsetSeed = structuredClone(seed);
    // Inactive devices can be physically absent, without usable Firebase sign-ins.
    delete subsetSeed.device_authz['synthetic-stage10-1'];
    delete subsetSeed.device_authz['synthetic-stage10-2'];
    delete subsetSeed.streetlight['2'].last_seen;
    await env.withSecurityRulesDisabled(context => context.database().ref().set(subsetSeed));
    const subsetStart = stamp + 600_001;
    now = subsetStart;
    run = await startStage10({ mode: 'emulator', port: 0, operating: true, activeSids: ['3','4'],
      runId: 'node34-operation-fixture', directory: subsetDir, entries, history, emulatorPort,
      clock: () => now, monotonic: () => now });
    assert.deepEqual(run.summary().activeSids, ['3','4']);
    assert.equal(run.summary().bySid['1'].connectivity.state, 'TIMED_OUT');
    assert.equal(run.summary().bySid['2'].connectivity.state, 'NEVER_SEEN');
    assert.equal((await post(run.address.port, '1', now)).status, 403);
    assert.equal((await post(run.address.port, '2', now)).status, 403);
    for (const [index, offset] of [0,45_000,90_000,180_001,225_001].entries()) {
      now = subsetStart + offset;
      const responses = await Promise.all(['3','4'].map(sid => post(run.address.port, sid, now)));
      assert.deepEqual(responses.map(reply => reply.status), [200,200]);
      for (let attempt = 0; attempt < 300 && run.summary().qualified < (index + 1) * 2; attempt++) await delay(25);
      assert.equal(run.summary().qualified, (index + 1) * 2, JSON.stringify(run.summary()));
    }
    const stoppedSubset = await run.stop();
    assert.deepEqual([stoppedSubset.admitted,stoppedSubset.qualified,stoppedSubset.unresolved,stoppedSubset.emergency], [10,10,0,false]);
    assert.equal((await post(run.address.port, '4', now)).status, 403);
    let afterSubset;
    await env.withSecurityRulesDisabled(async context => { afterSubset = (await context.database().ref().get()).val(); });
    for (const sid of ['1','2']) {
      assert.deepEqual(afterSubset.streetlight[sid], subsetSeed.streetlight[sid]);
      assert.equal(afterSubset.sensor_reading[sid], undefined);
    }
    for (const sid of ['3','4']) {
      assert.equal(Object.keys(afterSubset.sensor_reading[sid]).length, 5);
      assert.equal(afterSubset.streetlight[sid].last_seen, new Date(now).toISOString());
      assert.ok(afterSubset.energy_monthly['2026-11'].nodes[sid].total_kwh > 0);
    }
  } finally {
    await run?.shutdown().catch(() => {});
    await env?.cleanup().catch(() => {});
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
    // Retain any failing fixture for local inspection; successful tests leave no production state.
  }
});
