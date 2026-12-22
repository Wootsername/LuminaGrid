'use strict';

// Offline-only integration suite for Phase 20K Gate A Part 2B3:
// Offline RS256-to-WSS Adapter Integration (wss-adapter.cjs + auth-session.cjs + jwt-verifier.cjs).
//
// Covers all 22 required scenarios using:
// - Pinned Node.js 24.22.3, SQLite 3.54.1, and pinned Firebase SDKs
// - Locally generated RSA-2048 signing keys and ephemeral TLS certificates
// - Temporary loopback HTTPS signing-key servers
// - Mocked Firebase Auth custom-token exchange and refresh responses
// - Supported public Option B (updateCurrentUser) App A -> App B bridge
// - Controlled local synthetic RTDB WebSocket protocol fixture (/.ws?v=5&ns=...)
// - Disposable Phase 7 SQLite Ledger + Engine fixtures
//
// IMPORTANT TRUST BOUNDARY DISTINCTION:
// - Auth cryptographic verification is performed against LOCAL synthetic RSA keys only.
// - WebSocket token transport and Stage 1 guard controls are verified against a local
//   synthetic RTDB WebSocket protocol fixture.
// - Neither synthetic RSA keys nor the synthetic WS protocol fixture establish genuine
//   Google signing-key validation or live cloud Firebase RTDB authorization (NOT VERIFIED).

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const loadPhase7 = createRequire(path.join(phase7Dir, 'package.json'));
const faye = loadPhase7('faye-websocket');
const { createMockUserToken } = loadPhase7('@firebase/util');

const {
  EXPECTED_SERVICE_UID,
  EXPECTED_SERVICE_CLAIM,
  EXPECTED_ENVIRONMENT_CLAIM,
} = require('./auth-session.cjs');
const {
  AUTH_BRIDGE_MODES,
  AUTH_VERIFICATION_MODES,
  createOfflineWssAdapter,
} = require('./wss-adapter.cjs');
const { OFFICIAL_GOOGLE_X509_URL } = require('./jwt-verifier.cjs');

const PROJECT = 'demo-luminagrid-p20k-wss-rs256';
const API_KEY = 'test-only-phase20k-part2b3-key';
const HOST = '127.0.0.1';
const WINDOWS_OPENSSL = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const TEMP_ROOT = fs.realpathSync(os.tmpdir());
const TEMP_PREFIX = 'LuminaGrid-Phase20K-Part2B3-';
const NOW = Date.parse('2026-11-18T00:00:00.000Z');
const OLD_HEARTBEAT = new Date(NOW - 60_000).toISOString();

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

let sandboxDir;
let tlsGood;
let tlsWrongHost;
let tlsUntrusted;
let signer1;
let signer2;
let untrustedSigner;

let keyServer;
let keyServerPort;
let wrongHostServer;
let wrongHostPort;
let untrustedServer;
let untrustedPort;

let eventClock = 0;
function nextEventOrder() {
  return ++eventClock;
}

let keyServerState = {
  status: 200,
  cacheControl: 'public, max-age=300',
  delayMs: 0,
  onRequest: null,
  bodyFn: () => JSON.stringify({ 'kid-p2b3-1': signer1.certPem }),
  requests: [],
};

function generateRsaCertPair(cn, san = 'DNS:localhost,IP:127.0.0.1') {
  const openssl = process.platform === 'win32' ? WINDOWS_OPENSSL : 'openssl';
  if (process.platform === 'win32' && !fs.existsSync(openssl)) {
    throw new Error('Required native MinGW OpenSSL binary not found');
  }
  const dir = fs.mkdtempSync(path.join(TEMP_ROOT, `${TEMP_PREFIX}cert-`));
  try {
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    execFileSync(
      openssl,
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '1', '-nodes',
        '-keyout', keyPath, '-out', certPath,
        '-subj', `/CN=${cn}`, '-addext', `subjectAltName=${san}`,
      ],
      { stdio: 'pipe', windowsHide: true },
    );
    const privateKeyPem = fs.readFileSync(keyPath, 'utf8');
    const certPem = fs.readFileSync(certPath, 'utf8');
    const x509 = new crypto.X509Certificate(certPem);
    const now = Date.now();
    assert.ok(Date.parse(x509.validFrom) <= now && now < Date.parse(x509.validTo));
    return { privateKeyPem, certPem };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function signRs256Jwt(header, payload, privateKeyPem) {
  const h = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const p = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.sign('rsa-sha256', Buffer.from(`${h}.${p}`, 'ascii'), privateKeyPem).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function makeValidPayload(nowMs, overrides = {}) {
  const nowSec = Math.floor(nowMs / 1000);
  return {
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    sub: EXPECTED_SERVICE_UID,
    user_id: EXPECTED_SERVICE_UID,
    service: EXPECTED_SERVICE_CLAIM,
    environment: EXPECTED_ENVIRONMENT_CLAIM,
    iat: nowSec - 10,
    auth_time: nowSec - 10,
    exp: nowSec + 1800,
    ...overrides,
  };
}

function makeArmedConfig(port = 19992, overrides = {}) {
  return {
    enabled: true,
    mode: 'offline-loopback',
    node: { logicalNode: 'node001', sid: '1', streetlightId: 1, ...(overrides.node || {}) },
    firebase: {
      projectId: PROJECT,
      namespace: PROJECT,
      databaseHost: HOST,
      databasePort: port,
      protocol: 'ws:',
      appCheckRequired: false,
      authApiKey: API_KEY,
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

// Local synthetic RTDB WebSocket protocol fixture (terminates /.ws?v=5&ns=... over loopback).
// Enforces that both the HTTP Upgrade Authorization header and RTDB 'auth' frame carry an
// expected RS256-verified token, maintains an in-memory Node 1 leaf store, and supports
// deterministic stalling / late-ack injection.
async function startSyntheticRtdbWsServer({
  expectedTokens = [],
  stallPuts = false,
  sendLateOkAfterMs = null,
} = {}) {
  const tokenTags = new Map(expectedTokens.map((t, idx) => [t, `rs256_token_${idx + 1}`]));
  const acceptedSet = new Set(expectedTokens);
  const store = new Map([
    ['streetlight/1/last_seen', OLD_HEARTBEAT],
    ['streetlight/3/last_seen', OLD_HEARTBEAT],
  ]);
  const connections = [];
  const openSockets = new Set();
  let putCount = 0;

  const server = http.createServer();
  server.on('upgrade', (req, socket, body) => {
    const ws = new faye(req, socket, body);
    openSockets.add(ws);

    const reqUrl = new URL(req.url, `ws://${HOST}`);
    const authHeader = req.headers.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';

    const connRecord = {
      upgradeOrder: nextEventOrder(),
      pathname: reqUrl.pathname,
      queryKeys: [...reqUrl.searchParams.keys()],
      urlContainsAnyToken: expectedTokens.some(t => t && req.url.includes(t)),
      hasForbiddenParams: ['auth', 'ac', 'token', 'id_token', 'access_token', 'refresh_token', 's', 'ls'].some(
        k => reqUrl.searchParams.has(k),
      ),
      hasAuthHeader: authHeader.startsWith('Bearer '),
      headerTokenTag: tokenTags.get(bearerToken) || null,
      headerTokenAccepted: acceptedSet.has(bearerToken),
      sawAuthFrame: false,
      authFrameTokenTag: null,
      authFrameAccepted: false,
      authenticated: false,
      puts: [],
      gets: [],
      closed: false,
    };
    connections.push(connRecord);

    // Send standard RTDB handshake frame.
    ws.send(JSON.stringify({
      t: 'c',
      d: { t: 'h', d: { ts: Date.now(), v: '5', h: HOST, s: `syn-${connections.length}` } },
    }));

    ws.on('message', ev => {
      if (typeof ev.data !== 'string' || !ev.data.startsWith('{')) return;
      let parsed;
      try { parsed = JSON.parse(ev.data); } catch { return; }
      if (parsed.t !== 'd' || !parsed.d) return;
      const { r, a, b } = parsed.d;

      if (a === 'auth' || a === 'gauth') {
        const cred = b?.cred || '';
        connRecord.sawAuthFrame = true;
        connRecord.authFrameTokenTag = tokenTags.get(cred) || null;
        connRecord.authFrameAccepted = acceptedSet.has(cred) && cred === bearerToken;
        connRecord.authenticated = connRecord.headerTokenAccepted && connRecord.authFrameAccepted;
        if (connRecord.authenticated) {
          ws.send(JSON.stringify({
            t: 'd',
            d: { r, b: { s: 'ok', d: { auth: { uid: EXPECTED_SERVICE_UID } } } },
          }));
        } else {
          ws.send(JSON.stringify({
            t: 'd',
            d: { r, b: { s: 'invalid_token', d: 'Synthetic WS fixture rejected token' } },
          }));
        }
        return;
      }

      if (a === 'q') {
        const norm = String(b?.p || '').replace(/^\/+|\/+$/g, '');
        if (!connRecord.authenticated || norm.startsWith('sensor_reading/3') || norm.startsWith('streetlight/3')) {
          ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'permission_denied', d: 'Permission denied' } } }));
          return;
        }
        const currentVal = store.has(norm) ? store.get(norm) : null;
        ws.send(JSON.stringify({ t: 'd', d: { a: 'd', b: { p: b.p, d: currentVal } } }));
        ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: {} } } }));
        return;
      }

      if (a === 'g') {
        const norm = String(b?.p || '').replace(/^\/+|\/+$/g, '');
        connRecord.gets.push(norm);
        if (!connRecord.authenticated || norm.startsWith('sensor_reading/3') || norm.startsWith('streetlight/3')) {
          ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'permission_denied', d: 'Permission denied' } } }));
          return;
        }
        const currentVal = store.has(norm) ? store.get(norm) : null;
        ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: currentVal } } }));
        return;
      }

      if (a === 'p') {
        const norm = String(b?.p || '').replace(/^\/+|\/+$/g, '');
        putCount++;
        connRecord.puts.push({ path: norm, data: b?.d });
        if (!connRecord.authenticated ||
            (!norm.startsWith('sensor_reading/1/') && norm !== 'streetlight/1/last_seen')) {
          ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'permission_denied', d: 'Permission denied' } } }));
          return;
        }
        if (stallPuts) {
          if (sendLateOkAfterMs !== null) {
            const t = setTimeout(() => {
              if (openSockets.has(ws)) {
                try {
                  ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: '' } } }));
                } catch {}
              }
            }, sendLateOkAfterMs);
            t.unref();
          }
          return;
        }
        // Commit into synthetic fixture store and push updated value to active listener.
        store.set(norm, b.d);
        ws.send(JSON.stringify({ t: 'd', d: { a: 'd', b: { p: b.p, d: b.d } } }));
        ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: '' } } }));
        return;
      }

      if (r !== undefined) {
        ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: {} } } }));
      }
    });

    const onClose = () => {
      connRecord.closed = true;
      openSockets.delete(ws);
    };
    ws.on('close', onClose);
    ws.on('error', onClose);
  });

  server.listen(0, HOST);
  await once(server, 'listening');
  const { port } = server.address();

  return {
    port,
    store,
    connections,
    getPutCount: () => putCount,
    openSocketCount: () => openSockets.size,
    setAcceptedTokens(tokens) {
      acceptedSet.clear();
      for (const t of tokens) acceptedSet.add(t);
    },
    async close() {
      for (const ws of [...openSockets]) { try { ws.close(); } catch {} }
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function runWssRs256Child(bodyCode, payload = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|node_options|node_tls_reject_unauthorized|sslkeylogfile|node_debug|node_debug_native|debug|google_application_credentials|firebase_)/i.test(key)) {
      delete env[key];
    }
  }
  env.PART2B3_PAYLOAD = JSON.stringify(payload);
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
      const {
        WssAdapterError,
        AUTH_BRIDGE_MODES,
        AUTH_VERIFICATION_MODES,
        createOfflineWssAdapter,
      } = require('./wss-adapter.cjs');
      const P = JSON.parse(process.env.PART2B3_PAYLOAD);

      function makeConfig(overrides = {}) {
        return {
          enabled: true,
          mode: 'offline-loopback',
          node: { logicalNode: 'node001', sid: '1', streetlightId: 1, ...(overrides.node || {}) },
          firebase: {
            projectId: '${PROJECT}',
            namespace: '${PROJECT}',
            databaseHost: '${HOST}',
            databasePort: P.wsPort,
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
    }, 25_000);
    timer.unref();
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

before(async () => {
  sandboxDir = fs.mkdtempSync(path.join(TEMP_ROOT, TEMP_PREFIX));
  tlsGood = generateRsaCertPair('localhost', 'DNS:localhost,IP:127.0.0.1');
  tlsWrongHost = generateRsaCertPair('wrong.example.invalid', 'DNS:wrong.example.invalid');
  tlsUntrusted = generateRsaCertPair('localhost', 'DNS:localhost,IP:127.0.0.1');
  signer1 = generateRsaCertPair('synthetic-wss-rs256-signer-1');
  signer2 = generateRsaCertPair('synthetic-wss-rs256-signer-2');
  untrustedSigner = generateRsaCertPair('untrusted-wss-rs256-signer');

  keyServer = https.createServer({ key: tlsGood.privateKeyPem, cert: tlsGood.certPem }, async (req, res) => {
    const order = nextEventOrder();
    keyServerState.requests.push({ order, method: req.method, url: req.url });
    if (typeof keyServerState.onRequest === 'function') {
      try { keyServerState.onRequest(); } catch {}
    }
    if (keyServerState.delayMs > 0) {
      await new Promise(r => setTimeout(r, keyServerState.delayMs));
    }
    res.writeHead(keyServerState.status, {
      'Content-Type': 'application/json',
      'Cache-Control': keyServerState.cacheControl,
    });
    res.end(keyServerState.bodyFn());
  });
  keyServer.listen(0, HOST);
  await once(keyServer, 'listening');
  keyServerPort = keyServer.address().port;

  wrongHostServer = https.createServer({ key: tlsWrongHost.privateKeyPem, cert: tlsWrongHost.certPem }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
    res.end(JSON.stringify({ 'kid-p2b3-1': signer1.certPem }));
  });
  wrongHostServer.listen(0, HOST);
  await once(wrongHostServer, 'listening');
  wrongHostPort = wrongHostServer.address().port;

  untrustedServer = https.createServer({ key: tlsUntrusted.privateKeyPem, cert: tlsUntrusted.certPem }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
    res.end(JSON.stringify({ 'kid-p2b3-1': signer1.certPem }));
  });
  untrustedServer.listen(0, HOST);
  await once(untrustedServer, 'listening');
  untrustedPort = untrustedServer.address().port;
});

after(async () => {
  for (const srv of [keyServer, wrongHostServer, untrustedServer]) {
    if (srv) {
      srv.closeAllConnections?.();
      await new Promise(resolve => srv.close(resolve));
    }
  }
  if (sandboxDir) {
    const resolved = fs.realpathSync(sandboxDir);
    assert.equal(resolved, sandboxDir);
    assert.equal(path.dirname(resolved), TEMP_ROOT);
    assert.ok(path.basename(resolved).startsWith(TEMP_PREFIX));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

test('Scenarios 1, 2, 20 & 21: Default legacy-emulator mode preserved; explicit RS256 mode validates options, blocks external/disarmed configs with zero network connections', async () => {
  const beforeKeyReqs = keyServerState.requests.length;
  let customCalls = 0;
  let fetchCalls = 0;
  const noopHandlers = {
    getCustomToken: async () => { customCalls++; return 'test-only-unused'; },
    authMockTransport: async () => { fetchCalls++; return Response.json({}); },
  };

  // Scenario 20: Disarmed startup opens zero network connections.
  assert.throws(
    () => createOfflineWssAdapter(makeArmedConfig(19992, { enabled: false }), {
      ...noopHandlers,
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: `https://localhost:${keyServerPort}/keys`, ca: tlsGood.certPem },
    }),
    { code: 'staging_writer_disarmed' },
  );

  // Invalid verification mode or missing update-current-user bridge mode rejected fail-closed.
  assert.throws(
    () => createOfflineWssAdapter(makeArmedConfig(), {
      ...noopHandlers,
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
      authVerificationMode: 'staging-cloud',
    }),
    { code: 'invalid_auth_verification_mode' },
  );
  assert.throws(
    () => createOfflineWssAdapter(makeArmedConfig(), {
      ...noopHandlers,
      authBridgeMode: AUTH_BRIDGE_MODES.LEGACY_MOCK_USER_TOKEN,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: `https://localhost:${keyServerPort}/keys`, ca: tlsGood.certPem },
    }),
    { code: 'rs256_requires_update_current_user_bridge' },
  );
  // Caller-supplied verifyToken callback forbidden in RS256 mode.
  assert.throws(
    () => createOfflineWssAdapter(makeArmedConfig(), {
      ...noopHandlers,
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      verifyToken: async () => true,
      rs256: { keySourceUrl: `https://localhost:${keyServerPort}/keys`, ca: tlsGood.certPem },
    }),
    { code: 'verify_callback_forbidden_in_rs256_mode' },
  );
  // Scenario 21: Genuine Google signing-key URL rejected fail-closed before any network call.
  assert.throws(
    () => createOfflineWssAdapter(makeArmedConfig(), {
      ...noopHandlers,
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: OFFICIAL_GOOGLE_X509_URL, ca: tlsGood.certPem },
    }),
    { code: 'external_network_forbidden' },
  );
  assert.equal(customCalls, 0);
  assert.equal(fetchCalls, 0);
  assert.equal(keyServerState.requests.length, beforeKeyReqs);

  // Scenario 1: Adapter defaults to legacy-emulator mode when authVerificationMode is omitted.
  const resDefault = await runWssRs256Child(`
    const adapter = createOfflineWssAdapter(makeConfig(), {
      getCustomToken: async () => 'test-only-def-c',
      verifyToken: async () => true,
      authMockTransport: async () => Response.json({}),
    });
    try {
      assert.equal(adapter.authVerificationMode, AUTH_VERIFICATION_MODES.LEGACY_EMULATOR);
      assert.equal(adapter.authBridgeMode, AUTH_BRIDGE_MODES.LEGACY_MOCK_USER_TOKEN);
      assert.equal(adapter.trustBoundary.syntheticRs256SignatureVerified, false);
      assert.equal(adapter.trustBoundary.cryptographicVerification, false);
      assert.equal(adapter.trustBoundary.realStagingPermitted, false);
    } finally {
      await adapter.close();
    }
    process.stdout.write('SCENARIO_1_2_20_21_OK');
  `, { wsPort: 19992 });
  assert.equal(resDefault.status, 0, resDefault.stderr);
  assert.equal(resDefault.stdout, 'SCENARIO_1_2_20_21_OK');
});

test('Scenarios 2, 3, 4, 5, 6 & 22: Explicit RS256 mode verifies synthetic RS256 token BEFORE opening WS socket, places token in WS Bearer header and RTDB auth frame, commits Node 1 reading+heartbeat, and leaks zero secrets', async () => {
  const nowMs = Date.now();
  const signedToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' },
    makeValidPayload(nowMs),
    signer1.privateKeyPem,
  );
  keyServerState = {
    status: 200,
    cacheControl: 'public, max-age=300',
    delayMs: 0,
    onRequest: null,
    bodyFn: () => JSON.stringify({ 'kid-p2b3-1': signer1.certPem }),
    requests: [],
  };

  const wsFixture = await startSyntheticRtdbWsServer({ expectedTokens: [signedToken] });
  const ledgerFile = path.join(sandboxDir, 's2-6.sqlite');

  try {
    const res = await runWssRs256Child(`
      const authUrls = [];
      const logs = [];
      const customToken = 'test-only-wss-rs256-custom-1';
      const refreshToken = 'test-only-wss-rs256-refresh-1';

      const adapter = createOfflineWssAdapter(makeConfig(), {
        clock: () => P.nowMs,
        logger: ev => logs.push(ev),
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: {
          keySourceUrl: P.keyUrl,
          ca: P.caCert,
        },
        getCustomToken: async () => customToken,
        authMockTransport: async (target, opts) => {
          authUrls.push(target);
          const u = new URL(target);
          assert.equal(opts.method, 'POST');
          assert.equal(opts.redirect, 'error');
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: P.signedToken, refreshToken, expiresIn: '1800', localId: 'phase7-ingress' });
          }
          if (u.pathname === '/v1/accounts:lookup') {
            return Response.json({ users: [{ localId: 'phase7-ingress' }] });
          }
          throw new Error('Unexpected Auth path: ' + u.pathname);
        },
      });

      const ledger = new Ledger(P.ledgerFile);
      fixture.provision(ledger);
      const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });

      try {
        assert.equal(adapter.authVerificationMode, 'offline-synthetic-rs256');
        assert.equal(adapter.authBridgeMode, 'update-current-user');
        assert.equal(adapter.trustBoundary.syntheticRs256SignatureVerified, true);
        assert.equal(adapter.trustBoundary.cryptographicVerification, false);
        assert.equal(adapter.trustBoundary.genuineGoogleKeys, false);
        assert.equal(adapter.trustBoundary.genuineCloudIssuance, false);
        assert.equal(adapter.trustBoundary.revocationChecked, false);
        assert.equal(adapter.trustBoundary.realStagingPermitted, false);

        const req1 = request({ sample: row(1, 1001, NOW) });
        const out1 = await engine.submit(req1.meta, req1.raw);
        assert.equal(out1.status, 200);
        assert.equal(out1.body.code, 'committed');

        const diag = adapter.diagnostics();
        assert.equal(diag.sessionsOpened, 2); // reading + heartbeat
        assert.equal(diag.sessionsClosed, 2);
        assert.equal(diag.activeCloneCount, 0);
        assert.equal(diag.rs256.verificationsSucceeded, 1);
        assert.equal(diag.rs256.verificationsRejected, 0);
        assert.equal(diag.rs256.tokensAdmitted, 2);
        assert.equal(diag.rs256.cloneTokenChecks, 2);
        assert.equal(adapter.guard.activeSocketCount(), 0);

        // Scenario 6: Confidential tokens absent from Auth URLs and logs.
        const logJson = JSON.stringify(logs);
        for (const secret of [customToken, refreshToken, P.signedToken]) {
          assert.ok(!logJson.includes(secret));
          assert.ok(authUrls.every(u => !u.includes(secret)));
        }
      } finally {
        ledger.close();
        await adapter.close();
      }
      assert.equal(adapter.isClosed(), true);
      assert.equal(adapter.guard.isInstalled(), false);
      process.stdout.write('SCENARIOS_2_TO_6_OK');
    `, {
      wsPort: wsFixture.port,
      nowMs,
      signedToken,
      keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
      caCert: tlsGood.certPem,
      ledgerFile,
    });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'SCENARIOS_2_TO_6_OK');

    // Scenario 3: Prove HTTPS signing-key fetch completed strictly BEFORE the first WS socket upgrade!
    assert.equal(keyServerState.requests.length, 1);
    assert.equal(wsFixture.connections.length, 2);
    assert.ok(
      keyServerState.requests[0].order < wsFixture.connections[0].upgradeOrder,
      `Expected key fetch order (${keyServerState.requests[0].order}) < WS upgrade order (${wsFixture.connections[0].upgradeOrder})`,
    );

    // Scenarios 4, 5 & 6: Wire-level proof on both WS connections (reading + heartbeat).
    for (const conn of wsFixture.connections) {
      assert.equal(conn.pathname, '/.ws');
      assert.equal(conn.urlContainsAnyToken, false);
      assert.equal(conn.hasForbiddenParams, false);
      assert.equal(conn.hasAuthHeader, true);
      assert.equal(conn.headerTokenTag, 'rs256_token_1');
      assert.equal(conn.headerTokenAccepted, true);
      assert.equal(conn.sawAuthFrame, true);
      assert.equal(conn.authFrameTokenTag, 'rs256_token_1');
      assert.equal(conn.authFrameAccepted, true);
      assert.equal(conn.authenticated, true);
      assert.equal(conn.closed, true);
    }
    assert.equal(wsFixture.openSocketCount(), 0);
    assert.equal(wsFixture.store.get('sensor_reading/1/r_1001_abcd').reading_id, 'r_1001_abcd');
    assert.equal(wsFixture.store.get('streetlight/1/last_seen'), new Date(NOW).toISOString());
  } finally {
    await wsFixture.close();
  }
});

test('Scenarios 7, 8, 9, 10 & 11: Unsigned tokens, invalid signatures, bad claims, expired/future tokens, and unknown kid are all rejected BEFORE any database WebSocket opens', async () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const basePayload = makeValidPayload(nowMs);

  // 7. Unsigned alg:none token.
  const unsignedTok = createMockUserToken({
    sub: EXPECTED_SERVICE_UID,
    service: EXPECTED_SERVICE_CLAIM,
    environment: EXPECTED_ENVIRONMENT_CLAIM,
    exp: nowSec + 1800,
  }, PROJECT);

  // 8. Invalid signature (tampered payload after signing).
  const goodTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' }, basePayload, signer1.privateKeyPem);
  const gParts = goodTok.split('.');
  const badPayloadB64 = Buffer.from(JSON.stringify({ ...basePayload, exp: basePayload.exp + 30 }), 'utf8').toString('base64url');
  const invalidSigTok = `${gParts[0]}.${badPayloadB64}.${gParts[2]}`;

  // 9. Wrong audience, issuer, subject, environment.
  const wrongAudTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' }, makeValidPayload(nowMs, { aud: 'demo-other-app' }), signer1.privateKeyPem);
  const wrongIssTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' }, makeValidPayload(nowMs, { iss: 'https://securetoken.google.com/demo-other-app' }), signer1.privateKeyPem);
  const wrongSubTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' }, makeValidPayload(nowMs, { sub: 'wrong-user', user_id: 'wrong-user' }), signer1.privateKeyPem);
  const wrongEnvTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' }, makeValidPayload(nowMs, { environment: 'production' }), signer1.privateKeyPem);

  // 10. Expired and future-dated tokens.
  const expiredTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' }, makeValidPayload(nowMs, { exp: nowSec - 5 }), signer1.privateKeyPem);
  const futureIatTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' }, makeValidPayload(nowMs, { iat: nowSec + 120 }), signer1.privateKeyPem);
  const futureAuthTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' }, makeValidPayload(nowMs, { auth_time: nowSec + 120 }), signer1.privateKeyPem);

  // 11. Unknown signing kid.
  const unknownKidTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-unknown-404' }, basePayload, signer1.privateKeyPem);

  const negativeCases = [
    ['alg_none', unsignedTok, 'invalid_token_algorithm'],
    ['invalid_signature', invalidSigTok, 'invalid_signature'],
    ['wrong_aud', wrongAudTok, 'invalid_audience'],
    ['wrong_iss', wrongIssTok, 'invalid_issuer'],
    ['wrong_sub', wrongSubTok, 'invalid_service_identity'],
    ['wrong_env', wrongEnvTok, 'unauthorized_environment'],
    ['expired', expiredTok, 'expired_lease'],
    ['future_iat', futureIatTok, 'future_iat'],
    ['future_auth_time', futureAuthTok, 'future_auth_time'],
    ['unknown_kid', unknownKidTok, 'unknown_kid'],
  ];

  const wsFixture = await startSyntheticRtdbWsServer({ expectedTokens: [goodTok] });
  try {
    const res = await runWssRs256Child(`
      let currentCandidate = P.negativeCases[0][1];
      const adapter = createOfflineWssAdapter(makeConfig(), {
        clock: () => P.nowMs,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
        getCustomToken: async () => 'test-only-neg-c',
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: currentCandidate, refreshToken: 'test-only-neg-ref', expiresIn: '1800', localId: 'phase7-ingress' });
          }
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        },
      });

      try {
        for (let i = 0; i < P.negativeCases.length; i++) {
          const [label, candidate, expectedCode] = P.negativeCases[i];
          currentCandidate = candidate;
          adapter.authSession.invalidate();
          await assert.rejects(
            () => adapter.ensureReading('1', row(1, 1100 + i, NOW)),
            e => e instanceof StorageFault && e.kind === 'credentials',
            label,
          );
          const diag = adapter.diagnostics();
          assert.equal(diag.rs256.lastRejectionCode, expectedCode, label);
          assert.equal(diag.rs256.tokensAdmitted, 0);
          assert.equal(diag.activeCloneCount, 0);
          assert.equal(adapter.guard.stats().wsAllowed, 0);
        }
      } finally {
        await adapter.close();
      }
      process.stdout.write('SCENARIOS_7_TO_11_OK');
    `, {
      wsPort: wsFixture.port,
      nowMs,
      negativeCases,
      keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
      caCert: tlsGood.certPem,
    });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'SCENARIOS_7_TO_11_OK');
    // Zero database WebSocket connections were ever opened!
    assert.equal(wsFixture.connections.length, 0);
    assert.equal(wsFixture.getPutCount(), 0);
  } finally {
    await wsFixture.close();
  }
});

test('Scenarios 12 & 13: Untrusted signing-key server CA, wrong hostname SAN, and key-fetch timeout all fail closed before any database WebSocket opens', async () => {
  const nowMs = Date.now();
  const signedToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' },
    makeValidPayload(nowMs),
    signer1.privateKeyPem,
  );
  const wsFixture = await startSyntheticRtdbWsServer({ expectedTokens: [signedToken] });

  try {
    // 12a: Untrusted CA certificate on key server.
    const resCa = await runWssRs256Child(`
      const adapter = createOfflineWssAdapter(makeConfig(), {
        clock: () => P.nowMs,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: { keySourceUrl: P.untrustedUrl, ca: P.goodCa },
        getCustomToken: async () => 'test-only-s12a',
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-ref-12a', expiresIn: '1800', localId: 'phase7-ingress' });
          }
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        },
      });
      try {
        await assert.rejects(() => adapter.ensureReading('1', row(1, 1201, NOW)), e => e instanceof StorageFault && e.kind === 'credentials');
        assert.equal(adapter.diagnostics().rs256.lastRejectionCode, 'tls_certificate_untrusted');
        assert.equal(adapter.guard.stats().wsAllowed, 0);
      } finally {
        await adapter.close();
      }
      process.stdout.write('S12A_OK');
    `, {
      wsPort: wsFixture.port,
      nowMs,
      signedToken,
      untrustedUrl: `https://localhost:${untrustedPort}/robot/v1/metadata/x509/synthetic`,
      goodCa: tlsGood.certPem,
    });
    assert.equal(resCa.status, 0, resCa.stderr);
    assert.equal(resCa.stdout, 'S12A_OK');

    // 12b: Wrong hostname SAN on key server certificate.
    const resHost = await runWssRs256Child(`
      const adapter = createOfflineWssAdapter(makeConfig(), {
        clock: () => P.nowMs,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: { keySourceUrl: P.wrongHostUrl, ca: P.wrongHostCa },
        getCustomToken: async () => 'test-only-s12b',
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-ref-12b', expiresIn: '1800', localId: 'phase7-ingress' });
          }
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        },
      });
      try {
        await assert.rejects(() => adapter.ensureReading('1', row(1, 1202, NOW)), e => e instanceof StorageFault && e.kind === 'credentials');
        assert.equal(adapter.diagnostics().rs256.lastRejectionCode, 'tls_hostname_mismatch');
        assert.equal(adapter.guard.stats().wsAllowed, 0);
      } finally {
        await adapter.close();
      }
      process.stdout.write('S12B_OK');
    `, {
      wsPort: wsFixture.port,
      nowMs,
      signedToken,
      wrongHostUrl: `https://localhost:${wrongHostPort}/robot/v1/metadata/x509/synthetic`,
      wrongHostCa: tlsWrongHost.certPem,
    });
    assert.equal(resHost.status, 0, resHost.stderr);
    assert.equal(resHost.stdout, 'S12B_OK');

    // Scenario 13: Key-fetch timeout prevents token admission and opens zero WS sockets.
    keyServerState.delayMs = 500;
    const resTimeout = await runWssRs256Child(`
      const adapter = createOfflineWssAdapter(makeConfig(), {
        clock: () => P.nowMs,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: { keySourceUrl: P.keyUrl, ca: P.caCert, fetchTimeoutMs: 100 },
        getCustomToken: async () => 'test-only-s13',
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-ref-13', expiresIn: '1800', localId: 'phase7-ingress' });
          }
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        },
      });
      try {
        await assert.rejects(() => adapter.ensureReading('1', row(1, 1203, NOW)), e => e instanceof StorageFault && e.kind === 'credentials');
        assert.equal(adapter.diagnostics().rs256.lastRejectionCode, 'key_fetch_timeout');
        assert.equal(adapter.diagnostics().rs256.tokensAdmitted, 0);
        assert.equal(adapter.guard.stats().wsAllowed, 0);
      } finally {
        await adapter.close();
      }
      process.stdout.write('S13_OK');
    `, {
      wsPort: wsFixture.port,
      nowMs,
      signedToken,
      keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
      caCert: tlsGood.certPem,
    });
    keyServerState.delayMs = 0;
    assert.equal(resTimeout.status, 0, resTimeout.stderr);
    assert.equal(resTimeout.stdout, 'S13_OK');
    assert.equal(wsFixture.connections.length, 0);
  } finally {
    keyServerState.delayMs = 0;
    await wsFixture.close();
  }
});

test('Scenarios 14 & 15: Token refresh produces a newly verified admitted token on the WS wire, and a stale previously verified token cannot be substituted after refresh', async () => {
  const baseNowMs = Date.now();
  const token1 = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' },
    makeValidPayload(baseNowMs),
    signer1.privateKeyPem,
  );
  const refreshNowMs = baseNowMs + 1_450_000;
  const token2 = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-2' },
    makeValidPayload(refreshNowMs),
    signer2.privateKeyPem,
  );
  const badRefreshNowMs = refreshNowMs + 1_450_000;
  const badRefreshedToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-2' },
    makeValidPayload(badRefreshNowMs),
    untrustedSigner.privateKeyPem,
  );

  keyServerState = {
    status: 200,
    cacheControl: 'public, max-age=120',
    delayMs: 0,
    onRequest: null,
    bodyFn: () => JSON.stringify({ 'kid-p2b3-1': signer1.certPem, 'kid-p2b3-2': signer2.certPem }),
    requests: [],
  };

  const wsFixture = await startSyntheticRtdbWsServer({ expectedTokens: [token1, token2] });
  try {
    const res = await runWssRs256Child(`
      let now = P.baseNowMs;
      let refreshCount = 0;
      const refreshQueue = [P.token2, P.badRefreshedToken];

      const adapter = createOfflineWssAdapter(makeConfig(), {
        clock: () => now,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
        getCustomToken: async () => 'test-only-s14-c',
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: P.token1, refreshToken: 'test-only-s14-ref', expiresIn: '1800', localId: 'phase7-ingress' });
          }
          if (u.pathname === '/v1/accounts:lookup') {
            return Response.json({ users: [{ localId: 'phase7-ingress' }] });
          }
          if (u.pathname === '/v1/token') {
            const nextTok = refreshQueue[refreshCount++];
            return Response.json({ access_token: nextTok, refresh_token: 'test-only-s14-ref', expires_in: '1800' });
          }
          throw new Error('unexpected');
        },
      });

      try {
        // 1. Initial write uses token1 (kid-p2b3-1).
        assert.equal(await adapter.ensureReading('1', row(1, 1401, NOW)), 'created');
        assert.equal(adapter.diagnostics().rs256.verificationsSucceeded, 1);

        // 2. Scenario 14: Advance to +1450s (350s remaining <= 360s bridge margin) -> refreshes to token2 (kid-p2b3-2).
        now = P.refreshNowMs;
        assert.equal(await adapter.ensureReading('1', row(1, 1402, NOW)), 'created');
        assert.equal(adapter.diagnostics().rs256.verificationsSucceeded, 2);

        // 3. Scenario 15a: Attempt to substitute stale previously-verified token1 during after_clone!
        let substituteStale = true;
        await assert.rejects(
          () => adapter.authSession.createBridgedSession({
            databaseURL: 'ws://${HOST}:' + P.wsPort + '?ns=${PROJECT}',
            onStage: async stage => {
              // After updateCurrentUser clones token2, try to overwrite authA's currentUser token with stale token1:
              if (stage === 'before_clone' && substituteStale) {
                substituteStale = false;
              }
            },
          }).then(async bridged => {
            bridged.auth.currentUser.stsTokenManager.accessToken = P.token1;
            try {
              bridged.assertValid();
            } finally {
              await bridged.teardown();
            }
          }),
          { code: 'session_revoked' },
        );

        // 4. Scenario 15b: Advance to +2900s where refresh returns badRefreshedToken (invalid signature).
        //    Adapter MUST fail closed and never reuse token2 or token1!
        const wsAllowedBefore = adapter.guard.stats().wsAllowed;
        now = P.badRefreshNowMs;
        await assert.rejects(
          () => adapter.ensureReading('1', row(1, 1403, NOW)),
          e => e instanceof StorageFault && e.kind === 'credentials',
        );
        assert.equal(adapter.diagnostics().rs256.lastRejectionCode, 'invalid_signature');
        assert.equal(adapter.guard.stats().wsAllowed, wsAllowedBefore);
      } finally {
        await adapter.close();
      }
      process.stdout.write('SCENARIOS_14_15_OK');
    `, {
      wsPort: wsFixture.port,
      baseNowMs,
      refreshNowMs,
      badRefreshNowMs,
      token1,
      token2,
      badRefreshedToken,
      keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
      caCert: tlsGood.certPem,
    });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'SCENARIOS_14_15_OK');
    assert.equal(wsFixture.connections.length, 2);
    assert.equal(wsFixture.connections[0].headerTokenTag, 'rs256_token_1');
    assert.equal(wsFixture.connections[0].authFrameTokenTag, 'rs256_token_1');
    assert.equal(wsFixture.connections[1].headerTokenTag, 'rs256_token_2');
    assert.equal(wsFixture.connections[1].authFrameTokenTag, 'rs256_token_2');
    assert.equal(wsFixture.store.has('sensor_reading/1/r_1403_abcd'), false);
  } finally {
    await wsFixture.close();
  }
});

test('Scenarios 16, 17, 18 & 19: Revocation during verification prevents socket creation; revocation during active session tears down App B/socket; already-transmitted write is not falsely claimed reversible and recovers via authoritative readback; deadlines and bounded cleanup enforced', async () => {
  const nowMs = Date.now();
  const signedToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-p2b3-1' },
    makeValidPayload(nowMs),
    signer1.privateKeyPem,
  );

  // Scenario 16: Revocation while HTTPS signing-key verification is in flight prevents socket creation.
  const ws16 = await startSyntheticRtdbWsServer({ expectedTokens: [signedToken] });
  keyServerState.delayMs = 250;
  try {
    const res16 = await runWssRs256Child(`
      const adapter = createOfflineWssAdapter(makeConfig(), {
        clock: () => P.nowMs,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
        getCustomToken: async () => 'test-only-s16-c',
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-s16-ref', expiresIn: '1800', localId: 'phase7-ingress' });
          }
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        },
      });
      try {
        const op = adapter.ensureReading('1', row(1, 1601, NOW));
        const revTimer = setTimeout(() => adapter.authSession.revoke(), 80);
        revTimer.unref();

        await assert.rejects(() => op, e => e instanceof StorageFault && e.kind === 'credentials');
        await new Promise(r => setTimeout(r, 250));
        assert.equal(adapter.guard.stats().wsAllowed, 0);
        assert.equal(adapter.diagnostics().activeCloneCount, 0);
        assert.equal(adapter.diagnostics().rs256.tokensAdmitted, 0);
      } finally {
        await adapter.close();
      }
      process.stdout.write('SCENARIO_16_OK');
    `, {
      wsPort: ws16.port,
      nowMs,
      signedToken,
      keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
      caCert: tlsGood.certPem,
    });
    keyServerState.delayMs = 0;
    assert.equal(res16.status, 0, res16.stderr);
    assert.equal(res16.stdout, 'SCENARIO_16_OK');
    assert.equal(ws16.connections.length, 0);
  } finally {
    keyServerState.delayMs = 0;
    await ws16.close();
  }

  // Scenario 17: Revocation during an active stalled session closes tracked App B and socket immediately.
  const ws17 = await startSyntheticRtdbWsServer({ expectedTokens: [signedToken], stallPuts: true });
  const ledger17 = path.join(sandboxDir, 's17.sqlite');
  try {
    const res17 = await runWssRs256Child(`
      const steps = [];
      const adapter = createOfflineWssAdapter(makeConfig(), {
        clock: () => P.nowMs,
        operationTimeoutMs: 5000,
        onTeardownStep: step => steps.push(step),
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
        getCustomToken: async () => 'test-only-s17-c',
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-s17-ref', expiresIn: '1800', localId: 'phase7-ingress' });
          }
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        },
      });
      const ledger = new Ledger(P.ledgerFile);
      fixture.provision(ledger);
      const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });

      try {
        const req = request({ sample: row(1, 1701, NOW) });
        const t0 = Date.now();
        const submitJob = engine.submit(req.meta, req.raw);
        const revTimer = setTimeout(() => adapter.authSession.revoke(), 250);
        revTimer.unref();

        const out = await submitJob;
        const elapsed = Date.now() - t0;
        assert.equal(out.status, 503);
        assert.equal(out.body.code, 'commit_not_confirmed');
        assert.equal(ledger.request(req.meta.deviceId, req.meta.requestId).state, 'PENDING');
        assert.ok(elapsed < 2000, 'Expected fast revocation abort below 5000ms timeout, got ' + elapsed);
        assert.equal(adapter.diagnostics().revocationsAborted, 1);
        assert.equal(adapter.diagnostics().activeCloneCount, 0);
        assert.equal(adapter.guard.activeSocketCount(), 0);
        assert.deepEqual(steps, ['goOffline', 'abortActiveSockets', 'signOut', 'deleteApp']);
      } finally {
        ledger.close();
        await adapter.close();
      }
      process.stdout.write('SCENARIO_17_OK');
    `, {
      wsPort: ws17.port,
      nowMs,
      signedToken,
      keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
      caCert: tlsGood.certPem,
      ledgerFile: ledger17,
    });
    assert.equal(res17.status, 0, res17.stderr);
    assert.equal(res17.stdout, 'SCENARIO_17_OK');
    assert.equal(ws17.connections.length, 1);
    assert.equal(ws17.connections[0].closed, true);
    assert.equal(ws17.openSocketCount(), 0);
  } finally {
    await ws17.close();
  }

  // Scenario 18: An already-transmitted write is NOT falsely claimed reversible; when ack is lost
  // after transmission, server state remains committed and fresh-session authoritative readback resolves it.
  const ws18 = await startSyntheticRtdbWsServer({ expectedTokens: [signedToken] });
  const ledger18 = path.join(sandboxDir, 's18.sqlite');
  try {
    const res18 = await runWssRs256Child(`
      let dropOnce = true;
      const adapter = createOfflineWssAdapter(makeConfig(), {
        clock: () => P.nowMs,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
        onStage: async stage => {
          if (stage === 'after_reading_commit' && dropOnce) {
            dropOnce = false;
            throw new Error('simulated_post_transmit_disconnect');
          }
        },
        getCustomToken: async () => 'test-only-s18-c',
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-s18-ref', expiresIn: '1800', localId: 'phase7-ingress' });
          }
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        },
      });
      const ledger = new Ledger(P.ledgerFile);
      fixture.provision(ledger);
      const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });

      try {
        const req = request({ sample: row(1, 1801, NOW) });
        const out = await engine.submit(req.meta, req.raw);
        assert.equal(out.status, 200);
        assert.equal(out.body.code, 'committed');
        const diag = adapter.diagnostics();
        assert.equal(diag.authoritativeReadbacks, 1);
        assert.equal(diag.sessionsOpened, 3); // reading tx + readback + heartbeat tx
        assert.equal(diag.sessionsClosed, 3);
      } finally {
        ledger.close();
        await adapter.close();
      }
      process.stdout.write('SCENARIO_18_OK');
    `, {
      wsPort: ws18.port,
      nowMs,
      signedToken,
      keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
      caCert: tlsGood.certPem,
      ledgerFile: ledger18,
    });
    assert.equal(res18.status, 0, res18.stderr);
    assert.equal(res18.stdout, 'SCENARIO_18_OK');
    // Server received exactly 1 reading 'p' write + 1 heartbeat 'p' write (no duplicate reading write),
    // and session #2 performed an authoritative 'g' readback of sensor_reading/1/r_1801_abcd.
    assert.equal(ws18.getPutCount(), 2);
    assert.deepEqual(ws18.connections[1].gets, ['sensor_reading/1/r_1801_abcd']);
  } finally {
    await ws18.close();
  }

  // Scenario 19: Operation deadline and bounded cleanup enforced even on stalled WS server + late ack.
  const ws19 = await startSyntheticRtdbWsServer({
    expectedTokens: [signedToken],
    stallPuts: true,
    sendLateOkAfterMs: 350,
  });
  const ledger19 = path.join(sandboxDir, 's19.sqlite');
  try {
    const res19 = await runWssRs256Child(`
      const adapter = createOfflineWssAdapter(makeConfig(), {
        clock: () => P.nowMs,
        operationTimeoutMs: 220,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
        getCustomToken: async () => 'test-only-s19-c',
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-s19-ref', expiresIn: '1800', localId: 'phase7-ingress' });
          }
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        },
      });
      const ledger = new Ledger(P.ledgerFile);
      fixture.provision(ledger);
      const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });

      try {
        const req = request({ sample: row(1, 1901, NOW) });
        const out = await engine.submit(req.meta, req.raw);
        assert.equal(out.status, 503);
        assert.equal(out.body.code, 'commit_not_confirmed');
        assert.equal(ledger.request(req.meta.deviceId, req.meta.requestId).state, 'PENDING');
        assert.ok(adapter.diagnostics().timeoutsTriggered >= 1);
        await new Promise(r => setTimeout(r, 420));
        assert.equal(ledger.request(req.meta.deviceId, req.meta.requestId).state, 'PENDING');
        assert.equal(adapter.diagnostics().activeCloneCount, 0);
        assert.equal(adapter.guard.activeSocketCount(), 0);
      } finally {
        ledger.close();
        await adapter.close();
      }
      process.stdout.write('SCENARIO_19_OK');
    `, {
      wsPort: ws19.port,
      nowMs,
      signedToken,
      keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
      caCert: tlsGood.certPem,
      ledgerFile: ledger19,
    });
    assert.equal(res19.status, 0, res19.stderr);
    assert.equal(res19.stdout, 'SCENARIO_19_OK');
    assert.equal(ws19.openSocketCount(), 0);
  } finally {
    await ws19.close();
  }
});
