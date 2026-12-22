'use strict';

// Phase 20K Gate A Part 3C: Offline Cloud Auth Profile & Read-Only WSS Probe Test Suite.
//
// Exercises the integrated Part 3A (config/transport-guard), Part 3B (jwt-verifier staging-cloud),
// and Part 3C (auth-session staging-cloud-rs256 + wss-adapter probeReadOnlyHandshake) stack
// using real pinned firebase@13.4.0, @firebase/auth@1.13.11, @firebase/database@1.1.6, and
// faye-websocket@0.11.4 inside isolated child processes against local loopback TLS fixtures.
//
// ZERO real Google or Firebase outbound requests occur.
// realStagingPermitted, externalNetworkPermitted, genuineGoogleKeys, genuineCloudIssuance,
// and revocationChecked remain strictly false.

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const loadPhase7 = createRequire(path.join(phase7Dir, 'package.json'));
const faye = loadPhase7('faye-websocket');

const { STAGING_WRITER_MODES } = require('./config.cjs');
const { REAL_STAGING_PERMITTED } = require('./transport-guard.cjs');
const { OFFICIAL_GOOGLE_X509_URL, OFFICIAL_GOOGLE_JWKS_URL } = require('./jwt-verifier.cjs');
const {
  AUTH_VERIFICATION_MODES,
  EXPECTED_SERVICE_UID,
  EXPECTED_SERVICE_CLAIM,
  EXPECTED_ENVIRONMENT_CLAIM,
  createOfflineAuthSession,
} = require('./auth-session.cjs');
const {
  AUTH_BRIDGE_MODES,
  READ_ONLY_PROBE_PATH,
  createOfflineWssAdapter,
} = require('./wss-adapter.cjs');

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

const STAGING_PROJECT = 'luminagrid-stg-p20k-01';
const STAGING_NAMESPACE = 'luminagrid-stg-p20k-01-default-rtdb';
const STAGING_DB_HOST = 'luminagrid-stg-p20k-01-default-rtdb.asia-southeast1.firebasedatabase.app';
const UNAPPROVED_SHARD_HOST = 's-asse1-nss-999.asia-southeast1.firebasedatabase.app';
const CLOUD_API_KEY = 'test-only-cloud-api-key-part3c-01';
const WINDOWS_OPENSSL = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const TEMP_ROOT = fs.realpathSync(os.tmpdir());
const TEMP_PREFIX = 'LuminaGrid-Phase20K-Part3C-';
const MUTATION_ACTIONS = new Set(['p', 'm', 'o', 'om', 'oc']);

const allocatedSecretBuffers = [];
let keyTls;
let dbTls;
let signer1;
let signer2;

let keyServer;
let keyServerPort;
let keyServerState = {
  delayMs: 0,
  format: 'x509',
  requests: [],
};

let wssServer;
let wssServerPort;
let wssFixtureState = {
  mode: 'absent', // 'absent' | 'present' | 'permission_denied' | 'shard_redirect' | 'stall_get'
  presentValue: '2026-11-20T12:00:00.000Z',
  lateReplyMs: 0,
  connections: [],
  frames: [],
  mutationFrames: [],
  getPaths: [],
  upgradeHeaders: [],
  upgradeUrls: [],
  activeSockets: new Set(),
};

let globalOrderSeq = 0;

function generateRsaCertPair(cn, san) {
  const openssl = process.platform === 'win32' ? WINDOWS_OPENSSL : 'openssl';
  if (process.platform === 'win32' && !fs.existsSync(openssl)) {
    throw new Error('Required native MinGW OpenSSL binary not found');
  }
  const dir = fs.mkdtempSync(path.join(TEMP_ROOT, `${TEMP_PREFIX}cert-`));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  try {
    execFileSync(
      openssl,
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '1', '-nodes',
        '-keyout', keyPath, '-out', certPath,
        '-subj', `/CN=${cn}`, '-addext', `subjectAltName=${san}`,
      ],
      { stdio: 'pipe', windowsHide: true },
    );
    const keyBuf = fs.readFileSync(keyPath);
    allocatedSecretBuffers.push(keyBuf);
    const privateKeyPem = keyBuf.toString('utf8');
    const certPem = fs.readFileSync(certPath, 'utf8');
    const publicKey = crypto.createPublicKey(certPem);
    const jwk = publicKey.export({ format: 'jwk' });
    return { privateKeyPem, certPem, jwk };
  } finally {
    try {
      if (fs.existsSync(keyPath)) {
        fs.writeFileSync(keyPath, Buffer.alloc(fs.statSync(keyPath).size, 0));
      }
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function resetFixtureTracking(overrides = {}) {
  keyServerState.delayMs = overrides.keyDelayMs || 0;
  keyServerState.format = overrides.keyFormat || 'x509';
  keyServerState.requests = [];

  wssFixtureState.mode = overrides.wssMode || 'absent';
  wssFixtureState.presentValue = overrides.presentValue || '2026-11-20T12:00:00.000Z';
  wssFixtureState.lateReplyMs = overrides.lateReplyMs || 0;
  wssFixtureState.connections = [];
  wssFixtureState.frames = [];
  wssFixtureState.mutationFrames = [];
  wssFixtureState.getPaths = [];
  wssFixtureState.upgradeHeaders = [];
  wssFixtureState.upgradeUrls = [];
}

function runIsolatedChild(scriptBody, envPayload) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['-e', scriptBody],
      {
        cwd: __dirname,
        env: {
          ...process.env,
          PART3C_PAYLOAD: JSON.stringify(envPayload),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Isolated child timed out. stderr=${stderr}`));
    }, 15_000);
    child.once('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', code => {
      clearTimeout(timer);
      const marker = 'PART3C_RESULT:';
      const line = stdout.split(/\r?\n/).find(l => l.startsWith(marker));
      if (!line) {
        reject(new Error(`Child exited ${code} without result. stdout=${stdout} stderr=${stderr}`));
        return;
      }
      resolve({ code, result: JSON.parse(line.slice(marker.length)), stderr });
    });
  });
}

before(async () => {
  keyTls = generateRsaCertPair('www.googleapis.com', 'DNS:www.googleapis.com');
  dbTls = generateRsaCertPair('firebasedatabase.app', `DNS:${STAGING_DB_HOST}`);
  signer1 = generateRsaCertPair('part3c-signer-1', 'DNS:www.googleapis.com');
  signer2 = generateRsaCertPair('part3c-signer-2', 'DNS:www.googleapis.com');

  keyServer = https.createServer(
    { key: keyTls.privateKeyPem, cert: keyTls.certPem, minVersion: 'TLSv1.2' },
    (req, res) => {
      const order = ++globalOrderSeq;
      keyServerState.requests.push({ order, url: req.url, host: req.headers.host });
      const respond = () => {
        const body = (keyServerState.format === 'jwks' || req.url.includes('/jwk/'))
          ? JSON.stringify({ keys: [{ ...signer1.jwk, kid: 'kid-p3c-1', use: 'sig', alg: 'RS256' }] })
          : JSON.stringify({ 'kid-p3c-1': signer1.certPem });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=120',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
      };
      if (keyServerState.delayMs > 0) {
        setTimeout(respond, keyServerState.delayMs);
      } else {
        respond();
      }
    },
  );
  keyServer.listen(0, '127.0.0.1');
  await once(keyServer, 'listening');
  keyServerPort = keyServer.address().port;

  wssServer = https.createServer({
    key: dbTls.privateKeyPem,
    cert: dbTls.certPem,
    minVersion: 'TLSv1.2',
  });
  wssServer.on('upgrade', (request, socket, body) => {
    if (!faye.WebSocket.isWebSocket(request)) {
      socket.destroy();
      return;
    }
    const order = ++globalOrderSeq;
    wssFixtureState.connections.push({ order, url: request.url });
    wssFixtureState.upgradeUrls.push(request.url);
    wssFixtureState.upgradeHeaders.push({
      authorization: request.headers.authorization || null,
      host: request.headers.host || null,
    });

    const ws = new faye.WebSocket(request, socket, body);
    wssFixtureState.activeSockets.add(ws);
    ws.on('close', () => wssFixtureState.activeSockets.delete(ws));

    if (wssFixtureState.mode === 'shard_redirect') {
      ws.send(JSON.stringify({
        t: 'c',
        d: {
          t: 'r',
          d: UNAPPROVED_SHARD_HOST,
        },
      }));
    } else {
      ws.send(JSON.stringify({
        t: 'c',
        d: {
          t: 'h',
          d: {
            ts: Date.now(),
            v: '5',
            h: STAGING_DB_HOST,
            s: 'part3c-session-id',
          },
        },
      }));
    }

    ws.on('message', event => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg && msg.t === 'd' && msg.d && typeof msg.d === 'object') {
        const { r, a, b } = msg.d;
        wssFixtureState.frames.push({ r, a, b });
        if (MUTATION_ACTIONS.has(a)) {
          wssFixtureState.mutationFrames.push({ r, a, b });
        }
        if (a === 'auth') {
          ws.send(JSON.stringify({
            t: 'd',
            d: {
              r,
              b: {
                s: 'ok',
                d: {
                  auth: {
                    uid: EXPECTED_SERVICE_UID,
                    service: EXPECTED_SERVICE_CLAIM,
                    environment: EXPECTED_ENVIRONMENT_CLAIM,
                  },
                  expires: Math.floor(Date.now() / 1000) + 1800,
                },
              },
            },
          }));
          return;
        }
        if (a === 'g') {
          const requestedPath = b && b.p ? String(b.p) : '';
          wssFixtureState.getPaths.push(requestedPath);
          if (wssFixtureState.mode === 'stall_get') {
            if (wssFixtureState.lateReplyMs > 0) {
              setTimeout(() => {
                try {
                  ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: wssFixtureState.presentValue } } }));
                } catch {}
              }, wssFixtureState.lateReplyMs);
            }
            return;
          }
          if (wssFixtureState.mode === 'permission_denied') {
            ws.send(JSON.stringify({
              t: 'd',
              d: { r, b: { s: 'permission_denied', d: 'Permission denied' } },
            }));
            return;
          }
          const value = wssFixtureState.mode === 'present' ? wssFixtureState.presentValue : null;
          ws.send(JSON.stringify({
            t: 'd',
            d: { r, b: { s: 'ok', d: value } },
          }));
          return;
        }
        if (a === 's') {
          ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: '' } } }));
        }
      }
    });
  });

  wssServer.listen(0, '127.0.0.1');
  await once(wssServer, 'listening');
  wssServerPort = wssServer.address().port;
});

after(async () => {
  for (const ws of [...wssFixtureState.activeSockets]) {
    try { ws.close(); } catch {}
  }
  wssServer?.closeAllConnections?.();
  keyServer?.closeAllConnections?.();
  if (wssServer) await new Promise(r => wssServer.close(r));
  if (keyServer) await new Promise(r => keyServer.close(r));
  for (const buf of allocatedSecretBuffers) {
    buf.fill(0);
  }
});

function makeBaseCloudConfig(overrides = {}) {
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
      allowedShardHosts: [],
      appCheckRequired: false,
      authApiKey: CLOUD_API_KEY,
      authHosts: ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com'],
      ...(overrides.firebase || {}),
    },
    transport: {
      operationTimeoutMs: 4000,
      allowRedirects: false,
      allowProxies: false,
      minTlsVersion: 'TLSv1.2',
      requireTlsVerification: true,
      allowRestFallback: false,
      allowLongPollFallback: false,
      allowReconnectSessionParams: false,
      ...(overrides.transport || {}),
    },
    ...(overrides.enabled !== undefined ? { enabled: overrides.enabled } : {}),
    ...(overrides.mode !== undefined ? { mode: overrides.mode } : {}),
  };
}

// Reusable isolated child script for scenarios that load real pinned Firebase SDKs.
const CLOUD_CHILD_HARNESS = `
'use strict';
const crypto = require('node:crypto');
const payload = JSON.parse(process.env.PART3C_PAYLOAD);
const { createMockedCloudHttpsKeyFetcher, OFFICIAL_GOOGLE_X509_URL, OFFICIAL_GOOGLE_JWKS_URL } = require('./jwt-verifier.cjs');
const { AUTH_BRIDGE_MODES, AUTH_VERIFICATION_MODES, createOfflineWssAdapter } = require('./wss-adapter.cjs');

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function makeIdToken() {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims = {
    iss: payload.claimOverrides?.iss ?? ('https://securetoken.google.com/' + payload.config.firebase.projectId),
    aud: payload.claimOverrides?.aud ?? payload.config.firebase.projectId,
    sub: payload.claimOverrides?.sub ?? 'phase7-ingress',
    user_id: payload.claimOverrides?.user_id ?? 'phase7-ingress',
    service: payload.claimOverrides?.service ?? 'telemetry-ingress',
    environment: payload.claimOverrides?.environment ?? 'phase7-staging',
    iat: nowSec - 20,
    auth_time: nowSec - 20,
    exp: nowSec + 1800,
  };
  if (payload.tokenKind === 'unsigned_none') {
    return b64urlJson({ alg: 'none', typ: 'JWT', kid: 'kid-p3c-1' }) + '.' + b64urlJson(claims) + '.';
  }
  const keyPem = payload.tokenKind === 'wrong_key' ? payload.signer2KeyPem : payload.signer1KeyPem;
  const h = b64urlJson({ alg: 'RS256', typ: 'JWT', kid: 'kid-p3c-1' });
  const p = b64urlJson(claims);
  const sig = crypto.sign('rsa-sha256', Buffer.from(h + '.' + p, 'ascii'), keyPem).toString('base64url');
  return h + '.' + p + '.' + sig;
}

(async () => {
  const logs = [];
  const authRequests = [];
  const teardownSteps = [];
  const idToken = makeIdToken();
  const refreshToken = 'test-only-part3c-refresh-tok-0001';

  const authMockTransport = async (url, reqOpts) => {
    authRequests.push({ url, method: reqOpts.method });
    if (url.includes('accounts:signInWithCustomToken')) {
      return new Response(JSON.stringify({
        idToken,
        refreshToken,
        expiresIn: '1800',
        isNewUser: false,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('accounts:lookup')) {
      return new Response(JSON.stringify({
        users: [{ localId: 'phase7-ingress', email: 'phase7-ingress@staging.invalid' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/v1/token')) {
      return new Response(JSON.stringify({
        id_token: idToken,
        access_token: idToken,
        refresh_token: refreshToken,
        expires_in: '1800',
        user_id: 'phase7-ingress',
        project_id: payload.config.firebase.projectId,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const wsFactoryCalls = [];
  const wsMockFactory = payload.omitWsMockFactory ? undefined : (validatedUrl, protocols, hardenedSettings, { RealClient }) => {
    const parsed = new URL(validatedUrl);
    wsFactoryCalls.push({
      validatedUrl,
      servername: hardenedSettings?.tls?.servername,
      rejectUnauthorized: hardenedSettings?.tls?.rejectUnauthorized,
      minVersion: hardenedSettings?.tls?.minVersion,
      hasAuthHeader: Boolean(hardenedSettings?.headers?.Authorization),
    });
    const localUrl = 'wss://127.0.0.1:' + payload.wssPort + parsed.pathname + parsed.search;
    return new RealClient(localUrl, protocols, hardenedSettings);
  };

  let adapter;
  const out = {
    idToken,
    refreshToken,
    logs,
    authRequests,
    teardownSteps,
    wsFactoryCalls,
    probeResult: null,
    probeError: null,
    writeErrors: {},
    diagnostics: null,
    guardStats: null,
    trustBoundary: null,
    activeSocketCountAfter: null,
    activeCloneCountAfter: null,
  };

  try {
    const keySourceUrl = payload.keyFormat === 'jwks' ? OFFICIAL_GOOGLE_JWKS_URL : OFFICIAL_GOOGLE_X509_URL;
    adapter = createOfflineWssAdapter(payload.config, {
      getCustomToken: async () => 'test-only-part3c-custom-tok-0001',
      authMockTransport,
      wsMockFactory,
      tlsCa: payload.dbTlsCertPem,
      logger: entry => logs.push(entry),
      operationTimeoutMs: payload.operationTimeoutMs || 1500,
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
      authVerificationMode: AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256,
      rs256: {
        keySourceUrl,
        ca: payload.keyTlsCertPem,
        servername: 'www.googleapis.com',
        fetchKeys: createMockedCloudHttpsKeyFetcher({
          ca: payload.keyTlsCertPem,
          loopbackPort: payload.keyPort,
        }),
      },
      onStage: async (stage) => {
        if (payload.revokeAtStage && stage === payload.revokeAtStage) {
          adapter.authSession.revoke();
        }
      },
      onTeardownStep: step => teardownSteps.push(step),
    });

    out.trustBoundary = adapter.trustBoundary;

    if (payload.checkWritesDisabled) {
      try {
        await adapter.ensureReading('1', { streetlight_id: 1, reading_id: 'r_1_aa' });
      } catch (err) {
        out.writeErrors.ensureReading = err.code || err.kind || err.message;
      }
      try {
        await adapter.ensureHeartbeat('1', '2026-11-20T12:00:00.000Z');
      } catch (err) {
        out.writeErrors.ensureHeartbeat = err.code || err.kind || err.message;
      }
    }

    if (payload.revokeDuringVerifyMs) {
      setTimeout(() => adapter.authSession.revoke(), payload.revokeDuringVerifyMs);
    }

    if (payload.runProbe !== false) {
      try {
        out.probeResult = await adapter.probeReadOnlyHandshake(payload.probeOptions);
      } catch (err) {
        out.probeError = { name: err.name, code: err.code || null, kind: err.kind || null, message: err.message };
      }
    }

    if (payload.waitAfterProbeMs) {
      await new Promise(r => setTimeout(r, payload.waitAfterProbeMs));
    }

    out.diagnostics = adapter.diagnostics();
    out.guardStats = adapter.guard.stats();
    out.activeSocketCountAfter = adapter.guard.activeSocketCount();
    out.activeCloneCountAfter = adapter.authSession.activeCloneCount();
  } catch (err) {
    out.probeError = { name: err.name, code: err.code || null, kind: err.kind || null, message: err.message };
  } finally {
    if (adapter) {
      await adapter.close();
    }
  }
  process.stdout.write('PART3C_RESULT:' + JSON.stringify(out) + '\\n');
})();
`;

test('1: disarmed startup, cloud Auth validation, disabled write methods, no external sockets without mock, and honest trust boundary (Scenarios 1, 4, 8, 18, 24)', async () => {
  assert.equal(REAL_STAGING_PERMITTED, false);
  assert.equal(READ_ONLY_PROBE_PATH, 'streetlight/1/last_seen');
  resetFixtureTracking();

  // Disarmed startup refuses activation with zero connections
  assert.throws(
    () => createOfflineWssAdapter(makeBaseCloudConfig({ enabled: false }), {
      getCustomToken: async () => 'tok',
      authMockTransport: async () => ({}),
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
      authVerificationMode: AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256,
      rs256: {
        keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
        ca: keyTls.certPem,
        fetchKeys: async () => ({}),
      },
    }),
    { code: 'staging_writer_disarmed' },
  );

  // staging-cloud config cannot fall back to legacy-emulator or offline-synthetic-rs256
  assert.throws(
    () => createOfflineWssAdapter(makeBaseCloudConfig(), {
      getCustomToken: async () => 'tok',
      verifyToken: async () => true,
      authMockTransport: async () => ({}),
      authBridgeMode: AUTH_BRIDGE_MODES.LEGACY_MOCK_USER_TOKEN,
      authVerificationMode: AUTH_VERIFICATION_MODES.LEGACY_EMULATOR,
    }),
    { code: 'staging_cloud_requires_cloud_rs256_mode' },
  );
  assert.throws(
    () => createOfflineWssAdapter(makeBaseCloudConfig(), {
      getCustomToken: async () => 'tok',
      authMockTransport: async () => ({}),
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: `https://127.0.0.1:${keyServerPort}/keys`, ca: keyTls.certPem },
    }),
    { code: 'staging_cloud_requires_cloud_rs256_mode' },
  );

  // staging-cloud-rs256 requires staging-cloud config & update-current-user bridge
  assert.throws(
    () => createOfflineWssAdapter(makeBaseCloudConfig(), {
      getCustomToken: async () => 'tok',
      authMockTransport: async () => ({}),
      authBridgeMode: AUTH_BRIDGE_MODES.LEGACY_MOCK_USER_TOKEN,
      authVerificationMode: AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256,
      rs256: { keySourceUrl: OFFICIAL_GOOGLE_X509_URL, ca: keyTls.certPem, fetchKeys: async () => ({}) },
    }),
    { code: 'rs256_requires_update_current_user_bridge' },
  );
  assert.throws(
    () => createOfflineAuthSession({
      enabled: true,
      mode: STAGING_WRITER_MODES.OFFLINE_LOOPBACK,
      node: { logicalNode: 'node001', sid: '1', streetlightId: 1 },
      firebase: {
        projectId: 'demo-luminagrid-p3c',
        namespace: 'demo-luminagrid-p3c',
        databaseHost: '127.0.0.1',
        databasePort: 9000,
        protocol: 'ws:',
        appCheckRequired: false,
        authApiKey: 'test-only-p3c-key',
        authHosts: ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com'],
      },
      transport: makeBaseCloudConfig().transport,
    }, {
      getCustomToken: async () => 'tok',
      authMockTransport: async () => ({}),
      enableAppBridge: true,
      authVerificationMode: AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256,
      rs256: { keySourceUrl: OFFICIAL_GOOGLE_X509_URL, ca: keyTls.certPem, fetchKeys: async () => ({}) },
    }),
    { code: 'cloud_auth_requires_staging_cloud_config' },
  );

  // Missing explicit fetchKeys, non-official URL, and wrong servername all rejected
  assert.throws(
    () => createOfflineAuthSession(makeBaseCloudConfig(), {
      getCustomToken: async () => 'tok',
      authMockTransport: async () => ({}),
      enableAppBridge: true,
      authVerificationMode: AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256,
      rs256: { keySourceUrl: OFFICIAL_GOOGLE_X509_URL, ca: keyTls.certPem },
    }),
    { code: 'missing_cloud_key_fetcher' },
  );
  assert.throws(
    () => createOfflineAuthSession(makeBaseCloudConfig(), {
      getCustomToken: async () => 'tok',
      authMockTransport: async () => ({}),
      enableAppBridge: true,
      authVerificationMode: AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256,
      rs256: { keySourceUrl: `https://localhost:${keyServerPort}/keys`, ca: keyTls.certPem, fetchKeys: async () => ({}) },
    }),
    { code: 'unapproved_cloud_key_source_url' },
  );
  assert.throws(
    () => createOfflineAuthSession(makeBaseCloudConfig(), {
      getCustomToken: async () => 'tok',
      authMockTransport: async () => ({}),
      enableAppBridge: true,
      authVerificationMode: AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256,
      rs256: {
        keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
        ca: keyTls.certPem,
        servername: 'evil.example',
        fetchKeys: async () => ({}),
      },
    }),
    { code: 'invalid_tls_servername' },
  );

  // Isolated child: ordinary write methods disabled + omitting wsMockFactory blocks external egress
  const { code, result } = await runIsolatedChild(CLOUD_CHILD_HARNESS, {
    config: makeBaseCloudConfig(),
    signer1KeyPem: signer1.privateKeyPem,
    signer2KeyPem: signer2.privateKeyPem,
    keyTlsCertPem: keyTls.certPem,
    dbTlsCertPem: dbTls.certPem,
    keyPort: keyServerPort,
    wssPort: wssServerPort,
    omitWsMockFactory: true,
    checkWritesDisabled: true,
    operationTimeoutMs: 300,
  });
  assert.equal(code, 0);
  assert.equal(result.writeErrors.ensureReading, 'staging_cloud_writes_disabled');
  assert.equal(result.writeErrors.ensureHeartbeat, 'staging_cloud_writes_disabled');
  // Official Google URL configured, yet genuine Google issuance & keys remain strictly false
  assert.equal(result.trustBoundary.genuineGoogleKeys, false);
  assert.equal(result.trustBoundary.genuineCloudIssuance, false);
  assert.equal(result.trustBoundary.cryptographicVerification, false);
  assert.equal(result.trustBoundary.revocationChecked, false);
  assert.equal(result.trustBoundary.realStagingPermitted, false);
  assert.equal(result.trustBoundary.externalNetworkPermitted, false);
  assert.equal(result.trustBoundary.syntheticRs256SignatureVerified, true);
  assert.equal(result.trustBoundary.keySource, 'offline-mocked-google-key-url-only');
  // Probe blocked by transport guard with external_network_forbidden (0 real sockets opened)
  assert.ok(result.probeError !== null);
  assert.ok(result.guardStats.wsBlocked >= 1);
  assert.ok(result.guardStats.blockedReasons.some(r => r.kind === 'ws' && r.code === 'external_network_forbidden'));
  assert.equal(wssFixtureState.connections.length, 0);
});

test('2: legacy-emulator and offline-synthetic-rs256 modes remain backward-compatible and reject cloud probe (Scenarios 2 & 3)', async () => {
  const compatScript = `
'use strict';
const { AUTH_BRIDGE_MODES, AUTH_VERIFICATION_MODES, createOfflineWssAdapter } = require('./wss-adapter.cjs');
const payload = JSON.parse(process.env.PART3C_PAYLOAD);
(async () => {
  const cfg = {
    enabled: true,
    mode: 'offline-loopback',
    node: { logicalNode: 'node001', sid: '1', streetlightId: 1 },
    firebase: {
      projectId: 'demo-luminagrid-p3c-compat',
      namespace: 'demo-luminagrid-p3c-compat',
      databaseHost: '127.0.0.1',
      databasePort: 19992,
      protocol: 'ws:',
      appCheckRequired: false,
      authApiKey: 'test-only-p3c-compat-key',
      authHosts: ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com'],
    },
    transport: {
      operationTimeoutMs: 4000,
      allowRedirects: false,
      allowProxies: false,
      minTlsVersion: 'TLSv1.2',
      requireTlsVerification: true,
      allowRestFallback: false,
      allowLongPollFallback: false,
      allowReconnectSessionParams: false,
    },
  };
  const adapter = createOfflineWssAdapter(cfg, payload.mode === 'legacy'
    ? {
        getCustomToken: async () => 'test-only-tok',
        verifyToken: async () => true,
        authMockTransport: async () => new Response('{}', { status: 200 }),
        authBridgeMode: AUTH_BRIDGE_MODES.LEGACY_MOCK_USER_TOKEN,
        authVerificationMode: AUTH_VERIFICATION_MODES.LEGACY_EMULATOR,
      }
    : {
        getCustomToken: async () => 'test-only-tok',
        authMockTransport: async () => new Response('{}', { status: 200 }),
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
        rs256: { keySourceUrl: 'https://127.0.0.1:' + payload.keyPort + '/keys', ca: payload.ca },
      });
  let probeCode = null;
  try {
    await adapter.probeReadOnlyHandshake();
  } catch (err) {
    probeCode = err.code;
  }
  const summary = {
    authVerificationMode: adapter.authVerificationMode,
    trustBoundary: adapter.trustBoundary,
    probeCode,
  };
  await adapter.close();
  process.stdout.write('PART3C_RESULT:' + JSON.stringify(summary) + '\\n');
})();
`;

  const legacyRun = await runIsolatedChild(compatScript, { mode: 'legacy', keyPort: keyServerPort, ca: keyTls.certPem });
  assert.equal(legacyRun.code, 0);
  assert.equal(legacyRun.result.authVerificationMode, 'legacy-emulator');
  assert.equal(legacyRun.result.trustBoundary.syntheticRs256SignatureVerified, false);
  assert.equal(legacyRun.result.probeCode, 'read_only_probe_requires_staging_cloud_mode');

  const synthRun = await runIsolatedChild(compatScript, { mode: 'synthetic', keyPort: keyServerPort, ca: keyTls.certPem });
  assert.equal(synthRun.code, 0);
  assert.equal(synthRun.result.authVerificationMode, 'offline-synthetic-rs256');
  assert.equal(synthRun.result.trustBoundary.syntheticRs256SignatureVerified, true);
  assert.equal(synthRun.result.trustBoundary.keySource, 'offline-synthetic-local-rsa-only');
  assert.equal(synthRun.result.probeCode, 'read_only_probe_requires_staging_cloud_mode');
});

test('3: end-to-end staging-cloud read-only WSS probe verifies RS256 before WSS, bridges via updateCurrentUser, reads /streetlight/1/last_seen (null & present), emits zero writes, leaks zero secrets, and tears down cleanly (Scenarios 9-15, 17, 23)', async () => {
  // A. Authorized absent leaf -> returns present: false, value: null (using OFFICIAL_GOOGLE_X509_URL)
  resetFixtureTracking({ wssMode: 'absent', keyFormat: 'x509' });
  const absentRun = await runIsolatedChild(CLOUD_CHILD_HARNESS, {
    config: makeBaseCloudConfig(),
    signer1KeyPem: signer1.privateKeyPem,
    signer2KeyPem: signer2.privateKeyPem,
    keyTlsCertPem: keyTls.certPem,
    dbTlsCertPem: dbTls.certPem,
    keyPort: keyServerPort,
    wssPort: wssServerPort,
    keyFormat: 'x509',
  });
  assert.equal(absentRun.code, 0);
  assert.equal(absentRun.result.probeError, null);
  assert.deepEqual(absentRun.result.probeResult, {
    ok: true,
    readOnly: true,
    path: '/streetlight/1/last_seen',
    present: false,
    value: null,
    sessionId: 1,
    generation: 0,
    trustBoundary: absentRun.result.trustBoundary,
  });

  // Scenario 9: RS256 signing-key fetch strictly preceded WSS socket creation
  assert.equal(keyServerState.requests.length, 1);
  assert.equal(keyServerState.requests[0].host, 'www.googleapis.com');
  assert.equal(keyServerState.requests[0].url, '/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  assert.equal(wssFixtureState.connections.length, 1);
  assert.ok(keyServerState.requests[0].order < wssFixtureState.connections[0].order);

  // Scenarios 10 & 11: Public updateCurrentUser bridge + real FirebaseAuthTokenProvider (no extra Auth calls)
  assert.equal(absentRun.result.diagnostics.bridge.clonesCreated, 1);
  assert.equal(absentRun.result.diagnostics.bridge.clonesClosed, 1);
  assert.equal(absentRun.result.diagnostics.rs256.verificationsSucceeded, 1);
  assert.equal(absentRun.result.diagnostics.rs256.cloneTokenChecks, 1);
  assert.equal(absentRun.result.authRequests.length, 2); // signInWithCustomToken + accounts:lookup only

  // Scenario 12: Exact verified RS256 token appears in BOTH WSS Authorization header and RTDB auth frame
  assert.equal(wssFixtureState.upgradeHeaders[0].authorization, `Bearer ${absentRun.result.idToken}`);
  const authFrame = wssFixtureState.frames.find(f => f.a === 'auth');
  assert.ok(authFrame, 'expected RTDB auth wire frame');
  assert.equal(authFrame.b.cred, absentRun.result.idToken);

  // Scenario 13: Zero tokens/secrets in ANY URL or log
  for (const u of [...wssFixtureState.upgradeUrls, ...absentRun.result.authRequests.map(r => r.url)]) {
    assert.equal(u.includes(absentRun.result.idToken), false);
    assert.equal(u.includes(absentRun.result.refreshToken), false);
  }
  const serializedLogs = JSON.stringify(absentRun.result.logs);
  assert.equal(serializedLogs.includes(absentRun.result.idToken), false);
  assert.equal(serializedLogs.includes(absentRun.result.refreshToken), false);
  assert.equal(serializedLogs.includes(CLOUD_API_KEY), false);
  for (const entry of absentRun.result.logs) {
    assert.deepEqual(Object.keys(entry), ['event']);
  }

  // Scenarios 14 & 17: Probe reads ONLY /streetlight/1/last_seen and sends ZERO RTDB mutation frames
  assert.deepEqual(wssFixtureState.getPaths, ['/streetlight/1/last_seen']);
  assert.equal(wssFixtureState.mutationFrames.length, 0);

  // Scenario 23: Real TLS SNI + strict teardown order + zero lingering clones/sockets
  assert.equal(absentRun.result.wsFactoryCalls.length, 1);
  assert.equal(absentRun.result.wsFactoryCalls[0].servername, STAGING_DB_HOST);
  assert.equal(absentRun.result.wsFactoryCalls[0].rejectUnauthorized, true);
  assert.deepEqual(absentRun.result.teardownSteps, ['goOffline', 'abortActiveSockets', 'signOut', 'deleteApp']);
  assert.equal(absentRun.result.activeCloneCountAfter, 0);
  assert.equal(absentRun.result.activeSocketCountAfter, 0);
  assert.equal(absentRun.result.diagnostics.sessionsOpened, 1);
  assert.equal(absentRun.result.diagnostics.sessionsClosed, 1);
  assert.equal(absentRun.result.diagnostics.readOnlyProbesSucceeded, 1);

  // B. Authorized present leaf over OFFICIAL_GOOGLE_JWKS_URL
  resetFixtureTracking({ wssMode: 'present', keyFormat: 'jwks', presentValue: '2026-11-20T15:30:00.000Z' });
  const presentRun = await runIsolatedChild(CLOUD_CHILD_HARNESS, {
    config: makeBaseCloudConfig(),
    signer1KeyPem: signer1.privateKeyPem,
    signer2KeyPem: signer2.privateKeyPem,
    keyTlsCertPem: keyTls.certPem,
    dbTlsCertPem: dbTls.certPem,
    keyPort: keyServerPort,
    wssPort: wssServerPort,
    keyFormat: 'jwks',
  });
  assert.equal(presentRun.code, 0);
  assert.equal(presentRun.result.probeError, null);
  assert.equal(presentRun.result.probeResult.present, true);
  assert.equal(presentRun.result.probeResult.value, '2026-11-20T15:30:00.000Z');
  assert.equal(wssFixtureState.mutationFrames.length, 0);
});

test('4: unsigned tokens, invalid RS256 signatures, and wrong audience/issuer/UID/environment are rejected BEFORE opening any database socket (Scenarios 5, 6, 7)', async () => {
  const cases = [
    { name: 'unsigned_none', tokenKind: 'unsigned_none' },
    { name: 'wrong_key', tokenKind: 'wrong_key' },
    { name: 'wrong_aud', claimOverrides: { aud: 'other-stg-proj' } },
    { name: 'wrong_iss', claimOverrides: { iss: 'https://securetoken.google.com/other-stg-proj' } },
    { name: 'wrong_sub', claimOverrides: { sub: 'node1-device', user_id: 'node1-device' } },
    { name: 'wrong_env', claimOverrides: { environment: 'production' } },
  ];

  for (const tc of cases) {
    resetFixtureTracking({ wssMode: 'absent' });
    const { code, result } = await runIsolatedChild(CLOUD_CHILD_HARNESS, {
      config: makeBaseCloudConfig(),
      signer1KeyPem: signer1.privateKeyPem,
      signer2KeyPem: signer2.privateKeyPem,
      keyTlsCertPem: keyTls.certPem,
      dbTlsCertPem: dbTls.certPem,
      keyPort: keyServerPort,
      wssPort: wssServerPort,
      tokenKind: tc.tokenKind,
      claimOverrides: tc.claimOverrides,
    });
    assert.equal(code, 0, tc.name);
    assert.equal(result.probeResult, null, tc.name);
    assert.equal(result.probeError?.kind, 'credentials', tc.name);
    assert.equal(wssFixtureState.connections.length, 0, `${tc.name} must not open any DB socket`);
    assert.equal(result.wsFactoryCalls.length, 0, `${tc.name} must not invoke wsMockFactory`);
    assert.equal(result.diagnostics.readOnlyProbesFailed, 1, tc.name);
  }
});

test('5: unauthorized leaf read fails closed and unapproved shard redirects are blocked by transport guard (Scenarios 16 & 19)', async () => {
  // Scenario 16: permission_denied on /streetlight/1/last_seen
  resetFixtureTracking({ wssMode: 'permission_denied' });
  const deniedRun = await runIsolatedChild(CLOUD_CHILD_HARNESS, {
    config: makeBaseCloudConfig(),
    signer1KeyPem: signer1.privateKeyPem,
    signer2KeyPem: signer2.privateKeyPem,
    keyTlsCertPem: keyTls.certPem,
    dbTlsCertPem: dbTls.certPem,
    keyPort: keyServerPort,
    wssPort: wssServerPort,
  });
  assert.equal(deniedRun.code, 0);
  assert.equal(deniedRun.result.probeResult, null);
  assert.equal(deniedRun.result.probeError?.kind, 'permission');
  assert.equal(wssFixtureState.mutationFrames.length, 0);
  assert.equal(deniedRun.result.activeCloneCountAfter, 0);
  assert.equal(deniedRun.result.activeSocketCountAfter, 0);

  // Scenario 19: unapproved shard redirect blocked by transport-guard.cjs (allowedShardHosts: [])
  resetFixtureTracking({ wssMode: 'shard_redirect' });
  const shardRun = await runIsolatedChild(CLOUD_CHILD_HARNESS, {
    config: makeBaseCloudConfig(),
    signer1KeyPem: signer1.privateKeyPem,
    signer2KeyPem: signer2.privateKeyPem,
    keyTlsCertPem: keyTls.certPem,
    dbTlsCertPem: dbTls.certPem,
    keyPort: keyServerPort,
    wssPort: wssServerPort,
    operationTimeoutMs: 400,
  });
  assert.equal(shardRun.code, 0);
  assert.equal(shardRun.result.probeResult, null);
  assert.equal(shardRun.result.probeError?.kind, 'ambiguous');
  assert.ok(shardRun.result.guardStats.wsBlocked >= 1);
  assert.ok(
    shardRun.result.guardStats.blockedReasons.some(r => r.kind === 'ws' && r.code === 'unapproved_ws_destination'),
    'unapproved shard redirect must be blocked with unapproved_ws_destination',
  );
  // Only the approved databaseHost reached wsMockFactory; the unapproved shard NEVER did
  assert.ok(shardRun.result.wsFactoryCalls.length >= 1);
  assert.ok(
    shardRun.result.wsFactoryCalls.every(
      c => c.servername === STAGING_DB_HOST && !c.validatedUrl.includes(UNAPPROVED_SHARD_HOST),
    ),
  );
  assert.equal(shardRun.result.activeCloneCountAfter, 0);
  assert.equal(shardRun.result.activeSocketCountAfter, 0);
});

test('6: revocation during verification blocks sockets, revocation during pending read terminates session, and timeout prevents late success (Scenarios 20, 21, 22, 25)', async () => {
  // Scenario 20: revocation while RS256 key fetch is in flight prevents socket creation
  resetFixtureTracking({ wssMode: 'absent', keyDelayMs: 120 });
  const revokeVerifyRun = await runIsolatedChild(CLOUD_CHILD_HARNESS, {
    config: makeBaseCloudConfig(),
    signer1KeyPem: signer1.privateKeyPem,
    signer2KeyPem: signer2.privateKeyPem,
    keyTlsCertPem: keyTls.certPem,
    dbTlsCertPem: dbTls.certPem,
    keyPort: keyServerPort,
    wssPort: wssServerPort,
    revokeDuringVerifyMs: 40,
  });
  assert.equal(revokeVerifyRun.code, 0);
  assert.equal(revokeVerifyRun.result.probeResult, null);
  assert.equal(revokeVerifyRun.result.probeError?.kind, 'credentials');
  assert.equal(wssFixtureState.connections.length, 0);
  assert.equal(revokeVerifyRun.result.activeCloneCountAfter, 0);

  // Scenario 21: revocation during pending read terminates active session immediately
  resetFixtureTracking({ wssMode: 'stall_get' });
  const revokeReadRun = await runIsolatedChild(CLOUD_CHILD_HARNESS, {
    config: makeBaseCloudConfig(),
    signer1KeyPem: signer1.privateKeyPem,
    signer2KeyPem: signer2.privateKeyPem,
    keyTlsCertPem: keyTls.certPem,
    dbTlsCertPem: dbTls.certPem,
    keyPort: keyServerPort,
    wssPort: wssServerPort,
    revokeAtStage: 'before_read_only_probe',
  });
  assert.equal(revokeReadRun.code, 0);
  assert.equal(revokeReadRun.result.probeResult, null);
  assert.equal(revokeReadRun.result.probeError?.kind, 'credentials');
  assert.equal(revokeReadRun.result.activeCloneCountAfter, 0);
  assert.equal(revokeReadRun.result.activeSocketCountAfter, 0);

  // Scenario 22: bounded operation timeout prevents late success reporting
  resetFixtureTracking({ wssMode: 'stall_get', lateReplyMs: 300 });
  const timeoutRun = await runIsolatedChild(CLOUD_CHILD_HARNESS, {
    config: makeBaseCloudConfig(),
    signer1KeyPem: signer1.privateKeyPem,
    signer2KeyPem: signer2.privateKeyPem,
    keyTlsCertPem: keyTls.certPem,
    dbTlsCertPem: dbTls.certPem,
    keyPort: keyServerPort,
    wssPort: wssServerPort,
    operationTimeoutMs: 120,
    waitAfterProbeMs: 250,
  });
  assert.equal(timeoutRun.code, 0);
  assert.equal(timeoutRun.result.probeResult, null);
  assert.equal(timeoutRun.result.probeError?.kind, 'ambiguous');
  assert.ok(timeoutRun.result.diagnostics.timeoutsTriggered >= 1);
  assert.equal(timeoutRun.result.diagnostics.readOnlyProbesSucceeded, 0);
  assert.equal(timeoutRun.result.activeCloneCountAfter, 0);
  assert.equal(timeoutRun.result.activeSocketCountAfter, 0);

  // Also test rejecting unexpected options on probeReadOnlyHandshake
  resetFixtureTracking({ wssMode: 'absent' });
  const badOptRun = await runIsolatedChild(CLOUD_CHILD_HARNESS, {
    config: makeBaseCloudConfig(),
    signer1KeyPem: signer1.privateKeyPem,
    signer2KeyPem: signer2.privateKeyPem,
    keyTlsCertPem: keyTls.certPem,
    dbTlsCertPem: dbTls.certPem,
    keyPort: keyServerPort,
    wssPort: wssServerPort,
    probeOptions: { path: 'sensor_reading/3' },
  });
  assert.equal(badOptRun.code, 0);
  assert.equal(badOptRun.result.probeError?.code, 'unexpected_probe_option');
  assert.equal(wssFixtureState.connections.length, 0);
});
