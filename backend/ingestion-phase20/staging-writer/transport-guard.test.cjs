'use strict';

// Offline-only unit and loopback verification suite for config.cjs and transport-guard.cjs.
// Zero real Firebase connections, zero production hosts, zero real credentials.

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { X509Certificate } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  ConfigError,
  DEFAULT_DISARMED_CONFIG,
  validateStagingWriterConfig,
  assertArmedConfig,
} = require('./config.cjs');
const {
  TransportGuardError,
  installTransportGuard,
} = require('./transport-guard.cjs');

const phase7Require = createRequire(path.resolve(__dirname, '../../ingestion-phase7/package.json'));
const faye = phase7Require('faye-websocket');
const WINDOWS_OPENSSL = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const TEST_PROJECT = 'demo-luminagrid-phase20j';

function baseConfig(overrides = {}) {
  return {
    enabled: true,
    mode: 'offline-loopback',
    node: { logicalNode: 'node001', sid: '1', streetlightId: 1, ...(overrides.node || {}) },
    firebase: {
      projectId: TEST_PROJECT,
      namespace: TEST_PROJECT,
      databaseHost: '127.0.0.1',
      databasePort: 19999,
      protocol: 'ws:',
      appCheckRequired: false,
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
    ...('mode' in overrides ? { mode: overrides.mode } : {}),
  };
}

function generateEphemeralCert(cn, san) {
  const openssl = process.platform === 'win32' ? WINDOWS_OPENSSL : 'openssl';
  if (process.platform === 'win32' && !fs.existsSync(openssl)) {
    throw new Error('Required native MinGW OpenSSL binary not found');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'LuminaGrid-Phase20J-TLS-'));
  try {
    const keyPath = path.join(dir, 'test.key');
    const certPath = path.join(dir, 'test.pem');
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

async function startWsServer({ tls } = {}) {
  const server = tls
    ? https.createServer({ key: tls.key, cert: tls.cert, minVersion: 'TLSv1.2' })
    : http.createServer();
  const received = [];
  server.on('upgrade', (req, socket, body) => {
    if (!faye.isWebSocket(req)) {
      socket.destroy();
      return;
    }
    const ws = new faye(req, socket, body);
    ws.on('message', event => {
      received.push(event.data);
      ws.send('ack:' + event.data);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    port,
    received,
    async close() {
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function runNodeChild(code, extraEnv = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|node_options|node_tls_reject_unauthorized|sslkeylogfile|node_debug|node_debug_native|debug|google_application_credentials|firebase_)/i.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, ['-e', code], {
    cwd: __dirname,
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

test('disarmed default refuses activation and blocks all networking', () => {
  assert.equal(DEFAULT_DISARMED_CONFIG.enabled, false);
  const omitted = baseConfig();
  delete omitted.enabled;
  const validated = validateStagingWriterConfig(omitted);
  assert.equal(validated.enabled, false);
  assert.deepEqual(validated.firebase.allowedShardHosts, []);
  assert.deepEqual(validated.firebase.authHosts, []);
  assert.equal(validated.firebase.authApiKey, null);
  assert.throws(() => assertArmedConfig(omitted), err => err instanceof ConfigError && err.code === 'staging_writer_disarmed');

  const guard = installTransportGuard(omitted);
  try {
    assert.throws(
      () => new faye.Client(`ws://127.0.0.1:19999/.ws?v=5&ns=${TEST_PROJECT}`),
      err => err instanceof TransportGuardError && err.code === 'staging_writer_disarmed',
    );
    assert.throws(
      () => globalThis.fetch('http://127.0.0.1:19999/.json'),
      err => err instanceof TransportGuardError && err.code === 'staging_writer_disarmed',
    );
    assert.throws(
      () => globalThis.fetch('https://example.invalid/'),
      err => err instanceof TransportGuardError && err.code === 'staging_writer_disarmed',
    );
    const snapshot = guard.stats();
    assert.equal(snapshot.wsAllowed, 0);
    assert.equal(snapshot.httpAllowed, 0);
    assert.equal(snapshot.wsBlocked, 1);
    assert.equal(snapshot.httpBlocked, 2);
  } finally {
    guard.uninstall();
  }
});

test('invalid and missing configuration properties are rejected fail-closed', () => {
  assert.throws(() => validateStagingWriterConfig(null), { code: 'missing_config' });
  assert.throws(() => validateStagingWriterConfig({}), { code: 'missing_config_key' });
  assert.throws(() => validateStagingWriterConfig({ ...baseConfig(), unexpected: 1 }), { code: 'unexpected_config_key' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ enabled: 'yes' })), { code: 'invalid_config' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ mode: 'staging' })), { code: 'unsupported_mode' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ firebase: { appCheckRequired: true } })), { code: 'app_check_unsupported_on_pinned_sdk' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ firebase: { protocol: 'https:' } })), { code: 'invalid_protocol' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ firebase: { databasePort: 0 } })), { code: 'invalid_database_port' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ firebase: { authApiKey: 'AIzaSyFakeRealLookingKey1234567890' } })), { code: 'invalid_auth_api_key' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ firebase: { authHosts: ['identitytoolkit.googleapis.com'] } })), { code: 'missing_auth_api_key' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ transport: { operationTimeoutMs: 50 } })), { code: 'invalid_timeout' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ transport: { allowRedirects: true } })), { code: 'redirects_forbidden' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ transport: { allowProxies: true } })), { code: 'proxies_forbidden' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ transport: { minTlsVersion: 'TLSv1' } })), { code: 'invalid_tls_version' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ transport: { requireTlsVerification: false } })), { code: 'insecure_tls_forbidden' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ transport: { allowRestFallback: true } })), { code: 'rest_fallback_forbidden' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ transport: { allowLongPollFallback: true } })), { code: 'long_poll_fallback_forbidden' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ transport: { allowReconnectSessionParams: true } })), { code: 'reconnect_params_forbidden' });
});

test('production Firebase destinations and wrong Node 1 identities are rejected', () => {
  assert.throws(
    () => validateStagingWriterConfig(baseConfig({ firebase: { projectId: 'luminagrid-cf8c4', namespace: 'luminagrid-cf8c4' } })),
    { code: 'production_firebase_forbidden' },
  );
  assert.throws(
    () => validateStagingWriterConfig(baseConfig({ firebase: { databaseHost: 'luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app' } })),
    { code: 'production_firebase_forbidden' },
  );
  assert.throws(
    () => validateStagingWriterConfig(baseConfig({ firebase: { allowedShardHosts: ['s-asse1-luminagrid-cf8c4.firebasedatabase.app'] } })),
    { code: 'production_firebase_forbidden' },
  );

  // Node 3 isolation and strict Node 1 identity enforcement.
  assert.throws(() => validateStagingWriterConfig(baseConfig({ node: { logicalNode: 'node003', sid: '3', streetlightId: 3 } })), { code: 'invalid_node_identity' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ node: { sid: '2', streetlightId: 2 } })), { code: 'invalid_node_identity' });
  assert.throws(() => validateStagingWriterConfig(baseConfig({ node: { streetlightId: '1' } })), { code: 'invalid_node_identity' });

  const guard = installTransportGuard(baseConfig());
  try {
    assert.throws(
      () => new faye.Client('wss://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app/.ws?v=5&ns=luminagrid-cf8c4'),
      { code: 'production_firebase_forbidden' },
    );
    assert.throws(
      () => globalThis.fetch('https://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app/sensor_reading/1.json'),
      { code: 'production_firebase_forbidden' },
    );
  } finally {
    guard.uninstall();
  }
});

test('approved synthetic loopback WebSocket connects cleanly and enforces allowlist, shard, token, App Check, reconnect, proxy and fallback blocks', async () => {
  const srv = await startWsServer();
  let guard = null;
  try {
    guard = installTransportGuard(baseConfig({ firebase: { databasePort: srv.port } }), {
      sensitiveTokens: ['synthetic-secret-id-token-value'],
    });
    // Guarded globals cannot be silently overwritten while installed.
    assert.throws(() => { faye.Client = () => {}; }, TypeError);
    assert.throws(() => { globalThis.fetch = () => {}; }, TypeError);

    // Approved synthetic loopback succeeds.
    const ws = new faye.Client(`ws://127.0.0.1:${srv.port}/.ws?v=5&ns=${TEST_PROJECT}`);
    const reply = await new Promise((resolve, reject) => {
      ws.on('open', () => ws.send('ping-20j'));
      ws.on('message', event => resolve(event.data));
      ws.on('error', reject);
    });
    assert.equal(reply, 'ack:ping-20j');
    assert.deepEqual(srv.received, ['ping-20j']);
    ws.close();
    await once(ws, 'close');

    // Hostname allowlist & unauthorized regional shard rejection.
    assert.throws(() => new faye.Client(`ws://example.invalid:${srv.port}/.ws?v=5&ns=${TEST_PROJECT}`), { code: 'unapproved_ws_destination' });
    assert.throws(() => new faye.Client(`ws://127.0.0.1:${srv.port + 1}/.ws?v=5&ns=${TEST_PROJECT}`), { code: 'unapproved_ws_destination' });
    assert.throws(() => new faye.Client(`ws://s-unapproved-shard.asia-southeast1.firebasedatabase.app:${srv.port}/.ws?v=5&ns=${TEST_PROJECT}`), { code: 'unapproved_ws_destination' });

    // Confidential tokens, App Check ?ac=, reconnect s/ls, userinfo, fragment, unknown params.
    const base = `ws://127.0.0.1:${srv.port}/.ws?v=5&ns=${TEST_PROJECT}`;
    assert.throws(() => new faye.Client(base + '&auth=secret'), { code: 'forbidden_query_parameter' });
    assert.throws(() => new faye.Client(base + '&token=secret'), { code: 'forbidden_query_parameter' });
    assert.throws(() => new faye.Client(base + '&p=synthetic-secret-id-token-value'), { code: 'confidential_token_in_url' });
    assert.throws(() => new faye.Client(base + '&ac=app-check-token'), { code: 'app_check_url_leak_forbidden' });
    assert.throws(() => new faye.Client(base + '&s=sess123'), { code: 'reconnect_session_param_forbidden' });
    assert.throws(() => new faye.Client(base + '&ls=last123'), { code: 'reconnect_session_param_forbidden' });
    assert.throws(() => new faye.Client(base + '&extra=1'), { code: 'unknown_query_parameter' });
    assert.throws(() => new faye.Client(`ws://user:pass@127.0.0.1:${srv.port}/.ws?v=5&ns=${TEST_PROJECT}`), { code: 'url_userinfo_forbidden' });
    assert.throws(() => new faye.Client(base + '#frag'), { code: 'url_fragment_forbidden' });

    // Proxy injection via options.proxy.
    assert.throws(() => new faye.Client(base, [], { proxy: { origin: 'http://127.0.0.1:8080' } }), { code: 'proxy_forbidden' });

    // REST & long-poll fallback attempts.
    assert.throws(() => new faye.Client(`ws://127.0.0.1:${srv.port}/.lp?v=5&ns=${TEST_PROJECT}`), { code: 'long_poll_fallback_forbidden' });
    assert.throws(() => new faye.Client(`ws://127.0.0.1:${srv.port}/sensor_reading/1.json?ns=${TEST_PROJECT}`), { code: 'rest_fallback_forbidden' });
    assert.throws(() => globalThis.fetch(`http://127.0.0.1:${srv.port}/sensor_reading/1.json`), { code: 'rest_fallback_forbidden' });
    assert.throws(() => globalThis.fetch(`http://127.0.0.1:${srv.port}/.lp?ns=${TEST_PROJECT}`), { code: 'long_poll_fallback_forbidden' });
    assert.throws(() => globalThis.fetch(`https://example.invalid/.json?ac=app-check-token`), { code: 'app_check_url_leak_forbidden' });
    assert.throws(() => globalThis.fetch('https://example.invalid/v1/unexpected'), { code: 'external_network_forbidden' });
    assert.throws(() => new globalThis.XMLHttpRequest(), { code: 'xhr_rest_fallback_forbidden' });

    const snap = guard.stats();
    assert.equal(snap.wsAllowed, 1);
    assert.equal(snap.httpAllowed, 0);
    assert.equal(snap.xhrBlocked, 1);
    assert.ok(snap.wsBlocked >= 13);
    assert.ok(snap.httpBlocked >= 4);
  } finally {
    guard?.uninstall();
    await srv.close();
  }
});

test('local ephemeral WSS verifies valid CA/hostname and rejects untrusted CA, wrong hostname, and insecure TLS overrides', async () => {
  const validCert = generateEphemeralCert('localhost', 'DNS:localhost,IP:127.0.0.1');
  const wrongHostCert = generateEphemeralCert('wrong-host.invalid', 'DNS:wrong-host.invalid');
  const validSrv = await startWsServer({ tls: validCert });
  const wrongSrv = await startWsServer({ tls: wrongHostCert });
  try {
    // 1. Valid CA + matching hostname succeeds.
    const guardValid = installTransportGuard(
      baseConfig({ firebase: { databaseHost: 'localhost', databasePort: validSrv.port, protocol: 'wss:' } }),
      { tlsCa: validCert.cert },
    );
    try {
      const target = `wss://localhost:${validSrv.port}/.ws?v=5&ns=${TEST_PROJECT}`;
      // Reject insecure TLS overrides before connecting.
      assert.throws(() => new faye.Client(target, [], { tls: { rejectUnauthorized: false } }), { code: 'insecure_tls_forbidden' });
      assert.throws(() => new faye.Client(target, [], { rejectUnauthorized: false }), { code: 'insecure_tls_forbidden' });
      assert.throws(() => new faye.Client(target, [], { tls: { checkServerIdentity: () => undefined } }), { code: 'tls_identity_override_forbidden' });

      const ws = new faye.Client(target);
      const reply = await new Promise((resolve, reject) => {
        ws.on('open', () => ws.send('tls-ok'));
        ws.on('message', event => resolve(event.data));
        ws.on('error', reject);
      });
      assert.equal(reply, 'ack:tls-ok');
      ws.close();
      await once(ws, 'close');
    } finally {
      guardValid.uninstall();
    }

    // 2. Missing/untrusted CA fails with certificate verification error.
    const guardUntrusted = installTransportGuard(
      baseConfig({ firebase: { databaseHost: 'localhost', databasePort: validSrv.port, protocol: 'wss:' } }),
    );
    try {
      const ws = new faye.Client(`wss://localhost:${validSrv.port}/.ws?v=5&ns=${TEST_PROJECT}`);
      const error = await new Promise(resolve => ws.on('error', resolve));
      assert.match(String(error.message || ''), /self-signed|unable to verify/i);
    } finally {
      guardUntrusted.uninstall();
    }

    // 3. Trusted CA with mismatched hostname fails with hostname verification error.
    const guardWrongHost = installTransportGuard(
      baseConfig({ firebase: { databaseHost: 'localhost', databasePort: wrongSrv.port, protocol: 'wss:' } }),
      { tlsCa: wrongHostCert.cert },
    );
    try {
      const ws = new faye.Client(`wss://localhost:${wrongSrv.port}/.ws?v=5&ns=${TEST_PROJECT}`);
      const error = await new Promise(resolve => ws.on('error', resolve));
      assert.match(String(error.message || ''), /Hostname\/IP does not match|altnames|localhost/i);
    } finally {
      guardWrongHost.uninstall();
    }
  } finally {
    validCert.key.fill(0);
    wrongHostCert.key.fill(0);
    await validSrv.close();
    await wrongSrv.close();
  }
});

test('unsafe runtime environment variables (proxy, TLS disablement, debug, cloud creds) are rejected fail-closed', () => {
  const forbiddenVars = [
    ['HTTPS_PROXY', 'http://127.0.0.1:8080'],
    ['HTTP_PROXY', 'http://127.0.0.1:8080'],
    ['NODE_TLS_REJECT_UNAUTHORIZED', '0'],
    ['SSLKEYLOGFILE', 'C:\\temp\\keys.log'],
    ['NODE_DEBUG', 'tls'],
    ['GOOGLE_APPLICATION_CREDENTIALS', 'C:\\temp\\sa.json'],
    ['FIREBASE_DATABASE_URL', 'https://luminagrid-cf8c4.firebaseio.com'],
  ];
  for (const [name, value] of forbiddenVars) {
    const res = runNodeChild(`
      const { installTransportGuard } = require('./transport-guard.cjs');
      try {
        installTransportGuard({
          enabled: true, mode: 'offline-loopback',
          node: { logicalNode: 'node001', sid: '1', streetlightId: 1 },
          firebase: { projectId: '${TEST_PROJECT}', namespace: '${TEST_PROJECT}', databaseHost: '127.0.0.1', databasePort: 19999, protocol: 'ws:', appCheckRequired: false },
          transport: { operationTimeoutMs: 5000, allowRedirects: false, allowProxies: false, minTlsVersion: 'TLSv1.2', requireTlsVerification: true, allowRestFallback: false, allowLongPollFallback: false, allowReconnectSessionParams: false },
        });
        process.exit(2);
      } catch (e) {
        process.stdout.write(e.code || 'unknown');
        process.exit(0);
      }
    `, { [name]: value });
    assert.equal(res.status, 0, `${name} child failed: ${res.stderr}`);
    assert.equal(res.stdout, 'unsafe_runtime_env', `${name} was not rejected`);
  }
});

test('late SDK import (firebase/auth or firebase/database before guard) is explicitly rejected', () => {
  for (const mod of ['firebase/auth', 'firebase/database']) {
    const res = runNodeChild(`
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const load = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      load('${mod}');
      const { installTransportGuard } = require('./transport-guard.cjs');
      try {
        installTransportGuard({
          enabled: true, mode: 'offline-loopback',
          node: { logicalNode: 'node001', sid: '1', streetlightId: 1 },
          firebase: { projectId: '${TEST_PROJECT}', namespace: '${TEST_PROJECT}', databaseHost: '127.0.0.1', databasePort: 19999, protocol: 'ws:', appCheckRequired: false },
          transport: { operationTimeoutMs: 5000, allowRedirects: false, allowProxies: false, minTlsVersion: 'TLSv1.2', requireTlsVerification: true, allowRestFallback: false, allowLongPollFallback: false, allowReconnectSessionParams: false },
        });
        process.exit(2);
      } catch (e) {
        process.stdout.write(e.code || 'unknown');
        process.exit(0);
      }
    `);
    assert.equal(res.status, 0, `${mod} child failed: ${res.stderr}`);
    assert.equal(res.stdout, 'sdk_loaded_before_transport_guard');
  }
});

test('guard installed BEFORE firebase/auth intercepts FetchProvider and enforces POST-body tokens and strict Auth endpoint checks', () => {
  const res = runNodeChild(`
    (async () => {
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const { installTransportGuard } = require('./transport-guard.cjs');
      const apiKey = 'test-only-phase20j-api-id';
      const customToken = 'test-only-custom-secret';
      const refreshToken = 'test-only-refresh-secret';
      const load = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      const { createMockUserToken } = load('@firebase/util');
      const idToken = createMockUserToken({ sub: 'phase7-ingress', service: 'telemetry-ingress', environment: 'phase7-staging' }, '${TEST_PROJECT}');
      const seen = [];
      const guard = installTransportGuard({
        enabled: true, mode: 'offline-loopback',
        node: { logicalNode: 'node001', sid: '1', streetlightId: 1 },
        firebase: {
          projectId: '${TEST_PROJECT}', namespace: '${TEST_PROJECT}',
          databaseHost: '127.0.0.1', databasePort: 19999, protocol: 'ws:',
          appCheckRequired: false,
          authApiKey: apiKey,
          authHosts: ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com'],
        },
        transport: { operationTimeoutMs: 5000, allowRedirects: false, allowProxies: false, minTlsVersion: 'TLSv1.2', requireTlsVerification: true, allowRestFallback: false, allowLongPollFallback: false, allowReconnectSessionParams: false },
      }, {
        sensitiveTokens: [customToken, refreshToken, idToken],
        authMockTransport: async (target, opts) => {
          const u = new URL(target);
          assert.equal(opts.redirect, 'error');
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            assert.equal(JSON.parse(opts.body).token, customToken);
            seen.push('exchange');
            return Response.json({ idToken, refreshToken, expiresIn: '3600', localId: 'phase7-ingress' });
          }
          if (u.pathname === '/v1/accounts:lookup') {
            assert.equal(JSON.parse(opts.body).idToken, idToken);
            seen.push('lookup');
            return Response.json({ users: [{ localId: 'phase7-ingress' }] });
          }
          if (u.pathname === '/v1/token') {
            const form = new URLSearchParams(opts.body);
            assert.equal(form.get('grant_type'), 'refresh_token');
            assert.equal(form.get('refresh_token'), refreshToken);
            seen.push('refresh');
            return Response.json({ access_token: idToken, refresh_token: refreshToken, expires_in: '3600' });
          }
          throw new Error('unexpected');
        },
      });
      try {
        const { initializeApp, deleteApp } = load('firebase/app');
        const { initializeAuth, inMemoryPersistence, signInWithCustomToken, getIdToken } = load('firebase/auth');
        const app = initializeApp({ projectId: '${TEST_PROJECT}', apiKey }, 'guard-auth-check');
        try {
          const auth = initializeAuth(app, { persistence: inMemoryPersistence });
          const user = (await signInWithCustomToken(auth, customToken)).user;
          assert.equal(await getIdToken(user, true), idToken);
          assert.deepEqual(seen, ['exchange', 'lookup', 'refresh']);
          assert.throws(() => globalThis.fetch('https://example.invalid/v1/token?key=' + apiKey, { method: 'POST' }), { code: 'external_network_forbidden' });
          assert.throws(() => globalThis.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=wrong', { method: 'POST' }), { code: 'auth_api_key_mismatch' });
        } finally {
          await deleteApp(app);
        }
      } finally {
        guard.uninstall();
      }
      process.stdout.write('AUTH_GUARD_OK');
    })().catch(err => { console.error(err); process.exit(1); });
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'AUTH_GUARD_OK');
});

test('guard installed BEFORE firebase/database intercepts setWebSocketImpl and blocks unauthorized RTDB protocol shard redirect', () => {
  const res = runNodeChild(`
    (async () => {
      const assert = require('node:assert/strict');
      const http = require('node:http');
      const { once } = require('node:events');
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const load = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      const fayeMod = load('faye-websocket');
      const { installTransportGuard } = require('./transport-guard.cjs');

      // Local synthetic WS server that immediately issues an RTDB control reset redirect to an unapproved shard.
      const srv = http.createServer();
      srv.on('upgrade', (req, socket, body) => {
        if (!fayeMod.isWebSocket(req)) { socket.destroy(); return; }
        const ws = new fayeMod(req, socket, body);
        ws.on('open', () => {
          ws.send(JSON.stringify({ t: 'c', d: { t: 'r', d: 's-evil-shard.asia-southeast1.firebasedatabase.app' } }));
        });
      });
      srv.listen(0, '127.0.0.1');
      await once(srv, 'listening');
      const { port } = srv.address();

      const guard = installTransportGuard({
        enabled: true, mode: 'offline-loopback',
        node: { logicalNode: 'node001', sid: '1', streetlightId: 1 },
        firebase: { projectId: '${TEST_PROJECT}', namespace: '${TEST_PROJECT}', databaseHost: '127.0.0.1', databasePort: port, protocol: 'ws:', appCheckRequired: false },
        transport: { operationTimeoutMs: 5000, allowRedirects: false, allowProxies: false, minTlsVersion: 'TLSv1.2', requireTlsVerification: true, allowRestFallback: false, allowLongPollFallback: false, allowReconnectSessionParams: false },
      });
      try {
        const { initializeApp, deleteApp } = load('firebase/app');
        const dbSdk = load('firebase/database');
        guard.configureFirebaseDatabase(dbSdk);
        const app = initializeApp({ projectId: '${TEST_PROJECT}', databaseURL: 'ws://127.0.0.1:' + port + '?ns=${TEST_PROJECT}' }, 'guard-db-redirect');
        const db = dbSdk.getDatabase(app);
        // Trigger connection via a read; expect redirect to unapproved shard to be blocked by GuardedClient.
        void dbSdk.get(dbSdk.ref(db, 'sensor_reading/1')).catch(() => {});
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && guard.stats().wsBlocked === 0) {
          await new Promise(r => setTimeout(r, 25));
        }
        const snap = guard.stats();
        assert.equal(snap.wsAllowed, 1);
        assert.ok(snap.wsBlocked >= 1, 'Expected redirected shard connection to be blocked');
        assert.ok(snap.blockedReasons.some(r => r.kind === 'ws' && r.code === 'unapproved_ws_destination'));
        dbSdk.goOffline(db);
        guard.abortActiveSockets();
        await deleteApp(app);
      } finally {
        guard.uninstall();
        srv.closeAllConnections?.();
        await new Promise(r => srv.close(r));
      }
      process.stdout.write('DB_REDIRECT_BLOCKED_OK');
      process.exit(0);
    })().catch(err => { console.error(err); process.exit(1); });
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'DB_REDIRECT_BLOCKED_OK');
});

test('guard restoration cleans up globals and sockets even after failure paths', () => {
  const origClient = faye.Client;
  const origFetch = globalThis.fetch;
  const origXhrDesc = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest');

  const guard = installTransportGuard(baseConfig());
  assert.notEqual(faye.Client, origClient);
  assert.notEqual(globalThis.fetch, origFetch);
  try {
    throw new Error('simulated_failure');
  } catch (err) {
    assert.equal(err.message, 'simulated_failure');
  } finally {
    guard.uninstall();
  }

  assert.equal(guard.isInstalled(), false);
  assert.equal(faye.Client, origClient);
  assert.equal(globalThis.fetch, origFetch);
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest'), origXhrDesc);

  // Can cleanly install and uninstall again after prior failure path.
  const second = installTransportGuard(baseConfig());
  try {
    assert.equal(second.isInstalled(), true);
  } finally {
    second.uninstall();
  }
  assert.equal(second.isInstalled(), false);
  assert.equal(faye.Client, origClient);
});
