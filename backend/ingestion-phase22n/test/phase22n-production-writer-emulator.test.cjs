'use strict';

// Phase 22N Production Node 1 WSS Writer & Ingress Runner Verification Suite
// (Local Loopback Firebase RTDB Emulator ONLY — ZERO live production egress).

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { createRequire } = require('node:module');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { after, before, beforeEach, test } = require('node:test');

const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const loadPhase7 = createRequire(path.join(phase7Dir, 'package.json'));
const protocol = require(path.join(phase7Dir, 'src/protocol.cjs'));
const sdk = loadPhase7('firebase/database');
const { initializeTestEnvironment } = loadPhase7('@firebase/rules-unit-testing');

const {
  createProductionNode1DeviceAuthzWriter,
} = require('../src/production-node1-wss-writer.cjs');
const {
  startPhase22nIngressRuntime,
} = require('../src/run-phase22n-ingress.cjs');
const { STAGING_PROBE_PATH } = require('../src/phase22n-https-ingress.cjs');
const { createTelemetryWindow } = require('../src/bounded-telemetry-window.cjs');

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

const PROJECT = 'demo-luminagrid-phase22n-node1';
const HOST = '127.0.0.1';
const TEMP_ROOT = fs.realpathSync(os.tmpdir());

const PUBLISHED_DEVICE_AUTHZ_RULES = JSON.stringify({
  rules: {
    '.read': false,
    '.write': false,
    streetlight: {
      '.read': "auth != null && root.child('authz').child(auth.uid).child('status').val() == 'Active'",
      $sid: {
        last_seen: {
          '.write': "auth != null && newData.exists() && root.child('device_authz').child(auth.uid).child('status').val() == 'Active' && root.child('device_authz').child(auth.uid).child('streetlight_key').val() == $sid && root.child('streetlight').child($sid).exists()",
          '.validate': 'newData.isString()',
        },
      },
    },
    sensor_reading: {
      '.read': "auth != null && root.child('authz').child(auth.uid).child('status').val() == 'Active'",
      $sid: {
        $rid: {
          '.write': "auth != null && !data.exists() && newData.exists() && root.child('device_authz').child(auth.uid).child('status').val() == 'Active' && root.child('device_authz').child(auth.uid).child('streetlight_key').val() == $sid && root.child('streetlight').child($sid).exists()",
          '.validate': "newData.hasChildren(['current','voltage','ambient_light','power_consumption','timestamp'])",
          current: { '.validate': 'newData.isNumber()' },
          voltage: { '.validate': 'newData.isNumber()' },
          ambient_light: { '.validate': 'newData.isNumber()' },
          power_consumption: { '.validate': 'newData.isNumber()' },
          light_status: { '.validate': "newData.val() == 'ON' || newData.val() == 'OFF'" },
          timestamp: { '.validate': 'newData.isString()' },
          reading_id: { '.validate': 'newData.isString()' },
          streetlight_id: { '.validate': 'newData.isString() || newData.isNumber()' },
          $other: { '.validate': false },
        },
      },
    },
  },
}, null, 2);

let sandbox;
let emulator;
let emulatorPort;
let testEnv;

async function assignPort() {
  const srv = net.createServer().listen(0, HOST);
  await once(srv, 'listening');
  const { port } = srv.address();
  await new Promise((resolve, reject) => srv.close(err => err ? reject(err) : resolve()));
  return port;
}

async function asAdmin(fn) {
  let out;
  await testEnv.withSecurityRulesDisabled(async ctx => {
    out = await fn(ctx.database());
  });
  return out;
}

function postLoopback(port, reqPath, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method: 'POST',
      headers: { ...headers, 'content-length': String(Buffer.byteLength(bodyStr, 'utf8')) },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    req.on('error', reject);
    req.end(bodyStr);
  });
}

function signRequest(keyBuf, reqPath, deviceId, keyId, ts, nonce, reqId, bodyStr) {
  const meta = {
    method: 'POST',
    path: reqPath,
    audience: protocol.AUDIENCE,
    deviceId,
    keyId,
    version: '1',
    timestamp: ts,
    nonce,
    requestId: reqId,
  };
  const sig = protocol.mac(keyBuf, meta, protocol.sha(Buffer.from(bodyStr, 'utf8')));
  return {
    'content-type': 'application/json',
    'x-lg-device-id': deviceId,
    'x-lg-key-id': keyId,
    'x-lg-key-version': '1',
    'x-lg-timestamp': ts,
    'x-lg-nonce': nonce,
    'x-lg-request-id': reqId,
    'x-lg-signature': sig,
    'x-forwarded-proto': 'https',
    'x-forwarded-for': '203.0.113.10',
    'cf-connecting-ip': '203.0.113.10',
    'cf-ray': 'test-MNL',
  };
}

before(async () => {
  sandbox = fs.mkdtempSync(path.join(TEMP_ROOT, 'LuminaGrid-Phase22N-ProdWriter-'));
  const java = 'C:/Program Files/Android/openjdk/jdk-21.0.8/bin/java.exe';
  const jar = path.join(os.tmpdir(), 'LuminaGrid-Phase6-Emulators/firebase-database-emulator-v4.11.2.jar');
  assert.ok(fs.existsSync(java) && fs.existsSync(jar), 'Cached JDK and local RTDB emulator JAR required');

  emulatorPort = await assignPort();
  emulator = spawn(
    java,
    ['-jar', jar, '--host', HOST, '--port', String(emulatorPort), '--single_project_mode', 'Error'],
    {
      cwd: sandbox,
      stdio: 'ignore',
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, TEMP: sandbox, TMP: sandbox },
    },
  );
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`http://${HOST}:${emulatorPort}/.json?ns=${PROJECT}`, { signal: AbortSignal.timeout(300) });
      testEnv = await initializeTestEnvironment({
        projectId: PROJECT,
        database: { host: HOST, port: emulatorPort, rules: PUBLISHED_DEVICE_AUTHZ_RULES },
      });
      return;
    } catch (err) {
      if (err.name !== 'TimeoutError' && err.cause?.code !== 'ECONNREFUSED') throw err;
      await sleep(100);
    }
  }
  throw new Error('Timed out waiting for local RTDB emulator');
});

beforeEach(async () => {
  await testEnv.clearDatabase();
  await asAdmin(async db => {
    await sdk.set(sdk.ref(db, '/'), {
      streetlight: {
        '1': { streetlight_id: 1, node_id: 'node001', status: 'Active' },
        '2': { streetlight_id: 2, node_id: 'node002', status: 'Active' },
      },
      device_authz: {
        'device-node001': { status: 'Active', streetlight_key: '1', node_id: 'node001' },
      },
    });
  });
});

after(async () => {
  try { await testEnv?.cleanup(); } catch {}
  if (emulator && emulator.exitCode === null) {
    const exited = once(emulator, 'close').catch(() => {});
    try { emulator.kill(); } catch {}
    await Promise.race([exited, sleep(1500)]);
  }
  if (sandbox && fs.existsSync(sandbox)) {
    try { fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('1. Production Node 1 writer fails closed by default (zero live writes permitted without double opt-in)', () => {
  assert.throws(
    () => createProductionNode1DeviceAuthzWriter({}),
    { code: 'live_production_writes_blocked' },
  );
  assert.throws(
    () => createProductionNode1DeviceAuthzWriter({ allowLiveProductionWrites: true }),
    { code: 'live_production_writes_blocked' },
  );
  const src = fs.readFileSync(path.resolve(__dirname, '../src/production-node1-wss-writer.cjs'), 'utf8');
  assert.equal(/firebase-admin/i.test(src.replace(/\/\/.*$/gm, '')), false);
});

test('Bounded window reserves one active delivery, bars new SDK writes at deadline, and closes after ambiguity', () => {
  let wall = 1000;
  let monotonic = 0;
  const record = {sid: '1', device_id: 'lg22-node001', request_id: 'test', reading_id: 'r_1_aa'};
  const window = createTelemetryWindow({expiresAt: 181000, wall: () => wall, monotonic: () => monotonic});
  assert.throws(() => createTelemetryWindow({expiresAt: 181001, wall: () => wall}));
  const finish = window.admit(record);
  assert.throws(() => window.admit({...record, request_id: 'another'}));
  window.assertLeafWrite();
  wall = 500;
  monotonic = 180000;
  assert.throws(() => window.assertLeafWrite(), /bounded_admission_closed/);
  finish(false);
  assert.deepEqual(window.state(), {expiresAt: 181000, targetCommits: 2, admitted: 1, committed: 0, inFlight: false, closedReason: 'deadline'});

  const failed = createTelemetryWindow({expiresAt: 1000, wall: () => 0});
  failed.admit(record)(false);
  assert.equal(failed.canAdmit(), false);
  assert.equal(failed.state().closedReason, 'unconfirmed_delivery');
});

test('2. run-phase22n-ingress.cjs --mode staging commits STAGING_PROBE and REJECTS /v1/device/telemetry (403)', async () => {
  const keyHex = crypto.randomBytes(32).toString('hex');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const hmacFile = path.join(sandbox, 'staging-hmac.hex');
  const receiptLog = path.join(sandbox, 'staging-receipts.jsonl');
  const ledgerPath = path.join(sandbox, 'staging.sqlite');
  fs.writeFileSync(hmacFile, keyHex, 'utf8');

  const rt = await startPhase22nIngressRuntime({
    mode: 'staging',
    port: 0,
    hmacFile,
    receiptLog,
    ledgerPath,
    allowLiveProductionWrites: false,
    emulatorPort: null,
  });

  try {
    const nowIso = new Date().toISOString();
    const probeReqId = crypto.randomBytes(16).toString('hex');
    const probeBody = JSON.stringify({ probe: 'phase22n_connectivity', streetlight_id: 1, timestamp: nowIso });
    const probeHdrs = signRequest(
      keyBuf, STAGING_PROBE_PATH, 'lg22-node001', 'k_node001_v1',
      nowIso, crypto.randomBytes(16).toString('hex'), probeReqId, probeBody,
    );
    const rProbe = await postLoopback(rt.addr.port, STAGING_PROBE_PATH, probeHdrs, probeBody);
    assert.equal(rProbe.status, 200);
    assert.equal(rProbe.body.code, 'committed');
    assert.equal(rProbe.body.request_id, probeReqId);

    // Production telemetry MUST be rejected in staging mode!
    const telBody = protocol.canonicalPayload({
      current: 1.8, voltage: 12.0, ambient_light: 1, power_consumption: 21.6,
      light_status: 'ON', timestamp: nowIso, reading_id: 'r_2201_aa01', streetlight_id: 1,
    });
    const telHdrs = signRequest(
      keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1',
      nowIso, crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'), telBody,
    );
    const rTel = await postLoopback(rt.addr.port, protocol.PATH, telHdrs, telBody);
    assert.equal(rTel.status, 403);
    assert.equal(rTel.body.code, 'staging_telemetry_disabled');

    // Verify receipt log captured requestId without leaking HMAC secret!
    const logTxt = fs.readFileSync(receiptLog, 'utf8');
    assert.ok(logTxt.includes(probeReqId));
    assert.equal(logTxt.includes(keyHex), false);
  } finally {
    await rt.shutdown();
  }
});

test('3. run-phase22n-ingress.cjs --mode live-node1 writes ONLY Node 1 sensor_reading/1 & streetlight/1/last_seen via Firebase Emulator Rules', async () => {
  const keyHex = crypto.randomBytes(32).toString('hex');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const hmacFile = path.join(sandbox, 'live-hmac.hex');
  const receiptLog = path.join(sandbox, 'live-receipts.jsonl');
  const ledgerPath = path.join(sandbox, 'live.sqlite');
  fs.writeFileSync(hmacFile, keyHex, 'utf8');

  const rt = await startPhase22nIngressRuntime({
    mode: 'live-node1',
    port: 0,
    hmacFile,
    receiptLog,
    ledgerPath,
    allowLiveProductionWrites: false,
    emulatorPort,
    emulatorProjectId: PROJECT,
  });

  try {
    const nowIso = new Date().toISOString();
    const reqId = crypto.randomBytes(16).toString('hex');
    const telBody = protocol.canonicalPayload({
      current: 1.75, voltage: 12.10, ambient_light: 1, power_consumption: 21.18,
      light_status: 'ON', timestamp: nowIso, reading_id: 'r_2201_b2c3', streetlight_id: 1,
    });
    const telHdrs = signRequest(
      keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1',
      nowIso, crypto.randomBytes(16).toString('hex'), reqId, telBody,
    );
    const rTel = await postLoopback(rt.addr.port, protocol.PATH, telHdrs, telBody);
    assert.equal(rTel.status, 200, JSON.stringify(rTel));
    assert.equal(rTel.body.code, 'committed');
    assert.equal(rTel.body.request_id, reqId);

    // Verify Node 2 is rejected at the ingress layer!
    const n2Body = protocol.canonicalPayload({
      current: 1.75, voltage: 12.10, ambient_light: 1, power_consumption: 21.18,
      light_status: 'ON', timestamp: nowIso, reading_id: 'r_2202_d4e5', streetlight_id: 2,
    });
    const n2Hdrs = signRequest(
      keyBuf, protocol.PATH, 'lg22-node002', 'k_node002_v1',
      nowIso, crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'), n2Body,
    );
    const rN2 = await postLoopback(rt.addr.port, protocol.PATH, n2Hdrs, n2Body);
    assert.equal(rN2.status, 403);
    assert.equal(rN2.body.code, 'node1_only_restricted');

    // Verify exact data persisted to Firebase RTDB Emulator under /sensor_reading/1 & /streetlight/1/last_seen!
    const storedReading = await asAdmin(async db => (await sdk.get(sdk.ref(db, 'sensor_reading/1/r_2201_b2c3'))).val());
    const storedHeartbeat = await asAdmin(async db => (await sdk.get(sdk.ref(db, 'streetlight/1/last_seen'))).val());
    const storedNode2 = await asAdmin(async db => (await sdk.get(sdk.ref(db, 'sensor_reading/2'))).val());

    assert.equal(storedReading.streetlight_id, 1);
    assert.equal(storedReading.voltage, 12.1);
    assert.equal(storedReading.current, 1.75);
    assert.equal(storedReading.power_consumption, 21.18);
    assert.equal(storedReading.light_status, 'ON');
    assert.equal(storedReading.timestamp, nowIso);
    assert.equal(storedHeartbeat, nowIso);
    assert.equal(storedNode2, null);
  } finally {
    await rt.shutdown();
  }
});

for (const targetCommits of [1, 2]) {
test(`Bounded runtime closes at ${targetCommits} confirmed commits and cannot reuse its lease`, async () => {
  const keyBuf = crypto.randomBytes(32);
  const hmacFile = path.join(sandbox, `bounded-${targetCommits}-hmac.hex`);
  const boundedWindowFile = path.join(sandbox, `count-${targetCommits}-lease.json`);
  fs.writeFileSync(hmacFile, keyBuf.toString('hex'));
  const lease = {expiresAt: Date.now() + 180000};
  if (targetCommits === 1) lease.targetCommits = targetCommits;
  fs.writeFileSync(boundedWindowFile, JSON.stringify(lease), {flag: 'wx'});
  const options = {
    mode: 'live-node1', port: 0, hmacFile, ledgerPath: path.join(sandbox, `bounded-${targetCommits}.sqlite`),
    receiptLog: path.join(sandbox, 'bounded-receipts.jsonl'), boundedWindowFile, emulatorPort, emulatorProjectId: PROJECT,
  };
  const rt = await startPhase22nIngressRuntime(options);
  const timestamp = new Date().toISOString();
  const send = (num, tamper = false) => {
    const body = protocol.canonicalPayload({
      current: 1.5, voltage: 12, ambient_light: 1, power_consumption: 18, light_status: 'ON',
      timestamp, reading_id: 'r_46' + targetCommits + num + '_aa', streetlight_id: 1,
    });
    const headers = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1',
      timestamp, crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'), body);
    if (tamper) headers['x-lg-signature'] = '0'.repeat(64);
    return postLoopback(rt.addr.port, protocol.PATH, headers, body);
  };
  try {
    assert.equal((await send(0, true)).status, 401);
    assert.equal((await send(1)).status, 200);
    if (targetCommits === 2) assert.equal((await send(2)).status, 200);
    assert.equal((await send(targetCommits + 1)).body.code, 'staging_telemetry_disabled');
    const stored = await asAdmin(async db => (await sdk.get(sdk.ref(db, 'sensor_reading/1'))).val());
    assert.deepEqual(Object.keys(stored).sort(), Array.from({length: targetCommits},
      (_, i) => 'r_46' + targetCommits + (i + 1) + '_aa'));
    assert.equal((await asAdmin(async db => (await sdk.get(sdk.ref(db, 'streetlight/1/last_seen'))).val())), timestamp);
  } finally {
    await rt.shutdown();
  }
  await assert.rejects(startPhase22nIngressRuntime({...options, ledgerPath: path.join(sandbox, 'reuse.sqlite')}), {code: 'EEXIST'});
});
}

test('Bounded runtime expires without a supervisor and rejects authenticated telemetry before any Firebase operation', async () => {
  const keyBuf = crypto.randomBytes(32);
  const hmacFile = path.join(sandbox, 'expiry-hmac.hex');
  const boundedWindowFile = path.join(sandbox, 'time-lease.json');
  fs.writeFileSync(hmacFile, keyBuf.toString('hex'));
  fs.writeFileSync(boundedWindowFile, JSON.stringify({expiresAt: Date.now() + 800}), {flag: 'wx'});
  const rt = await startPhase22nIngressRuntime({
    mode: 'live-node1', port: 0, hmacFile, ledgerPath: path.join(sandbox, 'expiry.sqlite'),
    receiptLog: path.join(sandbox, 'expiry-receipts.jsonl'), boundedWindowFile, emulatorPort, emulatorProjectId: PROJECT,
  });
  try {
    await sleep(1050);
    const timestamp = new Date().toISOString();
    const body = protocol.canonicalPayload({
      current: 1.5, voltage: 12, ambient_light: 1, power_consumption: 18, light_status: 'ON',
      timestamp, reading_id: 'r_4620_aa', streetlight_id: 1,
    });
    const headers = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1',
      timestamp, crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'), body);
    assert.equal((await postLoopback(rt.addr.port, protocol.PATH, headers, body)).body.code, 'staging_telemetry_disabled');
    assert.equal(rt.writer.diagnostics().writesSucceeded, 0);
    assert.equal(await asAdmin(async db => (await sdk.get(sdk.ref(db, 'sensor_reading/1'))).val()), null);
  } finally {
    await rt.shutdown();
  }
});

test('4. Phase 23B calibrated ON/OFF mapping, idempotency, replay/HMAC/authz rejection, monotonic heartbeat, and zero OFF residual energy', async () => {
  const faultService = require('../../fault-service');
  const energyService = require('../../energy-service');
  const keyHex = crypto.randomBytes(32).toString('hex');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const hmacFile = path.join(sandbox, 'p23b-hmac.hex');
  const receiptLog = path.join(sandbox, 'p23b-receipts.jsonl');
  const ledgerPath = path.join(sandbox, 'p23b.sqlite');
  fs.writeFileSync(hmacFile, keyHex, 'utf8');

  const rt = await startPhase22nIngressRuntime({
    mode: 'live-node1',
    port: 0,
    hmacFile,
    receiptLog,
    ledgerPath,
    allowLiveProductionWrites: false,
    emulatorPort,
    emulatorProjectId: PROJECT,
  });

  try {
    const baseMs = Date.now() - 30_000;
    const tOn = new Date(baseMs).toISOString();
    const tOff1 = new Date(baseMs + 10_000).toISOString();
    const tOff2 = new Date(baseMs + 20_000).toISOString();
    const tOlder = new Date(baseMs - 5_000).toISOString();

    // 4a. Calibrated NIGHT ON sample (11.78 V, 2.37 A, 27.95 W, ambient_light=1, light_status=ON)
    const onReqId = crypto.randomBytes(16).toString('hex');
    const onNonce = crypto.randomBytes(16).toString('hex');
    const onBody = protocol.canonicalPayload({
      current: 2.37,
      voltage: 11.78,
      ambient_light: 1,
      power_consumption: 27.95,
      light_status: 'ON',
      timestamp: tOn,
      reading_id: 'r_2301_a1b2',
      streetlight_id: 1,
    });
    const onHdrs = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1', tOn, onNonce, onReqId, onBody);
    const rOn = await postLoopback(rt.addr.port, protocol.PATH, onHdrs, onBody);
    assert.equal(rOn.status, 200, JSON.stringify(rOn));
    assert.equal(rOn.body.code, 'committed');
    assert.equal(rOn.body.request_id, onReqId);

    // 4b. Exact retry of same request_id + nonce is idempotent (replay: true, no duplicate record)
    const rOnRetry = await postLoopback(rt.addr.port, protocol.PATH, onHdrs, onBody);
    assert.equal(rOnRetry.status, 200, JSON.stringify(rOnRetry));
    assert.equal(rOnRetry.body.code, 'committed');
    assert.equal(rOnRetry.body.replay, true);

    // 4c. Reused nonce with a new request_id MUST be rejected (replay protection)
    const replayReqId = crypto.randomBytes(16).toString('hex');
    const replayBody = protocol.canonicalPayload({
      current: 2.37,
      voltage: 11.78,
      ambient_light: 1,
      power_consumption: 27.95,
      light_status: 'ON',
      timestamp: tOn,
      reading_id: 'r_2301_a1b3',
      streetlight_id: 1,
    });
    const replayHdrs = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1', tOn, onNonce, replayReqId, replayBody);
    const rReplay = await postLoopback(rt.addr.port, protocol.PATH, replayHdrs, replayBody);
    assert.ok(rReplay.status === 409 || rReplay.status === 401, `Expected replay rejection, got ${rReplay.status}`);

    // 4d. Tampered HMAC signature MUST be rejected (401)
    const badSigHdrs = { ...onHdrs, 'x-lg-request-id': crypto.randomBytes(16).toString('hex'), 'x-lg-nonce': crypto.randomBytes(16).toString('hex'), 'x-lg-signature': '0'.repeat(64) };
    const rBadSig = await postLoopback(rt.addr.port, protocol.PATH, badSigHdrs, onBody);
    assert.equal(rBadSig.status, 401);

    // 4e. Cross-node payload (sid=2 signed by lg22-node001) MUST be rejected
    const crossBody = protocol.canonicalPayload({
      current: 2.37,
      voltage: 11.78,
      ambient_light: 1,
      power_consumption: 27.95,
      light_status: 'ON',
      timestamp: tOn,
      reading_id: 'r_2302_c3d4',
      streetlight_id: 2,
    });
    const crossHdrs = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1', tOn, crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'), crossBody);
    const rCross = await postLoopback(rt.addr.port, protocol.PATH, crossHdrs, crossBody);
    assert.ok(rCross.status === 403 || rCross.status === 409, `Expected cross-node rejection, got ${rCross.status}`);

    // 4f. Calibrated DAYLIGHT OFF samples (0.44 V, 0.08 A, 0.04 W residual, ambient_light=0, light_status=OFF)
    // Verify original measured residual values are preserved verbatim in Firebase (no fabricated zeroing).
    for (const [rid, ts] of [['r_2301_0ff1', tOff1], ['r_2301_0ff2', tOff2]]) {
      const offBody = protocol.canonicalPayload({
        current: 0.08,
        voltage: 0.44,
        ambient_light: 0,
        power_consumption: 0.04,
        light_status: 'OFF',
        timestamp: ts,
        reading_id: rid,
        streetlight_id: 1,
      });
      const offHdrs = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1', ts, crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'), offBody);
      const rOff = await postLoopback(rt.addr.port, protocol.PATH, offHdrs, offBody);
      assert.equal(rOff.status, 200, JSON.stringify(rOff));
      assert.equal(rOff.body.code, 'committed');
    }

    // 4g. Older timestamp accepted as distinct reading MUST NOT regress streetlight/1/last_seen
    const olderBody = protocol.canonicalPayload({
      current: 2.37,
      voltage: 11.78,
      ambient_light: 1,
      power_consumption: 27.95,
      light_status: 'ON',
      timestamp: tOlder,
      reading_id: 'r_2301_01d1',
      streetlight_id: 1,
    });
    const olderHdrs = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1', tOlder, crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'), olderBody);
    const rOlder = await postLoopback(rt.addr.port, protocol.PATH, olderHdrs, olderBody);
    assert.equal(rOlder.status, 200, JSON.stringify(rOlder));

    // Verify exact Firebase RTDB records under sensor_reading/1 and streetlight/1/last_seen
    const allReadings = await asAdmin(async db => (await sdk.get(sdk.ref(db, 'sensor_reading/1'))).val());
    const storedHeartbeat = await asAdmin(async db => (await sdk.get(sdk.ref(db, 'streetlight/1/last_seen'))).val());
    const storedNode2 = await asAdmin(async db => (await sdk.get(sdk.ref(db, 'sensor_reading/2'))).val());

    assert.equal(storedNode2, null);
    assert.equal(storedHeartbeat, tOff2, 'Heartbeat must advance monotonically and never regress to older timestamp');
    assert.deepEqual(allReadings.r_2301_a1b2, {
      voltage: 11.78,
      current: 2.37,
      power_consumption: 27.95,
      ambient_light: 1,
      light_status: 'ON',
      timestamp: tOn,
      reading_id: 'r_2301_a1b2',
      streetlight_id: 1,
    });
    assert.deepEqual(allReadings.r_2301_0ff1, {
      voltage: 0.44,
      current: 0.08,
      power_consumption: 0.04,
      ambient_light: 0,
      light_status: 'OFF',
      timestamp: tOff1,
      reading_id: 'r_2301_0ff1',
      streetlight_id: 1,
    });

    // Verify fault classification & OFF-state residual energy handling on exact stored Firebase rows
    assert.equal(faultService.classifyHardwareState(allReadings.r_2301_a1b2), 'NORMAL');
    assert.equal(faultService.classifyHardwareState(allReadings.r_2301_0ff1), 'DAYLIGHT');

    const offBoot = energyService.planIntervals(null, [{ key: 'r_2301_0ff1', ...allReadings.r_2301_0ff1 }], baseMs + 25_000);
    const offPlan = energyService.planIntervals(
      offBoot.newState,
      [{ key: 'r_2301_0ff1', ...allReadings.r_2301_0ff1 }, { key: 'r_2301_0ff2', ...allReadings.r_2301_0ff2 }],
      baseMs + 25_000,
    );
    assert.equal(offPlan.intervals.length, 1);
    assert.equal(offPlan.intervals[0].kwh, 0, 'OFF-state residual (0.04 W) must contribute 0 kWh to energy totals');
  } finally {
    await rt.shutdown();
  }
});
