'use strict';

// Phase 22A Offline Verification Suite (Pinned Node 24.22.3 / SQLite 3.54.1).
//
// 1. Verifies static invariants on Phase 22A firmware (ZERO Wi-Fi headers, ZERO setInsecure,
//    ZERO embedded secrets or live luminagrid-cf8c4 hosts, fail-closed Nodes 3 & 4 guards).
// 2. Compiles and executes phase22a-native.cpp (using installed MSVC cl.exe + BCrypt) to run
//    the actual C++ firmware profile, sensor calibration, local relay autonomy, and bounded
//    cellular uploader tests.
// 3. Feeds the C++ firmware's actual generated Phase 7 HMAC-SHA256 HTTP POST envelopes for all
//    four independent nodes (node001..node004 / streetlight 1..4) directly into the EXISTING
//    Phase 7 protocol.cjs, Ledger, and Engine to prove cross-language signature compatibility,
//    per-node storage isolation, cross-node denial (403), and duplicate/replay rejection (409).

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const http = require('node:http');
const vm = require('node:vm');
const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const firmwareDir = path.resolve(__dirname, '../firmware/LuminaGrid_Phase22N_Standalone_Node');
const tlsFixtureDir = path.resolve(__dirname, '../../../docs/deployment/phase33');
const {
  createPhase22nIngressServer,
  ENGINEERING_PREVIEW_PATH,
  LOCAL_PREVIEW_READ_PATH,
} = require(path.resolve(__dirname, '../src/phase22n-https-ingress.cjs'));
const {
  ensureNode1DeviceBinding,
  startPhase22nIngressRuntime,
} = require(path.resolve(__dirname, '../src/run-phase22n-ingress.cjs'));
const protocol = require(path.join(phase7Dir, 'src/protocol.cjs'));
const { Ledger } = require(path.join(phase7Dir, 'src/ledger.cjs'));
const { Engine } = require(path.join(phase7Dir, 'src/engine.cjs'));
const {
  assertNoTokenInUrl,
  validatePhase22BackendConfig,
  createDeviceAuthzTokenSession,
  createPhase22FirebaseStorageAdapter,
  createPhase22IngestionBackend,
} = require(path.resolve(__dirname, '../src/phase22-ingestion-backend.cjs'));
const disabledBackendConfig = require(path.resolve(__dirname, '../config/phase22-backend.disabled.json'));

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

const VCVARS = 'C:\\Program Files\\Microsoft Visual Studio\\18\\Community\\VC\\Auxiliary\\Build\\vcvars64.bat';
const TEMP_ROOT = fs.realpathSync(os.tmpdir());
let tempDir = null;
let capturedEnvelopes = [];
let capturedStagingProbe = null;
let capturedEngineeringPreview = null;

function parseWireRequest(rawHttp) {
  const sep = rawHttp.indexOf('\r\n\r\n');
  assert.ok(sep > 0, 'Missing HTTP header/body separator');
  const headLines = rawHttp.slice(0, sep).split('\r\n');
  const bodyStr = rawHttp.slice(sep + 4);
  const [method, reqPath, httpVer] = headLines[0].split(' ');
  assert.equal(httpVer, 'HTTP/1.1');
  const headers = {};
  for (let i = 1; i < headLines.length; i++) {
    const colon = headLines[i].indexOf(':');
    assert.ok(colon > 0);
    headers[headLines[i].slice(0, colon).toLowerCase()] = headLines[i].slice(colon + 1).trim();
  }
  assert.equal(Number(headers['content-length']), Buffer.byteLength(bodyStr, 'utf8'));
  return {
    meta: {
      method,
      path: reqPath,
      audience: protocol.AUDIENCE,
      deviceId: headers['x-lg-device-id'],
      keyId: headers['x-lg-key-id'],
      version: headers['x-lg-key-version'],
      timestamp: headers['x-lg-timestamp'],
      nonce: headers['x-lg-nonce'],
      requestId: headers['x-lg-request-id'],
      signature: headers['x-lg-signature'],
    },
    headers,
    rawBody: Buffer.from(bodyStr, 'utf8'),
    bodyStr,
  };
}

before(() => {
  tempDir = fs.mkdtempSync(path.join(TEMP_ROOT, 'LuminaGrid-Phase22A-Test-'));
  assert.ok(fs.existsSync(VCVARS), 'Installed MSVC vcvars64.bat required for native firmware test');
  for (const fixture of ['ngrok-desktop-first-flight.bin', 'ngrok-bearssl-first-flight.bin']) {
    fs.copyFileSync(path.join(tlsFixtureDir, fixture), path.join(tempDir, fixture));
  }

  const exePath = path.join(tempDir, 'phase22a-native.exe');
  const buildCmd = path.join(tempDir, 'build.cmd');
  const srcPath = path.join(__dirname, 'phase22a-native.cpp');
  fs.writeFileSync(
    buildCmd,
    `@echo off\r\ncall "${VCVARS}" >nul\r\nif errorlevel 1 exit /b 1\r\n` +
    `cl /nologo /EHsc /std:c++17 /W4 /WX /I"${firmwareDir}" /Fe:"${exePath}" "${srcPath}" bcrypt.lib\r\n`,
    'ascii',
  );

  const build = spawnSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/c', buildCmd], {
    cwd: tempDir,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(build.status, 0, `MSVC compile failed:\n${build.stdout}\n${build.stderr}`);

  const run = spawnSync(exePath, [], {
    cwd: tempDir,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(run.status, 0, `Native test execution failed:\n${run.stdout}\n${run.stderr}`);
  assert.ok(run.stdout.includes('PHASE22A_NATIVE_TESTS:ALL_PASSED'), `Missing pass marker:\n${run.stdout}`);

  const envLine = run.stdout.split(/\r?\n/).find(l => l.startsWith('PHASE22A_MOCK_ENVELOPES:'));
  assert.ok(envLine, 'Missing PHASE22A_MOCK_ENVELOPES output');
  capturedEnvelopes = JSON.parse(envLine.slice('PHASE22A_MOCK_ENVELOPES:'.length));

  const probeLine = run.stdout.split(/\r?\n/).find(l => l.startsWith('PHASE22N_STAGING_PROBE:'));
  assert.ok(probeLine, 'Missing PHASE22N_STAGING_PROBE output');
  capturedStagingProbe = JSON.parse(probeLine.slice('PHASE22N_STAGING_PROBE:'.length));

  const previewLine = run.stdout.split(/\r?\n/).find(l => l.startsWith('PHASE22N_ENGINEERING_PREVIEW:'));
  assert.ok(previewLine, 'Missing PHASE22N_ENGINEERING_PREVIEW output');
  capturedEngineeringPreview = JSON.parse(previewLine.slice('PHASE22N_ENGINEERING_PREVIEW:'.length));
});

after(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('1. Static firmware safety audit: zero Wi-Fi dependency, zero setInsecure, zero production host or real keys', () => {
  const files = fs.readdirSync(firmwareDir);
  assert.ok(files.includes('LuminaGrid_Phase22N_Standalone_Node.ino'));
  assert.ok(files.includes('NodeProfiles.h'));
  assert.ok(files.includes('SensorCalibration.h'));
  assert.ok(files.includes('LocalRelayController.h'));
  assert.ok(files.includes('CellularTransport.h'));
  assert.ok(files.includes('PrivateConfigStore.h'));
  const inoSrc = fs.readFileSync(path.join(firmwareDir, 'LuminaGrid_Phase22N_Standalone_Node.ino'), 'utf8');
  assert.ok(inoSrc.includes('LUMINAGRID STREETLIGHT NODE'), 'Missing legacy startup banner');
  assert.ok(inoSrc.includes('LDR STABLE STATE CHANGED TO: '), 'Missing legacy LDR event log');
  assert.ok(inoSrc.includes('STATUS CHANGED: '), 'Missing legacy STATUS CHANGED log');
  assert.ok(inoSrc.includes('CALIBRATION: UNVERIFIED'), 'Missing CALIBRATION: UNVERIFIED indicator');
  assert.ok(inoSrc.includes('printReadableModemCheck('), 'Missing readable MODEM_CHECK section');
  assert.ok(inoSrc.includes('strcmp(line, "MODEM_CHECK") == 0'), 'Missing MODEM_CHECK command handler');
  assert.ok(inoSrc.includes('strcmp(line, "GPRS_TEST") == 0'), 'Missing GPRS_TEST command handler');
  assert.ok(inoSrc.includes('strcmp(line, "STAGING_PROBE") == 0'), 'Missing STAGING_PROBE command handler');
  assert.ok(inoSrc.includes('strncmp(line, "PROV_APN ", 9) == 0'), 'Missing PROV_APN handler');
  assert.ok(inoSrc.includes('strncmp(line, "PROV_SMS ", 9) == 0'), 'Missing PROV_SMS handler');
  assert.ok(inoSrc.includes('strcmp(line, "CLEAR_SMS") == 0'), 'Missing CLEAR_SMS handler');
  assert.ok(inoSrc.includes('strcmp(line, "SMS_TEST") == 0'), 'Missing SMS_TEST handler');
  assert.ok(inoSrc.includes('strncmp(line, "PROV_HMAC ", 10) == 0'), 'Missing PROV_HMAC handler');
  assert.ok(inoSrc.includes('strncmp(line, "PROV_ENDPOINT ", 14) == 0'), 'Missing PROV_ENDPOINT handler');
  assert.ok(inoSrc.includes('strcmp(line, "PROV_CA_BEGIN") == 0'), 'Missing PROV_CA_BEGIN handler');
  assert.ok(inoSrc.includes('AT+COPS?'), 'Missing read-only carrier query');
  assert.ok(inoSrc.includes('AT+CGREG?'), 'Missing read-only GPRS registration query');
  assert.ok(inoSrc.includes('AT+CGATT?'), 'Missing read-only GPRS attach query');
  assert.ok(inoSrc.includes('AT+CNTP'), 'Missing SIM800L SNTP UTC sync');
  assert.ok(inoSrc.includes('bootstrapUtcClockFromModem('), 'Missing UTC bootstrap fix');
  assert.equal(/FirebaseClient/i.test(inoSrc), false, 'FirebaseClient must not be restored');

  for (const name of files) {
    const content = fs.readFileSync(path.join(firmwareDir, name), 'utf8');
    assert.equal(/#\s*include\s*[<"](?:WiFi|esp_wifi|WiFiClient)/i.test(content), false, `Wi-Fi include found in ${name}`);
    assert.equal(content.includes('setInsecure('), false, `setInsecure() found in ${name}`);
    assert.equal(content.includes('luminagrid-cf8c4'), false, `Production Firebase project embedded in ${name}`);
    assert.equal(content.includes('AIza'), false, `API key pattern found in ${name}`);
    assert.equal(/\+639\d{9}/.test(content), false, `Hardcoded PH mobile phone number found in ${name}`);
  }

  // Backend least-privilege audit: ZERO firebase-admin imports and ZERO ?auth= URL query tokens!
  const backendSrc = fs.readFileSync(path.resolve(__dirname, '../src/phase22-ingestion-backend.cjs'), 'utf8');
  assert.equal(/require\s*\(\s*['"]firebase-admin['"]\s*\)/.test(backendSrc), false, 'firebase-admin must not be imported');
  assert.equal(backendSrc.includes("searchParams.set('auth'"), false, 'Token-in-URL ?auth= is forbidden');
});

test('2. Native C++17 firmware tests emitted 4 independent signed envelopes for Nodes 1-4', () => {
  assert.equal(capturedEnvelopes.length, 4);
  assert.deepEqual(capturedEnvelopes.map(e => e.slot), [1, 2, 3, 4]);
  assert.deepEqual(capturedEnvelopes.map(e => e.sid), ['1', '2', '3', '4']);
  assert.deepEqual(capturedEnvelopes.map(e => e.deviceId), ['lg22-node001', 'lg22-node002', 'lg22-node003', 'lg22-node004']);
});

test('3. Cross-language Phase 7 Engine verification: all 4 independent nodes authenticate, persist isolated readings & heartbeats, and reject cross-node/replay attacks', async () => {
  const dbPath = path.join(tempDir, 'phase22a-ledger.sqlite');
  const ledger = new Ledger(dbPath);
  const keyMap = new Map();
  for (let slot = 1; slot <= 4; slot++) {
    const deviceId = `lg22-node00${slot}`;
    const keyId = `k_node00${slot}_v1`;
    ledger.provision({ deviceId, logicalNode: `node00${slot}`, sid: String(slot), keyId, version: '1' });
    keyMap.set(`${deviceId}:${keyId}:1`, Buffer.alloc(32, 0xA0 + slot));
  }

  const storedReadings = new Map(); // sid -> Map(reading_id -> row)
  const storedHeartbeats = new Map(); // sid -> iso
  const mockStorage = {
    async ensureReading(sid, row) {
      assert.equal(row.streetlight_id, Number(sid));
      if (!storedReadings.has(sid)) storedReadings.set(sid, new Map());
      const bucket = storedReadings.get(sid);
      if (bucket.has(row.reading_id)) return 'already_present';
      bucket.set(row.reading_id, row);
      return 'created';
    },
    async ensureHeartbeat(sid, ts) {
      storedHeartbeats.set(sid, ts);
      return 'advanced';
    },
  };

  const fixedNowMs = Date.parse('2026-11-21T02:00:05.000Z');
  const engine = new Engine({
    ledger,
    secrets: { get: (dev, kid, ver) => keyMap.get(`${dev}:${kid}:${ver}`) || null },
    storage: mockStorage,
    clock: () => fixedNowMs,
  });

  try {
    // 3a: Submit all 4 C++-signed envelopes to actual Phase 7 Engine -> all 4 commit cleanly.
    for (const env of capturedEnvelopes) {
      const parsed = parseWireRequest(env.wireRequest);
      const res = await engine.submit(parsed.meta, parsed.rawBody);
      assert.equal(res.status, 200, `Node ${env.slot} rejected: ${JSON.stringify(res)}`);
      assert.equal(res.body.code, 'committed');
      assert.equal(res.body.request_id, env.requestId);
    }

    // Confirm all 4 nodes wrote ONLY to their own isolated sid (1..4), zero Node 5 entries.
    assert.deepEqual([...storedReadings.keys()].sort(), ['1', '2', '3', '4']);
    assert.deepEqual([...storedHeartbeats.keys()].sort(), ['1', '2', '3', '4']);
    assert.equal(storedReadings.has('5'), false);

    // Check Node 3 daytime OFF vs Node 1 nighttime ON light_status contract.
    assert.equal(storedReadings.get('1').get('r_2201_a1b2').light_status, 'ON');
    assert.equal(storedReadings.get('1').get('r_2201_a1b2').ambient_light, 1);
    assert.equal(storedReadings.get('3').get('r_2203_e5f6').light_status, 'OFF');
    assert.equal(storedReadings.get('3').get('r_2203_e5f6').ambient_light, 0);

    // 3b: Cross-node attack: Node 1 tries to sign a payload targeting streetlight_id 2 -> 403 cross_node_denied!
    const crossBody = protocol.canonicalPayload({
      current: 1.5,
      voltage: 12.0,
      ambient_light: 1,
      power_consumption: 18.0,
      light_status: 'ON',
      timestamp: '2026-11-21T02:00:01.000Z',
      reading_id: 'r_9999_beef',
      streetlight_id: 2,
    });
    const crossRaw = Buffer.from(crossBody, 'utf8');
    const crossMeta = {
      method: 'POST',
      path: protocol.PATH,
      audience: protocol.AUDIENCE,
      deviceId: 'lg22-node001',
      keyId: 'k_node001_v1',
      version: '1',
      timestamp: '2026-11-21T02:00:01.000Z',
      nonce: '99999999999999999999999999999999',
      requestId: 'bbbb0000000000000000000000000001',
      signature: '',
    };
    crossMeta.signature = protocol.mac(keyMap.get('lg22-node001:k_node001_v1:1'), crossMeta, protocol.sha(crossRaw));
    const crossRes = await engine.submit(crossMeta, crossRaw);
    assert.equal(crossRes.status, 403);
    assert.equal(crossRes.body.code, 'cross_node_denied');
    assert.equal(storedReadings.get('2').has('r_9999_beef'), false);

    // 3c: Replay / duplicate reading_id attack on Node 2 -> 409 reading_conflict!
    const dupBody = protocol.canonicalPayload({
      current: 1.6,
      voltage: 12.1,
      ambient_light: 1,
      power_consumption: 19.36,
      light_status: 'ON',
      timestamp: '2026-11-21T02:00:02.000Z',
      reading_id: 'r_2202_c3d4', // already committed by Node 2
      streetlight_id: 2,
    });
    const dupRaw = Buffer.from(dupBody, 'utf8');
    const dupMeta = {
      method: 'POST',
      path: protocol.PATH,
      audience: protocol.AUDIENCE,
      deviceId: 'lg22-node002',
      keyId: 'k_node002_v1',
      version: '1',
      timestamp: '2026-11-21T02:00:02.000Z',
      nonce: '88888888888888888888888888888888',
      requestId: 'bbbb0000000000000000000000000002',
      signature: '',
    };
    dupMeta.signature = protocol.mac(keyMap.get('lg22-node002:k_node002_v1:1'), dupMeta, protocol.sha(dupRaw));
    const dupRes = await engine.submit(dupMeta, dupRaw);
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.body.code, 'reading_conflict');
  } finally {
    await engine.waitIdle();
    ledger.close();
  }
});

test('4. Phase 22D least-privilege device_authz WSS backend, no-token-in-URL guard, and pre-expiry token renewal', async () => {
  // 4a. Default-disabled config ships disabled, enforces wss-auth-frame-only + forbidTokenInUrl, and blocks live writes
  const validatedCfg = validatePhase22BackendConfig(disabledBackendConfig, { requireEnabled: false });
  assert.equal(validatedCfg.enabled, false);
  assert.equal(validatedCfg.firebase.allowLiveProductionWrites, false);
  assert.equal(validatedCfg.firebase.authTransport, 'wss-auth-frame-only');
  assert.equal(validatedCfg.firebase.forbidTokenInUrl, true);
  assert.equal(validatedCfg.nodes[0].relayControlMode, 'HARDWARE_LDR_CONTROL');
  assert.throws(
    () => validatePhase22BackendConfig(disabledBackendConfig, { requireEnabled: true }),
    { code: 'backend_disabled' },
  );
  assert.throws(
    () => createPhase22FirebaseStorageAdapter({ writerMode: 'device-authz-wss', allowLiveProductionWrites: false }),
    { code: 'live_production_writes_blocked' },
  );
  // Unrestricted firebase-admin-sdk writer mode is permanently rejected!
  assert.throws(
    () => createPhase22FirebaseStorageAdapter({ writerMode: 'firebase-admin-sdk', allowLiveProductionWrites: true }),
    { code: 'invalid_writer_mode' },
  );

  // 4b. Standing no-token-in-URL enforcement
  assert.doesNotThrow(() =>
    assertNoTokenInUrl('wss://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app/.ws?v=5&ns=luminagrid-cf8c4-default-rtdb'),
  );
  for (const badUrl of [
    'https://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app/sensor_reading/1/r_1_a.json?auth=secret',
    'wss://example.test/.ws?v=5&access_token=tok',
    'https://example.test/x?id_token=jwt',
    'https://example.test/x?key=AIzaFake',
  ]) {
    assert.throws(() => assertNoTokenInUrl(badUrl), { code: 'token_in_url_forbidden' });
  }

  // 4c. In-memory DeviceAuthzTokenSession pre-expiry renewal, admin claim rejection & revocation
  const makeFakeRs256Jwt = (claims) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${h}.${p}.synthetic_sig_bytes`;
  };
  let fakeNowMs = Date.parse('2026-11-21T02:00:00.000Z');
  let issuedCount = 0;
  const session1 = createDeviceAuthzTokenSession({
    sid: '1',
    expectedUid: 'device-node001',
    projectId: 'luminagrid-cf8c4',
    refreshMarginMs: 300_000,
    clock: () => fakeNowMs,
    refreshTokenProvider: () => {
      issuedCount++;
      const iat = Math.floor(fakeNowMs / 1000);
      return makeFakeRs256Jwt({
        aud: 'luminagrid-cf8c4',
        iss: 'https://securetoken.google.com/luminagrid-cf8c4',
        sub: 'device-node001',
        iat,
        exp: iat + 3600,
      });
    },
  });
  assert.equal(session1.persistence, 'in-memory-only');
  const tok1 = await session1.getValidToken();
  assert.equal(session1.diagnostics().renewals, 1);
  // 30 min later -> still > 5 min before exp -> reuses cached in-memory token
  fakeNowMs += 1800_000;
  assert.equal(await session1.getValidToken(), tok1);
  assert.equal(session1.diagnostics().renewals, 1);
  // 56 min after issue (4 min before exp < 5 min margin) -> automatically renews!
  fakeNowMs += 1560_000;
  const tok2 = await session1.getValidToken();
  assert.notEqual(tok2, tok1);
  assert.equal(session1.diagnostics().renewals, 2);
  // Admin claim JWT rejected fail-closed!
  const adminSession = createDeviceAuthzTokenSession({
    sid: '1',
    expectedUid: 'device-node001',
    projectId: 'luminagrid-cf8c4',
    clock: () => fakeNowMs,
    refreshTokenProvider: () => makeFakeRs256Jwt({
      aud: 'luminagrid-cf8c4',
      iss: 'https://securetoken.google.com/luminagrid-cf8c4',
      sub: 'device-node001',
      admin: true,
      iat: Math.floor(fakeNowMs / 1000),
      exp: Math.floor(fakeNowMs / 1000) + 3600,
    }),
  });
  await assert.rejects(() => adminSession.getValidToken(), /storage_credentials/);

  // 4d. device-authz-wss write-only delivery puts ZERO token in URL and passes token only in authFrameToken
  const wssWrites = [];
  const wssAdapter = createPhase22FirebaseStorageAdapter({
    writerMode: 'device-authz-wss',
    allowLiveProductionWrites: true, // offline mock transport only (no network)
    tokenSessionsBySid: { '1': session1 },
    wssWriteTransport: async ({ wssUrl, authFrameToken, leafPath, value }) => {
      assertNoTokenInUrl(wssUrl);
      assert.equal(authFrameToken, tok2);
      wssWrites.push({ wssUrl, leafPath, value });
      return { ok: true };
    },
  });
  assert.equal(wssAdapter.readPermissionRequired, false);
  const node1Env = capturedEnvelopes.find(e => e.slot === 1);
  const node1Payload = JSON.parse(node1Env.body);
  assert.equal(await wssAdapter.ensureReading('1', node1Payload), 'created');
  assert.equal(await wssAdapter.ensureHeartbeat('1', node1Payload.timestamp), 'advanced');
  // Older or equal heartbeat skipped locally without any .read or WSS write!
  assert.equal(await wssAdapter.ensureHeartbeat('1', node1Payload.timestamp), 'unchanged');
  assert.equal(wssWrites.length, 2);
  assert.equal(wssWrites[0].leafPath, `sensor_reading/1/${node1Payload.reading_id}`);
  assert.equal(wssWrites[1].leafPath, 'streetlight/1/last_seen');
  // Revocation immediately blocks subsequent writes
  session1.revoke();
  await assert.rejects(() => wssAdapter.ensureHeartbeat('1', '2026-11-21T02:05:00.000Z'), /storage_credentials/);

  // 4e. End-to-end Phase 22 Ingestion Backend with simulated production Firebase device_authz rules (.read = false)
  const dbPath = path.join(tempDir, 'phase22b-backend-ledger.sqlite');
  const keyMap = new Map();
  for (let slot = 1; slot <= 4; slot++) {
    keyMap.set(`lg22-node00${slot}:k_node00${slot}_v1:1`, Buffer.alloc(32, 0xA0 + slot));
  }
  const backend = createPhase22IngestionBackend({
    config: disabledBackendConfig,
    ledgerPath: dbPath,
    keyMap,
    clock: () => Date.parse('2026-11-21T02:00:05.000Z'),
  });

  try {
    await assert.rejects(() => backend.storage.attemptUnauthorizedDeviceRead('1'), /storage_permission/);
    for (const env of capturedEnvelopes) {
      const parsed = parseWireRequest(env.wireRequest);
      const res = await backend.engine.submit(parsed.meta, parsed.rawBody);
      assert.equal(res.status, 200);
      assert.equal(res.body.code, 'committed');
    }
    const state = backend.storage.inspectState();
    assert.deepEqual(Object.keys(state.readings).sort(), ['1', '2', '3', '4']);
    assert.equal(state.readings['1'].r_2201_a1b2.light_status, 'ON');
    assert.equal(state.lastSeen['1'], '2026-11-21T02:00:00.000Z');
  } finally {
    await backend.close();
  }
});

test('5. Phase 22N reverse-proxy ingress & non-production STAGING_PROBE verification (local loopback only)', async () => {
  const dbPath = path.join(tempDir, 'phase22n-ingress-ledger.sqlite');
  const keyMap = new Map();
  keyMap.set('lg22-node001:k_node001_v1:1', Buffer.alloc(32, 0xA1));
  const fixedNowMs = Date.parse('2026-11-21T02:00:05.000Z');
  const backend = createPhase22IngestionBackend({
    config: disabledBackendConfig,
    ledgerPath: dbPath,
    keyMap,
    clock: () => fixedNowMs,
  });

  const ingress = createPhase22nIngressServer({
    engine: backend.engine,
    ledger: backend.ledger,
    secrets: { get: (dev, kid, ver) => keyMap.get(`${dev}:${kid}:${ver}`) || null },
    trustLocalReverseProxy: true,
    clock: () => fixedNowMs,
  });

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
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        }));
      });
      req.on('error', reject);
      req.end(bodyStr);
    });
  }

  try {
    const addr = await ingress.listenLoopback(0);
    const cfHeaders = {
      'cf-connecting-ip': '203.0.113.10',
      'cf-ipcountry': 'PH',
      'cf-ray': '8a1b2c3d4e5f-MNL',
      'cf-visitor': '{"scheme":"https"}',
      'x-forwarded-for': '203.0.113.10',
      'x-forwarded-proto': 'https',
    };

    // 5a. C++-signed STAGING_PROBE commits over reverse-proxy headers with ZERO RTDB storage writes!
    const parsedProbe = parseWireRequest(capturedStagingProbe.wireRequest);
    const rProbe = await postLoopback(addr.port, parsedProbe.meta.path, { ...parsedProbe.headers, ...cfHeaders }, parsedProbe.bodyStr);
    assert.equal(rProbe.status, 200);
    assert.equal(rProbe.body.code, 'committed');
    assert.equal(rProbe.body.request_id, capturedStagingProbe.requestId);
    assert.equal(ingress.getStagingProbeCommits(), 1);
    assert.deepEqual(backend.storage.inspectState().readings, {});
    assert.deepEqual(backend.storage.inspectState().lastSeen, {});

    // 5b. Replaying STAGING_PROBE is rejected (409 replay_detected).
    const rReplay = await postLoopback(addr.port, parsedProbe.meta.path, { ...parsedProbe.headers, ...cfHeaders }, parsedProbe.bodyStr);
    assert.equal(rReplay.status, 409);

    // 5c. Replaying STAGING_PROBE signature against /v1/device/telemetry is rejected (path domain separation!).
    const rCrossPath = await postLoopback(addr.port, protocol.PATH, { ...parsedProbe.headers, ...cfHeaders }, parsedProbe.bodyStr);
    assert.notEqual(rCrossPath.status, 200);

    // 5d. Plaintext x-forwarded-proto: http MUST be rejected (403 insecure_proxy_proto).
    const rInsecure = await postLoopback(addr.port, parsedProbe.meta.path, { ...parsedProbe.headers, ...cfHeaders, 'x-forwarded-proto': 'http' }, parsedProbe.bodyStr);
    assert.equal(rInsecure.status, 403);
    assert.equal(rInsecure.body.code, 'insecure_proxy_proto');

    // 5e. Unknown header MUST be rejected (400 malformed_headers) and query string rejected (400 query_forbidden).
    const rBadHdr = await postLoopback(addr.port, parsedProbe.meta.path, { ...parsedProbe.headers, ...cfHeaders, 'x-evil-header': '1' }, parsedProbe.bodyStr);
    assert.equal(rBadHdr.status, 400);
    const rQuery = await postLoopback(addr.port, `${parsedProbe.meta.path}?auth=leak`, { ...parsedProbe.headers, ...cfHeaders }, parsedProbe.bodyStr);
    assert.equal(rQuery.status, 400);

    // 5f. C++-signed Node 1 /v1/device/telemetry succeeds through audited reverse-proxy headers into offline simulator.
    const node1Env = capturedEnvelopes.find(e => e.slot === 1);
    const parsedTel = parseWireRequest(node1Env.wireRequest);
    const rTel = await postLoopback(addr.port, parsedTel.meta.path, { ...parsedTel.headers, ...cfHeaders }, parsedTel.bodyStr);
    assert.equal(rTel.status, 200);
    assert.equal(rTel.body.code, 'committed');
    const st = backend.storage.inspectState();
    assert.equal(st.readings['1'].r_2201_a1b2.streetlight_id, 1);
    assert.equal(st.lastSeen['1'], '2026-11-21T02:00:00.000Z');
  } finally {
    await ingress.close();
    await backend.close();
  }
});

test('6. Live Uncalibrated Engineering Preview: HMAC cellular ingest, zero Firebase writes, loopback-only read guard, and dashboard panel states', async () => {
  // 6a. Firmware static safety checks: default preview & raw diag OFF, volatile RAM-only, explicit commands present.
  const inoSrc = fs.readFileSync(path.join(firmwareDir, 'LuminaGrid_Phase22N_Standalone_Node.ino'), 'utf8');
  assert.ok(inoSrc.includes('bool gEngineeringPreviewEnabled = false;'), 'Preview must default OFF on boot');
  assert.ok(inoSrc.includes('bool gRawAdcDiagEnabled = false;'), 'Raw ADC diag must default OFF on boot');
  assert.ok(inoSrc.includes('strcmp(line, "DIAG RAW ON") == 0'), 'Missing DIAG RAW ON command');
  assert.ok(inoSrc.includes('strcmp(line, "DIAG RAW OFF") == 0'), 'Missing DIAG RAW OFF command');
  assert.ok(inoSrc.includes('strcmp(line, "PREVIEW_ONCE") == 0'), 'Missing PREVIEW_ONCE command');
  assert.ok(inoSrc.includes('strcmp(line, "PREVIEW ON") == 0'), 'Missing PREVIEW ON command');
  assert.ok(inoSrc.includes('strcmp(line, "PREVIEW OFF") == 0'), 'Missing PREVIEW OFF command');

  const dbPath = path.join(tempDir, 'phase22n-preview-ledger.sqlite');
  const previewStorePath = path.join(tempDir, 'engineering-preview-node1.json');
  const previewLogPath = path.join(tempDir, 'engineering-preview-node1.jsonl');
  const keyMap = new Map();
  keyMap.set('lg22-node001:k_node001_v1:1', Buffer.alloc(32, 0xA1));
  const fixedNowMs = Date.parse('2026-11-21T02:00:05.000Z');
  const backend = createPhase22IngestionBackend({
    config: disabledBackendConfig,
    ledgerPath: dbPath,
    keyMap,
    clock: () => fixedNowMs,
  });

  const ingress = createPhase22nIngressServer({
    engine: backend.engine,
    ledger: backend.ledger,
    secrets: { get: (dev, kid, ver) => keyMap.get(`${dev}:${kid}:${ver}`) || null },
    trustLocalReverseProxy: true,
    clock: () => fixedNowMs,
    previewStorePath,
    previewHistoryLogPath: previewLogPath,
  });

  function requestLoopback(port, method, reqPath, headers = {}, bodyStr = null) {
    return new Promise((resolve, reject) => {
      const reqHeaders = { ...headers };
      if (bodyStr !== null) {
        reqHeaders['content-length'] = String(Buffer.byteLength(bodyStr, 'utf8'));
      }
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: reqHeaders,
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: text ? JSON.parse(text) : null,
          });
        });
      });
      req.on('error', reject);
      if (bodyStr !== null) req.end(bodyStr);
      else req.end();
    });
  }

  try {
    const addr = await ingress.listenLoopback(0);
    const cfHeaders = {
      'cf-connecting-ip': '203.0.113.10',
      'cf-ipcountry': 'PH',
      'cf-ray': '8a1b2c3d4e5f-MNL',
      'cf-visitor': '{"scheme":"https"}',
      'x-forwarded-for': '203.0.113.10',
      'x-forwarded-proto': 'https',
    };

    // 6b. Loopback GET before any sample returns 200 with latest=null, firebase_written=false.
    const rEmpty = await requestLoopback(addr.port, 'GET', LOCAL_PREVIEW_READ_PATH, {
      host: `127.0.0.1:${addr.port}`,
      origin: 'http://localhost:5500',
    });
    assert.equal(rEmpty.status, 200);
    assert.equal(rEmpty.headers['access-control-allow-origin'], 'http://localhost:5500');
    assert.equal(rEmpty.body.latest, null);
    assert.equal(rEmpty.body.firebase_written, false);
    assert.equal(rEmpty.body.calibration_status, 'UNCALIBRATED_ESTIMATE');
    assert.equal(rEmpty.body.bench_verified, false);

    // 6c. C++-signed POST /v1/device/engineering-preview commits with ZERO RTDB writes!
    const parsedPrev = parseWireRequest(capturedEngineeringPreview.wireRequest);
    assert.equal(parsedPrev.meta.path, ENGINEERING_PREVIEW_PATH);
    const rCommit = await requestLoopback(
      addr.port,
      'POST',
      parsedPrev.meta.path,
      { ...parsedPrev.headers, ...cfHeaders },
      parsedPrev.bodyStr,
    );
    assert.equal(rCommit.status, 200);
    assert.equal(rCommit.body.code, 'committed');
    assert.equal(rCommit.body.request_id, capturedEngineeringPreview.requestId);
    assert.equal(ingress.getEngineeringPreviewCommits(), 1);
    assert.deepEqual(backend.storage.inspectState().readings, {});
    assert.deepEqual(backend.storage.inspectState().lastSeen, {});
    assert.ok(fs.existsSync(previewStorePath), 'Local preview JSON snapshot must be written');
    assert.ok(fs.existsSync(previewLogPath), 'Local preview JSONL log must be written');

    // 6d. Replaying exact preview packet is rejected (409 replay_detected).
    const rReplay = await requestLoopback(
      addr.port,
      'POST',
      parsedPrev.meta.path,
      { ...parsedPrev.headers, ...cfHeaders },
      parsedPrev.bodyStr,
    );
    assert.equal(rReplay.status, 409);
    assert.equal(rReplay.body.code, 'replay_detected');

    // 6e. Replaying preview signature against /v1/device/telemetry or /v1/device/staging-probe fails!
    const rCrossTel = await requestLoopback(
      addr.port,
      'POST',
      protocol.PATH,
      { ...parsedPrev.headers, ...cfHeaders },
      parsedPrev.bodyStr,
    );
    assert.notEqual(rCrossTel.status, 200);
    const rCrossProbe = await requestLoopback(
      addr.port,
      'POST',
      '/v1/device/staging-probe',
      { ...parsedPrev.headers, ...cfHeaders },
      parsedPrev.bodyStr,
    );
    assert.equal(rCrossProbe.status, 401);

    // 6f. Public Cloudflare tunnel or proxied GET /v1/preview/node001 MUST be rejected (403 loopback_only)!
    const rTunnelGet = await requestLoopback(addr.port, 'GET', LOCAL_PREVIEW_READ_PATH, {
      host: 'canvas-grocery-shortly-methods.trycloudflare.com',
      ...cfHeaders,
    });
    assert.equal(rTunnelGet.status, 403);
    assert.equal(rTunnelGet.body.code, 'loopback_only');

    const rSpoofedHost = await requestLoopback(addr.port, 'GET', LOCAL_PREVIEW_READ_PATH, {
      host: 'example.com',
    });
    assert.equal(rSpoofedHost.status, 403);
    assert.equal(rSpoofedHost.body.code, 'loopback_only');

    const rBadOrigin = await requestLoopback(addr.port, 'GET', LOCAL_PREVIEW_READ_PATH, {
      host: `127.0.0.1:${addr.port}`,
      origin: 'https://evil.example',
    });
    assert.equal(rBadOrigin.status, 403);
    assert.equal(rBadOrigin.body.code, 'origin_denied');

    // 6g. Local loopback GET returns the genuine received preview reading & supports file:// Origin: null.
    const rLocal = await requestLoopback(addr.port, 'GET', LOCAL_PREVIEW_READ_PATH, {
      host: `127.0.0.1:${addr.port}`,
      origin: 'null',
    });
    assert.equal(rLocal.status, 200);
    assert.equal(rLocal.headers['access-control-allow-origin'], 'null');
    assert.equal(rLocal.body.commit_count, 1);
    assert.equal(rLocal.body.firebase_written, false);
    assert.equal(rLocal.body.latest.calibration_status, 'UNCALIBRATED_ESTIMATE');
    assert.equal(rLocal.body.latest.bench_verified, false);
    assert.equal(rLocal.body.latest.ambient_light, 1);
    assert.equal(rLocal.body.latest.v_adc_raw, 2978);
    assert.equal(rLocal.body.latest.v_adc_mv, 2400.0);
    assert.equal(rLocal.body.latest.i_adc_raw, 1172);
    assert.equal(rLocal.body.latest.i_adc_mv, 944.5);
    assert.equal(rLocal.body.latest.current_est_a, null);
    assert.equal(rLocal.body.latest.power_est_w, null);
    assert.equal(rLocal.body.latest.zero_mode, 'UNZEROED_RAW_ONLY');
    assert.equal(rLocal.body.latest.request_id, capturedEngineeringPreview.requestId);

    // 6h. Dashboard js/engineering-preview.js UI placement (inside #nodeDetailView for P-001 ONLY) & DOM state checks
    const dashboardHtml = fs.readFileSync(path.resolve(__dirname, '../../../dashboard.html'), 'utf8');
    const previewJs = fs.readFileSync(path.resolve(__dirname, '../../../js/engineering-preview.js'), 'utf8');
    assert.ok(dashboardHtml.includes('UNCALIBRATED'), 'Dashboard HTML must visibly label UNCALIBRATED');
    assert.ok(dashboardHtml.includes('LOCAL PREVIEW, NOT FIREBASE'), 'Dashboard HTML must clearly mark LOCAL PREVIEW, NOT FIREBASE');
    const detailIdx = dashboardHtml.indexOf('id="nodeDetailView"');
    const previewIdx = dashboardHtml.indexOf('id="engineeringPreviewPanel"');
    const mapIdx = dashboardHtml.indexOf('id="map"');
    assert.ok(mapIdx > 0 && detailIdx > mapIdx && previewIdx > detailIdx, 'Preview section must be inside #nodeDetailView, NOT above #map');

    const domEls = {};
    for (const [, id] of dashboardHtml.matchAll(/id="([^"]+)"/g)) {
      domEls[id] = { textContent: '', className: '', style: { display: '' } };
    }
    domEls.engineeringPreviewPanel.style.display = 'none';
    let activeRole = null;
    const uiCtx = vm.createContext({
      document: { getElementById: id => domEls[id] || null },
      window: {},
      currentSessionProfile: () => (activeRole ? { role: activeRole } : null),
      setInterval: () => 1,
      setTimeout,
      clearTimeout,
    });
    uiCtx.window = uiCtx;
    vm.runInContext(previewJs, uiCtx);
    const ui = uiCtx.LuminaGridEngineeringPreview;
    assert.ok(ui, 'LuminaGridEngineeringPreview helper must be exposed');

    // Role + node visibility gating: fails closed when unauthenticated or finance; visible ONLY for Node 1 / P-001 for super/electrician
    ui.syncNodeDetail('1', { streetlight_id: '1', pole_number: 'P-001' });
    assert.equal(domEls.engineeringPreviewPanel.style.display, 'none');
    activeRole = 'finance';
    ui.syncNodeDetail('1', { streetlight_id: '1', pole_number: 'P-001' });
    assert.equal(domEls.engineeringPreviewPanel.style.display, 'none');
    activeRole = 'super';
    ui.syncNodeDetail('2', { streetlight_id: '2', pole_number: 'P-002' });
    assert.equal(domEls.engineeringPreviewPanel.style.display, 'none');
    ui.syncNodeDetail('1', { streetlight_id: '1', pole_number: 'P-001' });
    assert.equal(domEls.engineeringPreviewPanel.style.display, 'block');
    ui.syncNodeDetail(null, null);
    assert.equal(domEls.engineeringPreviewPanel.style.display, 'none');
    ui.syncNodeDetail('1', { streetlight_id: '1', pole_number: 'P-001' });
    assert.equal(domEls.engineeringPreviewPanel.style.display, 'block');

    // DISCONNECTED
    ui.renderEngineeringPreview(uiCtx.document, null, false, fixedNowMs);
    assert.equal(domEls.engPreviewConnBadge.textContent, 'DISCONNECTED');

    // WAITING
    ui.renderEngineeringPreview(uiCtx.document, rEmpty.body, true, fixedNowMs);
    assert.equal(domEls.engPreviewConnBadge.textContent, 'WAITING');

    // CONNECTED (5s old unzeroed raw-ADC sample: shows provisional V, raw mV on current, NO fake amperes!)
    ui.renderEngineeringPreview(uiCtx.document, rLocal.body, true, fixedNowMs);
    assert.equal(domEls.engPreviewConnBadge.textContent, 'CONNECTED');
    assert.equal(domEls.engPreviewLdr.textContent, 'Night (1)');
    assert.ok(domEls.engPreviewVoltage.textContent.endsWith(' V'));
    assert.equal(domEls.engPreviewVoltageSub.textContent, 'GPIO34 raw: 2978 · 2400.0 mV');
    assert.equal(domEls.engPreviewCurrent.textContent, '944.5 mV (raw)');
    assert.equal(domEls.engPreviewCurrentSub.textContent, 'GPIO35 raw: 1172 · 944.5 mV · Unzeroed (A not claimed)');
    assert.equal(domEls.engPreviewPower.textContent, 'Unzeroed');
    assert.equal(domEls.engPreviewZeroMode.textContent, 'Unzeroed (Raw ADC mV Only)');
    assert.equal(domEls.engPreviewPackets.textContent, '1');

    // STALE (120s old sample)
    ui.renderEngineeringPreview(uiCtx.document, rLocal.body, true, fixedNowMs + 120_000);
    assert.equal(domEls.engPreviewConnBadge.textContent, 'STALE');
  } finally {
    await ingress.close();
    await backend.close();
  }
});

test('7. Persistent SQLite restart idempotency and device/slot conflict rejection', async () => {
  const persistentLedgerPath = path.join(tempDir, 'restart-idempotent-ledger.sqlite');
  const hmacFile = path.join(tempDir, 'restart-test-hmac.hex');
  const receiptLog = path.join(tempDir, 'restart-test-receipts.jsonl');
  const previewStorePath = path.join(tempDir, 'restart-test-preview.json');
  const previewLogPath = path.join(tempDir, 'restart-test-preview.jsonl');
  fs.writeFileSync(hmacFile, 'a1'.repeat(32) + '\n', 'utf8');

  const baseOpts = {
    mode: 'staging',
    port: 0,
    hmacFile,
    firebaseAuthFile: path.join(tempDir, 'unused-fb.json'),
    receiptLog,
    ledgerPath: persistentLedgerPath,
    previewStorePath,
    previewLogPath,
    allowLiveProductionWrites: false,
    emulatorPort: null,
    emulatorProjectId: 'demo-luminagrid-phase22n-node1',
  };

  // Start #1: provisions lg22-node001 cleanly
  const rt1 = await startPhase22nIngressRuntime(baseOpts);
  await rt1.shutdown();

  // Seed a replay nonce row directly to prove restart preserves existing replay state
  const checkLedger1 = new Ledger(persistentLedgerPath);
  checkLedger1.db
    .prepare('INSERT INTO nonces(device_id, nonce, request_id) VALUES(?,?,?)')
    .run('lg22-node001', '1234567890abcdef1234567890abcdef', 'abcdef1234567890abcdef1234567890');
  const rowsAfterFirst = checkLedger1.db.prepare('SELECT device_id, logical_node, sid, key_id, version, active FROM devices').all();
  assert.equal(rowsAfterFirst.length, 1);
  assert.equal(rowsAfterFirst[0].device_id, 'lg22-node001');
  assert.equal(rowsAfterFirst[0].sid, '1');
  checkLedger1.close();

  // Start #2 against the EXACT SAME persistent SQLite DB: MUST succeed without UNIQUE constraint error!
  const rt2 = await startPhase22nIngressRuntime(baseOpts);
  await rt2.shutdown();

  const checkLedger2 = new Ledger(persistentLedgerPath);
  try {
    const rowsAfterSecond = checkLedger2.db.prepare('SELECT device_id, logical_node, sid, key_id, version, active FROM devices').all();
    assert.equal(rowsAfterSecond.length, 1, 'Restart must not create duplicate device rows');
    assert.deepEqual(
      { ...rowsAfterSecond[0] },
      { device_id: 'lg22-node001', logical_node: 'node001', sid: '1', key_id: 'k_node001_v1', version: '1', active: 1 },
    );
    const noncePreserved = checkLedger2.db
      .prepare('SELECT request_id FROM nonces WHERE device_id=? AND nonce=?')
      .get('lg22-node001', '1234567890abcdef1234567890abcdef');
    assert.equal(noncePreserved.request_id, 'abcdef1234567890abcdef1234567890');

    // Genuine metadata conflict on same device_id MUST fail closed (never overwrite)
    assert.throws(
      () => ensureNode1DeviceBinding(checkLedger2, {
        deviceId: 'lg22-node001',
        logicalNode: 'node001',
        sid: '1',
        keyId: 'k_node001_v2',
        version: '2',
      }),
      /Device registration conflict/,
    );

    // Genuine slot conflict (different device_id claiming sid=1) MUST fail closed
    assert.throws(
      () => ensureNode1DeviceBinding(checkLedger2, {
        deviceId: 'lg22-node999',
        logicalNode: 'node001',
        sid: '1',
        keyId: 'k_node001_v1',
        version: '1',
      }),
      /Device slot conflict for sid=1/,
    );

    // Revoked device (active=0) MUST fail closed (never silently reactivated)
    checkLedger2.revoke('lg22-node001');
    assert.throws(
      () => ensureNode1DeviceBinding(checkLedger2, {
        deviceId: 'lg22-node001',
        logicalNode: 'node001',
        sid: '1',
        keyId: 'k_node001_v1',
        version: '1',
      }),
      /revoked/,
    );
  } finally {
    checkLedger2.close();
  }
});
