'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { createNodeRegistry, DEFAULT_NODE_CATALOG } = require('../multi-node-registry.cjs');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { LIMITS, HISTORY_SOURCES, Stage10Store, inspectRecoveryLedger } = require('./four-node-store.cjs');
const { validateLiveApproval, REQUIRED } = require('./live-approval-four-node.cjs');
const { credentialPaths, UIDS, SIDS } = require('./production-readiness-four-node.cjs');
const { startStage10, startSecureStaging } = require('./pilot-runtime-four-node.cjs');
const { watchOriginProcess, recoverHost } = require('./windows-four-node.cjs');
const { qualifyReceipt } = require('../stage10-runtime/stage10-workers.cjs');

test('receipt recovery notices follow the fault worker role policy', async () => {
  const row = { streetlight_id: 2, timestamp: '2026-12-03T18:33:36.000Z', reading_id: 'r_100_aabbccdd',
    voltage: 12, current: 1.2, power_consumption: 14.4, ambient_light: 1, light_status: 'ON' };
  const root = {
    sensor_reading: { 2: { [row.reading_id]: row } },
    streetlight: { 2: { streetlight_id: 2, pole_number: 'P-002', status: 'Offline', last_seen: row.timestamp } },
    fault_report: { f501: { streetlight_id: 2, fault_type: 'Node Offline', status: 'Pending' } },
    backend_state: { fault: { nodes: { 2: { phase: 'applied', sequence: 40 } } } },
    user: {
      super: { status: 'Active', role: 'super' },
      electrician: { status: 'Active', role: 'electrician' },
      legacy: { status: 'Active' },
      admin: { status: 'Active', role: 'admin' },
      finance: { status: 'Active', role: 'finance' },
      inactive: { status: 'Deactivated', role: 'electrician' },
    },
  };
  const stopBeforeWrites = new Error('Stop before writes');
  await assert.rejects(qualifyReceipt({
    entry: { sid: '2', seq: 194, row },
    store: {
      savePlan(seq, plan) {
        assert.equal(seq, 194);
        assert.equal(plan.noticeType, 'Resolution');
        assert.deepEqual(plan.recipients, ['electrician', 'legacy', 'super']);
      },
    },
    firebase: { read: async () => root },
    gate: { now: () => Date.parse(row.timestamp), check: () => { throw stopBeforeWrites; } },
  }), err => err === stopBeforeWrites);
});

test('watchdog records a silent origin cutoff and hands off to staging recovery', async () => {
  const child = spawn(process.execPath, ['-e', 'process.send({kind:"ready"});setInterval(()=>{},1000)'],
    { stdio: ['ignore','ignore','ignore','ipc'], windowsHide: true });
  const events = [];
  let recovered;
  await watchOriginProcess(child, async (pid, released) => { recovered = { pid, released }; }, () => {},
    { startMs: 5_000, silenceMs: 300, lifecycle: (kind, fields) => events.push({ kind, ...fields }) });
  assert.deepEqual(recovered, { pid: child.pid, released: false });
  assert.equal(events[0].kind, 'watchdog_cutoff');
  assert.equal(events[0].reason, 'heartbeat_timeout');
  assert.equal(events[1].kind, 'origin_exited');
  assert.equal(events[1].watchdogReason, 'heartbeat_timeout');
});

test('loss of the scheduled host cuts off the origin before recovery', async () => {
  const child = spawn(process.execPath, ['-e', 'process.send({kind:"ready"});setInterval(()=>process.send({kind:"heartbeat"}),25)'],
    { stdio: ['ignore','ignore','ignore','ipc'], windowsHide: true });
  const events = [];
  let hostPresent = true;
  let recovered = false;
  setTimeout(() => { hostPresent = false; }, 100);
  await watchOriginProcess(child, async () => { recovered = true; }, () => {}, {
    startMs: 1000, silenceMs: 1000, hostAlive: () => hostPresent,
    lifecycle: (kind, fields) => events.push({ kind, ...fields }),
  });
  assert.equal(recovered, true);
  assert.equal(events[0].kind, 'watchdog_cutoff');
  assert.equal(events[0].reason, 'scheduled_host_lost');
  assert.equal(events[1].kind, 'origin_exited');
});

test('recovery ledger inspection is SQLite-consistent and read-only', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-four-node-ledger-inspect-'));
  const file = path.join(directory, 'four-node.sqlite');
  const runId = 'four-node-ledger-inspect';
  const row = { streetlight_id: 3, timestamp: '2026-11-30T08:00:00.000Z', reading_id: 'r_100_aabbccdd',
    voltage: 12, current: 1.2, power_consumption: 14.4, ambient_light: 1, light_status: 'ON' };
  const store = new Stage10Store(file);
  try {
    store.provision({ deviceId: DEFAULT_NODE_CATALOG['3'].deviceId, logicalNode: 'node003', sid: '3',
      keyId: DEFAULT_NODE_CATALOG['3'].keyId, version: '1' });
    store.begin(runId, Date.parse(row.timestamp));
    store.db.prepare(`INSERT INTO requests(device_id,request_id,sid,reading_id,key_id,version,digest,body,state)
      VALUES(?,?,?,?,?,?,?,?,'COMPLETE')`).run(DEFAULT_NODE_CATALOG['3'].deviceId, 'a'.repeat(32), '3', row.reading_id,
      DEFAULT_NODE_CATALOG['3'].keyId, '1', 'b'.repeat(64), JSON.stringify(row));
    store.db.prepare("INSERT INTO phase60_receipts(run_id,device_id,sid,request_id,outcome,worker) VALUES(?,?,?,?,?,'WAITING')")
      .run(runId, DEFAULT_NODE_CATALOG['3'].deviceId, '3', 'a'.repeat(32), 'CONFIRMED');
    const seq = store.db.prepare('SELECT seq FROM phase60_receipts WHERE run_id=?').get(runId).seq;
    store.db.prepare('INSERT INTO stage10_progress(seq,sent) VALUES(?,1)').run(seq);
  } finally { store.close(); }
  const before = fs.readFileSync(file);
  const result = inspectRecoveryLedger(file, runId);
  assert.equal(result.open, true);
  assert.equal(result.pending.length, 1);
  assert.equal(result.pending[0].sid, '3');
  assert.equal(result.pending[0].sent, 1);
  assert.deepEqual(JSON.parse(result.pending[0].body), row);
  assert.deepEqual(fs.readFileSync(file), before);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('a replacement host restores 403, checks the crashed ledger and honors STOP without reopening production', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-four-node-recovery-'));
  const runId = 'four-node-offline-recovery';
  const config = { directory, runId, releaseFile: path.join(directory, `${runId}.release`) };
  const lock = path.join(directory, 'origin.lock');
  const status = path.join(directory, `${runId}.status.json`);
  const ledgerFile = path.join(directory, 'four-node.sqlite');
  const ledger = new Stage10Store(ledgerFile);
  ledger.begin(runId, Date.now());
  ledger.close();
  const origin = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true });
  await once(origin, 'spawn');
  fs.writeFileSync(lock, JSON.stringify({ runId, pid: origin.pid, token: 'a'.repeat(36) }));
  const entries = SIDS.map(sid => ({ sid, expectedUid: `synthetic-stage10-${sid}`, hmacKey: Buffer.alloc(32, Number(sid)) }));
  let port;
  let starts = 0;
  const options = { async start() {
    starts++;
    const stage = await startSecureStaging(createNodeRegistry(entries), directory, runId, { port: 0 });
    port = stage.port;
    return stage;
  }, reconcile() {
    const { open, pending } = inspectRecoveryLedger(ledgerFile, runId);
    return { openRun: open, unresolved: pending.length };
  } };
  let running;
  try {
    await assert.rejects(recoverHost(config, options), /still running/);
    const exited = once(origin, 'exit');
    origin.kill();
    await exited;
    running = recoverHost(config, options);
    running.catch(() => {});
    for (let i = 0; i < 80 && (!port || !fs.existsSync(status)); i++) await delay(25);
    assert.ok(port);
    const reading = { streetlight_id: 1, timestamp: new Date().toISOString(), reading_id: `r_${Date.now()}_aabbccdd`,
      voltage: 12, current: 1.2, power_consumption: 14.4, ambient_light: 1, light_status: 'ON' };
    const body = protocol.canonicalPayload(reading);
    const node = DEFAULT_NODE_CATALOG['1'];
    const meta = { method: 'POST', path: protocol.PATH, audience: protocol.AUDIENCE, deviceId: node.deviceId,
      keyId: node.keyId, version: '1', timestamp: reading.timestamp, requestId: 'a'.repeat(32), nonce: 'b'.repeat(32) };
    meta.signature = protocol.mac(entries[0].hmacKey, meta, protocol.sha(Buffer.from(body)));
    const response = await new Promise((resolve, reject) => {
      const request = http.request({ hostname: '127.0.0.1', port, path: protocol.PATH, method: 'POST', agent: false,
        signal: AbortSignal.timeout(4000), headers: { 'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)), 'x-forwarded-proto': 'https',
          'cf-ray': 'a61d4f917c7490e4-HKG', 'x-lg-device-id': meta.deviceId, 'x-lg-key-id': meta.keyId,
          'x-lg-key-version': meta.version, 'x-lg-timestamp': meta.timestamp, 'x-lg-request-id': meta.requestId,
          'x-lg-nonce': meta.nonce, 'x-lg-signature': meta.signature } }, incoming => {
        const chunks = [];
        incoming.on('data', chunk => chunks.push(chunk));
        incoming.on('end', () => resolve({ status: incoming.statusCode, body: JSON.parse(Buffer.concat(chunks)) }));
      });
      request.on('error', reject);
      request.end(body);
    });
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'staging_telemetry_disabled');
    const staged = JSON.parse(fs.readFileSync(status, 'utf8'));
    assert.equal(staged.unresolved, 0);
    assert.equal(staged.recovery.openRun, true);
    fs.writeFileSync(config.releaseFile, '');
    await running;
    await recoverHost(config, options);
    assert.equal(starts, 1);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(JSON.parse(fs.readFileSync(status, 'utf8')).mode, 'released');
  } finally {
    if (!origin.exitCode && !origin.signalCode) origin.kill();
    if (!fs.existsSync(config.releaseFile)) fs.writeFileSync(config.releaseFile, '');
    await running?.catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('four-node gate requires separate live approval, exact limits and complete replay history', async () => {
  assert.deepEqual(LIMITS, { perNode: 2, total: 8, admissionMs: 180_000, drainMs: 30_000 });
  assert.deepEqual(HISTORY_SOURCES, ['phase58b-phase59b', 'stage7-stage8', 'stage10-qualified']);
  assert.deepEqual(SIDS, ['1', '2', '3', '4']);
  assert.equal(new Set(Object.values(UIDS)).size, 4);
  const now = Date.parse('2026-11-29T00:00:00.000Z');
  const runId = 'four-node-offline-gate';
  const ref = 'FOUR-NODE-LIVE-20261129-TEST';
  const document = { issuedUtc: new Date(now - 1000).toISOString(), expiresUtc: new Date(now + 300_000).toISOString(),
    approvalReference: ref, runId, scope: 'four-node-production', sids: SIDS, total: 8, perSid: 2,
    admissionSeconds: 180, drainSeconds: 30, gprs: 'DISARMED', sms: 'DISARMED',
    gates: Object.fromEntries(REQUIRED.map(gate => [gate, 'PASS'])), replayFolder: `history-${'a'.repeat(32)}` };
  assert.equal(validateLiveApproval(document, runId, ref, now), now + 300_000);
  const operationRef = 'FOUR-NODE-OPERATE-20261130-TEST';
  const operation = { ...document, approvalReference: operationRef, scope: 'four-node-operation',
    total: null, perSid: null, admissionSeconds: null, gprs: 'ARMED' };
  assert.equal(validateLiveApproval(operation, runId, operationRef, now), now + 300_000);
  assert.equal(validateLiveApproval({ ...operation, sids: ['3','4'] }, runId, operationRef, now), now + 300_000);
  assert.equal(validateLiveApproval({ ...operation, sids: ['3','4'], sms: 'ARMED' }, runId, operationRef, now), now + 300_000);
  for (const change of [{ gprs: 'DISARMED' }, { sms: 'ARMED' }, { admissionSeconds: 180 },
    { sids: [] }, { sids: ['4','3'] }, { sids: ['3','3'] }, { sids: ['3','5'] }, { sids: [3,4] }]) {
    assert.throws(() => validateLiveApproval({ ...operation, ...change }, runId, operationRef, now));
  }
  assert.throws(() => validateLiveApproval({ ...operation, approvalReference: ref }, runId, ref, now));
  const node34 = { ...document, scope: 'node34-production', sids: ['3', '4'], total: 4 };
  assert.equal(validateLiveApproval(node34, runId, ref, now), now + 300_000);
  assert.throws(() => validateLiveApproval({ ...node34, sms: 'ARMED' }, runId, ref, now));
  assert.throws(() => validateLiveApproval({ ...node34, total: 8 }, runId, ref, now));
  const sequentialRef = 'NODE34-SEQUENTIAL-PRODUCTION-20261130-02';
  const sequential = { ...node34, approvalReference: sequentialRef, scope: 'node34-sequential', total: 2, perSid: 1 };
  assert.equal(validateLiveApproval(sequential, runId, sequentialRef, now), now + 300_000);
  for (const change of [{ perSid: 2 }, { total: 4 }, { scope: 'node34-production' }, { sids: ['1','2','3','4'] }]) {
    assert.throws(() => validateLiveApproval({ ...sequential, ...change }, runId, sequentialRef, now));
  }
  assert.throws(() => validateLiveApproval({ ...sequential, approvalReference: ref }, runId, ref, now));
  const node4Ref = 'NODE4-RECEIPT-PRODUCTION-20261130-03';
  const node4 = { ...sequential, approvalReference: node4Ref, scope: 'node4-receipt', sids: ['4'], total: 1 };
  assert.equal(validateLiveApproval(node4, runId, node4Ref, now), now + 300_000);
  for (const change of [{ total: 2 }, { perSid: 2 }, { sids: ['3'] }, { sids: ['3','4'] }]) {
    assert.throws(() => validateLiveApproval({ ...node4, ...change }, runId, node4Ref, now));
  }
  for (const change of [{ total: 4 }, { sids: ['1', '2'] }, { scope: 'stage10-production' },
    { gates: { ...document.gates, firebase: 'FAIL' } }, { expiresUtc: new Date(now + 179_000).toISOString() }]) {
    assert.throws(() => validateLiveApproval({ ...document, ...change }, runId, ref, now));
  }
  const base = path.join(os.tmpdir(), 'lg-private-layout');
  const files = credentialPaths(base);
  for (const sid of SIDS) {
    assert.ok(files.nodes[sid].auth.endsWith(`node${sid}-firebase-auth.json`));
    assert.ok(files.nodes[sid].hmac.endsWith(`node${sid}-hmac.hex`));
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-four-node-gate-'));
  const ledger = new Stage10Store(path.join(temp, 'qualification.sqlite'));
  try { assert.throws(() => ledger.importHistory([], { bySid: () => null }), /Incomplete replay inventory/); }
  finally { ledger.close(); }
  const sequentialLimits = { ...LIMITS, total: 2, perNode: 1 };
  const sequentialLedger = new Stage10Store(path.join(temp, 'sequential.sqlite'), sequentialLimits);
  try { assert.deepEqual(sequentialLedger.limits, sequentialLimits); }
  finally { sequentialLedger.close(); }
  const entries = SIDS.map(sid => ({ sid, expectedUid: `synthetic-stage10-${sid}`, hmacKey: Buffer.alloc(32, Number(sid)) }));
  await assert.rejects(startStage10({ mode: 'emulator', runId, directory: temp, entries, history: [], emulatorPort: 0 }),
    /Incomplete replay inventory/);
  assert.equal(fs.existsSync(path.join(temp, 'origin.lock')), false);
  const denied = spawnSync(process.execPath, [path.join(__dirname, 'windows-four-node.cjs'), 'supervisor', runId, ref],
    { encoding: 'utf8', timeout: 5000 });
  assert.equal(denied.status, 1, 'An unissued live permit must fail before startup');
  assert.equal(fs.existsSync(path.join(temp, 'origin.lock')), false);
});

test('isolated staging returns HTTP 403 and releases its exclusive origin', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-four-node-staging-'));
  const entries = SIDS.map(sid => ({ sid, expectedUid: `synthetic-stage10-${sid}`, hmacKey: Buffer.alloc(32, Number(sid)) }));
  const registry = createNodeRegistry(entries);
  const { openAudit } = require('../stage10-runtime/diagnostics/persistent-audit.cjs');
  const auditFile = path.join(temp, 'test-ingress.jsonl');
  const audit = openAudit(auditFile, 'four-node-staging-test');
  const staged = await startSecureStaging(registry, temp, 'four-node-staging-test', {
    port: 0,
    traceHttp: true,
    log: event => audit.record({ ...event, kind: 'gateway' }),
  });
  try {
    const now = Date.now();
    const row = { streetlight_id: 1, timestamp: new Date(now).toISOString(), reading_id: `r_${now}_aabbccdd`,
      voltage: 12, current: 1.2, power_consumption: 14.4, ambient_light: 1, light_status: 'ON' };
    const body = protocol.canonicalPayload(row);
    const node = DEFAULT_NODE_CATALOG['1'];
    const meta = { method: 'POST', path: protocol.PATH, audience: protocol.AUDIENCE, deviceId: node.deviceId,
      keyId: node.keyId, version: '1', timestamp: row.timestamp, requestId: 'a'.repeat(32), nonce: 'b'.repeat(32) };
    meta.signature = protocol.mac(entries[0].hmacKey, meta, protocol.sha(Buffer.from(body)));
    const response = await new Promise((resolve, reject) => {
      const request = http.request({ hostname: '127.0.0.1', port: staged.port, path: protocol.PATH, method: 'POST', agent: false,
        signal: AbortSignal.timeout(4000), headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
          'x-forwarded-proto': 'https', 'x-lg-device-id': meta.deviceId, 'x-lg-key-id': meta.keyId,
          'x-lg-key-version': meta.version, 'x-lg-timestamp': meta.timestamp,
          'cf-ray': 'a61d4f917c7490e4-HKG',
          'x-lg-request-id': meta.requestId, 'x-lg-nonce': meta.nonce, 'x-lg-signature': meta.signature } }, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) }));
      });
      request.on('error', reject); request.end(body);
    });
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'staging_telemetry_disabled');
    const rawAudit = fs.readFileSync(auditFile, 'utf8');
    const trace = rawAudit.trim().split('\n').map(JSON.parse).filter(row => row.requestId === meta.requestId);
    assert.deepEqual(trace.map(row => row.kind), ['request_received', 'request_rejected', 'response_finished']);
    assert.equal(trace[2].http, 403);
    assert.equal(trace[2].cfRay, 'a61d4f917c7490e4-HKG');
    assert.equal(rawAudit.includes(meta.nonce), false);
    assert.equal(rawAudit.includes(meta.signature), false);
  } finally { await staged.close(); audit.close(); }
  assert.equal(fs.existsSync(path.join(temp, 'origin.lock')), false);
  const probe = net.createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(staged.port, '127.0.0.1', resolve));
  await new Promise(resolve => probe.close(resolve));
});
