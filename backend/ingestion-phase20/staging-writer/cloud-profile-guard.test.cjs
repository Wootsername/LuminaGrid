'use strict';

// Offline-only verification suite for Phase 20K Gate A Part 3A:
// Opt-in 'staging-cloud' configuration profile and transport-guard policy in
// config.cjs and transport-guard.cjs.
//
// Zero real Firebase or Google requests are made. All external network traffic
// remains hard-blocked (external_network_forbidden), realStagingPermitted remains
// false, and TLS verification is tested against ephemeral local loopback servers.

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { X509Certificate } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  ConfigError,
  DEFAULT_DISARMED_CONFIG,
  STAGING_WRITER_MODES,
  validateStagingWriterConfig,
  assertArmedConfig,
} = require('./config.cjs');
const {
  REAL_STAGING_PERMITTED,
  TransportGuardError,
  validateWebSocketRequest,
  validateHttpRequest,
  installTransportGuard,
} = require('./transport-guard.cjs');

const phase7Require = createRequire(path.resolve(__dirname, '../../ingestion-phase7/package.json'));
const faye = phase7Require('faye-websocket');

const WINDOWS_OPENSSL = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const STAGING_PROJECT = 'luminagrid-stg-p20k-01';
const STAGING_NAMESPACE = 'luminagrid-stg-p20k-01-default-rtdb';
const STAGING_DB_HOST = 'luminagrid-stg-p20k-01-default-rtdb.asia-southeast1.firebasedatabase.app';
const STAGING_SHARD_1 = 's-asse1-nss-201.asia-southeast1.firebasedatabase.app';
const STAGING_SHARD_2 = 's-asse1-nss-202.asia-southeast1.firebasedatabase.app';
const SYNTHETIC_PUBLIC_API_KEY = 'AIzaSySyntheticStagingTestOnlyKey0000001';

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

function makeCloudConfig(overrides = {}) {
  return {
    enabled: true,
    mode: STAGING_WRITER_MODES.STAGING_CLOUD,
    node: { logicalNode: 'node001', sid: '1', streetlightId: 1, ...(overrides.node || {}) },
    firebase: {
      projectId: STAGING_PROJECT,
      namespace: STAGING_NAMESPACE,
      databaseHost: STAGING_DB_HOST,
      databasePort: 443,
      protocol: 'wss:',
      appCheckRequired: false,
      authApiKey: SYNTHETIC_PUBLIC_API_KEY,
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
    ...('mode' in overrides ? { mode: overrides.mode } : {}),
  };
}

function generateEphemeralCert(cn, san) {
  const openssl = process.platform === 'win32' ? WINDOWS_OPENSSL : 'openssl';
  if (process.platform === 'win32' && !fs.existsSync(openssl)) {
    throw new Error('Required native MinGW OpenSSL binary not found');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'LuminaGrid-Part3A-TLS-'));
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

async function startLoopbackWssServer(tls) {
  const server = https.createServer({ key: tls.key, cert: tls.cert, minVersion: 'TLSv1.2' });
  const upgrades = [];
  server.on('upgrade', (req, socket, body) => {
    if (!faye.isWebSocket(req)) {
      socket.destroy();
      return;
    }
    upgrades.push({ url: req.url, host: req.headers.host });
    const ws = new faye(req, socket, body);
    ws.on('message', ev => ws.send('cloud-mock-ack:' + ev.data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    port,
    upgrades,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function runIsolatedChild(code, extraEnv = {}) {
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

test('1: staging-cloud profile preserves default-disarmed startup, empty-by-default shard allowlist, and realStagingPermitted=false', () => {
  assert.equal(DEFAULT_DISARMED_CONFIG.enabled, false);
  assert.equal(REAL_STAGING_PERMITTED, false);

  const disarmedRaw = makeCloudConfig();
  delete disarmedRaw.enabled;
  const validated = validateStagingWriterConfig(disarmedRaw);
  assert.equal(validated.enabled, false);
  assert.equal(validated.mode, 'staging-cloud');
  assert.deepEqual(validated.firebase.allowedShardHosts, []);
  assert.equal(validated.firebase.protocol, 'wss:');
  assert.equal(validated.firebase.databasePort, 443);
  assert.equal(validated.firebase.appCheckRequired, false);

  assert.throws(
    () => assertArmedConfig(disarmedRaw),
    err => err instanceof ConfigError && err.code === 'staging_writer_disarmed',
  );

  const guard = installTransportGuard(disarmedRaw);
  try {
    assert.equal(guard.trustBoundary.realStagingPermitted, false);
    assert.equal(guard.trustBoundary.externalNetworkPermitted, false);
    assert.equal(guard.trustBoundary.mode, 'staging-cloud');

    assert.throws(
      () => new faye.Client(`wss://${STAGING_DB_HOST}/.ws?v=5&ns=${STAGING_NAMESPACE}`),
      err => err instanceof TransportGuardError && err.code === 'staging_writer_disarmed',
    );
    assert.throws(
      () => globalThis.fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${SYNTHETIC_PUBLIC_API_KEY}`, { method: 'POST' }),
      err => err instanceof TransportGuardError && err.code === 'staging_writer_disarmed',
    );
    assert.equal(guard.stats().wsAllowed, 0);
    assert.equal(guard.stats().httpAllowed, 0);
    assert.equal(guard.stats().wsBlocked, 1);
    assert.equal(guard.stats().httpBlocked, 1);
  } finally {
    guard.uninstall();
  }
});

test('2: staging-cloud profile enforces non-production project identity, WSS on port 443, verified TLS, exact hostnames, no wildcards, and App Check fail-closed', () => {
  // Valid regional firebasedatabase.app and default firebaseio.com configs succeed.
  const validRegional = validateStagingWriterConfig(makeCloudConfig());
  assert.equal(validRegional.firebase.databaseHost, STAGING_DB_HOST);

  const validGlobal = validateStagingWriterConfig(makeCloudConfig({
    firebase: {
      namespace: STAGING_PROJECT,
      databaseHost: `${STAGING_PROJECT}-default-rtdb.firebaseio.com`,
      allowedShardHosts: [STAGING_SHARD_1, 's-usc1c-nss-205.firebaseio.com'],
      authApiKey: 'test-only-cloud-api-key-synthetic-01',
    },
  }));
  assert.deepEqual(validGlobal.firebase.allowedShardHosts, [STAGING_SHARD_1, 's-usc1c-nss-205.firebaseio.com']);

  // Production luminagrid-cf8c4 is unconditionally forbidden in every field.
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { projectId: 'luminagrid-cf8c4', namespace: 'luminagrid-cf8c4-default-rtdb' } })),
    { code: 'production_firebase_forbidden' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { namespace: 'luminagrid-cf8c4-default-rtdb' } })),
    { code: 'production_firebase_forbidden' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { databaseHost: 'luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app' } })),
    { code: 'production_firebase_forbidden' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { allowedShardHosts: ['s-luminagrid-cf8c4.asia-southeast1.firebasedatabase.app'] } })),
    { code: 'production_firebase_forbidden' },
  );

  // Demo project IDs, wrong namespaces, and non-Node-1 identities are rejected.
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { projectId: 'demo-staging-project', namespace: 'demo-staging-project' } })),
    { code: 'invalid_project_id' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { namespace: 'other-project-default-rtdb' } })),
    { code: 'invalid_namespace' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ node: { logicalNode: 'node003', sid: '3', streetlightId: 3 } })),
    { code: 'invalid_node_identity' },
  );

  // Plain ws:, non-443 ports, loopback databaseHost, cross-project databaseHost, and wildcards rejected.
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { protocol: 'ws:' } })),
    { code: 'insecure_ws_forbidden_in_cloud_mode' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { databasePort: 8443 } })),
    { code: 'invalid_cloud_database_port' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { databaseHost: '127.0.0.1' } })),
    { code: 'unapproved_database_host' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { databaseHost: 'unrelated-project-default-rtdb.asia-southeast1.firebasedatabase.app' } })),
    { code: 'unapproved_database_host' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { databaseHost: '*.asia-southeast1.firebasedatabase.app' } })),
    { code: 'invalid_hostname' },
  );

  // Wildcard shards, loopback shards, non-shard hostnames, duplicate shards, and >2 shards rejected.
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { allowedShardHosts: ['*.asia-southeast1.firebasedatabase.app'] } })),
    { code: 'invalid_hostname' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { allowedShardHosts: ['127.0.0.1'] } })),
    { code: 'unapproved_shard_host' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { allowedShardHosts: ['evil.example.com'] } })),
    { code: 'unapproved_shard_host' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { allowedShardHosts: [STAGING_SHARD_1, STAGING_SHARD_1] } })),
    { code: 'invalid_shard_allowlist' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({
      firebase: { allowedShardHosts: [STAGING_SHARD_1, STAGING_SHARD_2, 's-asse1-nss-203.asia-southeast1.firebasedatabase.app'] },
    })),
    { code: 'invalid_shard_allowlist' },
  );

  // App Check, missing/bad API key, missing/loopback authHosts, and weak transport settings rejected.
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { appCheckRequired: true } })),
    { code: 'app_check_unsupported_on_pinned_sdk' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { authApiKey: null } })),
    { code: 'missing_auth_api_key' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { authApiKey: 'test-only-offline-key' } })),
    { code: 'invalid_auth_api_key' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { authHosts: ['identitytoolkit.googleapis.com'] } })),
    { code: 'missing_auth_hosts' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ firebase: { authHosts: ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com', '127.0.0.1'] } })),
    { code: 'unapproved_auth_host' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ transport: { requireTlsVerification: false } })),
    { code: 'insecure_tls_forbidden' },
  );
  assert.throws(
    () => validateStagingWriterConfig(makeCloudConfig({ transport: { minTlsVersion: 'TLSv1.1' } })),
    { code: 'invalid_tls_version' },
  );
});

test('3: public API key ?key= is permitted ONLY on validated HTTPS Auth POST endpoints; confidential URL tokens, App Check ?ac=, REST, long-poll, XHR, redirects, and proxies are rejected', async () => {
  const customToken = 'test-only-part3a-custom-secret-jwt';
  const refreshToken = 'test-only-part3a-refresh-secret-val';
  const idToken = 'test-only-part3a-id-token-secret-val';
  const observedAuthCalls = [];

  // Secret collision with public authApiKey is rejected fail-closed at installation and registration.
  assert.throws(
    () => installTransportGuard(makeCloudConfig(), { sensitiveTokens: [SYNTHETIC_PUBLIC_API_KEY] }),
    { code: 'auth_api_key_secret_collision' },
  );

  const guard = installTransportGuard(makeCloudConfig(), {
    sensitiveTokens: [customToken, refreshToken],
    authMockTransport: async (target, opts) => {
      const u = new URL(target);
      assert.equal(opts.method, 'POST');
      assert.equal(opts.redirect, 'error');
      assert.deepEqual([...u.searchParams.keys()], ['key']);
      assert.equal(u.searchParams.get('key'), SYNTHETIC_PUBLIC_API_KEY);
      observedAuthCalls.push(`${u.hostname}${u.pathname}`);
      return Response.json({ idToken, refreshToken, expiresIn: '1800', localId: 'phase7-ingress' });
    },
  });

  try {
    guard.registerSensitiveToken(idToken);
    assert.throws(
      () => guard.registerSensitiveToken(SYNTHETIC_PUBLIC_API_KEY),
      { code: 'auth_api_key_secret_collision' },
    );

    // 1. Approved HTTPS POST Auth endpoints with exact ?key=<authApiKey> and POST body succeed via offline mock.
    const exchangeUrl = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${SYNTHETIC_PUBLIC_API_KEY}`;
    const lookupUrl = `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${SYNTHETIC_PUBLIC_API_KEY}`;
    const tokenUrl = `https://securetoken.googleapis.com/v1/token?key=${SYNTHETIC_PUBLIC_API_KEY}`;

    await globalThis.fetch(exchangeUrl, { method: 'POST', body: JSON.stringify({ token: customToken, returnSecureToken: true }) });
    await globalThis.fetch(lookupUrl, { method: 'POST', body: JSON.stringify({ idToken }) });
    await globalThis.fetch(tokenUrl, { method: 'POST', body: `grant_type=refresh_token&refresh_token=${refreshToken}` });

    assert.deepEqual(observedAuthCalls, [
      'identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken',
      'identitytoolkit.googleapis.com/v1/accounts:lookup',
      'securetoken.googleapis.com/v1/token',
    ]);

    // 2. ?key= on non-Auth URLs, wrong key, extra query keys, GET method, non-443 port, or redirects are rejected.
    assert.throws(
      () => globalThis.fetch(`https://${STAGING_DB_HOST}/?key=${SYNTHETIC_PUBLIC_API_KEY}`),
      { code: 'api_key_query_forbidden_on_non_auth_url' },
    );
    assert.throws(
      () => globalThis.fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInUp?key=${SYNTHETIC_PUBLIC_API_KEY}`, { method: 'POST' }),
      { code: 'api_key_query_forbidden_on_non_auth_url' },
    );
    assert.throws(
      () => globalThis.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=AIzaSyWrongKey000000000000000000000000', { method: 'POST' }),
      { code: 'auth_api_key_mismatch' },
    );
    assert.throws(
      () => globalThis.fetch(`${exchangeUrl}&extra=1`, { method: 'POST' }),
      { code: 'unapproved_auth_query_keys' },
    );
    assert.throws(
      () => globalThis.fetch(exchangeUrl, { method: 'GET' }),
      { code: 'unapproved_auth_method' },
    );
    assert.throws(
      () => globalThis.fetch(`https://identitytoolkit.googleapis.com:8443/v1/accounts:lookup?key=${SYNTHETIC_PUBLIC_API_KEY}`, { method: 'POST' }),
      { code: 'unapproved_auth_port' },
    );
    assert.throws(
      () => globalThis.fetch(exchangeUrl, { method: 'POST', redirect: 'follow' }),
      { code: 'redirects_forbidden' },
    );

    // 3. Confidential tokens in Auth or WS URLs are rejected fail-closed.
    for (const secret of [customToken, refreshToken, idToken]) {
      assert.throws(
        () => globalThis.fetch(`${exchangeUrl}&leak=${secret}`, { method: 'POST' }),
        { code: 'confidential_token_in_url' },
      );
      assert.throws(
        () => new faye.Client(`wss://${STAGING_DB_HOST}/.ws?v=5&ns=${STAGING_NAMESPACE}&p=${secret}`),
        { code: 'confidential_token_in_url' },
      );
    }

    // 4. App Check ?ac=, ?auth=, ?token=, ?s=, ?ls=, ?key= on WS, REST *.json, long-poll /.lp, XHR, and proxies rejected.
    const wsBase = `wss://${STAGING_DB_HOST}/.ws?v=5&ns=${STAGING_NAMESPACE}`;
    assert.throws(() => new faye.Client(`${wsBase}&ac=app-check-leak`), { code: 'app_check_url_leak_forbidden' });
    assert.throws(() => new faye.Client(`${wsBase}&auth=tok`), { code: 'forbidden_query_parameter' });
    assert.throws(() => new faye.Client(`${wsBase}&token=tok`), { code: 'forbidden_query_parameter' });
    assert.throws(() => new faye.Client(`${wsBase}&s=session1`), { code: 'reconnect_session_param_forbidden' });
    assert.throws(() => new faye.Client(`${wsBase}&ls=last1`), { code: 'reconnect_session_param_forbidden' });
    assert.throws(() => new faye.Client(`${wsBase}&key=${SYNTHETIC_PUBLIC_API_KEY}`), { code: 'unknown_query_parameter' });
    assert.throws(() => new faye.Client(wsBase, [], { proxy: { origin: 'http://127.0.0.1:8080' } }), { code: 'proxy_forbidden' });
    assert.throws(() => new faye.Client(`wss://${STAGING_DB_HOST}/.lp?v=5&ns=${STAGING_NAMESPACE}`), { code: 'long_poll_fallback_forbidden' });
    assert.throws(() => new faye.Client(`wss://${STAGING_DB_HOST}/sensor_reading/1.json?ns=${STAGING_NAMESPACE}`), { code: 'rest_fallback_forbidden' });
    assert.throws(() => globalThis.fetch(`https://${STAGING_DB_HOST}/sensor_reading/1.json`), { code: 'rest_fallback_forbidden' });
    assert.throws(() => globalThis.fetch(`https://${STAGING_DB_HOST}/.lp?ns=${STAGING_NAMESPACE}`), { code: 'long_poll_fallback_forbidden' });
    assert.throws(() => new globalThis.XMLHttpRequest(), { code: 'xhr_rest_fallback_forbidden' });
  } finally {
    guard.uninstall();
  }
});

test('4: staging-cloud enforces empty-by-default vs pinned shard allowlists and verifies TLS certificate + SNI hostname against loopback WSS fixture', async () => {
  const dbCert = generateEphemeralCert('firebasedatabase.app', `DNS:${STAGING_DB_HOST},DNS:${STAGING_SHARD_1}`);
  const wrongHostCert = generateEphemeralCert('wrong-shard.invalid', 'DNS:wrong-shard.asia-southeast1.firebasedatabase.app');
  const untrustedCert = generateEphemeralCert('firebasedatabase.app', `DNS:${STAGING_DB_HOST}`);

  const goodSrv = await startLoopbackWssServer(dbCert);
  const wrongHostSrv = await startLoopbackWssServer(wrongHostCert);
  const untrustedSrv = await startLoopbackWssServer(untrustedCert);

  try {
    // 1. Default empty allowedShardHosts blocks any shard redirect; only primary databaseHost passes validation.
    const guardNoShards = installTransportGuard(makeCloudConfig(), {
      tlsCa: dbCert.cert,
      wsMockFactory: (validatedHref, protocols, hardenedSettings, { RealClient }) => {
        const parsed = new URL(validatedHref);
        // Route socket over loopback port while keeping hardenedSettings.tls (CA + servername = cloud host)!
        return new RealClient(`wss://127.0.0.1:${goodSrv.port}${parsed.pathname}${parsed.search}`, protocols, hardenedSettings);
      },
    });

    try {
      // Unapproved shard host is blocked before wsMockFactory is called.
      assert.throws(
        () => new faye.Client(`wss://${STAGING_SHARD_1}/.ws?v=5&ns=${STAGING_NAMESPACE}`),
        { code: 'unapproved_ws_destination' },
      );

      // Primary databaseHost with valid CA + matching SAN succeeds over loopback TLS.
      const wsPrimary = new faye.Client(`wss://${STAGING_DB_HOST}/.ws?v=5&ns=${STAGING_NAMESPACE}`);
      const reply1 = await new Promise((resolve, reject) => {
        wsPrimary.on('open', () => wsPrimary.send('hello-primary'));
        wsPrimary.on('message', ev => resolve(ev.data));
        wsPrimary.on('error', reject);
      });
      assert.equal(reply1, 'cloud-mock-ack:hello-primary');
      wsPrimary.close();
      await once(wsPrimary, 'close');
      assert.equal(guardNoShards.activeSocketCount(), 0);
    } finally {
      guardNoShards.uninstall();
    }

    // 2. Explicitly pinned shard STAGING_SHARD_1 is allowed, while unpinned STAGING_SHARD_2 remains blocked.
    const guardOneShard = installTransportGuard(
      makeCloudConfig({ firebase: { allowedShardHosts: [STAGING_SHARD_1] } }),
      {
        tlsCa: dbCert.cert,
        wsMockFactory: (validatedHref, protocols, hardenedSettings, { RealClient }) => {
          const parsed = new URL(validatedHref);
          return new RealClient(`wss://127.0.0.1:${goodSrv.port}${parsed.pathname}${parsed.search}`, protocols, hardenedSettings);
        },
      },
    );
    try {
      const wsShard1 = new faye.Client(`wss://${STAGING_SHARD_1}/.ws?v=5&ns=${STAGING_NAMESPACE}`);
      const reply2 = await new Promise((resolve, reject) => {
        wsShard1.on('open', () => wsShard1.send('hello-shard-1'));
        wsShard1.on('message', ev => resolve(ev.data));
        wsShard1.on('error', reject);
      });
      assert.equal(reply2, 'cloud-mock-ack:hello-shard-1');
      wsShard1.close();
      await once(wsShard1, 'close');

      assert.throws(
        () => new faye.Client(`wss://${STAGING_SHARD_2}/.ws?v=5&ns=${STAGING_NAMESPACE}`),
        { code: 'unapproved_ws_destination' },
      );
    } finally {
      guardOneShard.uninstall();
    }

    // 3. Mismatched certificate hostname SAN fails TLS verification via servername enforcement.
    const guardWrongHost = installTransportGuard(makeCloudConfig(), {
      tlsCa: wrongHostCert.cert,
      wsMockFactory: (validatedHref, protocols, hardenedSettings, { RealClient }) => {
        const parsed = new URL(validatedHref);
        return new RealClient(`wss://127.0.0.1:${wrongHostSrv.port}${parsed.pathname}${parsed.search}`, protocols, hardenedSettings);
      },
    });
    try {
      const wsBadHost = new faye.Client(`wss://${STAGING_DB_HOST}/.ws?v=5&ns=${STAGING_NAMESPACE}`);
      const errHost = await new Promise(resolve => wsBadHost.on('error', resolve));
      assert.match(String(errHost.message || ''), /Hostname\/IP does not match|altnames/i);
    } finally {
      guardWrongHost.uninstall();
    }

    // 4. Untrusted CA certificate fails TLS verification.
    const guardUntrusted = installTransportGuard(makeCloudConfig(), {
      tlsCa: dbCert.cert,
      wsMockFactory: (validatedHref, protocols, hardenedSettings, { RealClient }) => {
        const parsed = new URL(validatedHref);
        return new RealClient(`wss://127.0.0.1:${untrustedSrv.port}${parsed.pathname}${parsed.search}`, protocols, hardenedSettings);
      },
    });
    try {
      const wsUntrusted = new faye.Client(`wss://${STAGING_DB_HOST}/.ws?v=5&ns=${STAGING_NAMESPACE}`);
      const errCa = await new Promise(resolve => wsUntrusted.on('error', resolve));
      assert.match(String(errCa.message || ''), /self-signed|unable to verify/i);
    } finally {
      guardUntrusted.uninstall();
    }
  } finally {
    dbCert.key.fill(0);
    wrongHostCert.key.fill(0);
    untrustedCert.key.fill(0);
    await goodSrv.close();
    await wrongHostSrv.close();
    await untrustedSrv.close();
  }
});

test('5: all external network traffic remains hard-blocked without mocks, unsafe env vars are rejected, and writer/auth modules do not enable live cloud operations', () => {
  // 1. Attempts to pass allowExternalNetwork, realStagingPermitted, or allowLoopbackEmulatorSetup in cloud mode fail closed.
  assert.throws(
    () => installTransportGuard(makeCloudConfig(), { allowExternalNetwork: true }),
    { code: 'real_staging_not_permitted' },
  );
  assert.throws(
    () => installTransportGuard(makeCloudConfig(), { realStagingPermitted: true }),
    { code: 'real_staging_not_permitted' },
  );
  assert.throws(
    () => installTransportGuard(makeCloudConfig(), { allowLoopbackEmulatorSetup: true }),
    { code: 'loopback_emulator_forbidden_in_cloud_mode' },
  );

  // 2. Installed staging-cloud guard without authMockTransport / wsMockFactory blocks every outbound Auth and WS call.
  const guard = installTransportGuard(makeCloudConfig());
  try {
    assert.throws(
      () => globalThis.fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${SYNTHETIC_PUBLIC_API_KEY}`, { method: 'POST' }),
      err => err instanceof TransportGuardError && err.code === 'external_network_forbidden',
    );
    assert.throws(
      () => globalThis.fetch(`https://securetoken.googleapis.com/v1/token?key=${SYNTHETIC_PUBLIC_API_KEY}`, { method: 'POST' }),
      err => err instanceof TransportGuardError && err.code === 'external_network_forbidden',
    );
    assert.throws(
      () => globalThis.fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'),
      err => err instanceof TransportGuardError && err.code === 'external_network_forbidden',
    );
    assert.throws(
      () => new faye.Client(`wss://${STAGING_DB_HOST}/.ws?v=5&ns=${STAGING_NAMESPACE}`),
      err => err instanceof TransportGuardError && err.code === 'external_network_forbidden',
    );

    const stats = guard.stats();
    assert.equal(stats.wsAllowed, 0);
    assert.equal(stats.httpAllowed, 0);
    assert.equal(stats.wsBlocked, 1);
    assert.equal(stats.httpBlocked, 3);
  } finally {
    guard.uninstall();
  }

  // 3. Unsafe environment variables are rejected in staging-cloud mode.
  const envRes = runIsolatedChild(`
    const { installTransportGuard } = require('./transport-guard.cjs');
    try {
      installTransportGuard(${JSON.stringify(makeCloudConfig())});
      process.exit(2);
    } catch (e) {
      process.stdout.write(e.code || 'unknown');
      process.exit(0);
    }
  `, { HTTPS_PROXY: 'http://127.0.0.1:8080' });
  assert.equal(envRes.status, 0, envRes.stderr);
  assert.equal(envRes.stdout, 'unsafe_runtime_env');

  // 4. Adding staging-cloud to config.cjs/transport-guard.cjs does NOT enable live cloud writer operations.
  const writerRes = runIsolatedChild(`
    const assert = require('node:assert/strict');
    const { createOfflineWssAdapter } = require('./wss-adapter.cjs');
    const cfg = ${JSON.stringify(makeCloudConfig())};
    // Without authMockTransport, createOfflineWssAdapter refuses startup before any network call.
    assert.throws(
      () => createOfflineWssAdapter(cfg, { getCustomToken: async () => 'x', verifyToken: async () => true }),
      { code: 'missing_mock_auth_transport' },
    );
    process.stdout.write('WRITER_STILL_OFFLINE_LOCKED');
  `);
  assert.equal(writerRes.status, 0, writerRes.stderr);
  assert.equal(writerRes.stdout, 'WRITER_STILL_OFFLINE_LOCKED');
});
