'use strict';

// Phase 21C: Isolated Production Read-Only Firebase Adapter Verification Suite (OFFLINE ONLY).
//
// Verifies config.cjs, transport-guard.cjs, jwt-verifier.cjs, auth-session.cjs, and
// readonly-probe.cjs offline using pinned Node 24.22.3, SQLite 3.54.1, firebase@13.4.0,
// @firebase/auth@1.13.11, @firebase/database@1.1.6, and faye-websocket@0.11.4 against
// controlled local loopback TLS fixtures.
//
// ZERO real Google or Firebase network requests occur.
// LIVE_NETWORK_APPROVED, REAL_PRODUCTION_PERMITTED, genuineGoogleKeys, genuineCloudIssuance,
// revocationChecked, and liveRulesAuthorized remain strictly false.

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

const {
  ProductionReadOnlyConfigError,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_NAMESPACE,
  PRODUCTION_DATABASE_HOST,
  PRODUCTION_REGION,
  PRODUCTION_ALLOWED_READ_PATH,
  READONLY_MODE,
  LIVE_NETWORK_APPROVED,
  REAL_PRODUCTION_PERMITTED,
  DEFAULT_DISARMED_CONFIG,
  validateProductionReadOnlyConfig,
  assertArmedReadOnlyConfig,
} = require('./config.cjs');
const {
  ALLOWED_OUTBOUND_RTDB_ACTIONS,
  ProductionReadOnlyGuardError,
  validateOutboundRtdbFrame,
  validateWebSocketRequest,
  validateHttpRequest,
  installProductionReadOnlyGuard,
} = require('./transport-guard.cjs');
const {
  ProductionReadOnlyJwtError,
  OFFICIAL_GOOGLE_X509_URL,
  OFFICIAL_GOOGLE_JWKS_URL,
  OFFICIAL_GOOGLE_SIGNING_KEY_HOST,
  EXPECTED_READONLY_UID,
  EXPECTED_READONLY_SERVICE,
  EXPECTED_READONLY_ENVIRONMENT,
  createMockedGoogleHttpsKeyFetcher,
  createProductionReadOnlyJwtVerifier,
} = require('./jwt-verifier.cjs');
const {
  ProductionReadOnlyAuthError,
  createProductionReadOnlyAuthSession,
} = require('./auth-session.cjs');
const {
  ProductionReadOnlyProbeError,
  createProductionReadOnlyProbe,
} = require('./readonly-probe.cjs');

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

const SYNTHETIC_API_KEY = 'test-only-prod-readonly-key-21c-01';
const UNAPPROVED_SHARD_HOST = 's-asse1-nss-999.asia-southeast1.firebasedatabase.app';
const APPROVED_SHARD_HOST = 's-asse1-nss-201.asia-southeast1.firebasedatabase.app';
const WINDOWS_OPENSSL = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const TEMP_ROOT = fs.realpathSync(os.tmpdir());
const TEMP_PREFIX = 'LuminaGrid-Phase21C-';
const MUTATION_ACTIONS = new Set(['p', 'm', 'o', 'om', 'oc']);

const allocatedSecretBuffers = [];
let keyTls;
let wrongSanTls;
let untrustedTls;
let dbTls;
let signer1;
let signer2;
let weakSigner1024;

let keyServer;
let keyServerPort;
let keyServerState = {
  mode: 'ok', // 'ok' | 'redirect' | 'weak_jwk'
  delayMs: 0,
  format: 'x509',
  requests: [],
};

let wrongSanServer;
let wrongSanServerPort;
let untrustedServer;
let untrustedServerPort;

let wssServer;
let wssServerPort;
let wssFixtureState = {
  mode: 'absent', // 'absent' | 'present' | 'malformed' | 'permission_denied' | 'shard_redirect' | 'stall_get'
  presentValue: '2026-11-20T12:34:56.000Z',
  lateReplyMs: 0,
  connections: [],
  frames: [],
  mutationFrames: [],
  getPaths: [],
  upgradeUrls: [],
  authTokensSeen: [],
  activeSockets: new Set(),
};

let globalOrderSeq = 0;

function generateRsaCertPair(cn, san, bits = 2048) {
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
        'req', '-x509', '-newkey', `rsa:${bits}`, '-sha256', '-days', '1', '-nodes',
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

function makeBaseConfig(overrides = {}) {
  return {
    enabled: overrides.enabled !== undefined ? overrides.enabled : true,
    mode: overrides.mode !== undefined ? overrides.mode : READONLY_MODE,
    liveNetworkApproved: overrides.liveNetworkApproved !== undefined ? overrides.liveNetworkApproved : false,
    node: {
      logicalNode: 'node001',
      sid: '1',
      streetlightId: 1,
      ...(overrides.node || {}),
    },
    firebase: {
      projectId: PRODUCTION_PROJECT_ID,
      namespace: PRODUCTION_NAMESPACE,
      databaseHost: PRODUCTION_DATABASE_HOST,
      region: PRODUCTION_REGION,
      databasePort: 443,
      protocol: 'wss:',
      allowedShardHosts: [],
      appCheckRequired: false,
      authApiKey: SYNTHETIC_API_KEY,
      authHosts: ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com'],
      ...(overrides.firebase || {}),
    },
    readOnly: {
      allowedReadPath: PRODUCTION_ALLOWED_READ_PATH,
      allowWrites: false,
      ...(overrides.readOnly || {}),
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
  };
}

function signJwt({
  header = { alg: 'RS256', typ: 'JWT', kid: 'kid-21c-1' },
  payload,
  privateKeyPem = signer1.privateKeyPem,
  unsigned = false,
}) {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  if (unsigned) return `${h}.${p}.`;
  const sig = crypto.sign('rsa-sha256', Buffer.from(`${h}.${p}`, 'ascii'), privateKeyPem).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function makeValidClaims(nowSec = Math.floor(Date.now() / 1000), overrides = {}) {
  return {
    aud: PRODUCTION_PROJECT_ID,
    iss: `https://securetoken.google.com/${PRODUCTION_PROJECT_ID}`,
    sub: EXPECTED_READONLY_UID,
    user_id: EXPECTED_READONLY_UID,
    service: EXPECTED_READONLY_SERVICE,
    environment: EXPECTED_READONLY_ENVIRONMENT,
    iat: nowSec - 10,
    auth_time: nowSec - 10,
    exp: nowSec + 1800,
    ...overrides,
  };
}

function resetFixtureTracking(overrides = {}) {
  keyServerState.mode = overrides.keyMode || 'ok';
  keyServerState.delayMs = overrides.keyDelayMs || 0;
  keyServerState.format = overrides.keyFormat || 'x509';
  keyServerState.requests = [];

  wssFixtureState.mode = overrides.wssMode || 'absent';
  wssFixtureState.presentValue = overrides.presentValue || '2026-11-20T12:34:56.000Z';
  wssFixtureState.lateReplyMs = overrides.lateReplyMs || 0;
  wssFixtureState.connections = [];
  wssFixtureState.frames = [];
  wssFixtureState.mutationFrames = [];
  wssFixtureState.getPaths = [];
  wssFixtureState.upgradeUrls = [];
  wssFixtureState.authTokensSeen = [];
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
          PHASE21C_PAYLOAD: JSON.stringify(envPayload),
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
      const marker = 'PHASE21C_RESULT:';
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
  wrongSanTls = generateRsaCertPair('evil.example.test', 'DNS:evil.example.test');
  untrustedTls = generateRsaCertPair('www.googleapis.com', 'DNS:www.googleapis.com');
  dbTls = generateRsaCertPair('firebasedatabase.app', `DNS:${PRODUCTION_DATABASE_HOST}`);
  signer1 = generateRsaCertPair('phase21c-signer-1', 'DNS:www.googleapis.com');
  signer2 = generateRsaCertPair('phase21c-signer-2', 'DNS:www.googleapis.com');
  weakSigner1024 = generateRsaCertPair('phase21c-weak-1024', 'DNS:www.googleapis.com', 1024);

  keyServer = https.createServer(
    { key: keyTls.privateKeyPem, cert: keyTls.certPem, minVersion: 'TLSv1.2' },
    (req, res) => {
      const order = ++globalOrderSeq;
      keyServerState.requests.push({ order, url: req.url, host: req.headers.host });
      const respond = () => {
        if (keyServerState.mode === 'redirect') {
          res.writeHead(302, { Location: 'https://www.googleapis.com/other' });
          res.end();
          return;
        }
        let body;
        if (keyServerState.mode === 'weak_jwk') {
          body = JSON.stringify({ keys: [{ ...weakSigner1024.jwk, kid: 'kid-weak', use: 'sig', alg: 'RS256' }] });
        } else if (keyServerState.format === 'jwks' || req.url.includes('/jwk/')) {
          body = JSON.stringify({ keys: [{ ...signer1.jwk, kid: 'kid-21c-1', use: 'sig', alg: 'RS256' }] });
        } else {
          body = JSON.stringify({ 'kid-21c-1': signer1.certPem });
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=120',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
      };
      if (keyServerState.delayMs > 0) setTimeout(respond, keyServerState.delayMs);
      else respond();
    },
  );
  keyServer.listen(0, '127.0.0.1');
  await once(keyServer, 'listening');
  keyServerPort = keyServer.address().port;

  wrongSanServer = https.createServer(
    { key: wrongSanTls.privateKeyPem, cert: wrongSanTls.certPem, minVersion: 'TLSv1.2' },
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ 'kid-21c-1': signer1.certPem }));
    },
  );
  wrongSanServer.listen(0, '127.0.0.1');
  await once(wrongSanServer, 'listening');
  wrongSanServerPort = wrongSanServer.address().port;

  untrustedServer = https.createServer(
    { key: untrustedTls.privateKeyPem, cert: untrustedTls.certPem, minVersion: 'TLSv1.2' },
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ 'kid-21c-1': signer1.certPem }));
    },
  );
  untrustedServer.listen(0, '127.0.0.1');
  await once(untrustedServer, 'listening');
  untrustedServerPort = untrustedServer.address().port;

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

    const ws = new faye.WebSocket(request, socket, body);
    wssFixtureState.activeSockets.add(ws);
    ws.on('close', () => wssFixtureState.activeSockets.delete(ws));

    if (wssFixtureState.mode === 'shard_redirect') {
      ws.send(JSON.stringify({
        t: 'c',
        d: { t: 'r', d: UNAPPROVED_SHARD_HOST },
      }));
      return;
    }

    // Standard RTDB v5 server handshake frame.
    ws.send(JSON.stringify({
      t: 'c',
      d: {
        t: 'h',
        d: {
          ts: Date.now(),
          v: '5',
          h: PRODUCTION_DATABASE_HOST,
          s: 'phase21c-sess',
        },
      },
    }));

    ws.on('message', event => {
      const raw = String(event.data || '');
      if (raw === '0') return;
      let frame;
      try { frame = JSON.parse(raw); } catch { return; }
      const action = frame?.d?.a;
      const reqId = frame?.d?.r;
      const bodyObj = frame?.d?.b || {};
      wssFixtureState.frames.push({ order: ++globalOrderSeq, action, body: bodyObj });
      if (MUTATION_ACTIONS.has(action)) {
        wssFixtureState.mutationFrames.push(frame);
      }

      if (action === 's') {
        ws.send(JSON.stringify({ t: 'd', d: { r: reqId, b: { s: 'ok', d: '' } } }));
      } else if (action === 'auth') {
        wssFixtureState.authTokensSeen.push(bodyObj.cred);
        ws.send(JSON.stringify({
          t: 'd',
          d: { r: reqId, b: { s: 'ok', d: { auth: { uid: EXPECTED_READONLY_UID } } } },
        }));
      } else if (action === 'unauth') {
        ws.send(JSON.stringify({ t: 'd', d: { r: reqId, b: { s: 'ok', d: '' } } }));
      } else if (action === 'g') {
        wssFixtureState.getPaths.push(bodyObj.p);
        if (wssFixtureState.mode === 'stall_get') {
          if (wssFixtureState.lateReplyMs > 0) {
            const lateTimer = setTimeout(() => {
              try {
                ws.send(JSON.stringify({
                  t: 'd',
                  d: { r: reqId, b: { s: 'ok', d: wssFixtureState.presentValue } },
                }));
              } catch {}
            }, wssFixtureState.lateReplyMs);
            lateTimer.unref();
          }
          return;
        }
        if (wssFixtureState.mode === 'permission_denied') {
          ws.send(JSON.stringify({
            t: 'd',
            d: { r: reqId, b: { s: 'permission_denied', d: 'Permission denied' } },
          }));
          return;
        }
        let val = null;
        if (wssFixtureState.mode === 'present') val = wssFixtureState.presentValue;
        else if (wssFixtureState.mode === 'malformed') val = 'not-an-iso-timestamp';
        ws.send(JSON.stringify({ t: 'd', d: { r: reqId, b: { s: 'ok', d: val } } }));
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
  await Promise.allSettled([
    keyServer ? new Promise(resolve => keyServer.close(resolve)) : Promise.resolve(),
    wrongSanServer ? new Promise(resolve => wrongSanServer.close(resolve)) : Promise.resolve(),
    untrustedServer ? new Promise(resolve => untrustedServer.close(resolve)) : Promise.resolve(),
    wssServer ? new Promise(resolve => wssServer.close(resolve)) : Promise.resolve(),
  ]);
  for (const buf of allocatedSecretBuffers) {
    try { buf.fill(0); } catch {}
  }
});

// Helper snippet used inside isolated child processes where transport-guard is installed
// cleanly before firebase/app, firebase/auth, or firebase/database are ever required.
const CHILD_PROBE_DRIVER = `
'use strict';
const crypto = require('node:crypto');
const payload = JSON.parse(process.env.PHASE21C_PAYLOAD);
const { createProductionReadOnlyProbe } = require('./readonly-probe.cjs');
const { createMockedGoogleHttpsKeyFetcher } = require('./jwt-verifier.cjs');

function signToken(header, claims, privateKeyPem, unsigned) {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  if (unsigned) return h + '.' + p + '.';
  const sig = crypto.sign('rsa-sha256', Buffer.from(h + '.' + p, 'ascii'), privateKeyPem).toString('base64url');
  return h + '.' + p + '.' + sig;
}

(async () => {
  let virtualNowMs = payload.initialNowMs || Date.now();
  const clock = () => virtualNowMs;
  const logs = [];
  const teardownSteps = [];
  const authUrls = [];
  const wsTargetCalls = [];
  let tokenIssueCount = 0;
  const issuedSecrets = [];

  function issueIdToken(idx) {
    const nowSec = Math.floor(clock() / 1000);
    const spec = (payload.tokenSpecs && payload.tokenSpecs[idx]) || payload.tokenSpec || {};
    const header = spec.header || { alg: 'RS256', typ: 'JWT', kid: 'kid-21c-1' };
    const claims = Object.assign({
      aud: 'luminagrid-cf8c4',
      iss: 'https://securetoken.google.com/luminagrid-cf8c4',
      sub: 'luminagrid-prod-readonly',
      user_id: 'luminagrid-prod-readonly',
      service: 'telemetry-readonly-probe',
      environment: 'production-readonly',
      iat: nowSec - 10,
      auth_time: nowSec - 10,
      exp: nowSec + (spec.ttlSec || 1800),
    }, spec.claims || {});
    if (spec.deleteClaim) delete claims[spec.deleteClaim];
    const keyPem = spec.privateKeyPem || payload.signerPrivateKeyPem;
    const tok = signToken(header, claims, keyPem, Boolean(spec.unsigned));
    issuedSecrets.push(tok);
    return tok;
  }

  const authMockTransport = async (url, reqOpts) => {
    authUrls.push({ url, method: reqOpts.method, redirect: reqOpts.redirect });
    const parsed = new URL(url);
    const refreshTok = 'synth-refresh-secret-21c-' + (++tokenIssueCount);
    issuedSecrets.push(refreshTok);

    if (parsed.pathname === '/v1/accounts:signInWithCustomToken') {
      const idTok = issueIdToken(0);
      return new Response(JSON.stringify({
        kind: 'identitytoolkit#VerifyCustomTokenResponse',
        idToken: idTok,
        refreshToken: refreshTok,
        expiresIn: '1800',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/accounts:lookup') {
      const uid = payload.lookupUid || 'luminagrid-prod-readonly';
      return new Response(JSON.stringify({
        kind: 'identitytoolkit#GetAccountInfoResponse',
        users: [{ localId: uid }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/token') {
      const idTok = issueIdToken(1);
      return new Response(JSON.stringify({
        access_token: idTok,
        id_token: idTok,
        refresh_token: refreshTok,
        expires_in: '1800',
        token_type: 'Bearer',
        user_id: 'luminagrid-prod-readonly',
        project_id: 'luminagrid-cf8c4',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const wsMockFactory = (url, protocols, settings, { RealClient }) => {
    const parsed = new URL(url);
    wsTargetCalls.push({ host: parsed.hostname, pathname: parsed.pathname, href: parsed.href });
    const localUrl = 'wss://127.0.0.1:' + payload.wssPort + parsed.pathname + parsed.search;
    return new RealClient(localUrl, protocols, settings);
  };

  const fetchKeys = createMockedGoogleHttpsKeyFetcher({
    ca: payload.keyCaPem,
    servername: 'www.googleapis.com',
    loopbackPort: payload.keyPort,
  });

  const wrappedFetchKeys = async (url, opts) => {
    if (payload.revokeDuringKeyFetch) {
      setTimeout(() => probe.authSession.revoke(), 25);
    }
    return fetchKeys(url, opts);
  };

  const customToken = 'synth-custom-token-secret-21c';
  issuedSecrets.push(customToken);

  const probe = createProductionReadOnlyProbe(payload.config, {
    getCustomToken: async () => customToken,
    authMockTransport,
    wsMockFactory,
    tlsCa: payload.dbCaPem,
    clock,
    logger: entry => logs.push(entry),
    operationTimeoutMs: payload.operationTimeoutMs,
    onStage: async stage => {
      if (payload.revokeAtStage && stage === payload.revokeAtStage) {
        probe.authSession.revoke();
      }
      if (payload.revokeAfterBeforeGetMs && stage === 'before_readonly_get') {
        setTimeout(() => probe.authSession.revoke(), payload.revokeAfterBeforeGetMs);
      }
    },
    onTeardownStep: step => teardownSteps.push(step),
    rs256: {
      keySourceUrl: payload.keySourceUrl,
      ca: payload.keyCaPem,
      servername: 'www.googleapis.com',
      fetchKeys: wrappedFetchKeys,
    },
  });

  const out = {
    outcomes: [],
    errors: [],
    logs,
    teardownSteps,
    authUrls,
    wsTargetCalls,
    issuedSecrets,
  };

  try {
    const calls = payload.probeCalls || [{}];
    for (let i = 0; i < calls.length; i++) {
      if (i > 0 && payload.advanceClockMs) {
        virtualNowMs += payload.advanceClockMs;
      }
      try {
        const res = await probe.probeLastSeen(calls[i]);
        out.outcomes.push(res);
      } catch (err) {
        out.errors.push({ name: err.name, code: err.code || null, kind: err.kind || null, message: err.message });
      }
    }
    if (payload.postWaitMs) {
      await new Promise(r => setTimeout(r, payload.postWaitMs));
    }
    out.guardStats = probe.guard.stats();
    out.activeSocketCountBeforeClose = probe.guard.activeSocketCount();
    out.activeCloneCountBeforeClose = probe.authSession.activeCloneCount();
    out.diagnostics = probe.diagnostics();
    out.trustBoundary = probe.trustBoundary;
  } finally {
    await probe.close();
    out.activeSocketCountAfterClose = probe.guard.activeSocketCount();
    out.activeCloneCountAfterClose = probe.authSession.activeCloneCount();
    out.isClosed = probe.isClosed();
  }

  process.stdout.write('PHASE21C_RESULT:' + JSON.stringify(out) + '\\n');
})().catch(err => {
  process.stdout.write('PHASE21C_RESULT:' + JSON.stringify({ fatal: { name: err.name, code: err.code || null, message: err.message } }) + '\\n');
  process.exit(1);
});
`;

test('1. Config validation: default-disarmed, liveNetworkApproved forbidden, exact production pinning, and unsafe env rejection', () => {
  assert.equal(LIVE_NETWORK_APPROVED, false);
  assert.equal(REAL_PRODUCTION_PERMITTED, false);
  assert.equal(DEFAULT_DISARMED_CONFIG.enabled, false);
  assert.equal(DEFAULT_DISARMED_CONFIG.liveNetworkApproved, false);
  assert.equal(DEFAULT_DISARMED_CONFIG.realProductionPermitted, false);

  // Default disarmed config validates structurally but refuses to arm.
  const disarmed = makeBaseConfig({ enabled: false });
  const validatedDisarmed = validateProductionReadOnlyConfig(disarmed);
  assert.equal(validatedDisarmed.enabled, false);
  assert.equal(validatedDisarmed.liveNetworkApproved, false);
  assert.equal(validatedDisarmed.realProductionPermitted, false);
  assert.throws(() => assertArmedReadOnlyConfig(disarmed), err =>
    err instanceof ProductionReadOnlyConfigError && err.code === 'production_readonly_disarmed');
  assert.throws(() => createProductionReadOnlyAuthSession(disarmed, {}), err =>
    err instanceof ProductionReadOnlyConfigError && err.code === 'production_readonly_disarmed');
  assert.throws(() => createProductionReadOnlyProbe(disarmed, {}), err =>
    err instanceof ProductionReadOnlyConfigError && err.code === 'production_readonly_disarmed');

  // Armed config with liveNetworkApproved: true or realProductionPermitted: true is permanently rejected.
  assert.throws(() => validateProductionReadOnlyConfig(makeBaseConfig({ liveNetworkApproved: true })), err =>
    err instanceof ProductionReadOnlyConfigError && err.code === 'live_network_not_authorized_in_phase21c');
  assert.throws(() => validateProductionReadOnlyConfig({ ...makeBaseConfig(), realProductionPermitted: true }), err =>
    err instanceof ProductionReadOnlyConfigError && err.code === 'real_production_not_authorized_in_phase21c');

  // Valid armed config pins exact production constants and allows up to 2 exact asia-southeast1 shards.
  const armed = assertArmedReadOnlyConfig(makeBaseConfig({
    firebase: { allowedShardHosts: [APPROVED_SHARD_HOST] },
  }));
  assert.equal(armed.firebase.projectId, 'luminagrid-cf8c4');
  assert.equal(armed.firebase.region, 'asia-southeast1');
  assert.equal(armed.firebase.databaseHost, PRODUCTION_DATABASE_HOST);
  assert.equal(armed.firebase.namespace, PRODUCTION_NAMESPACE);
  assert.equal(armed.readOnly.allowedReadPath, 'streetlight/1/last_seen');
  assert.equal(armed.readOnly.allowWrites, false);
  assert.deepEqual(armed.firebase.allowedShardHosts, [APPROVED_SHARD_HOST]);

  // Reject wrong project, region, host, namespace, protocol, port, path, writes, App Check, wildcards.
  const negativeCases = [
    [makeBaseConfig({ firebase: { projectId: 'luminagrid-stg-p20k-01' } }), 'invalid_project_id'],
    [makeBaseConfig({ firebase: { region: 'us-central1' } }), 'invalid_region'],
    [makeBaseConfig({ firebase: { databaseHost: 'luminagrid-cf8c4-default-rtdb.firebaseio.com' } }), 'unapproved_database_host'],
    [makeBaseConfig({ firebase: { namespace: 'other-rtdb' } }), 'invalid_namespace'],
    [makeBaseConfig({ firebase: { protocol: 'ws:' } }), 'insecure_ws_forbidden'],
    [makeBaseConfig({ firebase: { databasePort: 80 } }), 'invalid_database_port'],
    [makeBaseConfig({ firebase: { appCheckRequired: true } }), 'app_check_unsupported_on_pinned_sdk'],
    [makeBaseConfig({ firebase: { allowedShardHosts: ['*.asia-southeast1.firebasedatabase.app'] } }), 'invalid_hostname'],
    [makeBaseConfig({ firebase: { allowedShardHosts: ['s-usc1-nss-1.firebaseio.com'] } }), 'unapproved_shard_host'],
    [makeBaseConfig({ firebase: { allowedShardHosts: ['s-a.asia-southeast1.firebasedatabase.app', 's-b.asia-southeast1.firebasedatabase.app', 's-c.asia-southeast1.firebasedatabase.app'] } }), 'invalid_shard_allowlist'],
    [makeBaseConfig({ readOnly: { allowedReadPath: 'streetlight/3/last_seen' } }), 'unapproved_read_path'],
    [makeBaseConfig({ readOnly: { allowedReadPath: 'sensor_reading/1' } }), 'unapproved_read_path'],
    [makeBaseConfig({ readOnly: { allowWrites: true } }), 'writes_forbidden_in_readonly_profile'],
    [makeBaseConfig({ node: { logicalNode: 'node002', sid: '2', streetlightId: 2 } }), 'invalid_node_identity'],
    [makeBaseConfig({ transport: { allowRedirects: true } }), 'redirects_forbidden'],
    [makeBaseConfig({ transport: { allowProxies: true } }), 'proxies_forbidden'],
    [makeBaseConfig({ transport: { requireTlsVerification: false } }), 'insecure_tls_forbidden'],
    [makeBaseConfig({ transport: { allowRestFallback: true } }), 'rest_fallback_forbidden'],
    [makeBaseConfig({ transport: { allowLongPollFallback: true } }), 'long_poll_fallback_forbidden'],
    [{ ...makeBaseConfig(), extraKey: true }, 'unexpected_config_key'],
  ];
  for (const [cfg, expectedCode] of negativeCases) {
    assert.throws(() => validateProductionReadOnlyConfig(cfg), err =>
      err instanceof ProductionReadOnlyConfigError && err.code === expectedCode,
    `Expected ${expectedCode}`);
  }

  // Unsafe runtime env vars fail closed.
  for (const envKey of ['HTTPS_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED', 'GOOGLE_APPLICATION_CREDENTIALS']) {
    const prev = process.env[envKey];
    process.env[envKey] = '1';
    try {
      assert.throws(() => validateProductionReadOnlyConfig(makeBaseConfig()), err =>
        err instanceof ProductionReadOnlyConfigError && err.code === 'unsafe_runtime_env');
    } finally {
      if (prev === undefined) delete process.env[envKey];
      else process.env[envKey] = prev;
    }
  }
});

test('2. Transport guard: outbound RTDB v5 frame allowlist, zero external egress, and protocol/URL hardening', async () => {
  const cfg = assertArmedReadOnlyConfig(makeBaseConfig());
  assert.deepEqual([...ALLOWED_OUTBOUND_RTDB_ACTIONS], ['s', 'auth', 'unauth', 'g']);

  // Wire-level frame allowlist: allow ONLY keepalive '0', 's', 'auth', 'unauth', and 'g' on exact path.
  assert.equal(validateOutboundRtdbFrame('0', cfg).kind, 'keepalive');
  assert.equal(validateOutboundRtdbFrame(JSON.stringify({ t: 'd', d: { r: 1, a: 's', b: { c: { 'sdk.node.1': 1 } } } }), cfg).action, 's');
  assert.equal(validateOutboundRtdbFrame(JSON.stringify({ t: 'd', d: { r: 2, a: 'auth', b: { cred: 'jwt-val' } } }), cfg).action, 'auth');
  assert.equal(validateOutboundRtdbFrame(JSON.stringify({ t: 'd', d: { r: 3, a: 'unauth', b: {} } }), cfg).action, 'unauth');
  assert.equal(validateOutboundRtdbFrame(JSON.stringify({ t: 'd', d: { r: 4, a: 'g', b: { p: 'streetlight/1/last_seen', q: {} } } }), cfg).action, 'g');
  assert.equal(validateOutboundRtdbFrame(JSON.stringify({ t: 'd', d: { r: 5, a: 'g', b: { p: '/streetlight/1/last_seen' } } }), cfg).action, 'g');

  // Wire-level frame rejections: every mutation, listen, appcheck, unknown action, and alternative path.
  const disallowedFrames = [
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'p', b: { p: 'streetlight/1/last_seen', d: 'x' } } }), 'rtdb_outbound_frame_forbidden'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'm', b: { p: 'streetlight/1', d: { last_seen: 'x' } } } }), 'rtdb_outbound_frame_forbidden'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'o', b: { p: 'streetlight/1/last_seen', d: null } } }), 'rtdb_outbound_frame_forbidden'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'om', b: { p: 'streetlight/1', d: {} } } }), 'rtdb_outbound_frame_forbidden'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'oc', b: { p: 'streetlight/1/last_seen' } } }), 'rtdb_outbound_frame_forbidden'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'q', b: { p: 'streetlight/1/last_seen', q: {} } } }), 'rtdb_outbound_frame_forbidden'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'n', b: { p: 'streetlight/1/last_seen', q: {} } } }), 'rtdb_outbound_frame_forbidden'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'appcheck', b: { cred: 'ac' } } }), 'rtdb_outbound_frame_forbidden'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'unknown_action', b: {} } }), 'rtdb_outbound_frame_forbidden'],
    ['12', 'rtdb_outbound_frame_forbidden'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'g', b: { p: 'streetlight/3/last_seen', q: {} } } }), 'unapproved_read_path_frame'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'g', b: { p: 'sensor_reading/1', q: {} } } }), 'unapproved_read_path_frame'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'g', b: { p: '/', q: {} } } }), 'unapproved_read_path_frame'],
    [JSON.stringify({ t: 'd', d: { r: 1, a: 'g', b: { p: 'streetlight/1/last_seen', q: { l: 5 } } } }), 'rtdb_outbound_frame_forbidden'],
  ];
  for (const [frame, expectedCode] of disallowedFrames) {
    assert.throws(() => validateOutboundRtdbFrame(frame, cfg), err =>
      err instanceof ProductionReadOnlyGuardError && err.code === expectedCode,
    `Expected ${expectedCode} for frame ${frame}`);
  }

  // URL & transport policy checks.
  const validWsUrl = `wss://${PRODUCTION_DATABASE_HOST}/.ws?v=5&ns=${PRODUCTION_NAMESPACE}`;
  assert.equal(validateWebSocketRequest(validWsUrl, {}, cfg).url.hostname, PRODUCTION_DATABASE_HOST);
  assert.throws(() => validateWebSocketRequest(`ws://${PRODUCTION_DATABASE_HOST}/.ws?v=5&ns=${PRODUCTION_NAMESPACE}`, {}, cfg), err => err.code === 'unapproved_ws_protocol');
  assert.throws(() => validateWebSocketRequest(`wss://${UNAPPROVED_SHARD_HOST}/.ws?v=5&ns=${PRODUCTION_NAMESPACE}`, {}, cfg), err => err.code === 'unapproved_ws_destination');
  assert.throws(() => validateWebSocketRequest(`${validWsUrl}&auth=secret`, {}, cfg), err => err.code === 'forbidden_query_parameter');
  assert.throws(() => validateWebSocketRequest(`${validWsUrl}&ac=appcheck`, {}, cfg), err => err.code === 'app_check_url_leak_forbidden');
  assert.throws(() => validateWebSocketRequest(`${validWsUrl}&s=sess1`, {}, cfg), err => err.code === 'reconnect_session_param_forbidden');
  assert.throws(() => validateWebSocketRequest(validWsUrl, { rejectUnauthorized: false }, cfg), err => err.code === 'insecure_tls_forbidden');
  assert.throws(() => validateWebSocketRequest(validWsUrl, { proxy: 'http://127.0.0.1:8080' }, cfg), err => err.code === 'proxy_forbidden');

  const validAuthUrl = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${SYNTHETIC_API_KEY}`;
  assert.throws(() => validateHttpRequest(validAuthUrl, { method: 'POST' }, cfg), err => err.code === 'external_network_forbidden');
  assert.throws(() => validateHttpRequest(`https://${PRODUCTION_DATABASE_HOST}/streetlight/1/last_seen.json`, { method: 'GET' }, cfg), err => err.code === 'rest_fallback_forbidden');
  assert.throws(() => validateHttpRequest(`https://${PRODUCTION_DATABASE_HOST}/.lp`, { method: 'GET' }, cfg), err => err.code === 'long_poll_fallback_forbidden');
  assert.throws(() => validateHttpRequest(`https://${PRODUCTION_DATABASE_HOST}/.ws?key=${SYNTHETIC_API_KEY}`, { method: 'GET' }, cfg), err => err.code === 'api_key_query_forbidden_on_non_auth_url');

  // Install guard in-process (SDKs are not loaded in parent) to verify live egress block + guarded socket.send frame abort.
  let closedCount = 0;
  let sentFrames = [];
  const fakeSocketFactory = () => ({
    send(data) { sentFrames.push(data); },
    close() { closedCount++; },
    on() {},
  });

  // First test without mocks: BOTH fetch and faye.Client must block live network egress.
  const noMockGuard = installProductionReadOnlyGuard(cfg);
  try {
    assert.throws(() => new faye.Client(validWsUrl), err => err instanceof ProductionReadOnlyGuardError && err.code === 'external_network_forbidden');
    assert.throws(() => globalThis.fetch(validAuthUrl, { method: 'POST' }), err => err instanceof ProductionReadOnlyGuardError && err.code === 'external_network_forbidden');
    assert.throws(() => new globalThis.XMLHttpRequest(), err => err instanceof ProductionReadOnlyGuardError && err.code === 'xhr_rest_fallback_forbidden');
    assert.equal(noMockGuard.stats().wsAllowed, 0);
    assert.equal(noMockGuard.stats().wsBlocked, 1);
    assert.equal(noMockGuard.stats().httpBlocked, 1);
    assert.equal(noMockGuard.stats().xhrBlocked, 1);
  } finally {
    noMockGuard.uninstall();
  }

  // Second test with fakeSocketFactory: verify guarded socket.send blocks mutation frame & aborts socket.
  const frameGuard = installProductionReadOnlyGuard(cfg, { wsMockFactory: fakeSocketFactory });
  try {
    const sock = new faye.Client(validWsUrl);
    sock.send(JSON.stringify({ t: 'd', d: { r: 1, a: 'g', b: { p: 'streetlight/1/last_seen', q: {} } } }));
    assert.equal(sentFrames.length, 1);
    assert.throws(
      () => sock.send(JSON.stringify({ t: 'd', d: { r: 2, a: 'p', b: { p: 'streetlight/1/last_seen', d: 'evil' } } })),
      err => err instanceof ProductionReadOnlyGuardError && err.code === 'rtdb_outbound_frame_forbidden',
    );
    assert.equal(closedCount, 1);
    assert.equal(frameGuard.stats().wsFramesAllowed, 1);
    assert.equal(frameGuard.stats().wsFramesBlocked, 1);
    assert.equal(frameGuard.activeSocketCount(), 0);
  } finally {
    frameGuard.uninstall();
  }
});

test('3. RS256 verifier: Google URL pinning, X.509 & JWKS, TLS SAN/CA/redirect, weak key, and identity/role rejections', async () => {
  resetFixtureTracking();

  // Reject non-Google URLs, HTTP, ports, query/fragment, missing fetcher.
  for (const [badUrl, code] of [
    ['https://127.0.0.1:443/keys', 'unapproved_cloud_key_source_url'],
    ['http://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com', 'key_source_https_required'],
    ['https://www.googleapis.com:8443/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com', 'invalid_key_source_port'],
    [`${OFFICIAL_GOOGLE_X509_URL}?x=1`, 'key_source_query_or_fragment_forbidden'],
    ['https://www.googleapis.com/robot/v1/metadata/x509/other@example.com', 'unapproved_cloud_key_source_url'],
  ]) {
    assert.throws(() => createProductionReadOnlyJwtVerifier({
      enabled: true,
      projectId: PRODUCTION_PROJECT_ID,
      keySourceUrl: badUrl,
      fetchKeys: async () => ({ status: 200, body: '{}' }),
    }), err => err instanceof ProductionReadOnlyJwtError && err.code === code);
  }
  assert.throws(() => createProductionReadOnlyJwtVerifier({
    enabled: true,
    projectId: PRODUCTION_PROJECT_ID,
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
  }), err => err instanceof ProductionReadOnlyJwtError && err.code === 'missing_key_fetcher');

  // Verify valid RS256 token via both X.509 and JWKS official Google URLs over loopback TLS.
  for (const [url, fmt] of [[OFFICIAL_GOOGLE_X509_URL, 'x509'], [OFFICIAL_GOOGLE_JWKS_URL, 'jwks']]) {
    resetFixtureTracking({ keyFormat: fmt });
    const verifier = createProductionReadOnlyJwtVerifier({
      enabled: true,
      projectId: PRODUCTION_PROJECT_ID,
      keySourceUrl: url,
      fetchKeys: createMockedGoogleHttpsKeyFetcher({
        ca: keyTls.certPem,
        servername: OFFICIAL_GOOGLE_SIGNING_KEY_HOST,
        loopbackPort: keyServerPort,
      }),
    });
    try {
      const token = signJwt({ payload: makeValidClaims() });
      const res = await verifier.verify(token);
      assert.equal(res.verified, true);
      assert.equal(res.aud, PRODUCTION_PROJECT_ID);
      assert.equal(res.sub, EXPECTED_READONLY_UID);
      assert.equal(res.service, EXPECTED_READONLY_SERVICE);
      assert.equal(res.environment, EXPECTED_READONLY_ENVIRONMENT);
      assert.equal(res.trustBoundary.genuineGoogleKeys, false);
      assert.equal(res.trustBoundary.liveNetworkApproved, false);
      assert.equal(res.trustBoundary.realProductionPermitted, false);
      assert.equal(res.trustBoundary.liveRulesAuthorized, false);

      // Identity, role, algorithm, signature, and claim rejection matrix.
      const badTokens = [
        [signJwt({ header: { alg: 'none', typ: 'JWT' }, payload: makeValidClaims(), unsigned: true }), 'invalid_base64url'],
        [signJwt({ payload: makeValidClaims(), privateKeyPem: signer2.privateKeyPem }), 'invalid_signature'],
        [signJwt({ header: { alg: 'RS256', typ: 'JWT', kid: 'kid-unknown' }, payload: makeValidClaims() }), 'unknown_kid'],
        [signJwt({ payload: makeValidClaims(undefined, { aud: 'luminagrid-stg-p20k-01' }) }), 'invalid_audience'],
        [signJwt({ payload: makeValidClaims(undefined, { iss: 'https://securetoken.google.com/luminagrid-stg-p20k-01' }) }), 'invalid_issuer'],
        [signJwt({ payload: makeValidClaims(undefined, { role: 'admin' }) }), 'human_or_admin_role_forbidden'],
        [signJwt({ payload: makeValidClaims(undefined, { role: 'super_admin' }) }), 'human_or_admin_role_forbidden'],
        [signJwt({ payload: makeValidClaims(undefined, { role: 'electrician' }) }), 'human_or_admin_role_forbidden'],
        [signJwt({ payload: makeValidClaims(undefined, { role: 'finance' }) }), 'human_or_admin_role_forbidden'],
        [signJwt({ payload: makeValidClaims(undefined, { admin: true }) }), 'human_or_admin_role_forbidden'],
        [signJwt({ payload: makeValidClaims(undefined, { device: true }) }), 'device_token_identity_forbidden'],
        [signJwt({ payload: makeValidClaims(undefined, { sub: 'phase7-ingress', user_id: 'phase7-ingress' }) }), 'invalid_readonly_identity'],
        [signJwt({ payload: makeValidClaims(undefined, { service: 'telemetry-ingress' }) }), 'invalid_readonly_service'],
        [signJwt({ payload: makeValidClaims(undefined, { environment: 'phase7-staging' }) }), 'unauthorized_environment'],
        [signJwt({ payload: makeValidClaims(Math.floor(Date.now() / 1000) - 3600, { exp: Math.floor(Date.now() / 1000) - 60 }) }), 'token_expired'],
      ];
      for (const [tok, expectedCode] of badTokens) {
        await assert.rejects(() => verifier.verify(tok), err =>
          err instanceof ProductionReadOnlyJwtError && err.code === expectedCode,
        `Expected ${expectedCode} in ${fmt} mode`);
      }
    } finally {
      verifier.close();
    }
  }

  // TLS SAN mismatch, untrusted CA, HTTP 302 redirect, and weak 1024-bit RSA key must fail closed.
  const token = signJwt({ payload: makeValidClaims() });

  const wrongSanVerifier = createProductionReadOnlyJwtVerifier({
    enabled: true,
    projectId: PRODUCTION_PROJECT_ID,
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    fetchKeys: createMockedGoogleHttpsKeyFetcher({ ca: wrongSanTls.certPem, loopbackPort: wrongSanServerPort }),
  });
  await assert.rejects(() => wrongSanVerifier.verify(token), err => err.code === 'tls_hostname_mismatch');
  wrongSanVerifier.close();

  const untrustedVerifier = createProductionReadOnlyJwtVerifier({
    enabled: true,
    projectId: PRODUCTION_PROJECT_ID,
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    fetchKeys: createMockedGoogleHttpsKeyFetcher({ ca: keyTls.certPem, loopbackPort: untrustedServerPort }),
  });
  await assert.rejects(() => untrustedVerifier.verify(token), err => err.code === 'tls_certificate_untrusted');
  untrustedVerifier.close();

  resetFixtureTracking({ keyMode: 'redirect' });
  const redirectVerifier = createProductionReadOnlyJwtVerifier({
    enabled: true,
    projectId: PRODUCTION_PROJECT_ID,
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    fetchKeys: createMockedGoogleHttpsKeyFetcher({ ca: keyTls.certPem, loopbackPort: keyServerPort }),
  });
  await assert.rejects(() => redirectVerifier.verify(token), err => err.code === 'key_fetch_redirect_forbidden');
  redirectVerifier.close();

  resetFixtureTracking({ keyMode: 'weak_jwk' });
  const weakKeyVerifier = createProductionReadOnlyJwtVerifier({
    enabled: true,
    projectId: PRODUCTION_PROJECT_ID,
    keySourceUrl: OFFICIAL_GOOGLE_JWKS_URL,
    fetchKeys: createMockedGoogleHttpsKeyFetcher({ ca: keyTls.certPem, loopbackPort: keyServerPort }),
  });
  await assert.rejects(
    () => weakKeyVerifier.verify(signJwt({ header: { alg: 'RS256', typ: 'JWT', kid: 'kid-weak' }, payload: makeValidClaims(), privateKeyPem: weakSigner1024.privateKeyPem })),
    err => err.code === 'invalid_signing_key',
  );
  weakKeyVerifier.close();
});

test('4. End-to-end probeLastSeen(): absent (null) and present (ISO-8601) leaf over real pinned Firebase SDKs + TLS', async () => {
  for (const scenario of [
    { wssMode: 'absent', expectedPresent: false, expectedValue: null, keyUrl: OFFICIAL_GOOGLE_X509_URL },
    { wssMode: 'present', expectedPresent: true, expectedValue: '2026-11-20T12:34:56.000Z', keyUrl: OFFICIAL_GOOGLE_JWKS_URL },
  ]) {
    resetFixtureTracking({ wssMode: scenario.wssMode, presentValue: scenario.expectedValue || undefined });
    const { code, result } = await runIsolatedChild(CHILD_PROBE_DRIVER, {
      config: makeBaseConfig(),
      keySourceUrl: scenario.keyUrl,
      keyCaPem: keyTls.certPem,
      keyPort: keyServerPort,
      dbCaPem: dbTls.certPem,
      wssPort: wssServerPort,
      signerPrivateKeyPem: signer1.privateKeyPem,
    });

    assert.equal(code, 0);
    assert.equal(result.errors.length, 0);
    assert.equal(result.outcomes.length, 1);

    const outcome = result.outcomes[0];
    assert.equal(outcome.ok, true);
    assert.equal(outcome.readOnly, true);
    assert.equal(outcome.path, '/streetlight/1/last_seen');
    assert.equal(outcome.present, scenario.expectedPresent);
    assert.equal(outcome.value, scenario.expectedValue);

    // Trust boundary flags must remain explicitly false.
    assert.equal(result.trustBoundary.liveNetworkApproved, false);
    assert.equal(result.trustBoundary.realProductionPermitted, false);
    assert.equal(result.trustBoundary.externalNetworkPermitted, false);
    assert.equal(result.trustBoundary.genuineGoogleKeys, false);
    assert.equal(result.trustBoundary.genuineCloudIssuance, false);
    assert.equal(result.trustBoundary.revocationChecked, false);
    assert.equal(result.trustBoundary.liveRulesAuthorized, false);

    // Strict ordering: RS256 signing-key verification completes BEFORE any WSS RTDB connection.
    assert.equal(keyServerState.requests.length, 1);
    assert.equal(wssFixtureState.connections.length, 1);
    assert.ok(keyServerState.requests[0].order < wssFixtureState.connections[0].order);

    // Zero mutation frames; only exact read path queried; zero blocked frames.
    assert.equal(wssFixtureState.mutationFrames.length, 0);
    assert.deepEqual(wssFixtureState.getPaths, ['/streetlight/1/last_seen']);
    assert.equal(wssFixtureState.authTokensSeen.length, 1);
    assert.equal(result.guardStats.wsFramesBlocked, 0);
    assert.ok(result.guardStats.allowedActionsSeen.includes('auth'));
    assert.ok(result.guardStats.allowedActionsSeen.includes('g'));

    // Zero credential leakage in WSS URLs, Auth URLs, or logs; zero DB value leakage in logs.
    const allUrlsText = JSON.stringify([...wssFixtureState.upgradeUrls, ...result.authUrls.map(a => a.url)]);
    const allLogsText = JSON.stringify(result.logs);
    for (const secret of result.issuedSecrets) {
      assert.equal(allUrlsText.includes(secret), false, 'Secret leaked into URL');
      assert.equal(allLogsText.includes(secret), false, 'Secret leaked into logs');
    }
    if (scenario.expectedValue) {
      assert.equal(allLogsText.includes(scenario.expectedValue), false, 'Database value leaked into logs');
    }
    assert.equal(allUrlsText.includes('auth='), false);
    assert.equal(allUrlsText.includes('ac='), false);

    // Strict 4-step teardown order and zero lingering resources.
    assert.deepEqual(result.teardownSteps, ['goOffline', 'abortActiveSockets', 'signOut', 'deleteApp']);
    assert.equal(result.activeCloneCountBeforeClose, 0);
    assert.equal(result.activeSocketCountBeforeClose, 0);
    assert.equal(result.activeCloneCountAfterClose, 0);
    assert.equal(result.activeSocketCountAfterClose, 0);
    assert.equal(result.isClosed, true);
  }
});

test('5. Auth negative cases, token refresh, and revocation before/during read', async () => {
  // 5a: Bad tokens rejected before any DB socket is opened.
  for (const tokenSpec of [
    { header: { alg: 'none', typ: 'JWT' }, unsigned: true },
    { privateKeyPem: signer2.privateKeyPem },
    { claims: { role: 'admin' } },
    { claims: { sub: 'phase7-ingress', user_id: 'phase7-ingress' } },
    { claims: { aud: 'luminagrid-stg-p20k-01' } },
  ]) {
    resetFixtureTracking({ wssMode: 'present' });
    const { result } = await runIsolatedChild(CHILD_PROBE_DRIVER, {
      config: makeBaseConfig(),
      keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
      keyCaPem: keyTls.certPem,
      keyPort: keyServerPort,
      dbCaPem: dbTls.certPem,
      wssPort: wssServerPort,
      signerPrivateKeyPem: signer1.privateKeyPem,
      tokenSpec,
    });
    assert.equal(result.outcomes.length, 0);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].kind, 'credentials');
    assert.equal(result.guardStats.wsAllowed, 0);
    assert.equal(wssFixtureState.connections.length, 0);
  }

  // 5b: Token refresh across virtual clock advance (>360s margin) verifies new RS256 token and succeeds.
  resetFixtureTracking({ wssMode: 'present', presentValue: '2026-11-20T14:00:00.000Z' });
  const refreshRun = await runIsolatedChild(CHILD_PROBE_DRIVER, {
    config: makeBaseConfig(),
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    keyCaPem: keyTls.certPem,
    keyPort: keyServerPort,
    dbCaPem: dbTls.certPem,
    wssPort: wssServerPort,
    signerPrivateKeyPem: signer1.privateKeyPem,
    initialNowMs: Date.now(),
    advanceClockMs: 1_500_000, // 25 min forward -> inside 360s margin of 30 min token
    probeCalls: [{}, {}],
    tokenSpecs: [{ ttlSec: 1800 }, { ttlSec: 1800 }],
  });
  assert.equal(refreshRun.result.errors.length, 0);
  assert.equal(refreshRun.result.outcomes.length, 2);
  assert.equal(refreshRun.result.diagnostics.rs256.verificationsSucceeded, 2);
  assert.equal(wssFixtureState.authTokensSeen.length, 2);
  assert.notEqual(wssFixtureState.authTokensSeen[0], wssFixtureState.authTokensSeen[1]);
  assert.equal(refreshRun.result.activeSocketCountAfterClose, 0);

  // 5c: Revocation during RS256 key verification opens ZERO DB sockets.
  resetFixtureTracking({ keyDelayMs: 120, wssMode: 'present' });
  const revokeDuringVerify = await runIsolatedChild(CHILD_PROBE_DRIVER, {
    config: makeBaseConfig(),
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    keyCaPem: keyTls.certPem,
    keyPort: keyServerPort,
    dbCaPem: dbTls.certPem,
    wssPort: wssServerPort,
    signerPrivateKeyPem: signer1.privateKeyPem,
    revokeDuringKeyFetch: true,
  });
  assert.equal(revokeDuringVerify.result.outcomes.length, 0);
  assert.equal(revokeDuringVerify.result.errors[0].kind, 'credentials');
  assert.equal(wssFixtureState.connections.length, 0);
  assert.equal(revokeDuringVerify.result.guardStats.wsAllowed, 0);

  // 5d: Revocation during pending read aborts immediately and rejects follow-up reads.
  resetFixtureTracking({ wssMode: 'stall_get' });
  const revokeDuringRead = await runIsolatedChild(CHILD_PROBE_DRIVER, {
    config: makeBaseConfig(),
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    keyCaPem: keyTls.certPem,
    keyPort: keyServerPort,
    dbCaPem: dbTls.certPem,
    wssPort: wssServerPort,
    signerPrivateKeyPem: signer1.privateKeyPem,
    revokeAfterBeforeGetMs: 80,
    probeCalls: [{}, {}],
  });
  assert.equal(revokeDuringRead.result.outcomes.length, 0);
  assert.equal(revokeDuringRead.result.errors.length, 2);
  assert.equal(revokeDuringRead.result.errors[0].kind, 'credentials');
  assert.equal(revokeDuringRead.result.errors[1].kind, 'credentials');
  assert.deepEqual(revokeDuringRead.result.teardownSteps, ['goOffline', 'abortActiveSockets', 'signOut', 'deleteApp']);
  assert.equal(revokeDuringRead.result.activeCloneCountAfterClose, 0);
  assert.equal(revokeDuringRead.result.activeSocketCountAfterClose, 0);
});

test('6. RTDB negative cases: permission_denied, malformed leaf, unapproved shard redirect, alternative path, and bounded timeout', async () => {
  // 6a: permission_denied -> StorageFault('permission')
  resetFixtureTracking({ wssMode: 'permission_denied' });
  const denied = await runIsolatedChild(CHILD_PROBE_DRIVER, {
    config: makeBaseConfig(),
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    keyCaPem: keyTls.certPem,
    keyPort: keyServerPort,
    dbCaPem: dbTls.certPem,
    wssPort: wssServerPort,
    signerPrivateKeyPem: signer1.privateKeyPem,
  });
  assert.equal(denied.result.outcomes.length, 0);
  assert.equal(denied.result.errors[0].kind, 'permission');
  assert.equal(wssFixtureState.mutationFrames.length, 0);
  assert.equal(denied.result.activeSocketCountAfterClose, 0);

  // 6b: malformed non-ISO leaf -> StorageFault('conflict')
  resetFixtureTracking({ wssMode: 'malformed' });
  const malformed = await runIsolatedChild(CHILD_PROBE_DRIVER, {
    config: makeBaseConfig(),
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    keyCaPem: keyTls.certPem,
    keyPort: keyServerPort,
    dbCaPem: dbTls.certPem,
    wssPort: wssServerPort,
    signerPrivateKeyPem: signer1.privateKeyPem,
  });
  assert.equal(malformed.result.outcomes.length, 0);
  assert.equal(malformed.result.errors[0].kind, 'conflict');
  assert.equal(malformed.result.activeSocketCountAfterClose, 0);

  // 6c: unapproved shard redirect -> blocked by transport-guard (unapproved_ws_destination)
  resetFixtureTracking({ wssMode: 'shard_redirect' });
  const shard = await runIsolatedChild(CHILD_PROBE_DRIVER, {
    config: makeBaseConfig(),
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    keyCaPem: keyTls.certPem,
    keyPort: keyServerPort,
    dbCaPem: dbTls.certPem,
    wssPort: wssServerPort,
    signerPrivateKeyPem: signer1.privateKeyPem,
    operationTimeoutMs: 450,
  });
  assert.equal(shard.result.outcomes.length, 0);
  assert.equal(shard.result.errors[0].kind, 'ambiguous');
  assert.ok(shard.result.guardStats.blockedReasons.some(r => r.code === 'unapproved_ws_destination'));
  assert.ok(shard.result.wsTargetCalls.every(c => c.host === PRODUCTION_DATABASE_HOST));
  assert.equal(shard.result.activeSocketCountAfterClose, 0);

  // 6d: alternative path option rejected before opening any socket
  resetFixtureTracking({ wssMode: 'present' });
  const altPath = await runIsolatedChild(CHILD_PROBE_DRIVER, {
    config: makeBaseConfig(),
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    keyCaPem: keyTls.certPem,
    keyPort: keyServerPort,
    dbCaPem: dbTls.certPem,
    wssPort: wssServerPort,
    signerPrivateKeyPem: signer1.privateKeyPem,
    probeCalls: [{ path: 'streetlight/3/last_seen' }],
  });
  assert.equal(altPath.result.outcomes.length, 0);
  assert.equal(altPath.result.errors[0].name, 'ProductionReadOnlyProbeError');
  assert.equal(altPath.result.errors[0].code, 'unexpected_probe_option');
  assert.equal(wssFixtureState.connections.length, 0);

  // 6e: bounded timeout rejects with ambiguous, aborts socket, ignores late server reply
  resetFixtureTracking({ wssMode: 'stall_get', lateReplyMs: 350 });
  const timedOut = await runIsolatedChild(CHILD_PROBE_DRIVER, {
    config: makeBaseConfig(),
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    keyCaPem: keyTls.certPem,
    keyPort: keyServerPort,
    dbCaPem: dbTls.certPem,
    wssPort: wssServerPort,
    signerPrivateKeyPem: signer1.privateKeyPem,
    operationTimeoutMs: 150,
    postWaitMs: 450,
  });
  assert.equal(timedOut.result.outcomes.length, 0);
  assert.equal(timedOut.result.errors[0].kind, 'ambiguous');
  assert.equal(timedOut.result.diagnostics.timeoutsTriggered, 1);
  assert.equal(timedOut.result.activeCloneCountBeforeClose, 0);
  assert.equal(timedOut.result.activeSocketCountBeforeClose, 0);
  assert.equal(timedOut.result.activeSocketCountAfterClose, 0);
});

test('7. Structural & isolation invariants: write-incapable probe, firebase-admin forbidden, Phase 20K production block intact', () => {
  // 7a: readonly-probe.cjs structurally contains zero write/mutation/admin/emulator APIs.
  const probeSource = fs.readFileSync(path.join(__dirname, 'readonly-probe.cjs'), 'utf8');
  for (const forbiddenToken of [
    'firebase-admin',
    'runTransaction',
    'onDisconnect',
    'onValue',
    'connectDatabaseEmulator',
    'ensureReading',
    'ensureHeartbeat',
  ]) {
    assert.equal(probeSource.includes(forbiddenToken), false, `Forbidden token in readonly-probe.cjs: ${forbiddenToken}`);
  }
  assert.equal(/\b(?:set|update|remove|push)\s*\(/.test(probeSource), false, 'Write call found in readonly-probe.cjs');

  // 7b: Auth session rejects verifyToken bypass and missing mocks.
  assert.throws(() => createProductionReadOnlyAuthSession(makeBaseConfig(), {
    getCustomToken: async () => 't',
    verifyToken: async () => true,
    authMockTransport: async () => new Response('{}'),
    rs256: { keySourceUrl: OFFICIAL_GOOGLE_X509_URL, ca: keyTls.certPem, fetchKeys: async () => ({ status: 200, body: '{}' }) },
  }), err => err instanceof ProductionReadOnlyAuthError && err.code === 'verify_callback_forbidden_in_readonly_mode');

  // 7c: firebase-admin in require.cache fails closed immediately.
  const fakeAdminKey = path.join(TEMP_ROOT, 'node_modules', 'firebase-admin', 'index.js');
  require.cache[fakeAdminKey] = { id: fakeAdminKey, filename: fakeAdminKey, loaded: true, exports: {} };
  try {
    assert.throws(
      () => installProductionReadOnlyGuard(makeBaseConfig()),
      err => err instanceof ProductionReadOnlyGuardError && err.code === 'firebase_admin_forbidden',
    );
  } finally {
    delete require.cache[fakeAdminKey];
  }

  // 7d: Existing Phase 20K staging-writer config STILL hard-blocks production luminagrid-cf8c4.
  const phase20Config = require('../../ingestion-phase20/staging-writer/config.cjs');
  assert.equal(phase20Config.isProductionFirebaseTarget(PRODUCTION_PROJECT_ID), true);
  assert.equal(phase20Config.isProductionFirebaseTarget(PRODUCTION_DATABASE_HOST), true);
  assert.throws(() => phase20Config.validateStagingWriterConfig({
    enabled: true,
    mode: 'staging-cloud',
    node: { logicalNode: 'node001', sid: '1', streetlightId: 1 },
    firebase: {
      projectId: PRODUCTION_PROJECT_ID,
      namespace: PRODUCTION_NAMESPACE,
      databaseHost: PRODUCTION_DATABASE_HOST,
      databasePort: 443,
      protocol: 'wss:',
      allowedShardHosts: [],
      appCheckRequired: false,
      authApiKey: 'test-only-cloud-api-key-01',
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
  }), err => err && err.code === 'production_firebase_forbidden');
});
