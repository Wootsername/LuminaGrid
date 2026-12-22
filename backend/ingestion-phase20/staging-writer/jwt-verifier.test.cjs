'use strict';

// Offline-only cryptographic verification test suite for jwt-verifier.cjs (Phase 20K, Gate A, Part 1).
// Uses locally generated RSA-2048 keys and controlled loopback HTTPS fixtures ONLY.
// Zero Google or Firebase network access. Synthetic RSA tests do NOT prove Google-key verification.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const {
  JwtVerifierError,
  OFFICIAL_GOOGLE_X509_URL,
  OFFICIAL_GOOGLE_JWKS_URL,
  MAX_TOKEN_BYTES,
  isApprovedCloudKeySourceUrl,
  createLoopbackHttpsKeyFetcher,
  createOfflineRs256Verifier,
} = require('./jwt-verifier.cjs');

const WINDOWS_OPENSSL = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const PROJECT_ID = 'demo-luminagrid-phase20k';
const BASE_NOW_MS = Date.now();
const BASE_NOW_SEC = Math.floor(BASE_NOW_MS / 1000);

function generateRsaKeyPairAndSelfSignedCert(cn, san = 'DNS:localhost,IP:127.0.0.1') {
  const openssl = process.platform === 'win32' ? WINDOWS_OPENSSL : 'openssl';
  if (process.platform === 'win32' && !fs.existsSync(openssl)) {
    throw new Error('Required native MinGW OpenSSL binary not found');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'LuminaGrid-Phase20K-RSA-'));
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
    const keyPem = fs.readFileSync(keyPath, 'utf8');
    const certPem = fs.readFileSync(certPath, 'utf8');
    const privateKey = crypto.createPrivateKey(keyPem);
    const publicKey = crypto.createPublicKey(certPem);
    const jwk = publicKey.export({ format: 'jwk' });
    return { keyPem, certPem, privateKey, publicKey, jwk };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function signRs256Jwt(header, payload, privateKey) {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.sign('rsa-sha256', Buffer.from(`${h}.${p}`, 'ascii'), privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function validClaims(overrides = {}, nowSec = BASE_NOW_SEC) {
  return {
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    sub: 'phase7-ingress',
    user_id: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    iat: nowSec - 30,
    auth_time: nowSec - 60,
    exp: nowSec + 1800,
    ...overrides,
  };
}

let key1;
let key2;
let tlsGood;
let tlsWrongHost;
let keyServer;
let wrongHostServer;
let keyServerPort;
let wrongHostPort;
let serverHandler;

before(async () => {
  key1 = generateRsaKeyPairAndSelfSignedCert('synthetic-signing-key-1');
  key2 = generateRsaKeyPairAndSelfSignedCert('synthetic-signing-key-2');
  tlsGood = generateRsaKeyPairAndSelfSignedCert('localhost', 'DNS:localhost,IP:127.0.0.1');
  tlsWrongHost = generateRsaKeyPairAndSelfSignedCert('wrong-host.invalid', 'DNS:wrong-host.invalid');

  serverHandler = (_req, res) => {
    const body = JSON.stringify({ 'kid-1': key1.certPem });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=120',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  };

  keyServer = https.createServer(
    { key: tlsGood.keyPem, cert: tlsGood.certPem, minVersion: 'TLSv1.2' },
    (req, res) => serverHandler(req, res),
  );
  keyServer.listen(0, '127.0.0.1');
  await once(keyServer, 'listening');
  keyServerPort = keyServer.address().port;

  wrongHostServer = https.createServer(
    { key: tlsWrongHost.keyPem, cert: tlsWrongHost.certPem, minVersion: 'TLSv1.2' },
    (req, res) => serverHandler(req, res),
  );
  wrongHostServer.listen(0, '127.0.0.1');
  await once(wrongHostServer, 'listening');
  wrongHostPort = wrongHostServer.address().port;
});

after(async () => {
  keyServer?.closeAllConnections?.();
  wrongHostServer?.closeAllConnections?.();
  if (keyServer) await new Promise(r => keyServer.close(r));
  if (wrongHostServer) await new Promise(r => wrongHostServer.close(r));
});

function makeVerifier(overrides = {}) {
  return createOfflineRs256Verifier({
    enabled: true,
    mode: 'offline-synthetic',
    projectId: PROJECT_ID,
    keySourceUrl: `https://localhost:${keyServerPort}/robot/v1/metadata/x509/synthetic`,
    fetchKeys: createLoopbackHttpsKeyFetcher({ ca: tlsGood.certPem }),
    clock: () => BASE_NOW_MS,
    ...overrides,
  });
}

test('1: valid RS256 signed Firebase-shaped ID token verifies cleanly (X.509 map and JWK Set)', async () => {
  // A. X.509 PEM certificate map over local loopback HTTPS
  serverHandler = (_req, res) => {
    const body = JSON.stringify({ 'kid-1': key1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };
  const verifier = makeVerifier();
  try {
    const token = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'kid-1' }, validClaims(), key1.privateKey);
    const result = await verifier.verify(token);
    assert.equal(result.verified, true);
    assert.equal(result.alg, 'RS256');
    assert.equal(result.kid, 'kid-1');
    assert.equal(result.sub, 'phase7-ingress');
    assert.equal(result.service, 'telemetry-ingress');
    assert.equal(result.environment, 'phase7-staging');
    assert.equal(result.trustBoundary.cryptographicSignatureVerified, true);
    assert.equal(result.trustBoundary.genuineGoogleKeys, false);
    assert.equal(result.trustBoundary.revocationChecked, false);
    assert.equal(result.trustBoundary.realStagingPermitted, false);
  } finally {
    verifier.close();
  }

  // B. JWK Set format over local loopback HTTPS
  serverHandler = (_req, res) => {
    const body = JSON.stringify({
      keys: [{ ...key1.jwk, kid: 'kid-jwk-1', use: 'sig', alg: 'RS256' }],
    });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };
  const jwkVerifier = makeVerifier();
  try {
    const token = signRs256Jwt({ alg: 'RS256', kid: 'kid-jwk-1' }, validClaims(), key1.privateKey);
    const result = await jwkVerifier.verify(token);
    assert.equal(result.verified, true);
    assert.equal(result.kid, 'kid-jwk-1');
  } finally {
    jwkVerifier.close();
  }
});

test('2, 3 & 6: invalid signature, modified payload after signing, and wrong public key for kid are rejected', async () => {
  serverHandler = (_req, res) => {
    const body = JSON.stringify({ 'kid-1': key1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };
  const verifier = makeVerifier();
  try {
    const valid = signRs256Jwt({ alg: 'RS256', kid: 'kid-1' }, validClaims(), key1.privateKey);
    const [h, p, s] = valid.split('.');

    // 2. Invalid signature (flip byte in signature)
    const sigBuf = Buffer.from(s, 'base64url');
    sigBuf[0] ^= 0xff;
    await assert.rejects(() => verifier.verify(`${h}.${p}.${sigBuf.toString('base64url')}`), { code: 'invalid_signature' });

    // 3. Modified payload after signing
    const tamperedPayload = Buffer.from(JSON.stringify(validClaims({ service: 'telemetry-ingress', extra: 1 }))).toString('base64url');
    await assert.rejects(() => verifier.verify(`${h}.${tamperedPayload}.${s}`), { code: 'invalid_signature' });

    // 6. Correct kid ('kid-1') signed with key2 while server serves key1 for 'kid-1'
    const wrongKeyToken = signRs256Jwt({ alg: 'RS256', kid: 'kid-1' }, validClaims(), key2.privateKey);
    await assert.rejects(() => verifier.verify(wrongKeyToken), { code: 'invalid_signature' });
  } finally {
    verifier.close();
  }
});

test('4 & 5: alg none, unexpected algorithms, and missing/malformed/unknown kid are rejected', async () => {
  serverHandler = (_req, res) => {
    const body = JSON.stringify({ 'kid-1': key1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };
  const verifier = makeVerifier();
  try {
    const p = Buffer.from(JSON.stringify(validClaims())).toString('base64url');
    const fakeSig = Buffer.alloc(32, 0xaa).toString('base64url');

    // 4. alg: none, HS256, RS384, missing alg
    for (const alg of ['none', 'HS256', 'RS384', 'ES256', undefined]) {
      const hdr = alg === undefined ? { kid: 'kid-1' } : { alg, kid: 'kid-1' };
      const h = Buffer.from(JSON.stringify(hdr)).toString('base64url');
      await assert.rejects(() => verifier.verify(`${h}.${p}.${fakeSig}`), { code: 'unsupported_algorithm' });
    }

    // 5. Missing, malformed, or unknown kid
    const noKid = signRs256Jwt({ alg: 'RS256' }, validClaims(), key1.privateKey);
    await assert.rejects(() => verifier.verify(noKid), { code: 'invalid_kid' });

    const badKid = signRs256Jwt({ alg: 'RS256', kid: '../bad/kid' }, validClaims(), key1.privateKey);
    await assert.rejects(() => verifier.verify(badKid), { code: 'invalid_kid' });

    const unknownKid = signRs256Jwt({ alg: 'RS256', kid: 'kid-does-not-exist' }, validClaims(), key1.privateKey);
    await assert.rejects(() => verifier.verify(unknownKid), { code: 'unknown_kid' });
  } finally {
    verifier.close();
  }
});

test('7, 8, 9 & 10: custom tokens, wrong audience, issuer, subject, service, environment, or device claims are rejected', async () => {
  serverHandler = (_req, res) => {
    const body = JSON.stringify({ 'kid-1': key1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };
  const verifier = makeVerifier();
  try {
    const cases = [
      ['Firebase custom token shape', {
        aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
        iss: 'firebase-adminsdk@demo.iam.gserviceaccount.com',
        sub: 'firebase-adminsdk@demo.iam.gserviceaccount.com',
        uid: 'phase7-ingress',
        iat: BASE_NOW_SEC - 10,
        exp: BASE_NOW_SEC + 1800,
      }, 'custom_token_rejected'],
      ['wrong audience', validClaims({ aud: 'demo-other-project' }), 'invalid_audience'],
      ['production audience', validClaims({ aud: 'luminagrid-cf8c4' }), 'invalid_audience'],
      ['wrong issuer', validClaims({ iss: 'https://securetoken.google.com/demo-other-project' }), 'invalid_issuer'],
      ['wrong subject', validClaims({ sub: 'other-user' }), 'invalid_service_identity'],
      ['empty subject', validClaims({ sub: '' }), 'invalid_subject'],
      ['mismatched user_id', validClaims({ user_id: 'other-user' }), 'invalid_service_identity'],
      ['wrong service claim', validClaims({ service: 'wrong-service' }), 'invalid_service_purpose'],
      ['wrong environment', validClaims({ environment: 'production' }), 'unauthorized_environment'],
      ['device=true claim', validClaims({ device: true }), 'device_token_identity_forbidden'],
      ['device_id claim', validClaims({ device_id: 'node001' }), 'device_token_identity_forbidden'],
      ['logical_node claim', validClaims({ logical_node: 'node001' }), 'device_token_identity_forbidden'],
    ];

    for (const [label, payload, expectedCode] of cases) {
      const token = signRs256Jwt({ alg: 'RS256', kid: 'kid-1' }, payload, key1.privateKey);
      await assert.rejects(
        () => verifier.verify(token),
        err => err instanceof JwtVerifierError && err.code === expectedCode,
        `Expected ${label} to fail with ${expectedCode}`,
      );
    }
  } finally {
    verifier.close();
  }
});

test('11, 12 & 13: expired token, future iat/auth_time, and missing/invalid timestamps are rejected', async () => {
  serverHandler = (_req, res) => {
    const body = JSON.stringify({ 'kid-1': key1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };
  const verifier = makeVerifier({ clockSkewMs: 5000 });
  try {
    const cases = [
      ['expired token', validClaims({ exp: BASE_NOW_SEC - 1 }), 'token_expired'],
      ['future iat', validClaims({ iat: BASE_NOW_SEC + 30 }), 'future_iat'],
      ['future auth_time', validClaims({ auth_time: BASE_NOW_SEC + 30 }), 'future_auth_time'],
      ['missing exp', (() => { const c = validClaims(); delete c.exp; return c; })(), 'invalid_exp'],
      ['string iat', validClaims({ iat: String(BASE_NOW_SEC - 10) }), 'invalid_iat'],
      ['float auth_time', validClaims({ auth_time: BASE_NOW_SEC - 10.5 }), 'invalid_auth_time'],
      ['missing auth_time', (() => { const c = validClaims(); delete c.auth_time; return c; })(), 'invalid_auth_time'],
      ['excessive >1h lifetime', validClaims({ exp: BASE_NOW_SEC + 7200 }), 'excessive_token_lifetime'],
    ];

    for (const [label, payload, expectedCode] of cases) {
      const token = signRs256Jwt({ alg: 'RS256', kid: 'kid-1' }, payload, key1.privateKey);
      await assert.rejects(
        () => verifier.verify(token),
        err => err instanceof JwtVerifierError && err.code === expectedCode,
        `Expected ${label} to fail with ${expectedCode}`,
      );
    }
  } finally {
    verifier.close();
  }
});

test('14 & 15: malformed JWT, invalid base64url, oversized token, and oversized key response are rejected', async () => {
  serverHandler = (_req, res) => {
    const body = JSON.stringify({ 'kid-1': key1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };
  const verifier = makeVerifier();
  try {
    await assert.rejects(() => verifier.verify(''), { code: 'malformed_jwt' });
    await assert.rejects(() => verifier.verify('a.b'), { code: 'malformed_jwt' });
    await assert.rejects(() => verifier.verify('a.b.c.d'), { code: 'malformed_jwt' });
    await assert.rejects(() => verifier.verify('a.b.'), { code: 'invalid_base64url' });
    await assert.rejects(() => verifier.verify('not+valid/b64.eyJ4IjoxfQ.AAAA'), { code: 'invalid_base64url' });
    // Non-canonical trailing base64url bits
    await assert.rejects(() => verifier.verify('eyJhIjoxfR.eyJiIjoxfQ.AAAA'), { code: 'invalid_base64url' });
    // Oversized token > 8192 bytes
    await assert.rejects(() => verifier.verify('a'.repeat(MAX_TOKEN_BYTES + 1)), { code: 'token_too_large' });
  } finally {
    verifier.close();
  }

  // 15B. Oversized key response rejected by loopback HTTPS fetcher
  serverHandler = (_req, res) => {
    const huge = JSON.stringify({ 'kid-1': key1.certPem, pad: 'x'.repeat(80_000) });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' });
    res.end(huge);
  };
  const capVerifier = makeVerifier({
    maxResponseBytes: 4096,
    fetchKeys: createLoopbackHttpsKeyFetcher({ ca: tlsGood.certPem, maxResponseBytes: 4096 }),
  });
  try {
    const token = signRs256Jwt({ alg: 'RS256', kid: 'kid-1' }, validClaims(), key1.privateKey);
    await assert.rejects(() => capVerifier.verify(token), { code: 'key_response_too_large' });
  } finally {
    capVerifier.close();
  }
});

test('16, 17 & 18: Cache-Control cache hit, cache expiry + key rotation, expired cache failure, and single unknown-kid refresh', async () => {
  let nowMs = BASE_NOW_MS;
  let activeKeyMap = { 'kid-1': key1.certPem };
  let failNextFetch = false;
  let serverFetches = 0;

  serverHandler = (_req, res) => {
    serverFetches++;
    if (failNextFetch) {
      res.writeHead(503);
      res.end('unavailable');
      return;
    }
    const body = JSON.stringify(activeKeyMap);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' });
    res.end(body);
  };

  const verifier = makeVerifier({ clock: () => nowMs });
  try {
    const tok1 = signRs256Jwt({ alg: 'RS256', kid: 'kid-1' }, validClaims({}, Math.floor(nowMs / 1000)), key1.privateKey);
    const tok2 = signRs256Jwt({ alg: 'RS256', kid: 'kid-2' }, validClaims({}, Math.floor(nowMs / 1000)), key2.privateKey);

    // 16. First verify fetches once; second verify hits cache (zero extra fetch)
    assert.equal((await verifier.verify(tok1)).kid, 'kid-1');
    assert.equal((await verifier.verify(tok1)).kid, 'kid-1');
    assert.equal(serverFetches, 1);
    assert.equal(verifier.stats().cacheHits, 1);

    // 18. Unknown kid ('kid-2') while cache still valid triggers ONE bounded refresh and succeeds after rotation
    activeKeyMap = { 'kid-1': key1.certPem, 'kid-2': key2.certPem };
    assert.equal((await verifier.verify(tok2)).kid, 'kid-2');
    assert.equal(serverFetches, 2);
    assert.equal(verifier.stats().unknownKidRefreshes, 1);

    // Still-unknown kid triggers ONE refresh and then fails closed with unknown_kid
    const tokUnknown = signRs256Jwt({ alg: 'RS256', kid: 'kid-999' }, validClaims({}, Math.floor(nowMs / 1000)), key2.privateKey);
    await assert.rejects(() => verifier.verify(tokUnknown), { code: 'unknown_kid' });
    assert.equal(serverFetches, 3);

    // 17. Advance past max-age=60s -> cache expires; when server fails, verifier MUST NOT use expired cache
    nowMs += 65_000;
    failNextFetch = true;
    const tok2Later = signRs256Jwt({ alg: 'RS256', kid: 'kid-2' }, validClaims({}, Math.floor(nowMs / 1000)), key2.privateKey);
    await assert.rejects(() => verifier.verify(tok2Later), { code: 'key_fetch_http_error' });

    // Once server recovers with rotated key-2 only, verification succeeds with fresh key cache
    failNextFetch = false;
    activeKeyMap = { 'kid-2': key2.certPem };
    assert.equal((await verifier.verify(tok2Later)).kid, 'kid-2');
  } finally {
    verifier.close();
  }
});

test('19, 20 & 21: key endpoint timeout, network failure, untrusted CA, wrong hostname, and HTTP redirect are rejected', async () => {
  const token = signRs256Jwt({ alg: 'RS256', kid: 'kid-1' }, validClaims(), key1.privateKey);

  // 19A. Stalled signing-key endpoint hits bounded timeout
  const stalledSockets = [];
  serverHandler = (req, _res) => { stalledSockets.push(req.socket); };
  const timeoutVerifier = makeVerifier({ fetchTimeoutMs: 120 });
  try {
    const t0 = Date.now();
    await assert.rejects(() => timeoutVerifier.verify(token), { code: 'key_fetch_timeout' });
    assert.ok(Date.now() - t0 < 1500);
  } finally {
    timeoutVerifier.close();
    for (const s of stalledSockets) s.destroy();
  }

  // 19B. Network failure (injected fetch throws)
  const netErrVerifier = makeVerifier({ fetchKeys: async () => { throw new Error('simulated_econnrefused'); } });
  try {
    await assert.rejects(() => netErrVerifier.verify(token), { code: 'key_fetch_failed' });
  } finally {
    netErrVerifier.close();
  }

  // 20A. Untrusted self-signed CA (no CA supplied to loopback HTTPS fetcher)
  serverHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' });
    res.end(JSON.stringify({ 'kid-1': key1.certPem }));
  };
  const untrustedVerifier = makeVerifier({ fetchKeys: createLoopbackHttpsKeyFetcher() });
  try {
    await assert.rejects(() => untrustedVerifier.verify(token), { code: 'tls_certificate_untrusted' });
  } finally {
    untrustedVerifier.close();
  }

  // 20B. Trusted CA with mismatched hostname (wrong-host.invalid served for localhost)
  const wrongHostVerifier = makeVerifier({
    keySourceUrl: `https://localhost:${wrongHostPort}/robot/v1/metadata/x509/synthetic`,
    fetchKeys: createLoopbackHttpsKeyFetcher({ ca: tlsWrongHost.certPem }),
  });
  try {
    await assert.rejects(() => wrongHostVerifier.verify(token), { code: 'tls_hostname_mismatch' });
  } finally {
    wrongHostVerifier.close();
  }

  // 20C. Disabling TLS verification in fetcher constructor is refused
  assert.throws(() => createLoopbackHttpsKeyFetcher({ rejectUnauthorized: false }), { code: 'insecure_tls_forbidden' });

  // 21. HTTP 302 redirect on signing-key endpoint is rejected
  serverHandler = (_req, res) => {
    res.writeHead(302, { Location: 'https://evil.example.invalid/keys' });
    res.end();
  };
  const redirectVerifier = makeVerifier();
  try {
    await assert.rejects(() => redirectVerifier.verify(token), { code: 'key_fetch_redirect_forbidden' });
  } finally {
    redirectVerifier.close();
  }
});

test('22, 23 & 24: disarmed/missing config, production rejection, real external URL refusal, shutdown, and zero secret leakage', async () => {
  // Official Google URL helper check (reference metadata only — blocked in offline mode)
  assert.equal(isApprovedCloudKeySourceUrl(OFFICIAL_GOOGLE_X509_URL), true);
  assert.equal(isApprovedCloudKeySourceUrl(OFFICIAL_GOOGLE_JWKS_URL), true);
  assert.equal(isApprovedCloudKeySourceUrl('https://evil.example.invalid/keys'), false);

  // 22. Missing config, unexpected keys, unsupported mode, production project ID
  assert.throws(() => createOfflineRs256Verifier(null), { code: 'missing_config' });
  assert.throws(() => createOfflineRs256Verifier({ enabled: true, mode: 'offline-synthetic', projectId: PROJECT_ID, keySourceUrl: `https://localhost:${keyServerPort}/k`, fetchKeys: async () => ({}), extra: 1 }), { code: 'unexpected_config_key' });
  assert.throws(() => createOfflineRs256Verifier({ enabled: true, mode: 'staging-cloud', projectId: PROJECT_ID, keySourceUrl: OFFICIAL_GOOGLE_X509_URL, fetchKeys: async () => ({}) }), { code: 'unsupported_mode' });
  assert.throws(() => createOfflineRs256Verifier({ enabled: true, mode: 'offline-synthetic', projectId: 'luminagrid-cf8c4', keySourceUrl: `https://localhost:${keyServerPort}/k`, fetchKeys: async () => ({}) }), { code: 'production_firebase_forbidden' });
  assert.throws(() => createOfflineRs256Verifier({ enabled: true, mode: 'offline-synthetic', projectId: PROJECT_ID, keySourceUrl: `https://localhost:${keyServerPort}/k` }), { code: 'missing_key_fetcher' });

  // 23. Refusal of real Google signing-key endpoint and arbitrary external URLs in offline mode
  assert.throws(() => createOfflineRs256Verifier({ enabled: true, mode: 'offline-synthetic', projectId: PROJECT_ID, keySourceUrl: OFFICIAL_GOOGLE_X509_URL, fetchKeys: async () => ({}) }), { code: 'external_network_forbidden' });
  assert.throws(() => createOfflineRs256Verifier({ enabled: true, mode: 'offline-synthetic', projectId: PROJECT_ID, keySourceUrl: 'https://example.invalid/keys', fetchKeys: async () => ({}) }), { code: 'external_network_forbidden' });
  const loopbackFetcher = createLoopbackHttpsKeyFetcher({ ca: tlsGood.certPem });
  assert.throws(() => loopbackFetcher(OFFICIAL_GOOGLE_X509_URL), { code: 'external_network_forbidden' });

  // 22B. Disarmed by default refuses verify() with zero key fetches
  let fetchCalled = 0;
  const disarmed = makeVerifier({ enabled: false, fetchKeys: async () => { fetchCalled++; return {}; } });
  const token = signRs256Jwt({ alg: 'RS256', kid: 'kid-1' }, validClaims(), key1.privateKey);
  await assert.rejects(() => disarmed.verify(token), { code: 'verifier_disarmed' });
  assert.equal(fetchCalled, 0);
  disarmed.close();

  // 24. Shutdown, cleanup, and zero secret leakage in sanitized logs
  serverHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(JSON.stringify({ 'kid-1': key1.certPem }));
  };
  const logs = [];
  const verifier = makeVerifier({ logger: ev => logs.push(ev) });
  assert.equal((await verifier.verify(token)).verified, true);
  verifier.close();
  assert.equal(verifier.isClosed(), true);
  await assert.rejects(() => verifier.verify(token), { code: 'verifier_closed' });

  const serializedLogs = JSON.stringify(logs);
  assert.ok(logs.length >= 3);
  assert.ok(logs.every(e => Object.keys(e).join(',') === 'event'));
  assert.ok(!serializedLogs.includes(token));
  assert.ok(!serializedLogs.includes('BEGIN CERTIFICATE'));
  assert.ok(!serializedLogs.includes('BEGIN PRIVATE KEY'));
});
