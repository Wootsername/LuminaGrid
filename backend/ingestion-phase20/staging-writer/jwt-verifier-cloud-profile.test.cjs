'use strict';

// Phase 20K Gate A Part 3B: Offline Cloud Signing-Key Verification Profile Test Suite.
//
// Validates that jwt-verifier.cjs recognizes ONLY Google's two official Firebase securetoken
// signing-key endpoints (X.509 map and JWK Set) in opt-in 'staging-cloud' mode over HTTPS
// port 443 with verified TLS (SNI/SAN 'www.googleapis.com'), while requiring an explicit
// offline/loopback-bound fetchKeys transport and making ZERO external network requests.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');

const {
  JwtVerifierError,
  OFFICIAL_GOOGLE_X509_URL,
  OFFICIAL_GOOGLE_JWKS_URL,
  OFFICIAL_GOOGLE_SIGNING_KEY_HOST,
  VERIFIER_MODES,
  REAL_STAGING_PERMITTED,
  ALLOWED_ALGORITHM,
  EXPECTED_SERVICE_UID,
  EXPECTED_SERVICE_CLAIM,
  EXPECTED_ENVIRONMENT_CLAIM,
  isApprovedCloudKeySourceUrl,
  validateOfflineKeySourceUrl,
  validateCloudKeySourceUrl,
  createLoopbackHttpsKeyFetcher,
  createMockedCloudHttpsKeyFetcher,
  createOfflineRs256Verifier,
} = require('./jwt-verifier.cjs');

const STAGING_PROJECT_ID = 'luminagrid-stg-p20k-01';
const DEMO_PROJECT_ID = 'demo-luminagrid-phase20k-jwt';
const BASE_NOW_SEC = Math.floor(Date.now() / 1000);
const BASE_NOW_MS = BASE_NOW_SEC * 1000;

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

function resolveOpenSslBinary() {
  const candidates = [
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'openssl',
  ];
  for (const candidate of candidates) {
    if (candidate === 'openssl' || fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error('OpenSSL binary not found for offline test certificate generation');
}

const OPENSSL_BIN = resolveOpenSslBinary();
const allocatedSecretBuffers = [];

function generateRsaKeyPairAndSelfSignedCert(commonName, sanExtension = 'DNS:www.googleapis.com', days = 2) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luminagrid-p20k-p3b-cert-'));
  const keyPath = path.join(tmpDir, 'key.pem');
  const certPath = path.join(tmpDir, 'cert.pem');
  try {
    execFileSync(
      OPENSSL_BIN,
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyPath, '-out', certPath,
        '-days', String(days),
        '-subj', `/CN=${commonName}`,
        '-addext', `subjectAltName=${sanExtension}`,
      ],
      { stdio: 'pipe' },
    );
    const keyBuf = fs.readFileSync(keyPath);
    allocatedSecretBuffers.push(keyBuf);
    const keyPem = keyBuf.toString('utf8');
    const certPem = fs.readFileSync(certPath, 'utf8');
    const privateKey = crypto.createPrivateKey(keyPem);
    const publicKey = crypto.createPublicKey(certPem);
    const jwk = publicKey.export({ format: 'jwk' });
    return { keyPem, certPem, privateKey, publicKey, jwk };
  } finally {
    try {
      if (fs.existsSync(keyPath)) {
        const len = fs.statSync(keyPath).size;
        fs.writeFileSync(keyPath, Buffer.alloc(len, 0));
      }
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function signRs256Jwt(header, payload, privateKey) {
  const h = b64urlJson(header);
  const p = b64urlJson(payload);
  const signingInput = Buffer.from(`${h}.${p}`, 'ascii');
  const sig = crypto.sign('rsa-sha256', signingInput, privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function validCloudClaims(overrides = {}) {
  return {
    iss: `https://securetoken.google.com/${STAGING_PROJECT_ID}`,
    aud: STAGING_PROJECT_ID,
    sub: EXPECTED_SERVICE_UID,
    user_id: EXPECTED_SERVICE_UID,
    service: EXPECTED_SERVICE_CLAIM,
    environment: EXPECTED_ENVIRONMENT_CLAIM,
    iat: BASE_NOW_SEC - 30,
    auth_time: BASE_NOW_SEC - 30,
    exp: BASE_NOW_SEC + 1800,
    ...overrides,
  };
}

let signingKey1;
let signingKey2;
let tlsGoogleSan;
let tlsWrongSan;
let tlsUntrustedCa;
let cloudMockServer;
let wrongSanServer;
let cloudMockPort;
let wrongSanPort;
let cloudServerHandler;

before(async () => {
  signingKey1 = generateRsaKeyPairAndSelfSignedCert('synthetic-cloud-profile-key-1', 'DNS:www.googleapis.com');
  signingKey2 = generateRsaKeyPairAndSelfSignedCert('synthetic-cloud-profile-key-2', 'DNS:www.googleapis.com');
  tlsGoogleSan = generateRsaKeyPairAndSelfSignedCert('www.googleapis.com', 'DNS:www.googleapis.com');
  tlsWrongSan = generateRsaKeyPairAndSelfSignedCert('wrong-host.invalid', 'DNS:wrong-host.invalid');
  tlsUntrustedCa = generateRsaKeyPairAndSelfSignedCert('untrusted-local-ca.invalid', 'DNS:untrusted-local-ca.invalid');

  cloudServerHandler = (req, res) => {
    const body = req.url === '/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
      ? JSON.stringify({ keys: [{ ...signingKey1.jwk, kid: 'cloud-jwk-1', use: 'sig', alg: 'RS256' }] })
      : JSON.stringify({ 'cloud-kid-1': signingKey1.certPem });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=120',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  };

  cloudMockServer = https.createServer(
    { key: tlsGoogleSan.keyPem, cert: tlsGoogleSan.certPem, minVersion: 'TLSv1.2' },
    (req, res) => cloudServerHandler(req, res),
  );
  cloudMockServer.listen(0, '127.0.0.1');
  await once(cloudMockServer, 'listening');
  cloudMockPort = cloudMockServer.address().port;

  wrongSanServer = https.createServer(
    { key: tlsWrongSan.keyPem, cert: tlsWrongSan.certPem, minVersion: 'TLSv1.2' },
    (req, res) => cloudServerHandler(req, res),
  );
  wrongSanServer.listen(0, '127.0.0.1');
  await once(wrongSanServer, 'listening');
  wrongSanPort = wrongSanServer.address().port;
});

after(async () => {
  cloudMockServer?.closeAllConnections?.();
  wrongSanServer?.closeAllConnections?.();
  if (cloudMockServer) await new Promise(r => cloudMockServer.close(r));
  if (wrongSanServer) await new Promise(r => wrongSanServer.close(r));
  for (const buf of allocatedSecretBuffers) {
    buf.fill(0);
  }
});

function makeCloudVerifier(overrides = {}) {
  return createOfflineRs256Verifier({
    enabled: true,
    mode: VERIFIER_MODES.STAGING_CLOUD,
    projectId: STAGING_PROJECT_ID,
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    fetchKeys: createMockedCloudHttpsKeyFetcher({
      ca: tlsGoogleSan.certPem,
      loopbackPort: cloudMockPort,
    }),
    clock: () => BASE_NOW_MS,
    ...overrides,
  });
}

test('1: exact Google signing-key URLs accepted as configured destinations in staging-cloud mode', () => {
  assert.equal(REAL_STAGING_PERMITTED, false);
  assert.equal(OFFICIAL_GOOGLE_SIGNING_KEY_HOST, 'www.googleapis.com');
  assert.equal(isApprovedCloudKeySourceUrl(OFFICIAL_GOOGLE_X509_URL), true);
  assert.equal(isApprovedCloudKeySourceUrl(OFFICIAL_GOOGLE_JWKS_URL), true);

  const parsedX509 = validateCloudKeySourceUrl(OFFICIAL_GOOGLE_X509_URL);
  assert.equal(parsedX509.href, OFFICIAL_GOOGLE_X509_URL);

  const parsedExplicit443 = validateCloudKeySourceUrl(
    'https://www.googleapis.com:443/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
  );
  assert.equal(parsedExplicit443.href, OFFICIAL_GOOGLE_X509_URL);

  const parsedJwks = validateCloudKeySourceUrl(OFFICIAL_GOOGLE_JWKS_URL);
  assert.equal(parsedJwks.href, OFFICIAL_GOOGLE_JWKS_URL);

  const v1 = makeCloudVerifier({ keySourceUrl: OFFICIAL_GOOGLE_X509_URL });
  const v2 = makeCloudVerifier({ keySourceUrl: OFFICIAL_GOOGLE_JWKS_URL });
  try {
    assert.equal(v1.mode, 'staging-cloud');
    assert.equal(v1.keySourceUrl, OFFICIAL_GOOGLE_X509_URL);
    assert.equal(v2.mode, 'staging-cloud');
    assert.equal(v2.keySourceUrl, OFFICIAL_GOOGLE_JWKS_URL);
  } finally {
    v1.close();
    v2.close();
  }
});

test('2: non-official URLs, alternate hosts, non-443 ports, query/fragments, userinfo, and forbidden project IDs rejected', () => {
  assert.throws(
    () => validateCloudKeySourceUrl('http://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'),
    { code: 'key_source_https_required' },
  );
  assert.throws(
    () => validateCloudKeySourceUrl('https://user:pass@www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'),
    { code: 'url_userinfo_forbidden' },
  );
  assert.throws(
    () => validateCloudKeySourceUrl(`${OFFICIAL_GOOGLE_X509_URL}?alt=json`),
    { code: 'key_source_query_or_fragment_forbidden' },
  );
  assert.throws(
    () => validateCloudKeySourceUrl(`${OFFICIAL_GOOGLE_X509_URL}#section`),
    { code: 'key_source_query_or_fragment_forbidden' },
  );
  assert.throws(
    () => validateCloudKeySourceUrl('https://www.googleapis.com:8443/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'),
    { code: 'invalid_key_source_port' },
  );
  assert.throws(
    () => validateCloudKeySourceUrl(`https://localhost:${cloudMockPort}/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com`),
    { code: 'unapproved_cloud_key_source_url' },
  );
  assert.throws(
    () => validateCloudKeySourceUrl('https://127.0.0.1/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'),
    { code: 'unapproved_cloud_key_source_url' },
  );
  assert.throws(
    () => validateCloudKeySourceUrl('https://googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'),
    { code: 'unapproved_cloud_key_source_url' },
  );
  assert.throws(
    () => validateCloudKeySourceUrl('https://www.googleapis.com/oauth2/v3/certs'),
    { code: 'unapproved_cloud_key_source_url' },
  );
  assert.throws(
    () => validateCloudKeySourceUrl('https://www.googleapis.com/robot/v1/metadata/x509/luminagrid-cf8c4@appspot.gserviceaccount.com'),
    { code: 'production_firebase_forbidden' },
  );

  // Production projectId rejected
  assert.throws(
    () => makeCloudVerifier({ projectId: 'luminagrid-cf8c4' }),
    { code: 'production_firebase_forbidden' },
  );

  // Emulator demo-* projectId rejected in staging-cloud mode
  assert.throws(
    () => makeCloudVerifier({ projectId: DEMO_PROJECT_ID }),
    { code: 'unsupported_mode' },
  );

  // Unknown mode rejected
  assert.throws(
    () => makeCloudVerifier({ mode: 'production-cloud' }),
    { code: 'unsupported_mode' },
  );
});

test('3: genuine external requests never executed; implicit fetch or external binding rejected fail-closed', () => {
  assert.throws(
    () => createOfflineRs256Verifier({
      enabled: true,
      mode: VERIFIER_MODES.STAGING_CLOUD,
      projectId: STAGING_PROJECT_ID,
      keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    }),
    { code: 'missing_key_fetcher' },
  );

  // Missing loopbackPort rejected with external_network_forbidden
  assert.throws(
    () => createMockedCloudHttpsKeyFetcher({ ca: tlsGoogleSan.certPem }),
    { code: 'external_network_forbidden' },
  );

  // Non-loopback host rejected with external_network_forbidden
  assert.throws(
    () => createMockedCloudHttpsKeyFetcher({
      ca: tlsGoogleSan.certPem,
      loopbackPort: cloudMockPort,
      loopbackHost: 'www.googleapis.com',
    }),
    { code: 'external_network_forbidden' },
  );

  // Missing CA rejected
  assert.throws(
    () => createMockedCloudHttpsKeyFetcher({ loopbackPort: cloudMockPort }),
    { code: 'missing_tls_trust_anchor' },
  );

  // rejectUnauthorized: false rejected
  assert.throws(
    () => createMockedCloudHttpsKeyFetcher({
      ca: tlsGoogleSan.certPem,
      loopbackPort: cloudMockPort,
      rejectUnauthorized: false,
    }),
    { code: 'insecure_tls_forbidden' },
  );

  // Non-www.googleapis.com servername rejected
  assert.throws(
    () => createMockedCloudHttpsKeyFetcher({
      ca: tlsGoogleSan.certPem,
      loopbackPort: cloudMockPort,
      servername: 'localhost',
    }),
    { code: 'invalid_tls_servername' },
  );
});

test('4: RS256 signature verification succeeds with synthetic RSA-2048 keys for both X.509 and JWKS official URLs', async () => {
  const requestedPaths = [];
  const requestedHosts = [];
  cloudServerHandler = (req, res) => {
    requestedPaths.push(req.url);
    requestedHosts.push(req.headers.host);
    const body = req.url === '/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
      ? JSON.stringify({ keys: [{ ...signingKey1.jwk, kid: 'cloud-jwk-1', use: 'sig', alg: 'RS256' }] })
      : JSON.stringify({ 'cloud-kid-1': signingKey1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };

  // A. Official Google X.509 URL
  const x509Verifier = makeCloudVerifier({ keySourceUrl: OFFICIAL_GOOGLE_X509_URL });
  try {
    const token = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey1.privateKey);
    const result = await x509Verifier.verify(token);
    assert.equal(result.verified, true);
    assert.equal(result.alg, ALLOWED_ALGORITHM);
    assert.equal(result.kid, 'cloud-kid-1');
    assert.equal(result.aud, STAGING_PROJECT_ID);
    assert.equal(result.iss, `https://securetoken.google.com/${STAGING_PROJECT_ID}`);
    assert.equal(result.sub, EXPECTED_SERVICE_UID);
    assert.equal(result.service, EXPECTED_SERVICE_CLAIM);
    assert.equal(result.environment, EXPECTED_ENVIRONMENT_CLAIM);
    assert.equal(result.trustBoundary.cryptographicSignatureVerified, true);
    assert.equal(result.trustBoundary.keySource, 'offline-mocked-google-key-url-only');
    assert.equal(result.trustBoundary.genuineGoogleKeys, false);
    assert.equal(result.trustBoundary.revocationChecked, false);
    assert.equal(result.trustBoundary.realStagingPermitted, false);
    assert.equal(result.trustBoundary.externalNetworkPermitted, false);
    assert.deepEqual(x509Verifier.trustBoundary, result.trustBoundary);
  } finally {
    x509Verifier.close();
  }

  // B. Official Google JWKS URL
  const jwksVerifier = makeCloudVerifier({ keySourceUrl: OFFICIAL_GOOGLE_JWKS_URL });
  try {
    const token = signRs256Jwt({ alg: 'RS256', kid: 'cloud-jwk-1' }, validCloudClaims(), signingKey1.privateKey);
    const result = await jwksVerifier.verify(token);
    assert.equal(result.verified, true);
    assert.equal(result.kid, 'cloud-jwk-1');
    assert.equal(result.trustBoundary.genuineGoogleKeys, false);
    assert.equal(result.trustBoundary.realStagingPermitted, false);
  } finally {
    jwksVerifier.close();
  }

  assert.deepEqual(requestedPaths, [
    '/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
    '/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
  ]);
  assert.deepEqual(requestedHosts, ['www.googleapis.com', 'www.googleapis.com']);
});

test('5: invalid signature and altered payload rejection', async () => {
  const verifier = makeCloudVerifier();
  try {
    // Signed with signingKey2 while cloud endpoint serves signingKey1 under 'cloud-kid-1'
    const wrongKeyToken = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey2.privateKey);
    await assert.rejects(() => verifier.verify(wrongKeyToken), { code: 'invalid_signature' });

    // Tampered payload
    const validToken = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey1.privateKey);
    const [h, , s] = validToken.split('.');
    const tamperedPayload = b64urlJson(validCloudClaims({ sub: 'tampered-sub' }));
    await assert.rejects(() => verifier.verify(`${h}.${tamperedPayload}.${s}`), { code: 'invalid_signature' });
  } finally {
    verifier.close();
  }
});

test('6: wrong issuer, audience, UID, service, environment, custom-token, device-claim, and time-bound rejection', async () => {
  const verifier = makeCloudVerifier({ marginMs: 60_000 });
  try {
    const sign = claims => signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, claims, signingKey1.privateKey);

    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ iss: 'https://securetoken.google.com/other-stg-proj' }))),
      { code: 'invalid_issuer' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ aud: 'other-stg-proj' }))),
      { code: 'invalid_audience' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ aud: 'luminagrid-cf8c4' }))),
      { code: 'invalid_audience' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({
        aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
      }))),
      { code: 'custom_token_rejected' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ sub: 'node1-device' }))),
      { code: 'invalid_service_identity' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ user_id: 'node1-device' }))),
      { code: 'invalid_service_identity' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ service: 'wrong-service' }))),
      { code: 'invalid_service_purpose' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ environment: 'production' }))),
      { code: 'unauthorized_environment' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ device: true }))),
      { code: 'device_token_identity_forbidden' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ logical_node: 'Node1' }))),
      { code: 'device_token_identity_forbidden' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ exp: BASE_NOW_SEC - 1 }))),
      { code: 'token_expired' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ exp: BASE_NOW_SEC + 30 }))),
      { code: 'token_within_refresh_margin' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ iat: BASE_NOW_SEC + 60 }))),
      { code: 'future_iat' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ auth_time: BASE_NOW_SEC + 60 }))),
      { code: 'future_auth_time' },
    );
    await assert.rejects(
      () => verifier.verify(sign(validCloudClaims({ iat: BASE_NOW_SEC - 100, exp: BASE_NOW_SEC + 3601 }))),
      { code: 'excessive_token_lifetime' },
    );
  } finally {
    verifier.close();
  }
});

test('7: unknown key ID and invalid/<2048-bit signing key rejection', async () => {
  cloudServerHandler = (_req, res) => {
    const body = JSON.stringify({ 'cloud-kid-1': signingKey1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };
  const verifier = makeCloudVerifier();
  try {
    const unknownToken = signRs256Jwt({ alg: 'RS256', kid: 'non-existent-kid' }, validCloudClaims(), signingKey1.privateKey);
    await assert.rejects(() => verifier.verify(unknownToken), { code: 'unknown_kid' });
  } finally {
    verifier.close();
  }

  // Weak 1024-bit RSA JWK rejected with invalid_signing_key
  const { publicKey: weakPub, privateKey: weakPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const weakJwk = weakPub.export({ format: 'jwk' });
  const weakVerifier = makeCloudVerifier({
    keySourceUrl: OFFICIAL_GOOGLE_JWKS_URL,
    fetchKeys: async () => ({
      status: 200,
      cacheControl: 'public, max-age=120',
      body: JSON.stringify({ keys: [{ ...weakJwk, kid: 'weak-1024', use: 'sig', alg: 'RS256' }] }),
    }),
  });
  try {
    const weakToken = signRs256Jwt({ alg: 'RS256', kid: 'weak-1024' }, validCloudClaims(), weakPriv);
    await assert.rejects(() => weakVerifier.verify(weakToken), { code: 'invalid_signing_key' });
  } finally {
    weakVerifier.close();
  }
});

test('8: key rotation and cache expiration respect Cache-Control max-age and single unknown-kid refresh', async () => {
  let nowMs = BASE_NOW_MS;
  let activeKeySet = { 'cloud-kid-1': signingKey1.certPem };

  cloudServerHandler = (_req, res) => {
    const body = JSON.stringify(activeKeySet);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };

  const verifier = makeCloudVerifier({ clock: () => nowMs });
  try {
    const tok1 = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey1.privateKey);
    await verifier.verify(tok1);
    assert.equal(verifier.stats().keyFetches, 1);
    assert.equal(verifier.stats().cacheHits, 0);

    // Second verify before 120s cache expiry hits cache
    nowMs += 60_000;
    await verifier.verify(tok1);
    assert.equal(verifier.stats().keyFetches, 1);
    assert.equal(verifier.stats().cacheHits, 1);

    // Key rotation to cloud-kid-2 while cache is still fresh triggers exactly ONE unknown-kid refresh
    activeKeySet = { 'cloud-kid-1': signingKey1.certPem, 'cloud-kid-2': signingKey2.certPem };
    const tok2 = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-2' }, validCloudClaims(), signingKey2.privateKey);
    await verifier.verify(tok2);
    assert.equal(verifier.stats().keyFetches, 2);
    assert.equal(verifier.stats().unknownKidRefreshes, 1);

    // Advance past 120s cache window -> forces fresh key fetch
    nowMs += 121_000;
    await verifier.verify(tok2);
    assert.equal(verifier.stats().keyFetches, 3);
  } finally {
    verifier.close();
  }
});

test('9: stale cache rejection when fetching fails after cache expiry', async () => {
  let nowMs = BASE_NOW_MS;
  let statusToReturn = 200;

  cloudServerHandler = (_req, res) => {
    if (statusToReturn !== 200) {
      res.writeHead(statusToReturn, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'service_unavailable' }));
      return;
    }
    const body = JSON.stringify({ 'cloud-kid-1': signingKey1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' });
    res.end(body);
  };

  const verifier = makeCloudVerifier({ clock: () => nowMs });
  try {
    const tok = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey1.privateKey);
    await verifier.verify(tok);
    assert.equal(verifier.stats().keyFetches, 1);

    // Expire cache (61s > 60s max-age) and fail refresh with HTTP 503
    nowMs += 61_000;
    statusToReturn = 503;
    await assert.rejects(() => verifier.verify(tok), { code: 'key_fetch_http_error' });

    // Stale keys must NOT be reused on subsequent verify attempt either
    await assert.rejects(() => verifier.verify(tok), { code: 'key_fetch_http_error' });
  } finally {
    verifier.close();
  }
});

test('10: malformed X.509, malformed JWKS, expired cert, oversized response, and no-store Cache-Control handling', async () => {
  const tok = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey1.privateKey);

  // Malformed JSON
  const badJsonVerifier = makeCloudVerifier({
    fetchKeys: async () => ({ status: 200, cacheControl: 'max-age=60', body: '{not-json' }),
  });
  await assert.rejects(() => badJsonVerifier.verify(tok), { code: 'invalid_key_response' });
  badJsonVerifier.close();

  // Empty JWKS array
  const emptyJwksVerifier = makeCloudVerifier({
    keySourceUrl: OFFICIAL_GOOGLE_JWKS_URL,
    fetchKeys: async () => ({ status: 200, cacheControl: 'max-age=60', body: JSON.stringify({ keys: [] }) }),
  });
  await assert.rejects(() => emptyJwksVerifier.verify(tok), { code: 'invalid_key_response' });
  emptyJwksVerifier.close();

  // Malformed X.509 PEM
  const badX509Verifier = makeCloudVerifier({
    fetchKeys: async () => ({
      status: 200,
      cacheControl: 'max-age=60',
      body: JSON.stringify({ 'cloud-kid-1': '-----BEGIN CERTIFICATE-----\nINVALID\n-----END CERTIFICATE-----' }),
    }),
  });
  await assert.rejects(() => badX509Verifier.verify(tok), { code: 'invalid_signing_key' });
  badX509Verifier.close();

  // Expired X.509 certificate (clock advanced 10 days beyond 2-day cert validity)
  cloudServerHandler = (_req, res) => {
    const body = JSON.stringify({ 'cloud-kid-1': signingKey1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' });
    res.end(body);
  };
  const expiredCertVerifier = makeCloudVerifier({
    clock: () => BASE_NOW_MS + 10 * 86_400_000,
  });
  await assert.rejects(() => expiredCertVerifier.verify(tok), { code: 'expired_signing_certificate' });
  expiredCertVerifier.close();

  // Oversized response over loopback TLS
  cloudServerHandler = (_req, res) => {
    const oversized = JSON.stringify({ 'cloud-kid-1': signingKey1.certPem, padding: 'A'.repeat(4096) });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' });
    res.end(oversized);
  };
  const smallCapVerifier = makeCloudVerifier({
    maxResponseBytes: 512,
    fetchKeys: createMockedCloudHttpsKeyFetcher({
      ca: tlsGoogleSan.certPem,
      loopbackPort: cloudMockPort,
      maxResponseBytes: 512,
    }),
  });
  await assert.rejects(() => smallCapVerifier.verify(tok), { code: 'key_response_too_large' });
  smallCapVerifier.close();

  // Cache-Control: no-store forces re-fetch on every verify
  cloudServerHandler = (_req, res) => {
    const body = JSON.stringify({ 'cloud-kid-1': signingKey1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, max-age=120' });
    res.end(body);
  };
  const noStoreVerifier = makeCloudVerifier();
  try {
    await noStoreVerifier.verify(tok);
    await noStoreVerifier.verify(tok);
    assert.equal(noStoreVerifier.stats().keyFetches, 2);
    assert.equal(noStoreVerifier.stats().cacheHits, 0);
  } finally {
    noStoreVerifier.close();
  }
});

test('11: redirect, proxy env vars, untrusted TLS CA, and wrong TLS hostname SAN rejection', async () => {
  const tok = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey1.privateKey);

  // A. HTTP 302 redirect rejected
  cloudServerHandler = (_req, res) => {
    res.writeHead(302, { Location: OFFICIAL_GOOGLE_JWKS_URL });
    res.end();
  };
  const redirectVerifier = makeCloudVerifier();
  await assert.rejects(() => redirectVerifier.verify(tok), { code: 'key_fetch_redirect_forbidden' });
  redirectVerifier.close();

  // B. Restore 200 handler and test untrusted CA
  cloudServerHandler = (_req, res) => {
    const body = JSON.stringify({ 'cloud-kid-1': signingKey1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };
  const untrustedCaVerifier = makeCloudVerifier({
    fetchKeys: createMockedCloudHttpsKeyFetcher({
      ca: tlsUntrustedCa.certPem,
      loopbackPort: cloudMockPort,
    }),
  });
  await assert.rejects(() => untrustedCaVerifier.verify(tok), { code: 'tls_certificate_untrusted' });
  untrustedCaVerifier.close();

  // C. Wrong TLS hostname SAN (server presents cert for wrong-host.invalid while verifier requires www.googleapis.com)
  const wrongHostSanVerifier = makeCloudVerifier({
    fetchKeys: createMockedCloudHttpsKeyFetcher({
      ca: tlsWrongSan.certPem,
      loopbackPort: wrongSanPort,
    }),
  });
  await assert.rejects(() => wrongHostSanVerifier.verify(tok), { code: 'tls_hostname_mismatch' });
  wrongHostSanVerifier.close();

  // D. Proxy environment variable rejected
  const prevProxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8888';
  const proxyVerifier = makeCloudVerifier();
  try {
    await assert.rejects(() => proxyVerifier.verify(tok), { code: 'unsafe_runtime_env' });
  } finally {
    if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevProxy;
    proxyVerifier.close();
  }
});

test('12: bounded fetch timeout and aborted-fetch on verifier.close() behavior', async () => {
  const tok = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey1.privateKey);

  // A. Bounded fetch timeout
  cloudServerHandler = (_req, _res) => {
    // Intentionally stall response past fetchTimeoutMs
  };
  const timeoutVerifier = makeCloudVerifier({ fetchTimeoutMs: 80 });
  try {
    await assert.rejects(() => timeoutVerifier.verify(tok), { code: 'key_fetch_timeout' });
  } finally {
    timeoutVerifier.close();
  }

  // B. Close during in-flight fetch aborts cleanly
  const abortVerifier = makeCloudVerifier({ fetchTimeoutMs: 2000 });
  const pending = abortVerifier.verify(tok);
  setTimeout(() => abortVerifier.close(), 25);
  await assert.rejects(
    () => pending,
    err => err instanceof JwtVerifierError && (err.code === 'key_fetch_aborted' || err.code === 'verifier_closed'),
  );
  assert.equal(abortVerifier.isClosed(), true);
});

test('13: no unsigned-token (alg: none) or symmetric HS256 fallback in staging-cloud mode', async () => {
  cloudServerHandler = (_req, res) => {
    const body = JSON.stringify({ 'cloud-kid-1': signingKey1.certPem });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' });
    res.end(body);
  };

  const verifier = makeCloudVerifier();
  try {
    const noneToken = `${b64urlJson({ alg: 'none', typ: 'JWT', kid: 'cloud-kid-1' })}.${b64urlJson(validCloudClaims())}.`;
    await assert.rejects(() => verifier.verify(noneToken), { code: 'invalid_base64url' });

    const noneWithSig = `${b64urlJson({ alg: 'none', typ: 'JWT', kid: 'cloud-kid-1' })}.${b64urlJson(validCloudClaims())}.c2ln`;
    await assert.rejects(() => verifier.verify(noneWithSig), { code: 'unsupported_algorithm' });

    const hs256Token = `${b64urlJson({ alg: 'HS256', typ: 'JWT', kid: 'cloud-kid-1' })}.${b64urlJson(validCloudClaims())}.c2ln`;
    await assert.rejects(() => verifier.verify(hs256Token), { code: 'unsupported_algorithm' });

    // Zero key fetches should occur when header algorithm is rejected prior to key resolution
    assert.equal(verifier.stats().keyFetches, 0);
  } finally {
    verifier.close();
  }
});

test('14: existing offline-synthetic mode remains unchanged', async () => {
  // offline-synthetic continues to reject Google cloud URLs with external_network_forbidden
  assert.throws(
    () => validateOfflineKeySourceUrl(OFFICIAL_GOOGLE_X509_URL),
    { code: 'external_network_forbidden' },
  );
  assert.throws(
    () => createOfflineRs256Verifier({
      enabled: true,
      mode: VERIFIER_MODES.OFFLINE_SYNTHETIC,
      projectId: DEMO_PROJECT_ID,
      keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
      fetchKeys: async () => ({}),
    }),
    { code: 'external_network_forbidden' },
  );

  // offline-synthetic accepts loopback URLs and reports offline-synthetic-rsa-only
  const syntheticVerifier = createOfflineRs256Verifier({
    enabled: true,
    mode: VERIFIER_MODES.OFFLINE_SYNTHETIC,
    projectId: DEMO_PROJECT_ID,
    keySourceUrl: `https://localhost:${cloudMockPort}/robot/v1/metadata/x509/synthetic`,
    fetchKeys: async () => ({
      status: 200,
      cacheControl: 'public, max-age=120',
      body: JSON.stringify({ 'synth-kid-1': signingKey1.certPem }),
    }),
    clock: () => BASE_NOW_MS,
  });
  try {
    assert.equal(syntheticVerifier.mode, 'offline-synthetic');
    assert.equal(syntheticVerifier.trustBoundary.keySource, 'offline-synthetic-rsa-only');
    assert.equal(syntheticVerifier.trustBoundary.genuineGoogleKeys, false);
    const token = signRs256Jwt(
      { alg: 'RS256', kid: 'synth-kid-1' },
      validCloudClaims({
        aud: DEMO_PROJECT_ID,
        iss: `https://securetoken.google.com/${DEMO_PROJECT_ID}`,
      }),
      signingKey1.privateKey,
    );
    const res = await syntheticVerifier.verify(token);
    assert.equal(res.verified, true);
    assert.equal(res.trustBoundary.keySource, 'offline-synthetic-rsa-only');
  } finally {
    syntheticVerifier.close();
  }
});

test('15: default-disarmed behavior makes zero key-fetcher calls and fails closed', async () => {
  let fetchCalled = false;
  const disarmedVerifier = createOfflineRs256Verifier({
    mode: VERIFIER_MODES.STAGING_CLOUD,
    projectId: STAGING_PROJECT_ID,
    keySourceUrl: OFFICIAL_GOOGLE_X509_URL,
    fetchKeys: async () => {
      fetchCalled = true;
      return { status: 200, body: '{}' };
    },
  });
  try {
    assert.equal(disarmedVerifier.enabled, false);
    const tok = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey1.privateKey);
    await assert.rejects(() => disarmedVerifier.verify(tok), { code: 'verifier_disarmed' });
    assert.equal(fetchCalled, false);
    assert.equal(disarmedVerifier.stats().keyFetches, 0);
  } finally {
    disarmedVerifier.close();
  }
});

test('16: sanitized logger emits only event names and never leaks tokens, keys, certificates, or URLs', async () => {
  const logs = [];
  const verifier = makeCloudVerifier({
    logger: entry => logs.push(entry),
  });
  const tok = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey1.privateKey);
  const badSigTok = signRs256Jwt({ alg: 'RS256', kid: 'cloud-kid-1' }, validCloudClaims(), signingKey2.privateKey);
  try {
    await verifier.verify(tok);
    await assert.rejects(() => verifier.verify(badSigTok), { code: 'invalid_signature' });
  } finally {
    verifier.close();
  }

  assert.ok(logs.length >= 4);
  for (const entry of logs) {
    assert.deepEqual(Object.keys(entry), ['event']);
    const serialized = JSON.stringify(entry);
    assert.equal(serialized.includes(tok), false);
    assert.equal(serialized.includes('BEGIN CERTIFICATE'), false);
    assert.equal(serialized.includes('googleapis.com'), false);
  }
});
