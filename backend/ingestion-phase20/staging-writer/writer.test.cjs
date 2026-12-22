'use strict';

// Offline-only integration test suite for wss-adapter.cjs (Phase 20J Stage 3).
// Covers all 16 required scenarios using the cached loopback Java RTDB emulator,
// node1-staging.rules.json, Phase 7 Engine + Ledger, Stage 1 transport-guard,
// Stage 2 auth-session, and local synthetic stall/redirect/WSS servers.
// Zero real Firebase connections, zero production hosts, zero live credentials.

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { X509Certificate } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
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

const PROJECT = 'demo-luminagrid-phase20j-writer';
const API_KEY = 'test-only-phase20j-stage3-key';
const HOST = '127.0.0.1';
const WINDOWS_OPENSSL = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const RULES_PATH = path.resolve(__dirname, '../firebase-staging/node1-staging.rules.json');
const TEMP_ROOT = fs.realpathSync(os.tmpdir());
const TEMP_PREFIX = 'LuminaGrid-Stage3-Writer-';
const NOW = Date.parse('2026-11-18T00:00:00.000Z');
const OLD_HEARTBEAT = new Date(NOW - 60_000).toISOString();

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

let sandbox;
let emulator;
let emulatorPort;
let testEnv;

async function assignPort() {
  const server = net.createServer().listen(0, HOST);
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  return port;
}

async function asOwner(use) {
  let out;
  await testEnv.withSecurityRulesDisabled(async ctx => {
    out = await use(ctx.database());
  });
  return out;
}

async function inspectDb(leaf) {
  return asOwner(async db => (await sdk.get(sdk.ref(db, leaf))).val());
}

function generateEphemeralCert(cn, san) {
  const openssl = process.platform === 'win32' ? WINDOWS_OPENSSL : 'openssl';
  if (process.platform === 'win32' && !fs.existsSync(openssl)) {
    throw new Error('Required native MinGW OpenSSL binary not found');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'LuminaGrid-Stage3-TLS-'));
  try {
    const keyPath = path.join(dir, 'srv.key');
    const certPath = path.join(dir, 'srv.pem');
    execFileSync(
      openssl,
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '1', '-nodes',
        '-keyout', keyPath, '-out', certPath,
        '-subj', `/CN=${cn}`, '-addext', `subjectAltName=${san}`,
      ],
      { stdio: 'pipe', windowsHide: true },
    );
    const key = fs.readFileSync(keyPath);
    const cert = fs.readFileSync(certPath);
    const x509 = new X509Certificate(cert);
    const now = Date.now();
    assert.ok(Date.parse(x509.validFrom) <= now && now < Date.parse(x509.validTo));
    return { key, cert };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Each adapter scenario runs in a clean fresh pinned-Node child process so
// Stage 1 transport-guard is installed BEFORE firebase/auth or firebase/database loads.
// Uses async spawn so parent-hosted local mock WS/WSS servers remain responsive.
function runWriterChild(bodyCode, payload = {}, extraEnv = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|node_options|node_tls_reject_unauthorized|sslkeylogfile|node_debug|node_debug_native|debug|google_application_credentials|firebase_)/i.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, extraEnv, { STAGE3_PAYLOAD: JSON.stringify(payload) });
  const script = `
    'use strict';
    (async () => {
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const load7 = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      const { createMockUserToken } = load7('@firebase/util');
      const { Ledger } = require('../../ingestion-phase7/src/ledger.cjs');
      const { Engine } = require('../../ingestion-phase7/src/engine.cjs');
      const { StorageFault } = require('../../ingestion-phase7/src/firebase-adapter.cjs');
      const { NOW, row, request, fixture } = require('../../ingestion-phase7/test/helpers.cjs');
      const { createOfflineWssAdapter } = require('./wss-adapter.cjs');
      const P = JSON.parse(process.env.STAGE3_PAYLOAD);

      function makeConfig(overrides = {}) {
        return {
          enabled: true,
          mode: 'offline-loopback',
          node: { logicalNode: 'node001', sid: '1', streetlightId: 1, ...(overrides.node || {}) },
          firebase: {
            projectId: '${PROJECT}',
            namespace: '${PROJECT}',
            databaseHost: '127.0.0.1',
            databasePort: P.port,
            protocol: 'ws:',
            appCheckRequired: false,
            authApiKey: '${API_KEY}',
            authHosts: ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com'],
            ...(overrides.firebase || {}),
          },
          transport: {
            operationTimeoutMs: 5000,
            allowRedirects: false,
            allowProxies: false,
            minTlsVersion: 'TLSv1.2',
            requireTlsVerification: true,
            allowRestFallback: false,
            allowLongPollFallback: false,
            allowReconnectSessionParams: false,
            ...(overrides.transport || {}),
          },
          ...('enabled' in overrides ? { enabled: overrides.enabled } : {}),
        };
      }

      function makeAuthHarness({ tokenClaims = {}, customToken = 'test-only-s3-custom', refreshToken = 'test-only-s3-refresh', authUrls = [] } = {}) {
        const wallNow = Date.now();
        const idToken = createMockUserToken({
          sub: 'phase7-ingress',
          service: 'telemetry-ingress',
          environment: 'phase7-staging',
          exp: Math.floor((wallNow + 1_800_000) / 1000),
          ...tokenClaims,
        }, '${PROJECT}');
        return {
          idToken,
          customToken,
          refreshToken,
          clock: () => wallNow,
          getCustomToken: async () => customToken,
          verifyToken: async lease => ({ verified: lease.token === idToken, trustLevel: 'mocked-offline-assertion' }),
          authMockTransport: async (target, opts) => {
            authUrls.push(target);
            const u = new URL(target);
            if (u.pathname === '/v1/accounts:signInWithCustomToken') {
              return Response.json({ idToken, refreshToken, expiresIn: '1800', localId: 'phase7-ingress' });
            }
            if (u.pathname === '/v1/accounts:lookup') {
              return Response.json({ users: [{ localId: 'phase7-ingress' }] });
            }
            if (u.pathname === '/v1/token') {
              return Response.json({ access_token: idToken, refresh_token: refreshToken, expires_in: '1800' });
            }
            throw new Error('Unexpected mocked Auth endpoint');
          },
        };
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
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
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
  sandbox = fs.mkdtempSync(path.join(TEMP_ROOT, TEMP_PREFIX));
  const java = 'C:/Program Files/Android/openjdk/jdk-21.0.8/bin/java.exe';
  const jar = path.join(os.tmpdir(), 'LuminaGrid-Phase6-Emulators/firebase-database-emulator-v4.11.2.jar');
  assert.ok(fs.existsSync(java) && fs.existsSync(jar), 'Cached JDK and RTDB emulator required');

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
  let childErr;
  emulator.on('error', err => { childErr = err; });
  for (let i = 0; i < 100; i++) {
    if (childErr || emulator.exitCode !== null) throw new Error('Emulator exited before readiness');
    try {
      await fetch(`http://${HOST}:${emulatorPort}/.json?ns=${PROJECT}`, { signal: AbortSignal.timeout(300) });
      testEnv = await initializeTestEnvironment({
        projectId: PROJECT,
        database: { host: HOST, port: emulatorPort, rules: fs.readFileSync(RULES_PATH, 'utf8') },
      });
      return;
    } catch (err) {
      if (err.name !== 'TimeoutError' && err.cause?.code !== 'ECONNREFUSED') throw err;
      await sleep(100);
    }
  }
  throw new Error('Emulator startup timeout');
}, { timeout: 20_000 });

after(async () => {
  try {
    await testEnv?.cleanup();
  } finally {
    if (emulator?.pid && emulator.exitCode === null && emulator.signalCode === null) {
      const exited = once(emulator, 'exit');
      emulator.kill();
      await exited;
    }
    if (sandbox) {
      const resolved = fs.realpathSync(sandbox);
      assert.equal(resolved, sandbox);
      assert.equal(path.dirname(resolved), TEMP_ROOT);
      assert.ok(path.basename(resolved).startsWith(TEMP_PREFIX));
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
});

beforeEach(async () => {
  await asOwner(db => sdk.set(sdk.ref(db), {
    streetlight: {
      1: { streetlight_id: 1, status: 'Offline', last_seen: OLD_HEARTBEAT },
      3: { streetlight_id: 3, status: 'Offline', last_seen: OLD_HEARTBEAT },
    },
    user: { synthetic_admin: { role: 'admin' } },
  }));
});

test('1 & 5: valid authenticated Node 1 reading and heartbeat commit with zero credentials in URLs', async () => {
  const ledgerFile = path.join(sandbox, 's1.sqlite');
  const res = await runWriterChild(`
    const authUrls = [];
    const auth = makeAuthHarness({ authUrls });
    const adapter = createOfflineWssAdapter(makeConfig(), auth);
    const ledger = new Ledger(P.ledgerFile);
    fixture.provision(ledger);
    const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });
    try {
      assert.equal(adapter.trustBoundary.cryptographicVerification, false);
      assert.equal(adapter.trustBoundary.realStagingPermitted, false);
      const signed = request();
      const result = await engine.submit(signed.meta, signed.raw);
      assert.equal(result.status, 200);
      assert.equal(result.body.code, 'committed');
      assert.equal(adapter.guard.stats().wsBlocked, 0);
      assert.equal(adapter.guard.stats().httpBlocked, 0);
      assert.ok(adapter.guard.stats().wsAllowed >= 2);
      for (const secret of [auth.customToken, auth.refreshToken, auth.idToken]) {
        assert.ok(authUrls.every(u => !u.includes(secret)));
      }
      // Verify active guard rejects any confidential token in URLs.
      const fayeMod = load7('faye-websocket');
      assert.throws(() => new fayeMod.Client('ws://127.0.0.1:' + P.port + '/.ws?v=5&ns=${PROJECT}&auth=' + auth.idToken), { code: 'confidential_token_in_url' });
      process.stdout.write(JSON.stringify({ readingId: signed.sample.reading_id, sample: signed.sample }));
    } finally {
      ledger.close();
      await adapter.close();
    }
    assert.equal(adapter.isClosed(), true);
    assert.equal(adapter.guard.isInstalled(), false);
  `, { port: emulatorPort, ledgerFile });

  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(await inspectDb(`sensor_reading/1/${out.readingId}`), out.sample);
  assert.equal(await inspectDb('streetlight/1/last_seen'), out.sample.timestamp);
});

test('2 & 3: exact 8-field schema, Rules enforcement, and Node 3 cross-node isolation', async () => {
  const ledgerFile = path.join(sandbox, 's23.sqlite');
  const res = await runWriterChild(`
    const auth = makeAuthHarness();
    const adapter = createOfflineWssAdapter(makeConfig(), auth);
    const ledger = new Ledger(P.ledgerFile);
    fixture.provision(ledger);
    const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });
    try {
      // Node 1 device attempting to send Node 3 payload is denied by Engine (403).
      const cross = request({ device: fixture.devices[0], sample: row(3, 701) });
      assert.equal((await engine.submit(cross.meta, cross.raw)).status, 403);

      // Direct adapter calls for Node 3 fail closed with StorageFault('conflict').
      await assert.rejects(() => adapter.ensureReading('3', row(3, 702)), err => err instanceof StorageFault && err.kind === 'conflict');
      await assert.rejects(() => adapter.ensureHeartbeat('3', new Date(NOW).toISOString()), err => err instanceof StorageFault && err.kind === 'conflict');

      // Malformed / excess-field reading rejected before write.
      const badSample = { ...row(1, 703), extra_field: 1 };
      await assert.rejects(() => adapter.ensureReading('1', badSample), err => err instanceof StorageFault && err.kind === 'conflict');
      await assert.rejects(() => adapter.ensureReading('1', { ...row(1, 704), streetlight_id: 3 }), err => err instanceof StorageFault && err.kind === 'conflict');
    } finally {
      ledger.close();
      await adapter.close();
    }
    process.stdout.write('RULES_NODE3_OK');
  `, { port: emulatorPort, ledgerFile });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'RULES_NODE3_OK');
  assert.equal(await inspectDb('sensor_reading/3'), null);
  assert.equal(await inspectDb('sensor_reading/1'), null);
  assert.equal(await inspectDb('streetlight/3/last_seen'), OLD_HEARTBEAT);
});

test('4: expired or revoked synthetic Auth lease fails closed and preserves PENDING without writes', async () => {
  const ledgerFile = path.join(sandbox, 's4.sqlite');
  const res = await runWriterChild(`
    // Part A: revoked Auth session
    const auth = makeAuthHarness();
    const adapter = createOfflineWssAdapter(makeConfig(), auth);
    const ledger = new Ledger(P.ledgerFile);
    fixture.provision(ledger);
    const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });
    try {
      adapter.authSession.revoke();
      const signed = request();
      const res1 = await engine.submit(signed.meta, signed.raw);
      assert.equal(res1.status, 503);
      assert.equal(res1.body.code, 'commit_not_confirmed');
      assert.equal(ledger.request(signed.meta.deviceId, signed.meta.requestId).state, 'PENDING');
      assert.equal(adapter.guard.stats().wsAllowed, 0);
    } finally {
      ledger.close();
      await adapter.close();
    }
    process.stdout.write('REVOKED_OK');
  `, { port: emulatorPort, ledgerFile });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'REVOKED_OK');
  assert.equal(await inspectDb('sensor_reading/1'), null);

  // Part B: expired Auth token claim
  const ledgerFile2 = path.join(sandbox, 's4b.sqlite');
  const resExp = await runWriterChild(`
    const auth = makeAuthHarness({ tokenClaims: { exp: Math.floor((Date.now() - 10_000) / 1000) } });
    const adapter = createOfflineWssAdapter(makeConfig(), auth);
    const ledger = new Ledger(P.ledgerFile);
    fixture.provision(ledger);
    const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });
    try {
      const signed = request();
      const r = await engine.submit(signed.meta, signed.raw);
      assert.equal(r.status, 503);
      assert.equal(ledger.request(signed.meta.deviceId, signed.meta.requestId).state, 'PENDING');
      assert.equal(adapter.guard.stats().wsAllowed, 0);
    } finally {
      ledger.close();
      await adapter.close();
    }
    process.stdout.write('EXPIRED_OK');
  `, { port: emulatorPort, ledgerFile: ledgerFile2 });

  assert.equal(resExp.status, 0, resExp.stderr);
  assert.equal(resExp.stdout, 'EXPIRED_OK');
  assert.equal(await inspectDb('sensor_reading/1'), null);
});

test('6, 9 & 10: App Check ?ac=, proxy injection, and REST/long-poll/XHR fallbacks are all refused', async () => {
  // App Check required in config rejected fail-closed.
  const appCheckRes = await runWriterChild(`
    const auth = makeAuthHarness();
    assert.throws(() => createOfflineWssAdapter(makeConfig({ firebase: { appCheckRequired: true } }), auth), { code: 'app_check_unsupported_on_pinned_sdk' });
    process.stdout.write('APPCHECK_CFG_OK');
  `, { port: emulatorPort });
  assert.equal(appCheckRes.status, 0, appCheckRes.stderr);
  assert.equal(appCheckRes.stdout, 'APPCHECK_CFG_OK');

  // Proxy env var injection rejected fail-closed before socket creation.
  const proxyRes = await runWriterChild(`
    const auth = makeAuthHarness();
    assert.throws(() => createOfflineWssAdapter(makeConfig(), auth), { code: 'unsafe_runtime_env' });
    process.stdout.write('PROXY_ENV_OK');
  `, { port: emulatorPort }, { HTTPS_PROXY: 'http://127.0.0.1:8888' });
  assert.equal(proxyRes.status, 0, proxyRes.stderr);
  assert.equal(proxyRes.stdout, 'PROXY_ENV_OK');

  // Inside active adapter, ?ac=, proxy option, REST (*.json), long-poll (/.lp), and XHR all refused.
  const fallbackRes = await runWriterChild(`
    const auth = makeAuthHarness();
    const adapter = createOfflineWssAdapter(makeConfig(), auth);
    const fayeMod = load7('faye-websocket');
    try {
      const wsBase = 'ws://127.0.0.1:' + P.port + '/.ws?v=5&ns=${PROJECT}';
      assert.throws(() => new fayeMod.Client(wsBase + '&ac=appcheck-tok'), { code: 'app_check_url_leak_forbidden' });
      assert.throws(() => new fayeMod.Client(wsBase, [], { proxy: { origin: 'http://127.0.0.1:8888' } }), { code: 'proxy_forbidden' });
      assert.throws(() => new fayeMod.Client('ws://127.0.0.1:' + P.port + '/.lp?v=5&ns=${PROJECT}'), { code: 'long_poll_fallback_forbidden' });
      assert.throws(() => globalThis.fetch('http://127.0.0.1:' + P.port + '/sensor_reading/1.json'), { code: 'rest_fallback_forbidden' });
      assert.throws(() => globalThis.fetch('http://127.0.0.1:' + P.port + '/.lp?ns=${PROJECT}'), { code: 'long_poll_fallback_forbidden' });
      assert.throws(() => new globalThis.XMLHttpRequest(), { code: 'xhr_rest_fallback_forbidden' });
    } finally {
      await adapter.close();
    }
    process.stdout.write('FALLBACK_BLOCKED_OK');
  `, { port: emulatorPort });
  assert.equal(fallbackRes.status, 0, fallbackRes.stderr);
  assert.equal(fallbackRes.stdout, 'FALLBACK_BLOCKED_OK');
});

test('7: unauthorized regional shard redirect is blocked before sending credentials to redirected host', async () => {
  const srv = http.createServer();
  const sockets = new Set();
  srv.on('upgrade', (req, socket, body) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const ws = new faye(req, socket, body);
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'c', d: { t: 'r', d: 's-evil-shard.asia-southeast1.firebasedatabase.app' } }));
    });
  });
  srv.listen(0, HOST);
  await once(srv, 'listening');
  const { port } = srv.address();

  try {
    const res = await runWriterChild(`
      const auth = makeAuthHarness();
      const adapter = createOfflineWssAdapter(makeConfig({ transport: { operationTimeoutMs: 400 } }), auth);
      try {
        await assert.rejects(() => adapter.ensureReading('1', row(1, 710)), err => err instanceof StorageFault && err.kind === 'ambiguous');
        const snap = adapter.guard.stats();
        assert.ok(snap.wsBlocked >= 1);
        assert.ok(snap.blockedReasons.some(r => r.kind === 'ws' && r.code === 'unapproved_ws_destination'));
        assert.equal(adapter.guard.activeSocketCount(), 0);
      } finally {
        await adapter.close();
      }
      process.stdout.write('SHARD_BLOCKED_OK');
    `, { port });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'SHARD_BLOCKED_OK');
  } finally {
    for (const s of sockets) s.destroy();
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
  }
});

test('8: controlled local WSS rejects untrusted CA and wrong-hostname certs fail-closed', async () => {
  const badCert = generateEphemeralCert('wrong-host.invalid', 'DNS:wrong-host.invalid');
  const srv = https.createServer({ key: badCert.key, cert: badCert.cert, minVersion: 'TLSv1.2' });
  let upgradesCompleted = 0;
  srv.on('upgrade', (req, socket, body) => {
    upgradesCompleted++;
    const ws = new faye(req, socket, body);
    ws.close();
  });
  srv.listen(0, HOST);
  await once(srv, 'listening');
  const { port } = srv.address();

  try {
    const res = await runWriterChild(`
      const auth = makeAuthHarness();
      const adapter = createOfflineWssAdapter(
        makeConfig({ firebase: { databaseHost: 'localhost', databasePort: P.port, protocol: 'wss:' }, transport: { operationTimeoutMs: 500 } }),
        auth,
      );
      try {
        await assert.rejects(() => adapter.ensureReading('1', row(1, 711)), err => err instanceof StorageFault && err.kind === 'ambiguous');
        assert.equal(adapter.guard.activeSocketCount(), 0);
      } finally {
        await adapter.close();
      }
      process.stdout.write('WSS_TLS_REJECTED_OK');
    `, { port });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'WSS_TLS_REJECTED_OK');
    // Server never completed a TLS/WebSocket upgrade because client rejected untrusted/mismatched cert.
    assert.equal(upgradesCompleted, 0);
  } finally {
    badCert.key.fill(0);
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
  }
});

test('11: bounded transaction retry exhaustion aborts at configured cap (far below SDK 25-retry limit)', async () => {
  // Local RTDB protocol mock server that replies datastale to every conditional put ('p' with hash),
  // forcing the SDK to retry the transaction callback until our adapter's cap aborts it.
  const srv = http.createServer();
  const sockets = new Set();
  let putCount = 0;
  srv.on('upgrade', (req, socket, body) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const ws = new faye(req, socket, body);
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'c', d: { t: 'h', d: { ts: Date.now(), v: '5', h: `${HOST}:${srv.address().port}`, s: 'mock-sess' } } }));
    });
    ws.on('message', ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t !== 'd' || !msg.d) return;
      const { r, a } = msg.d;
      if (a === 'auth' || a === 's') {
        ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: {} } } }));
      } else if (a === 'q' || a === 'l') {
        ws.send(JSON.stringify({ t: 'd', d: { b: { p: 'sensor_reading/1/r_712_abcd', d: null }, a: 'd' } }));
        ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: {} } } }));
      } else if (a === 'p') {
        putCount++;
        ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'datastale', d: 'Transaction too old' } } }));
      }
    });
  });
  srv.listen(0, HOST);
  await once(srv, 'listening');
  const { port } = srv.address();

  try {
    const res = await runWriterChild(`
      const auth = makeAuthHarness();
      const adapter = createOfflineWssAdapter(makeConfig({ transport: { operationTimeoutMs: 3000 } }), {
        ...auth,
        maxTransactionAttempts: 2,
      });
      try {
        await assert.rejects(() => adapter.ensureReading('1', row(1, 712)), err => err instanceof StorageFault && err.kind === 'unavailable');
        assert.equal(adapter.diagnostics().retryExhaustions, 1);
      } finally {
        await adapter.close();
      }
      process.stdout.write('RETRY_BOUND_OK');
    `, { port });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'RETRY_BOUND_OK');
    assert.ok(putCount >= 1 && putCount <= 3, `Expected bounded retries <= 3, saw ${putCount}`);
  } finally {
    for (const s of sockets) s.destroy();
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
  }
});

test('12: stalled transaction hits bounded deadline, tears down active sockets, and prevents late false success', async () => {
  const srv = http.createServer();
  const sockets = new Set();
  let sawClientDisconnect = false;
  srv.on('upgrade', (req, socket, body) => {
    sockets.add(socket);
    socket.once('close', () => {
      sawClientDisconnect = true;
      sockets.delete(socket);
    });
    const ws = new faye(req, socket, body);
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'c', d: { t: 'h', d: { ts: Date.now(), v: '5', h: `${HOST}:${srv.address().port}`, s: 'stall-sess' } } }));
    });
    ws.on('message', ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === 'd' && msg.d && msg.d.a === 'auth') {
        ws.send(JSON.stringify({ t: 'd', d: { r: msg.d.r, b: { s: 'ok', d: {} } } }));
      }
      // Deliberately stall every subsequent read/transaction request forever.
    });
  });
  srv.listen(0, HOST);
  await once(srv, 'listening');
  const { port } = srv.address();

  const ledgerFile = path.join(sandbox, 's12.sqlite');
  try {
    const res = await runWriterChild(`
      const auth = makeAuthHarness();
      const adapter = createOfflineWssAdapter(makeConfig({ transport: { operationTimeoutMs: 250 } }), auth);
      const ledger = new Ledger(P.ledgerFile);
      fixture.provision(ledger);
      const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });
      try {
        const t0 = Date.now();
        const signed = request({ sample: row(1, 713) });
        const out = await engine.submit(signed.meta, signed.raw);
        const elapsed = Date.now() - t0;
        assert.equal(out.status, 503);
        assert.equal(out.body.code, 'commit_not_confirmed');
        assert.equal(ledger.request(signed.meta.deviceId, signed.meta.requestId).state, 'PENDING');
        assert.ok(elapsed < 2500, 'Expected bounded timeout + readback timeout, elapsed=' + elapsed);
        assert.ok(adapter.diagnostics().timeoutsTriggered >= 1);
        assert.equal(adapter.guard.activeSocketCount(), 0);
      } finally {
        ledger.close();
        await adapter.close();
      }
      process.stdout.write('STALL_TEARDOWN_OK');
    `, { port, ledgerFile });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'STALL_TEARDOWN_OK');
    assert.equal(sawClientDisconnect, true);
  } finally {
    for (const s of sockets) s.destroy();
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
  }
});

test('13: uncertain commit after emulator write recovers via fresh-session readback without duplicates, and rejects conflicting existing payload', async () => {
  // Part A: lost acknowledgment after real emulator write -> fresh-session readback confirms exact match!
  const ledgerFile = path.join(sandbox, 's13a.sqlite');
  const res = await runWriterChild(`
    const auth = makeAuthHarness();
    let droppedOnce = false;
    const adapter = createOfflineWssAdapter(makeConfig(), {
      ...auth,
      onStage(stage) {
        if (stage === 'after_reading_commit' && !droppedOnce) {
          droppedOnce = true;
          throw new Error('simulated_lost_ack_after_commit');
        }
      },
    });
    const ledger = new Ledger(P.ledgerFile);
    fixture.provision(ledger);
    const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });
    try {
      const signed = request({ sample: row(1, 714) });
      const out = await engine.submit(signed.meta, signed.raw);
      assert.equal(out.status, 200);
      assert.equal(out.body.code, 'committed');
      assert.equal(droppedOnce, true);
      assert.ok(adapter.diagnostics().authoritativeReadbacks >= 1);
      assert.ok(adapter.diagnostics().sessionsOpened >= 3); // reading tx + fresh readback + heartbeat tx
      process.stdout.write(JSON.stringify({ readingId: signed.sample.reading_id, sample: signed.sample }));
    } finally {
      ledger.close();
      await adapter.close();
    }
  `, { port: emulatorPort, ledgerFile });

  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(await inspectDb('sensor_reading/1'), { [out.readingId]: out.sample });
  assert.equal(await inspectDb('streetlight/1/last_seen'), out.sample.timestamp);

  // Part B: conflicting payload already stored at same reading_id -> fresh-session readback fails closed (409 conflict)!
  const conflicting = { ...out.sample, current: 2.0, power_consumption: 24.0 };
  const ledgerFileB = path.join(sandbox, 's13b.sqlite');
  const resConflict = await runWriterChild(`
    const auth = makeAuthHarness();
    const adapter = createOfflineWssAdapter(makeConfig(), auth);
    const ledger = new Ledger(P.ledgerFile);
    fixture.provision(ledger);
    const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });
    try {
      const signed = request({ sample: P.conflicting });
      const out = await engine.submit(signed.meta, signed.raw);
      assert.equal(out.status, 409);
      assert.equal(out.body.code, 'storage_conflict');
      assert.equal(ledger.request(signed.meta.deviceId, signed.meta.requestId).state, 'CONFLICT');
      assert.ok(adapter.diagnostics().authoritativeReadbacks >= 1);
    } finally {
      ledger.close();
      await adapter.close();
    }
    process.stdout.write('CONFLICT_FAILCLOSED_OK');
  `, { port: emulatorPort, ledgerFile: ledgerFileB, conflicting });

  assert.equal(resConflict.status, 0, resConflict.stderr);
  assert.equal(resConflict.stdout, 'CONFLICT_FAILCLOSED_OK');
  // Original stored sample must remain completely untouched.
  assert.deepEqual(await inspectDb(`sensor_reading/1/${out.readingId}`), out.sample);
});

test('14: duplicate delivery returns replay without refreshing heartbeat and older sample never regresses last_seen', async () => {
  const ledgerFile = path.join(sandbox, 's14.sqlite');
  const res = await runWriterChild(`
    const auth = makeAuthHarness();
    const adapter = createOfflineWssAdapter(makeConfig(), auth);
    let now = NOW;
    const ledger = new Ledger(P.ledgerFile);
    fixture.provision(ledger);
    const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => now });
    try {
      const newer = request({ sample: row(1, 715, NOW) });
      const older = request({ sample: row(1, 716, NOW - 2000) });
      assert.equal((await engine.submit(newer.meta, newer.raw)).status, 200);
      assert.equal((await engine.submit(older.meta, older.raw)).status, 200);

      now += 86_400_000;
      const replay = await engine.submit(newer.meta, newer.raw);
      assert.equal(replay.status, 200);
      assert.equal(replay.body.replay, true);
      process.stdout.write(JSON.stringify({ newerId: newer.sample.reading_id, olderId: older.sample.reading_id, newerTs: newer.sample.timestamp }));
    } finally {
      ledger.close();
      await adapter.close();
    }
  `, { port: emulatorPort, ledgerFile });

  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(Object.keys(await inspectDb('sensor_reading/1')).sort(), [out.newerId, out.olderId].sort());
  assert.equal(await inspectDb('streetlight/1/last_seen'), out.newerTs);
});

test('15: SQLite restart recovers pending outbox across process restart and preserves nonce replay protection', async () => {
  const ledgerFile = path.join(sandbox, 's15.sqlite');
  // Process 1: Auth revoked -> request persisted as PENDING, zero writes.
  const first = await runWriterChild(`
    const auth = makeAuthHarness();
    const adapter = createOfflineWssAdapter(makeConfig(), auth);
    const ledger = new Ledger(P.ledgerFile);
    fixture.provision(ledger);
    const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });
    try {
      adapter.authSession.revoke();
      const signed = request({ sample: row(1, 717), requestId: 'a'.repeat(32), nonce: 'b'.repeat(32) });
      const out = await engine.submit(signed.meta, signed.raw);
      assert.equal(out.status, 503);
      assert.equal(ledger.request(signed.meta.deviceId, signed.meta.requestId).state, 'PENDING');
      process.stdout.write(JSON.stringify({ readingId: signed.sample.reading_id, sample: signed.sample }));
    } finally {
      ledger.close();
      await adapter.close();
    }
  `, { port: emulatorPort, ledgerFile });
  assert.equal(first.status, 0, first.stderr);
  const saved = JSON.parse(first.stdout);
  assert.equal(await inspectDb('sensor_reading/1'), null);

  // Process 2: Reopen same SQLite ledger with working Auth -> recoverPending commits once, nonce replay rejected 409.
  const second = await runWriterChild(`
    const auth = makeAuthHarness();
    const adapter = createOfflineWssAdapter(makeConfig(), auth);
    const ledger = new Ledger(P.ledgerFile);
    fixture.provision(ledger);
    const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW + 10_000 });
    try {
      await engine.recoverPending();
      const same = request({ sample: row(1, 717), requestId: 'a'.repeat(32), nonce: 'b'.repeat(32) });
      const ack = await engine.submit(same.meta, same.raw);
      assert.equal(ack.status, 200);
      assert.equal(ack.body.replay, true);

      // Reusing the same nonce with a different requestId must be rejected 409 replay_denied.
      const replayAttack = request({ sample: row(1, 718), requestId: 'c'.repeat(32), nonce: 'b'.repeat(32) });
      const denied = await engine.submit(replayAttack.meta, replayAttack.raw);
      assert.equal(denied.status, 409);
      assert.equal(denied.body.code, 'replay_denied');
    } finally {
      ledger.close();
      await adapter.close();
    }
    process.stdout.write('RESTART_RECOVERY_OK');
  `, { port: emulatorPort, ledgerFile });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, 'RESTART_RECOVERY_OK');
  assert.deepEqual(await inspectDb('sensor_reading/1'), { [saved.readingId]: saved.sample });
  assert.equal(await inspectDb('streetlight/1/last_seen'), saved.sample.timestamp);
});

test('16: completely disarmed configuration opens zero network connections', async () => {
  let tcpConnections = 0;
  const probe = net.createServer(sock => {
    tcpConnections++;
    sock.destroy();
  });
  probe.listen(0, HOST);
  await once(probe, 'listening');
  const { port } = probe.address();

  try {
    const res = await runWriterChild(`
      const auth = makeAuthHarness();
      assert.throws(() => createOfflineWssAdapter(makeConfig({ enabled: false }), auth), { code: 'staging_writer_disarmed' });
      const omitted = makeConfig();
      delete omitted.enabled;
      assert.throws(() => createOfflineWssAdapter(omitted, auth), { code: 'staging_writer_disarmed' });
      process.stdout.write('DISARMED_ZERO_NET_OK');
    `, { port });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'DISARMED_ZERO_NET_OK');
    assert.equal(tcpConnections, 0);
  } finally {
    await new Promise(r => probe.close(r));
  }
});
