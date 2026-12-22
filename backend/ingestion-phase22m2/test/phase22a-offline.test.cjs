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

const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const firmwareDir = path.resolve(__dirname, '../firmware/LuminaGrid_Phase22M2_Standalone_Node');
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
});

after(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('1. Static firmware safety audit: zero Wi-Fi dependency, zero setInsecure, zero production host or real keys', () => {
  const files = fs.readdirSync(firmwareDir);
  assert.ok(files.includes('LuminaGrid_Phase22M2_Standalone_Node.ino'));
  assert.ok(files.includes('NodeProfiles.h'));
  assert.ok(files.includes('SensorCalibration.h'));
  assert.ok(files.includes('LocalRelayController.h'));
  assert.ok(files.includes('CellularTransport.h'));
  assert.ok(files.includes('PrivateConfigStore.h'));
  const inoSrc = fs.readFileSync(path.join(firmwareDir, 'LuminaGrid_Phase22M2_Standalone_Node.ino'), 'utf8');
  assert.ok(inoSrc.includes('LUMINAGRID STREETLIGHT NODE'), 'Missing legacy startup banner');
  assert.ok(inoSrc.includes('LDR STABLE STATE CHANGED TO: '), 'Missing legacy LDR event log');
  assert.ok(inoSrc.includes('STATUS CHANGED: '), 'Missing legacy STATUS CHANGED log');
  assert.ok(inoSrc.includes('CALIBRATION: UNVERIFIED'), 'Missing CALIBRATION: UNVERIFIED indicator');
  assert.ok(inoSrc.includes('printReadableModemCheck('), 'Missing readable MODEM_CHECK section');
  assert.ok(inoSrc.includes('strcmp(line, "MODEM_CHECK") == 0'), 'Missing MODEM_CHECK command handler');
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
