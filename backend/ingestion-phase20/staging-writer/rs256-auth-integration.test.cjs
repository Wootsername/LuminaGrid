'use strict';

// Offline-only verification suite for Phase 20K Gate A Part 2B2:
// Offline RS256 Authentication Trust-Boundary Integration in auth-session.cjs.
//
// Exercises real pinned @firebase/auth@1.13.11 inside isolated child processes under
// Stage 1 transport-guard.cjs, paired with the unmodified Stage 20K Part 1 jwt-verifier.cjs
// and an ephemeral loopback HTTPS signing-key server serving locally generated RSA-2048 keys.
//
// Zero real Google or Firebase endpoints are contacted.
// Local synthetic RS256 verification proves cryptographic signature + claim validation
// against local test keys ONLY; genuineGoogleKeys, genuineCloudIssuance, revocationChecked,
// and realStagingPermitted remain strictly false.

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

const {
  AuthSessionError,
  AUTH_VERIFICATION_MODES,
  EXPECTED_SERVICE_UID,
  EXPECTED_SERVICE_CLAIM,
  EXPECTED_ENVIRONMENT_CLAIM,
  DEFAULT_BRIDGE_REFRESH_MARGIN_MS,
  SDK_INTERNAL_REFRESH_THRESHOLD_MS,
  createOfflineAuthSession,
} = require('./auth-session.cjs');
const { OFFICIAL_GOOGLE_X509_URL } = require('./jwt-verifier.cjs');

const phase7Require = createRequire(path.resolve(__dirname, '../../ingestion-phase7/package.json'));
const { createMockUserToken } = phase7Require('@firebase/util');

const PROJECT_ID = 'demo-luminagrid-p20k-rs256';
const API_KEY = 'test-only-phase20k-part2b2-key';
const WINDOWS_OPENSSL = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const TEMP_ROOT = fs.realpathSync(os.tmpdir());
const TEMP_PREFIX = 'LuminaGrid-Phase20K-Part2B2-';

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

let keyServerState = {
  status: 200,
  cacheControl: 'public, max-age=300',
  delayMs: 0,
  bodyFn: () => JSON.stringify({ 'kid-2026-a': signer1.certPem }),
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
    return {
      privateKeyPem,
      certPem,
      privateKey: crypto.createPrivateKey(privateKeyPem),
      publicKey: x509.publicKey,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function signRs256Jwt(header, payload, privateKeyPem) {
  const h = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const p = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const input = Buffer.from(`${h}.${p}`, 'ascii');
  const sig = crypto.sign('rsa-sha256', input, privateKeyPem).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function makeValidPayload(nowMs, overrides = {}) {
  const nowSec = Math.floor(nowMs / 1000);
  return {
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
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

function makeArmedConfig(overrides = {}) {
  return {
    enabled: true,
    mode: 'offline-loopback',
    node: { logicalNode: 'node001', sid: '1', streetlightId: 1, ...(overrides.node || {}) },
    firebase: {
      projectId: PROJECT_ID,
      namespace: PROJECT_ID,
      databaseHost: '127.0.0.1',
      databasePort: 19991,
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

// Spawns a fresh pinned-Node child process asynchronously so parent-hosted
// loopback HTTPS signing-key servers can respond while the child executes.
function runRs256Child(bodyCode, payload = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|node_options|node_tls_reject_unauthorized|sslkeylogfile|node_debug|node_debug_native|debug|google_application_credentials|firebase_)/i.test(key)) {
      delete env[key];
    }
  }
  env.PART2B2_PAYLOAD = JSON.stringify(payload);
  const script = `
    'use strict';
    (async () => {
      const assert = require('node:assert/strict');
      const crypto = require('node:crypto');
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const load7 = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      const { createMockUserToken } = load7('@firebase/util');
      const {
        AuthSessionError,
        AUTH_VERIFICATION_MODES,
        EXPECTED_SERVICE_UID,
        EXPECTED_SERVICE_CLAIM,
        EXPECTED_ENVIRONMENT_CLAIM,
        DEFAULT_BRIDGE_REFRESH_MARGIN_MS,
        SDK_INTERNAL_REFRESH_THRESHOLD_MS,
        createOfflineAuthSession,
      } = require('./auth-session.cjs');
      const P = JSON.parse(process.env.PART2B2_PAYLOAD);

      function makeConfig(overrides = {}) {
        return {
          enabled: true,
          mode: 'offline-loopback',
          node: { logicalNode: 'node001', sid: '1', streetlightId: 1, ...(overrides.node || {}) },
          firebase: {
            projectId: '${PROJECT_ID}',
            namespace: '${PROJECT_ID}',
            databaseHost: '127.0.0.1',
            databasePort: 19991,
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
    }, 20_000);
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
  signer1 = generateRsaCertPair('synthetic-firebase-signer-1');
  signer2 = generateRsaCertPair('synthetic-firebase-signer-2');
  untrustedSigner = generateRsaCertPair('untrusted-firebase-signer');

  keyServer = https.createServer({ key: tlsGood.privateKeyPem, cert: tlsGood.certPem }, async (req, res) => {
    keyServerState.requests.push({ method: req.method, url: req.url });
    if (keyServerState.delayMs > 0) {
      await new Promise(r => setTimeout(r, keyServerState.delayMs));
    }
    const body = keyServerState.bodyFn();
    res.writeHead(keyServerState.status, {
      'Content-Type': 'application/json',
      'Cache-Control': keyServerState.cacheControl,
    });
    res.end(body);
  });
  keyServer.listen(0, '127.0.0.1');
  await once(keyServer, 'listening');
  keyServerPort = keyServer.address().port;

  wrongHostServer = https.createServer({ key: tlsWrongHost.privateKeyPem, cert: tlsWrongHost.certPem }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
    res.end(JSON.stringify({ 'kid-2026-a': signer1.certPem }));
  });
  wrongHostServer.listen(0, '127.0.0.1');
  await once(wrongHostServer, 'listening');
  wrongHostPort = wrongHostServer.address().port;

  untrustedServer = https.createServer({ key: tlsUntrusted.privateKeyPem, cert: tlsUntrusted.certPem }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
    res.end(JSON.stringify({ 'kid-2026-a': signer1.certPem }));
  });
  untrustedServer.listen(0, '127.0.0.1');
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

test('Scenario 1, 18 & 20: Successful local RS256 verification of exact Auth-returned ID token, Option B App B cloning, zero secret leakage, and clean resource teardown', async () => {
  const nowMs = Date.now();
  const signedIdToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' },
    makeValidPayload(nowMs),
    signer1.privateKeyPem,
  );
  keyServerState = {
    status: 200,
    cacheControl: 'public, max-age=300',
    delayMs: 0,
    bodyFn: () => JSON.stringify({ 'kid-2026-a': signer1.certPem }),
    requests: [],
  };

  const res = await runRs256Child(`
    const authUrls = [];
    const logs = [];
    const customToken = 'test-only-rs256-custom-1';
    const refreshToken = 'test-only-rs256-refresh-1';

    const session = createOfflineAuthSession(makeConfig(), {
      clock: () => P.nowMs,
      logger: ev => logs.push(ev),
      enableAppBridge: true,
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
          return Response.json({ idToken: P.signedIdToken, refreshToken, expiresIn: '1800', localId: 'phase7-ingress' });
        }
        if (u.pathname === '/v1/accounts:lookup') {
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        }
        throw new Error('Unexpected Auth path: ' + u.pathname);
      },
    });

    try {
      // Trust boundary must accurately report synthetic local RSA only, NEVER genuine Google keys or live permission.
      assert.equal(session.authVerificationMode, 'offline-synthetic-rs256');
      assert.equal(session.trustBoundary.cryptographicVerification, false);
      assert.equal(session.trustBoundary.syntheticRs256SignatureVerified, true);
      assert.equal(session.trustBoundary.keySource, 'offline-synthetic-local-rsa-only');
      assert.equal(session.trustBoundary.genuineGoogleKeys, false);
      assert.equal(session.trustBoundary.genuineCloudIssuance, false);
      assert.equal(session.trustBoundary.revocationChecked, false);
      assert.equal(session.trustBoundary.realStagingPermitted, false);
      assert.equal(session.refreshMarginMs, DEFAULT_BRIDGE_REFRESH_MARGIN_MS);

      const token = await session.getToken();
      assert.equal(token, P.signedIdToken);

      // Clone into fresh App B via Option B updateCurrentUser and verify exact RS256 token match.
      const bridged = await session.createBridgedSession({
        databaseURL: 'ws://127.0.0.1:19991?ns=${PROJECT_ID}',
      });
      assert.equal(bridged.isValid(), true);
      bridged.assertValid();
      assert.equal(bridged.auth.currentUser.uid, 'phase7-ingress');
      assert.equal(bridged.auth.currentUser.stsTokenManager.accessToken, P.signedIdToken);

      const rDiag = session.rs256Diagnostics();
      assert.equal(rDiag.verificationAttempts, 1);
      assert.equal(rDiag.verificationsSucceeded, 1);
      assert.equal(rDiag.verificationsRejected, 0);
      assert.equal(rDiag.tokensAdmitted, 2); // getToken() + createBridgedSession()
      assert.equal(rDiag.cloneTokenChecks, 1);
      assert.equal(rDiag.verifierStats.keyFetches, 1);
      assert.equal(rDiag.verifierStats.verifiedCount, 1);

      await bridged.teardown();
      assert.equal(session.activeCloneCount(), 0);

      // Scenario 18: Confidential tokens absent from Auth URLs and sanitized logs.
      const logJson = JSON.stringify(logs);
      for (const secret of [customToken, refreshToken, P.signedIdToken]) {
        assert.ok(!logJson.includes(secret));
        assert.ok(authUrls.every(u => !u.includes(secret)));
      }
      assert.ok(logs.some(e => e.event === 'rs256_token_verified'));
      assert.ok(logs.every(e => Object.keys(e).join(',') === 'event'));
    } finally {
      await session.close();
    }
    assert.equal(session.isClosed(), true);
    assert.equal(session.guard.isInstalled(), false);
    assert.equal(session.activeCloneCount(), 0);
    await assert.rejects(() => session.getToken(), { code: 'session_closed' });
    process.stdout.write('SCENARIO_1_18_20_OK');
  `, {
    nowMs,
    signedIdToken,
    keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
    caCert: tlsGood.certPem,
  });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'SCENARIO_1_18_20_OK');
  assert.equal(keyServerState.requests.length, 1);
  assert.ok(!keyServerState.requests[0].url.includes(signedIdToken));
});

test('Scenarios 2, 3, 4, 5, 6 & 7: RS256 mode rejects alg:none, invalid signatures, bad claims, device tokens, expired/future tokens, unknown kid, and untrusted signing keys', async () => {
  const nowMs = Date.now();
  const validPayload = makeValidPayload(nowMs);

  // 2. Unsigned alg:none token from createMockUserToken.
  const unsignedToken = createMockUserToken({
    sub: EXPECTED_SERVICE_UID,
    service: EXPECTED_SERVICE_CLAIM,
    environment: EXPECTED_ENVIRONMENT_CLAIM,
    exp: Math.floor((nowMs + 1_800_000) / 1000),
  }, PROJECT_ID);

  // 3. Valid-looking RS256 token with tampered payload after signing.
  const validSigned = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, validPayload, signer1.privateKeyPem);
  const tamperedParts = validSigned.split('.');
  const forgedMid = Buffer.from(JSON.stringify({ ...validPayload, exp: validPayload.exp + 60 }), 'utf8').toString('base64url');
  const invalidSignatureToken = `${tamperedParts[0]}.${forgedMid}.${tamperedParts[2]}`;

  // 4. Wrong audience, issuer, UID, service, environment.
  const wrongAud = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { aud: 'demo-other-proj' }), signer1.privateKeyPem);
  const wrongIss = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { iss: 'https://securetoken.google.com/demo-other-proj' }), signer1.privateKeyPem);
  const wrongSub = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { sub: 'other-user', user_id: 'other-user' }), signer1.privateKeyPem);
  const wrongSvc = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { service: 'other-svc' }), signer1.privateKeyPem);
  const wrongEnv = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { environment: 'production' }), signer1.privateKeyPem);

  // 5. Device-token identity claims.
  const deviceTrue = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { device: true }), signer1.privateKeyPem);
  const deviceIdClaim = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { device_id: 'node001' }), signer1.privateKeyPem);

  // 6. Expired, within 360s margin, and future-dated iat/auth_time.
  const nowSec = Math.floor(nowMs / 1000);
  const expiredTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { exp: nowSec - 10 }), signer1.privateKeyPem);
  const marginTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { exp: nowSec + 300 }), signer1.privateKeyPem);
  const futureIatTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { iat: nowSec + 120 }), signer1.privateKeyPem);
  const futureAuthTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, makeValidPayload(nowMs, { auth_time: nowSec + 120 }), signer1.privateKeyPem);

  // 7. Unknown kid and untrusted signing key (signed with untrustedSigner under known kid-2026-a).
  const unknownKidTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-unknown-999' }, validPayload, signer1.privateKeyPem);
  const untrustedKeyTok = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' }, validPayload, untrustedSigner.privateKeyPem);

  keyServerState = {
    status: 200,
    cacheControl: 'public, max-age=300',
    delayMs: 0,
    bodyFn: () => JSON.stringify({ 'kid-2026-a': signer1.certPem }),
    requests: [],
  };

  const cases = [
    ['alg_none', unsignedToken, 'invalid_token_algorithm'],
    ['invalid_signature', invalidSignatureToken, 'invalid_signature'],
    ['wrong_aud', wrongAud, 'invalid_audience'],
    ['wrong_iss', wrongIss, 'invalid_issuer'],
    ['wrong_sub', wrongSub, 'invalid_service_identity'],
    ['wrong_service', wrongSvc, 'invalid_service_purpose'],
    ['wrong_env', wrongEnv, 'unauthorized_environment'],
    ['device_true', deviceTrue, 'device_token_identity_forbidden'],
    ['device_id', deviceIdClaim, 'device_token_identity_forbidden'],
    ['expired', expiredTok, 'expired_lease'],
    ['within_360s_margin', marginTok, 'lease_within_refresh_margin'],
    ['future_iat', futureIatTok, 'future_iat'],
    ['future_auth_time', futureAuthTok, 'future_auth_time'],
    ['unknown_kid', unknownKidTok, 'unknown_kid'],
    ['untrusted_key', untrustedKeyTok, 'invalid_signature'],
  ];

  const res = await runRs256Child(`
    let currentCandidate = P.cases[0][1];
    const session = createOfflineAuthSession(makeConfig(), {
      clock: () => P.nowMs,
      enableAppBridge: true,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: {
        keySourceUrl: P.keyUrl,
        ca: P.caCert,
      },
      getCustomToken: async () => 'test-only-neg-rs256',
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          return Response.json({ idToken: currentCandidate, refreshToken: 'test-only-neg-r', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        if (u.pathname === '/v1/accounts:lookup') {
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        }
        if (u.pathname === '/v1/token') {
          return Response.json({ access_token: currentCandidate, refresh_token: 'test-only-neg-r', expires_in: '1800' });
        }
        throw new Error('unexpected');
      },
    });

    try {
      for (const [label, candidate, expectedRejectionCode] of P.cases) {
        currentCandidate = candidate;
        session.invalidate();
        await assert.rejects(() => session.getToken(), { code: 'credential_unavailable' }, label);
        await assert.rejects(
          () => session.createBridgedSession({ databaseURL: 'ws://127.0.0.1:19991?ns=${PROJECT_ID}' }),
          { code: 'credential_unavailable' },
          label + '_bridge',
        );
        const diag = session.rs256Diagnostics();
        assert.equal(diag.lastRejectionCode, expectedRejectionCode, 'Label ' + label + ' expected ' + expectedRejectionCode + ' got ' + diag.lastRejectionCode);
        assert.equal(diag.tokensAdmitted, 0);
        assert.equal(session.activeCloneCount(), 0);
      }
    } finally {
      await session.close();
    }
    process.stdout.write('SCENARIOS_2_TO_7_OK');
  `, {
    nowMs,
    cases,
    keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
    caCert: tlsGood.certPem,
  });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'SCENARIO' + 'S_2_TO_7_OK');
});

test('Scenarios 8, 9 & 15: Signed token refresh with rotated signing key, cache expiration, and strict rejection of stale verified token after refresh failure or SDK token mismatch', async () => {
  const baseNowMs = Date.now();
  const token1 = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' },
    makeValidPayload(baseNowMs),
    signer1.privateKeyPem,
  );
  // Refreshed token issued at +1450s (when 350s remain on token1 <= 360s margin), signed with rotated kid-2026-b!
  const refreshNowMs = baseNowMs + 1_450_000;
  const token2 = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-2026-b' },
    makeValidPayload(refreshNowMs),
    signer2.privateKeyPem,
  );
  // Second refresh at +2900s returns a tampered/bad-signature token -> MUST fail closed and NEVER reuse token2!
  const secondRefreshNowMs = refreshNowMs + 1_450_000;
  const badRefreshedToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-2026-b' },
    makeValidPayload(secondRefreshNowMs),
    untrustedSigner.privateKeyPem,
  );
  // Retired kid-2026-a token after cache expiry & key removal from server.
  const thirdRefreshNowMs = secondRefreshNowMs + 10_000;
  const retiredKidToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' },
    makeValidPayload(thirdRefreshNowMs),
    signer1.privateKeyPem,
  );

  // Request #1 serves kid-2026-a (max-age=120).
  // Request #2+ serves ONLY rotated kid-2026-b (kid-2026-a retired & removed).
  let keyFetchOrdinal = 0;
  keyServerState = {
    status: 200,
    cacheControl: 'public, max-age=120',
    delayMs: 0,
    bodyFn: () => {
      keyFetchOrdinal++;
      if (keyFetchOrdinal === 1) {
        return JSON.stringify({ 'kid-2026-a': signer1.certPem });
      }
      return JSON.stringify({ 'kid-2026-b': signer2.certPem });
    },
    requests: [],
  };

  const resFull = await runRs256Child(`
    let now = P.baseNowMs;
    let refreshIdx = 0;
    const refreshTokens = [P.token2, P.badRefreshedToken, P.retiredKidToken];
    const authCalls = [];

    const session = createOfflineAuthSession(makeConfig(), {
      clock: () => now,
      enableAppBridge: true,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: {
        keySourceUrl: P.keyUrl,
        ca: P.caCert,
      },
      getCustomToken: async () => 'test-only-rot2-custom',
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          authCalls.push('exchange');
          return Response.json({ idToken: P.token1, refreshToken: 'test-only-rot2-r', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        if (u.pathname === '/v1/accounts:lookup') {
          authCalls.push('lookup');
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        }
        if (u.pathname === '/v1/token') {
          authCalls.push('refresh');
          const tok = refreshTokens[refreshIdx++];
          return Response.json({ access_token: tok, refresh_token: 'test-only-rot2-r', expires_in: '1800' });
        }
        throw new Error('unexpected');
      },
    });

    try {
      // 1. Initial verification of token1 (kid-2026-a).
      assert.equal(await session.getToken(), P.token1);
      assert.equal(session.rs256Diagnostics().verificationsSucceeded, 1);
      assert.equal(session.rs256Diagnostics().verifierStats.keyFetches, 1);

      // 2. Within lease & cache window (+60s): reuses verified lease with 0 Auth or key fetches.
      now = P.baseNowMs + 60_000;
      assert.equal(await session.getToken(), P.token1);
      assert.equal(session.rs256Diagnostics().verifierStats.keyFetches, 1);

      // 3. Scenario 8 & 9: Advance past 120s Cache-Control max-age AND into 360s refresh margin (+1450s):
      //    Triggers Auth /v1/token refresh -> returns token2 (kid-2026-b) -> verifier cache expired,
      //    so verifier fetches rotated keys (kid-2026-b) and verifies token2!
      now = P.refreshNowMs;
      assert.equal(await session.getToken(), P.token2);
      assert.equal(session.rs256Diagnostics().verificationsSucceeded, 2);
      assert.equal(session.rs256Diagnostics().verifierStats.keyFetches, 2);

      const bridged2 = await session.createBridgedSession({
        databaseURL: 'ws://127.0.0.1:19991?ns=${PROJECT_ID}',
      });
      assert.equal(bridged2.auth.currentUser.stsTokenManager.accessToken, P.token2);

      // Requirement 11: Prove a prior verified result cannot authorize a mutated/different SDK token!
      bridged2.auth.currentUser.stsTokenManager.accessToken = P.token1;
      assert.equal(bridged2.isValid(), false);
      assert.throws(() => bridged2.assertValid(), { code: 'session_revoked' });
      await bridged2.teardown();

      // 4. Scenario 15: Next refresh at +2900s returns badRefreshedToken (invalid signature).
      //    Must fail closed and NEVER reuse previously verified token2!
      now = P.secondRefreshNowMs;
      await assert.rejects(() => session.getToken(), { code: 'credential_unavailable' });
      assert.equal(session.rs256Diagnostics().lastRejectionCode, 'invalid_signature');
      await assert.rejects(
        () => session.createBridgedSession({ databaseURL: 'ws://127.0.0.1:19991?ns=${PROJECT_ID}' }),
        { code: 'credential_unavailable' },
      );

      // 5. Scenario 9 (retired key): Next refresh returns retiredKidToken (kid-2026-a removed from server).
      now = P.thirdRefreshNowMs;
      await assert.rejects(() => session.getToken(), { code: 'credential_unavailable' });
      assert.equal(session.rs256Diagnostics().lastRejectionCode, 'unknown_kid');
      assert.equal(session.activeCloneCount(), 0);
    } finally {
      await session.close();
    }
    process.stdout.write('SCENARIOS_8_9_15_OK');
  `, {
    baseNowMs,
    refreshNowMs,
    secondRefreshNowMs,
    thirdRefreshNowMs,
    token1,
    token2,
    badRefreshedToken,
    retiredKidToken,
    keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
    caCert: tlsGood.certPem,
  });

  assert.equal(resFull.status, 0, resFull.stderr);
  assert.equal(resFull.stdout, 'SCENARIOS_8_9_15_OK');
  assert.ok(keyServerState.requests.length >= 2);
});

test('Scenarios 10, 11 & 12: RS256 mode fails closed on key-server unavailability (including after cache expiry), TLS hostname/CA mismatch, and key-fetch timeout', async () => {
  const nowMs = Date.now();
  const signedToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' },
    makeValidPayload(nowMs),
    signer1.privateKeyPem,
  );
  const rotatedToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' },
    makeValidPayload(nowMs + 1_450_000),
    signer1.privateKeyPem,
  );

  // Scenario 10: Key server returns HTTP 503 after initial cache expires -> never uses expired cache!
  let serverDown = false;
  keyServerState = {
    status: 200,
    cacheControl: 'public, max-age=60',
    delayMs: 0,
    bodyFn: () => JSON.stringify({ 'kid-2026-a': signer1.certPem }),
    requests: [],
  };
  keyServer.removeAllListeners('request');
  keyServer.on('request', async (req, res) => {
    keyServerState.requests.push({ method: req.method, url: req.url });
    if (keyServerState.delayMs > 0) {
      await new Promise(r => setTimeout(r, keyServerState.delayMs));
    }
    if (serverDown) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unavailable' }));
      return;
    }
    res.writeHead(keyServerState.status, {
      'Content-Type': 'application/json',
      'Cache-Control': keyServerState.cacheControl,
    });
    res.end(keyServerState.bodyFn());
  });

  // 10a: Initial server down -> fails closed immediately.
  serverDown = true;
  const res10a = await runRs256Child(`
    const session = createOfflineAuthSession(makeConfig(), {
      clock: () => P.nowMs,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
      getCustomToken: async () => 'test-only-s10a',
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-rs256-refresh-tok', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        return Response.json({ users: [{ localId: 'phase7-ingress' }] });
      },
    });
    try {
      await assert.rejects(() => session.getToken(), { code: 'credential_unavailable' });
      assert.equal(session.rs256Diagnostics().lastRejectionCode, 'key_fetch_http_error');
    } finally {
      await session.close();
    }
    process.stdout.write('S10A_OK');
  `, {
    nowMs,
    signedToken,
    keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
    caCert: tlsGood.certPem,
  });
  assert.equal(res10a.status, 0, res10a.stderr);
  assert.equal(res10a.stdout, 'S10A_OK');

  // 10b: Cache expires and subsequent refresh hits 503 -> never reuses expired key cache.
  let reqCount = 0;
  keyServer.removeAllListeners('request');
  keyServer.on('request', async (req, res) => {
    reqCount++;
    if (keyServerState.delayMs > 0) {
      await new Promise(r => setTimeout(r, keyServerState.delayMs));
    }
    if (reqCount >= 2) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' });
    res.end(JSON.stringify({ 'kid-2026-a': signer1.certPem }));
  });

  const res10b = await runRs256Child(`
    let now = P.nowMs;
    const session = createOfflineAuthSession(makeConfig(), {
      clock: () => now,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
      getCustomToken: async () => 'test-only-s10b',
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-rs256-refresh-tok', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        if (u.pathname === '/v1/accounts:lookup') {
          return Response.json({ users: [{ localId: 'phase7-ingress' }] });
        }
        return Response.json({ access_token: P.rotatedToken, refresh_token: 'test-only-rs256-refresh-tok', expires_in: '1800' });
      },
    });
    try {
      assert.equal(await session.getToken(), P.signedToken);
      // Advance past 60s key cache AND into 360s token refresh margin (+1450s); 2nd key fetch returns 503.
      now = P.nowMs + 1_450_000;
      await assert.rejects(() => session.getToken(), { code: 'credential_unavailable' });
      assert.equal(session.rs256Diagnostics().lastRejectionCode, 'key_fetch_http_error');
    } finally {
      await session.close();
    }
    process.stdout.write('S10B_OK');
  `, {
    nowMs,
    signedToken,
    rotatedToken,
    keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
    caCert: tlsGood.certPem,
  });
  assert.equal(res10b.status, 0, res10b.stderr);
  assert.equal(res10b.stdout, 'S10B_OK');

  // Restore standard keyServer handler.
  keyServer.removeAllListeners('request');
  keyServer.on('request', async (req, res) => {
    keyServerState.requests.push({ method: req.method, url: req.url });
    if (keyServerState.delayMs > 0) {
      await new Promise(r => setTimeout(r, keyServerState.delayMs));
    }
    res.writeHead(keyServerState.status, {
      'Content-Type': 'application/json',
      'Cache-Control': keyServerState.cacheControl,
    });
    res.end(keyServerState.bodyFn());
  });

  // Scenario 11a: Wrong hostname SAN on key server certificate.
  const res11a = await runRs256Child(`
    const sHost = createOfflineAuthSession(makeConfig(), {
      clock: () => P.nowMs,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: P.wrongHostUrl, ca: P.wrongHostCa },
      getCustomToken: async () => 'test-only-s11a',
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-rs256-refresh-tok', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        return Response.json({ users: [{ localId: 'phase7-ingress' }] });
      },
    });
    try {
      await assert.rejects(() => sHost.getToken(), { code: 'credential_unavailable' });
      assert.equal(sHost.rs256Diagnostics().lastRejectionCode, 'tls_hostname_mismatch');
    } finally {
      await sHost.close();
    }
    process.stdout.write('SCENARIO_11A_OK');
  `, {
    nowMs,
    signedToken,
    wrongHostUrl: `https://localhost:${wrongHostPort}/robot/v1/metadata/x509/synthetic`,
    wrongHostCa: tlsWrongHost.certPem,
  });
  assert.equal(res11a.status, 0, res11a.stderr);
  assert.equal(res11a.stdout, 'SCENARIO_11A_OK');

  // Scenario 11b: Untrusted CA certificate on key server.
  const res11b = await runRs256Child(`
    const sCa = createOfflineAuthSession(makeConfig(), {
      clock: () => P.nowMs,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: P.untrustedUrl, ca: P.goodCa },
      getCustomToken: async () => 'test-only-s11b',
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-rs256-refresh-tok', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        return Response.json({ users: [{ localId: 'phase7-ingress' }] });
      },
    });
    try {
      await assert.rejects(() => sCa.getToken(), { code: 'credential_unavailable' });
      assert.equal(sCa.rs256Diagnostics().lastRejectionCode, 'tls_certificate_untrusted');
    } finally {
      await sCa.close();
    }
    process.stdout.write('SCENARIO_11B_OK');
  `, {
    nowMs,
    signedToken,
    untrustedUrl: `https://localhost:${untrustedPort}/robot/v1/metadata/x509/synthetic`,
    goodCa: tlsGood.certPem,
  });
  assert.equal(res11b.status, 0, res11b.stderr);
  assert.equal(res11b.stdout, 'SCENARIO_11B_OK');

  // Scenario 12: Key fetch timeout fails closed within bounded deadline.
  keyServerState.delayMs = 600;
  const res12 = await runRs256Child(`
    const t0 = Date.now();
    const session = createOfflineAuthSession(makeConfig(), {
      clock: () => P.nowMs,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: P.keyUrl, ca: P.caCert, fetchTimeoutMs: 120 },
      getCustomToken: async () => 'test-only-s12',
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-rs256-refresh-tok', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        return Response.json({ users: [{ localId: 'phase7-ingress' }] });
      },
    });
    try {
      await assert.rejects(() => session.getToken(), { code: 'credential_unavailable' });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1500, 'Expected bounded timeout, got ' + elapsed);
      assert.equal(session.rs256Diagnostics().lastRejectionCode, 'key_fetch_timeout');
    } finally {
      await session.close();
    }
    process.stdout.write('SCENARIO_12_OK');
  `, {
    nowMs,
    signedToken,
    keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
    caCert: tlsGood.certPem,
  });
  keyServerState.delayMs = 0;
  assert.equal(res12.status, 0, res12.stderr);
  assert.equal(res12.stdout, 'SCENARIO_12_OK');
});

test('Scenarios 13 & 14: Generation invalidation during in-flight RS256 verification and revocation after verification tear down clones and prevent reactivation', async () => {
  const nowMs = Date.now();
  const signedToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' },
    makeValidPayload(nowMs),
    signer1.privateKeyPem,
  );

  // Scenario 13: Invalidate session while HTTPS key fetch is in flight -> delayed response is superseded.
  keyServerState.delayMs = 250;
  const res13 = await runRs256Child(`
    const session = createOfflineAuthSession(makeConfig(), {
      clock: () => P.nowMs,
      enableAppBridge: true,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
      getCustomToken: async () => 'test-only-s13',
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-rs256-refresh-tok', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        return Response.json({ users: [{ localId: 'phase7-ingress' }] });
      },
    });
    try {
      const inflight = session.getToken();
      const invTimer = setTimeout(() => session.invalidate(), 90);
      invTimer.unref();

      await assert.rejects(() => inflight, { code: 'credential_unavailable' });
      // Wait past server delayMs to confirm late verifier resolution never admits the token.
      await new Promise(r => setTimeout(r, 260));
      assert.equal(session.rs256Diagnostics().tokensAdmitted, 0);
      assert.ok(session.rs256Diagnostics().verificationsSuperseded >= 1);
    } finally {
      await session.close();
    }
    process.stdout.write('SCENARIO_13_OK');
  `, {
    nowMs,
    signedToken,
    keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
    caCert: tlsGood.certPem,
  });
  keyServerState.delayMs = 0;
  assert.equal(res13.status, 0, res13.stderr);
  assert.equal(res13.stdout, 'SCENARIO_13_OK');

  // Scenario 14: Revocation after a valid token is verified and cloned tears down App B and blocks reuse.
  const res14 = await runRs256Child(`
    const steps = [];
    const session = createOfflineAuthSession(makeConfig(), {
      clock: () => P.nowMs,
      enableAppBridge: true,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
      getCustomToken: async () => 'test-only-s14',
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          return Response.json({ idToken: P.signedToken, refreshToken: 'test-only-rs256-refresh-tok', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        return Response.json({ users: [{ localId: 'phase7-ingress' }] });
      },
    });
    try {
      const bridged = await session.createBridgedSession({
        databaseURL: 'ws://127.0.0.1:19991?ns=${PROJECT_ID}',
        onTeardownStep: step => steps.push(step),
      });
      assert.equal(bridged.isValid(), true);
      assert.equal(session.activeCloneCount(), 1);

      session.revoke();
      assert.equal(session.isRevoked(), true);
      assert.equal(bridged.isValid(), false);
      assert.throws(() => bridged.assertValid(), { code: 'session_revoked' });

      await session.waitForTeardowns();
      assert.equal(session.activeCloneCount(), 0);
      assert.equal(bridged.auth.currentUser, null);
      assert.deepEqual(steps, ['abortActiveSockets', 'signOut', 'deleteApp']);

      await assert.rejects(() => session.getToken(), { code: 'session_revoked' });
      await assert.rejects(
        () => session.createBridgedSession({ databaseURL: 'ws://127.0.0.1:19991?ns=${PROJECT_ID}' }),
        { code: 'session_revoked' },
      );
    } finally {
      await session.close();
    }
    process.stdout.write('SCENARIO_14_OK');
  `, {
    nowMs,
    signedToken,
    keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
    caCert: tlsGood.certPem,
  });
  assert.equal(res14.status, 0, res14.stderr);
  assert.equal(res14.stdout, 'SCENARIO_14_OK');
});

test('Scenarios 16, 17 & 19: Strict separation of RS256 and legacy-emulator modes (no fallback), legacy backward compatibility, and zero network connections on disarmed/invalid startup', async () => {
  const nowMs = Date.now();
  const unsignedToken = createMockUserToken({
    sub: EXPECTED_SERVICE_UID,
    service: EXPECTED_SERVICE_CLAIM,
    environment: EXPECTED_ENVIRONMENT_CLAIM,
    exp: Math.floor((nowMs + 1_800_000) / 1000),
  }, PROJECT_ID);
  const badSigToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'kid-2026-a' },
    makeValidPayload(nowMs),
    untrustedSigner.privateKeyPem,
  );

  // Scenario 19: Disarmed startup and invalid mode/options open zero network connections.
  const beforeReqs = keyServerState.requests.length;
  let customCalls = 0;
  let fetchCalls = 0;
  const baseHandlers = {
    getCustomToken: async () => { customCalls++; return 'test-only-unused'; },
    authMockTransport: async () => { fetchCalls++; return Response.json({}); },
  };

  assert.throws(
    () => createOfflineAuthSession(makeArmedConfig({ enabled: false }), {
      ...baseHandlers,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: `https://localhost:${keyServerPort}/keys`, ca: tlsGood.certPem },
    }),
    { code: 'staging_writer_disarmed' },
  );
  assert.throws(
    () => createOfflineAuthSession(makeArmedConfig(), {
      ...baseHandlers,
      authVerificationMode: 'staging-cloud',
    }),
    { code: 'invalid_auth_verification_mode' },
  );
  // Scenario 16: Passing a mock verifyToken callback in RS256 mode is forbidden at construction.
  assert.throws(
    () => createOfflineAuthSession(makeArmedConfig(), {
      ...baseHandlers,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      verifyToken: async () => true,
      rs256: { keySourceUrl: `https://localhost:${keyServerPort}/keys`, ca: tlsGood.certPem },
    }),
    { code: 'verify_callback_forbidden_in_rs256_mode' },
  );
  assert.throws(
    () => createOfflineAuthSession(makeArmedConfig(), {
      ...baseHandlers,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: `https://localhost:${keyServerPort}/keys` },
    }),
    { code: 'missing_rs256_trust_anchor' },
  );
  // Genuine Google signing-key URL is rejected fail-closed before any network connection.
  assert.throws(
    () => createOfflineAuthSession(makeArmedConfig(), {
      ...baseHandlers,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: OFFICIAL_GOOGLE_X509_URL, ca: tlsGood.certPem },
    }),
    { code: 'external_network_forbidden' },
  );
  // Passing rs256 options in legacy-emulator mode is rejected fail-closed.
  assert.throws(
    () => createOfflineAuthSession(makeArmedConfig(), {
      ...baseHandlers,
      verifyToken: async () => true,
      rs256: { keySourceUrl: `https://localhost:${keyServerPort}/keys`, ca: tlsGood.certPem },
    }),
    { code: 'rs256_options_require_rs256_mode' },
  );
  assert.equal(customCalls, 0);
  assert.equal(fetchCalls, 0);
  assert.equal(keyServerState.requests.length, beforeReqs);

  // Scenario 16 (runtime): After RS256 failure, retrying with an unsigned alg:none token still fails closed (no fallback).
  const res16 = await runRs256Child(`
    let candidate = P.badSigToken;
    const rsSession = createOfflineAuthSession(makeConfig(), {
      clock: () => P.nowMs,
      authVerificationMode: AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256,
      rs256: { keySourceUrl: P.keyUrl, ca: P.caCert },
      getCustomToken: async () => 'test-only-s16',
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          return Response.json({ idToken: candidate, refreshToken: 'test-only-rs256-refresh-tok', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        return Response.json({ users: [{ localId: 'phase7-ingress' }] });
      },
    });
    try {
      await assert.rejects(() => rsSession.getToken(), { code: 'credential_unavailable' });
      assert.equal(rsSession.rs256Diagnostics().lastRejectionCode, 'invalid_signature');

      // Attempt fallback to unsigned alg:none token in the same RS256 session -> rejected!
      candidate = P.unsignedToken;
      rsSession.invalidate();
      await assert.rejects(() => rsSession.getToken(), { code: 'credential_unavailable' });
      assert.equal(rsSession.rs256Diagnostics().lastRejectionCode, 'invalid_token_algorithm');
      assert.equal(rsSession.rs256Diagnostics().tokensAdmitted, 0);
    } finally {
      await rsSession.close();
    }
    process.stdout.write('SCENARIO_16_OK');
  `, {
    nowMs,
    unsignedToken,
    badSigToken,
    keyUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
    caCert: tlsGood.certPem,
  });
  assert.equal(res16.status, 0, res16.stderr);
  assert.equal(res16.stdout, 'SCENARIO_16_OK');

  // Scenario 17: Legacy emulator mode (default) remains backward-compatible in a fresh child process.
  const res17 = await runRs256Child(`
    const legacySession = createOfflineAuthSession(makeConfig(), {
      clock: () => P.nowMs,
      getCustomToken: async () => 'test-only-s17',
      verifyToken: async lease => ({ verified: lease.token === P.unsignedToken }),
      authMockTransport: async target => {
        const u = new URL(target);
        if (u.pathname === '/v1/accounts:signInWithCustomToken') {
          return Response.json({ idToken: P.unsignedToken, refreshToken: 'test-only-rs256-refresh-tok', expiresIn: '1800', localId: 'phase7-ingress' });
        }
        return Response.json({ users: [{ localId: 'phase7-ingress' }] });
      },
    });
    try {
      assert.equal(legacySession.authVerificationMode, 'legacy-emulator');
      assert.equal(legacySession.trustBoundary.syntheticRs256SignatureVerified, false);
      assert.equal(legacySession.trustBoundary.cryptographicVerification, false);
      assert.equal(legacySession.trustBoundary.realStagingPermitted, false);
      assert.equal(await legacySession.getToken(), P.unsignedToken);
    } finally {
      await legacySession.close();
    }
    process.stdout.write('SCENARIO_17_OK');
  `, {
    nowMs,
    unsignedToken,
  });
  assert.equal(res17.status, 0, res17.stderr);
  assert.equal(res17.stdout, 'SCENARIO_17_OK');
});
