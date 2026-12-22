'use strict';

// LuminaGrid — Phase 22D-1 Offline Firebase RTDB Emulator Integration Test Suite.
//
// Tests the completed device-authz-wss-sdk-transport.cjs binding against the cached
// local Java RTDB Emulator (127.0.0.1 ONLY, ZERO external egress) using the EXACT
// published production /device_authz Rules (.write = true, .read = false for devices):
//   1. Authenticated Node 1 writes (sensor_reading/1/{reading_id} & streetlight/1/last_seen)
//   2. Denied cross-node writes (Engine, adapter, AND RTDB Emulator Rules)
//   3. Token expiration & controlled pre-expiry renewal (maxRenewals cap)
//   4. Duplicate readings (Engine 409 reading_conflict AND RTDB !data.exists() denial)
//   5. Interrupted / stalling WebSocket connection (bounded timeout + clean socket abort)
//   6. Phase 20K production exclusion guards & zero firebase-admin / zero token-in-URL checks

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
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
const faye = loadPhase7('faye-websocket');
const sdk = loadPhase7('firebase/database');
const { initializeTestEnvironment } = loadPhase7('@firebase/rules-unit-testing');

const PROJECT = 'demo-luminagrid-phase22d-node1';
const HOST = '127.0.0.1';
const TEMP_ROOT = fs.realpathSync(os.tmpdir());
const NOW_MS = Date.parse('2026-11-21T02:00:05.000Z');

// Exact subset of the owner's published production Firebase Rules (firebase-rules-backup.json
// lines 5-84) governing streetlight/$sid/last_seen and sensor_reading/$sid/$rid.
// Notice: /device_authz users have .write = true and .read = false!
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

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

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

async function inspectDb(leaf) {
  return asAdmin(async db => (await sdk.get(sdk.ref(db, leaf))).val());
}

// Runs each test scenario in a clean child process so Phase 20K transport-guard.cjs
// is installed strictly BEFORE firebase/database loads in require.cache.
function runGuardedChild(bodyCode, payload = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|node_options|node_tls_reject_unauthorized|sslkeylogfile|node_debug|node_debug_native|debug|google_application_credentials|firebase_)/i.test(k)) {
      delete env[k];
    }
  }
  env.P22D_PAYLOAD = JSON.stringify(payload);
  const script = `
    'use strict';
    (async () => {
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const load7 = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      const { createMockUserToken } = load7('@firebase/util');
      const protocol = require('../../ingestion-phase7/src/protocol.cjs');
      const { Ledger } = require('../../ingestion-phase7/src/ledger.cjs');
      const { Engine } = require('../../ingestion-phase7/src/engine.cjs');
      const { StorageFault } = require('../../ingestion-phase7/src/firebase-adapter.cjs');
      const {
        PRODUCTION_CONNECTIVITY_PERMITTED,
        createOfflineEmulatorNode1DeviceAuthzWriter,
      } = require('../src/device-authz-wss-sdk-transport.cjs');
      const P = JSON.parse(process.env.P22D_PAYLOAD);

      function makeDeviceMockJwt(uid, iatSec, expSec, extra = {}) {
        // Unsigned mock JWT accepted by local RTDB Emulator connectDatabaseEmulator({ mockUserToken })
        const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
        const c = Buffer.from(JSON.stringify({
          aud: P.projectId,
          iss: 'https://securetoken.google.com/' + P.projectId,
          sub: uid,
          user_id: uid,
          iat: iatSec,
          exp: expSec,
          ...extra,
        })).toString('base64url');
        return h + '.' + c + '.';
      }

      function signSample(keyBuf, deviceId, keyId, readingId, streetlightId, ts, nonce, reqId) {
        const bodyStr = protocol.canonicalPayload({
          current: 1.8,
          voltage: 12.0,
          ambient_light: 1,
          power_consumption: 21.6,
          light_status: 'ON',
          timestamp: ts,
          reading_id: readingId,
          streetlight_id: streetlightId,
        });
        const rawBody = Buffer.from(bodyStr, 'utf8');
        const meta = {
          method: 'POST',
          path: protocol.PATH,
          audience: protocol.AUDIENCE,
          deviceId,
          keyId,
          version: '1',
          timestamp: ts,
          nonce,
          requestId: reqId,
          signature: '',
        };
        meta.signature = protocol.mac(keyBuf, meta, protocol.sha(rawBody));
        return { meta, rawBody, row: JSON.parse(bodyStr) };
      }

      ${bodyCode}
      process.exit(0);
    })().catch(err => {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: __dirname,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve({ status: null, stdout, stderr: stderr + '\nCHILD_TIMEOUT' });
    }, 20_000);
    timer.unref();
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

before(async () => {
  sandbox = fs.mkdtempSync(path.join(TEMP_ROOT, 'LuminaGrid-Phase22D-Emulator-'));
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
  let startErr;
  emulator.on('error', err => { startErr = err; });
  for (let i = 0; i < 100; i++) {
    if (startErr || emulator.exitCode !== null) throw new Error('Local RTDB emulator failed to start');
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

test('1. Authenticated Node 1 writes via Phase 7 Engine + Phase 20K guard + pinned firebase/database SDK (write-only, zero tokens in URL)', async () => {
  const dbPath = path.join(sandbox, 't1.sqlite');
  const res = await runGuardedChild(`
    const key1 = Buffer.alloc(32, 0xA1);
    const ledger = new Ledger(P.dbPath);
    ledger.provision({ deviceId: 'lg22-node001', logicalNode: 'node001', sid: '1', keyId: 'k_node001_v1', version: '1' });

    const iat = Math.floor(P.nowMs / 1000);
    const writer = createOfflineEmulatorNode1DeviceAuthzWriter({
      projectId: P.projectId,
      emulatorPort: P.emulatorPort,
      expectedUid: 'device-node001',
      clock: () => P.nowMs,
      refreshTokenProvider: () => makeDeviceMockJwt('device-node001', iat, iat + 3600),
    });

    const engine = new Engine({
      ledger,
      secrets: { get: (d, k, v) => (d === 'lg22-node001' && k === 'k_node001_v1' && v === '1') ? key1 : null },
      storage: writer,
      clock: () => P.nowMs,
    });

    try {
      const signed = signSample(
        key1, 'lg22-node001', 'k_node001_v1', 'r_2201_a1b2', 1,
        '2026-11-21T02:00:00.000Z', '11111111111111111111111111111111', 'aaaa0000000000000000000000000001'
      );
      const out = await engine.submit(signed.meta, signed.rawBody);
      assert.equal(out.status, 200, JSON.stringify(out));
      assert.equal(out.body.code, 'committed');

      // Verify device-node001 is DENIED .read under published production Rules (write-only least privilege!)
      await assert.rejects(() => writer.rawEmulatorProbeRead('streetlight/1/last_seen'), /storage_permission/);
      await assert.rejects(() => writer.rawEmulatorProbeRead('sensor_reading/1/r_2201_a1b2'), /storage_permission/);

      const diag = writer.diagnostics();
      assert.equal(diag.writesSucceeded, 2);
      assert.equal(diag.guardActiveSockets, 0);
      assert.equal(diag.sessionsOpened, diag.sessionsClosed);
    } finally {
      await engine.waitIdle();
      await writer.close();
      ledger.close();
    }
  `, { projectId: PROJECT, emulatorPort, dbPath, nowMs: NOW_MS });

  assert.equal(res.status, 0, `Child failed:\n${res.stdout}\n${res.stderr}`);
  const storedReading = await inspectDb('sensor_reading/1/r_2201_a1b2');
  const storedLastSeen = await inspectDb('streetlight/1/last_seen');
  assert.equal(storedReading.streetlight_id, 1);
  assert.equal(storedReading.light_status, 'ON');
  assert.equal(storedReading.voltage, 12);
  assert.equal(storedReading.current, 1.8);
  assert.equal(storedLastSeen, '2026-11-21T02:00:00.000Z');
});

test('2. Denied cross-node writes: Engine, Node 1 writer adapter, AND RTDB Emulator Rules reject writes outside Node 1', async () => {
  const dbPath = path.join(sandbox, 't2.sqlite');
  const res = await runGuardedChild(`
    const key1 = Buffer.alloc(32, 0xA1);
    const ledger = new Ledger(P.dbPath);
    ledger.provision({ deviceId: 'lg22-node001', logicalNode: 'node001', sid: '1', keyId: 'k_node001_v1', version: '1' });

    const iat = Math.floor(P.nowMs / 1000);
    const writer = createOfflineEmulatorNode1DeviceAuthzWriter({
      projectId: P.projectId,
      emulatorPort: P.emulatorPort,
      expectedUid: 'device-node001',
      clock: () => P.nowMs,
      refreshTokenProvider: () => makeDeviceMockJwt('device-node001', iat, iat + 3600),
    });
    const engine = new Engine({
      ledger,
      secrets: { get: () => key1 },
      storage: writer,
      clock: () => P.nowMs,
    });

    try {
      // 2a. Phase 7 Engine denies Node 1 signing a payload for streetlight_id 2 -> 403 cross_node_denied
      const cross = signSample(
        key1, 'lg22-node001', 'k_node001_v1', 'r_2202_bad1', 2,
        '2026-11-21T02:00:00.000Z', '22222222222222222222222222222222', 'bbbb0000000000000000000000000001'
      );
      const out = await engine.submit(cross.meta, cross.rawBody);
      assert.equal(out.status, 403);
      assert.equal(out.body.code, 'cross_node_denied');

      // 2b. Writer adapter itself rejects any sid !== '1'
      await assert.rejects(() => writer.ensureReading('2', cross.row), /storage_conflict/);
      await assert.rejects(() => writer.ensureHeartbeat('2', '2026-11-21T02:00:00.000Z'), /storage_conflict/);

      // 2c. Direct emulator probe confirms published RTDB Rules ALSO reject device-node001 writing to node 2!
      await assert.rejects(() => writer.rawEmulatorProbeWrite('sensor_reading/2/r_2202_bad1', cross.row), /storage_permission/);
      await assert.rejects(() => writer.rawEmulatorProbeWrite('streetlight/2/last_seen', '2026-11-21T02:00:00.000Z'), /storage_permission/);
    } finally {
      await engine.waitIdle();
      await writer.close();
      ledger.close();
    }
  `, { projectId: PROJECT, emulatorPort, dbPath, nowMs: NOW_MS });

  assert.equal(res.status, 0, `Child failed:\n${res.stdout}\n${res.stderr}`);
  assert.equal(await inspectDb('sensor_reading/2'), null);
  assert.equal(await inspectDb('streetlight/2/last_seen'), null);
});

test('3. Token expiration & controlled pre-expiry renewal (maxRenewals prevents uncontrolled renewal)', async () => {
  const res = await runGuardedChild(`
    let simNowMs = P.nowMs;
    let issueExpired = true;
    const writer = createOfflineEmulatorNode1DeviceAuthzWriter({
      projectId: P.projectId,
      emulatorPort: P.emulatorPort,
      expectedUid: 'device-node001',
      refreshMarginMs: 300_000,
      maxRenewals: 2,
      clock: () => simNowMs,
      refreshTokenProvider: () => {
        const iat = Math.floor(simNowMs / 1000);
        return issueExpired
          ? makeDeviceMockJwt('device-node001', iat - 7200, iat - 10)
          : makeDeviceMockJwt('device-node001', iat, iat + 3600);
      },
    });

    try {
      // 3a. Expired token rejected fail-closed before touching emulator
      await assert.rejects(() => writer.ensureHeartbeat('1', '2026-11-21T02:00:00.000Z'), /storage_credentials/);

      // 3b. Valid token succeeds (renewal #1)
      issueExpired = false;
      assert.equal(await writer.ensureHeartbeat('1', '2026-11-21T02:00:00.000Z'), 'advanced');
      assert.equal(writer.diagnostics().tokenSession.renewals, 1);

      // 3c. Advance 56 min (4 min before exp < 5 min margin) -> controlled renewal #2 succeeds
      simNowMs += 56 * 60 * 1000;
      assert.equal(await writer.ensureHeartbeat('1', '2026-11-21T02:56:00.000Z'), 'advanced');
      assert.equal(writer.diagnostics().tokenSession.renewals, 2);

      // 3d. Advance another 56 min -> exceeds maxRenewals (2) -> fails closed (prevents uncontrolled renewal!)
      simNowMs += 56 * 60 * 1000;
      await assert.rejects(() => writer.ensureHeartbeat('1', '2026-11-21T03:52:00.000Z'), /storage_credentials/);
      assert.equal(writer.tokenSession.isRevoked(), true);
    } finally {
      await writer.close();
    }
  `, { projectId: PROJECT, emulatorPort, nowMs: NOW_MS });

  assert.equal(res.status, 0, `Child failed:\n${res.stdout}\n${res.stderr}`);
  assert.equal(await inspectDb('streetlight/1/last_seen'), '2026-11-21T02:56:00.000Z');
});

test('4. Duplicate readings rejected by Phase 7 Engine (409) AND RTDB Emulator !data.exists() rule (PERMISSION_DENIED)', async () => {
  const dbPath = path.join(sandbox, 't4.sqlite');
  const res = await runGuardedChild(`
    const key1 = Buffer.alloc(32, 0xA1);
    const ledger = new Ledger(P.dbPath);
    ledger.provision({ deviceId: 'lg22-node001', logicalNode: 'node001', sid: '1', keyId: 'k_node001_v1', version: '1' });

    const iat = Math.floor(P.nowMs / 1000);
    const writer = createOfflineEmulatorNode1DeviceAuthzWriter({
      projectId: P.projectId,
      emulatorPort: P.emulatorPort,
      expectedUid: 'device-node001',
      clock: () => P.nowMs,
      refreshTokenProvider: () => makeDeviceMockJwt('device-node001', iat, iat + 3600),
    });
    const engine = new Engine({
      ledger,
      secrets: { get: () => key1 },
      storage: writer,
      clock: () => P.nowMs,
    });

    try {
      const s1 = signSample(
        key1, 'lg22-node001', 'k_node001_v1', 'r_2201_dead', 1,
        '2026-11-21T02:00:00.000Z', '33333333333333333333333333333333', 'cccc0000000000000000000000000001'
      );
      const r1 = await engine.submit(s1.meta, s1.rawBody);
      assert.equal(r1.status, 200);

      // 4a. Duplicate reading_id with new request/nonce -> Engine rejects 409 reading_conflict
      const s2 = signSample(
        key1, 'lg22-node001', 'k_node001_v1', 'r_2201_dead', 1,
        '2026-11-21T02:00:01.000Z', '44444444444444444444444444444444', 'cccc0000000000000000000000000002'
      );
      const r2 = await engine.submit(s2.meta, s2.rawBody);
      assert.equal(r2.status, 409);
      assert.equal(r2.body.code, 'reading_conflict');

      // 4b. Direct overwrite attempt on existing reading_id -> RTDB Emulator !data.exists() rejects PERMISSION_DENIED!
      await assert.rejects(() => writer.ensureReading('1', s2.row), /storage_permission/);
    } finally {
      await engine.waitIdle();
      await writer.close();
      ledger.close();
    }
  `, { projectId: PROJECT, emulatorPort, dbPath, nowMs: NOW_MS });

  assert.equal(res.status, 0, `Child failed:\n${res.stdout}\n${res.stderr}`);
  const stored = await inspectDb('sensor_reading/1/r_2201_dead');
  assert.equal(stored.timestamp, '2026-11-21T02:00:00.000Z'); // Original immutable record preserved!
});

test('5. Interrupted / stalling WebSocket connection aborts cleanly within operationTimeoutMs with zero leaked sockets', async () => {
  // Local loopback WebSocket server that accepts upgrade and intentionally stalls without ack
  const stallSockets = new Set();
  const stallServer = http.createServer((_req, res) => { res.statusCode = 426; res.end(); });
  stallServer.on('upgrade', (req, socket, body) => {
    if (faye.isWebSocket(req)) {
      const ws = new faye(req, socket, body);
      stallSockets.add(ws);
      ws.on('close', () => stallSockets.delete(ws));
    }
  });
  stallServer.listen(0, HOST);
  await once(stallServer, 'listening');
  const stallPort = stallServer.address().port;

  try {
    const res = await runGuardedChild(`
      const iat = Math.floor(P.nowMs / 1000);
      const writer = createOfflineEmulatorNode1DeviceAuthzWriter({
        projectId: P.projectId,
        emulatorPort: P.stallPort,
        expectedUid: 'device-node001',
        operationTimeoutMs: 400,
        clock: () => P.nowMs,
        refreshTokenProvider: () => makeDeviceMockJwt('device-node001', iat, iat + 3600),
      });
      try {
        await assert.rejects(() => writer.ensureHeartbeat('1', '2026-11-21T02:00:00.000Z'), /storage_ambiguous/);
        const diag = writer.diagnostics();
        assert.equal(diag.timeoutsOrAborts >= 1, true);
        assert.equal(diag.sessionsOpened, diag.sessionsClosed);
        assert.equal(diag.guardActiveSockets, 0);
      } finally {
        await writer.close();
      }
    `, { projectId: PROJECT, stallPort, nowMs: NOW_MS });
    assert.equal(res.status, 0, `Child failed:\n${res.stdout}\n${res.stderr}`);
  } finally {
    for (const ws of stallSockets) { try { ws.close(); } catch {} }
    await new Promise(resolve => stallServer.close(resolve));
  }
});

test('6. Phase 20K production exclusion guards & zero firebase-admin / zero real credential invariants preserved', async () => {
  const sdkSrc = fs.readFileSync(path.resolve(__dirname, '../src/device-authz-wss-sdk-transport.cjs'), 'utf8');
  assert.equal(/require\s*\(\s*['"]firebase-admin['"]\s*\)/.test(sdkSrc), false);
  assert.equal(sdkSrc.includes('PRODUCTION_CONNECTIVITY_PERMITTED = false'), true);

  const res = await runGuardedChild(`
    assert.equal(PRODUCTION_CONNECTIVITY_PERMITTED, false);
    assert.throws(
      () => createOfflineEmulatorNode1DeviceAuthzWriter({
        projectId: 'luminagrid-cf8c4',
        emulatorPort: P.emulatorPort,
        refreshTokenProvider: () => '',
      }),
      { code: 'production_firebase_forbidden' },
    );
    assert.throws(
      () => createOfflineEmulatorNode1DeviceAuthzWriter({
        projectId: P.projectId,
        emulatorHost: 'luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app',
        emulatorPort: 443,
        refreshTokenProvider: () => '',
      }),
      { code: 'production_firebase_forbidden' },
    );
  `, { projectId: PROJECT, emulatorPort });
  assert.equal(res.status, 0, `Child failed:\n${res.stdout}\n${res.stderr}`);
});
