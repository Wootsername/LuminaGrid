'use strict';

// Phase 21C: Isolated Production Read-Only RS256 ID-Token Verifier (OFFLINE ONLY).
//
// TRUST & SCOPE NOTICE:
// - Validates ONLY Google's exact official Firebase securetoken X.509 and JWKS signing-key URLs
//   over HTTPS port 443 with verified TLS (servername: 'www.googleapis.com').
// - Pins exact production project 'luminagrid-cf8c4' and exact dedicated read-only service
//   identity ('luminagrid-prod-readonly' / 'telemetry-readonly-probe' / 'production-readonly').
// - Explicitly rejects human roles (admin, super_admin, electrician, finance), device claims,
//   Phase 7 staging identity ('phase7-ingress'), custom tokens, and unsigned (alg: none) tokens.
// - Requires an explicit offline fetchKeys transport in Phase 21C; NEVER contacts Google.
// - Never treats locally generated test keys as genuine Google signing keys.

const crypto = require('node:crypto');
const https = require('node:https');
const {
  PRODUCTION_PROJECT_ID,
  LIVE_NETWORK_APPROVED,
  REAL_PRODUCTION_PERMITTED,
  assertSafeEnvironment,
} = require('./config.cjs');

const OFFICIAL_GOOGLE_X509_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const OFFICIAL_GOOGLE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const OFFICIAL_GOOGLE_SIGNING_KEY_HOST = 'www.googleapis.com';

const ALLOWED_ALGORITHM = 'RS256';
const EXPECTED_READONLY_UID = 'luminagrid-prod-readonly';
const EXPECTED_READONLY_SERVICE = 'telemetry-readonly-probe';
const EXPECTED_READONLY_ENVIRONMENT = 'production-readonly';
const CUSTOM_TOKEN_AUDIENCE =
  'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';

const MAX_TOKEN_BYTES = 8192;
const DEFAULT_MAX_KEY_RESPONSE_BYTES = 65536;
const MAX_KEYS_PER_RESPONSE = 32;
const MIN_RSA_MODULUS_BITS = 2048;
const MAX_LEASE_LIFETIME_MS = 3_600_000;
const DEFAULT_CLOCK_SKEW_MS = 5_000;
const DEFAULT_FETCH_TIMEOUT_MS = 4_000;
const DEFAULT_MIN_CACHE_MAX_AGE_SEC = 1;
const DEFAULT_MAX_CACHE_MAX_AGE_SEC = 21_600;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

const ALLOWED_CONFIG_KEYS = new Set([
  'enabled', 'projectId', 'keySourceUrl', 'fetchKeys',
  'clock', 'clockSkewMs', 'marginMs', 'fetchTimeoutMs', 'maxResponseBytes',
  'minCacheMaxAgeSec', 'maxCacheMaxAgeSec', 'logger',
]);
const ALLOWED_LOG_EVENTS = new Set([
  'prod_readonly_jwt_verifier_initialized',
  'prod_readonly_jwt_keys_refreshed',
  'prod_readonly_jwt_keys_refresh_failed',
  'prod_readonly_jwt_verified',
  'prod_readonly_jwt_rejected',
  'prod_readonly_jwt_verifier_closed',
]);

class ProductionReadOnlyJwtError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ProductionReadOnlyJwtError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new ProductionReadOnlyJwtError(code, detail);
}

function emitSafeLog(logger, event) {
  if (typeof logger !== 'function') return;
  const safe = ALLOWED_LOG_EVENTS.has(event) ? event : 'prod_readonly_jwt_rejected';
  try {
    logger(Object.freeze({ event: safe }));
  } catch {}
}

function isApprovedGoogleKeySourceUrl(urlString) {
  return urlString === OFFICIAL_GOOGLE_X509_URL || urlString === OFFICIAL_GOOGLE_JWKS_URL;
}

function validateGoogleSigningKeyUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 512 || /[\r\n\s]/.test(rawUrl)) {
    fail('invalid_key_source_url');
  }
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    fail('invalid_key_source_url');
  }
  if (url.protocol !== 'https:') fail('key_source_https_required');
  if (url.username || url.password) fail('url_userinfo_forbidden');
  if (url.hash || url.search) fail('key_source_query_or_fragment_forbidden');

  const host = url.hostname.toLowerCase();
  if (host !== OFFICIAL_GOOGLE_SIGNING_KEY_HOST) {
    fail('unapproved_cloud_key_source_url', 'signing-key host must be exact www.googleapis.com');
  }
  if (url.port !== '') {
    fail('invalid_key_source_port', 'signing-key URL must use HTTPS port 443');
  }
  if (!/^https:\/\/www\.googleapis\.com(?::443)?\//.test(rawUrl) || !isApprovedGoogleKeySourceUrl(url.href)) {
    fail('unapproved_cloud_key_source_url', 'only exact official Firebase Google signing-key URLs are permitted');
  }
  return url;
}

function decodeStrictBase64UrlBuffer(segment) {
  if (typeof segment !== 'string' || segment.length === 0 || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    fail('invalid_base64url');
  }
  if (segment.length % 4 === 1) fail('invalid_base64url');
  const buf = Buffer.from(segment, 'base64url');
  if (buf.length === 0 || buf.toString('base64url') !== segment) {
    fail('invalid_base64url');
  }
  return buf;
}

function decodeStrictBase64UrlJson(segment) {
  const buf = decodeStrictBase64UrlBuffer(segment);
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    fail('malformed_jwt_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('malformed_jwt_json');
  }
  return parsed;
}

function parseCacheControlMaxAge(headerValue, minSec, maxSec) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return 0;
  const lower = headerValue.toLowerCase();
  if (/\bno-store\b|\bno-cache\b/.test(lower)) return 0;
  const match = lower.match(/(?:^|,\s*)max-age\s*=\s*(\d+)(?:\s*,|$)/);
  if (!match) return 0;
  const seconds = Number(match[1]);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return 0;
  return Math.min(maxSec, Math.max(minSec, seconds));
}

function assertRsaPublicKey(publicKey) {
  if (!publicKey || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'rsa') {
    fail('invalid_signing_key', 'RSA public key required');
  }
  const details = publicKey.asymmetricKeyDetails;
  if (!details || !Number.isInteger(details.modulusLength) || details.modulusLength < MIN_RSA_MODULUS_BITS) {
    fail('invalid_signing_key', 'RSA modulus must be >= 2048 bits');
  }
  return publicKey;
}

function parseTrustedKeyResponse(rawBody, nowMs) {
  if (typeof rawBody !== 'string' || !rawBody.trim()) fail('invalid_key_response');
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    fail('invalid_key_response');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('invalid_key_response');
  }

  const keyMap = new Map();
  if (Object.prototype.hasOwnProperty.call(parsed, 'keys')) {
    if (!Array.isArray(parsed.keys) || parsed.keys.length === 0 || parsed.keys.length > MAX_KEYS_PER_RESPONSE) {
      fail('invalid_key_response');
    }
    for (const jwk of parsed.keys) {
      if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) fail('invalid_signing_key');
      if (typeof jwk.kid !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(jwk.kid)) fail('invalid_signing_key');
      if (jwk.kty !== 'RSA' || jwk.use !== 'sig' || (jwk.alg !== undefined && jwk.alg !== ALLOWED_ALGORITHM)) {
        fail('invalid_signing_key');
      }
      if (typeof jwk.n !== 'string' || typeof jwk.e !== 'string') fail('invalid_signing_key');
      let publicKey;
      try {
        publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      } catch {
        fail('invalid_signing_key');
      }
      assertRsaPublicKey(publicKey);
      keyMap.set(jwk.kid, Object.freeze({ kid: jwk.kid, format: 'jwk', publicKey }));
    }
  } else {
    const entries = Object.entries(parsed);
    if (entries.length === 0 || entries.length > MAX_KEYS_PER_RESPONSE) fail('invalid_key_response');
    for (const [kid, pem] of entries) {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(kid) || typeof pem !== 'string' || !pem.includes('BEGIN CERTIFICATE')) {
        fail('invalid_signing_key');
      }
      let x509;
      try {
        x509 = new crypto.X509Certificate(pem);
      } catch {
        fail('invalid_signing_key');
      }
      const validFrom = Date.parse(x509.validFrom);
      const validTo = Date.parse(x509.validTo);
      if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || nowMs < validFrom || nowMs >= validTo) {
        fail('expired_signing_certificate');
      }
      const publicKey = assertRsaPublicKey(x509.publicKey);
      keyMap.set(kid, Object.freeze({ kid, format: 'x509', publicKey }));
    }
  }
  if (keyMap.size === 0) fail('invalid_key_response');
  return keyMap;
}

// Controlled loopback-only HTTPS key fetcher for Phase 21C offline verification.
// Validates exact official Google signing-key URL and real TLS SAN 'www.googleapis.com'
// while strictly binding the socket to 127.0.0.1 / localhost (never contacting Google).
function createMockedGoogleHttpsKeyFetcher({
  ca,
  servername = OFFICIAL_GOOGLE_SIGNING_KEY_HOST,
  rejectUnauthorized = true,
  minVersion = 'TLSv1.2',
  maxResponseBytes = DEFAULT_MAX_KEY_RESPONSE_BYTES,
  loopbackPort,
  loopbackHost = '127.0.0.1',
} = {}) {
  if (rejectUnauthorized !== true) fail('insecure_tls_forbidden');
  if (minVersion !== 'TLSv1.2' && minVersion !== 'TLSv1.3') fail('invalid_tls_version');
  if (servername !== OFFICIAL_GOOGLE_SIGNING_KEY_HOST) fail('invalid_tls_servername');
  if (ca === undefined || ca === null || ca === '') fail('missing_tls_trust_anchor');
  if (typeof loopbackHost !== 'string' || !LOOPBACK_HOSTS.has(loopbackHost.toLowerCase())) {
    fail('external_network_forbidden', 'offline fetcher may only bind to local loopback');
  }
  if (!Number.isInteger(loopbackPort) || loopbackPort < 1 || loopbackPort > 65535) {
    fail('external_network_forbidden', 'explicit local loopback fixture port required in Phase 21C');
  }
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 256 || maxResponseBytes > 131_072) {
    fail('invalid_config', 'maxResponseBytes out of bounds');
  }
  const targetHost = loopbackHost.toLowerCase();

  return function fetchMockedGoogleKeys(rawUrl, { signal, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, redirect } = {}) {
    assertSafeEnvironment();
    if (redirect && redirect !== 'error') fail('key_fetch_redirect_forbidden');
    const url = validateGoogleSigningKeyUrl(rawUrl);

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(val);
      };

      const req = https.request({
        hostname: targetHost,
        port: loopbackPort,
        path: url.pathname,
        method: 'GET',
        servername: OFFICIAL_GOOGLE_SIGNING_KEY_HOST,
        rejectUnauthorized: true,
        minVersion,
        ca,
        agent: false,
        headers: {
          Host: OFFICIAL_GOOGLE_SIGNING_KEY_HOST,
          Accept: 'application/json',
          Connection: 'close',
        },
      }, res => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          req.destroy();
          done(new ProductionReadOnlyJwtError('key_fetch_redirect_forbidden', `HTTP ${status}`));
          return;
        }
        if (status !== 200) {
          res.resume();
          req.destroy();
          done(new ProductionReadOnlyJwtError('key_fetch_http_error', `HTTP ${status}`));
          return;
        }
        const chunks = [];
        let totalBytes = 0;
        res.on('data', chunk => {
          totalBytes += chunk.length;
          if (totalBytes > maxResponseBytes) {
            res.destroy();
            req.destroy();
            done(new ProductionReadOnlyJwtError('key_response_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () => done(new ProductionReadOnlyJwtError('key_fetch_failed')));
        res.on('end', () => {
          done(null, {
            status,
            body: Buffer.concat(chunks).toString('utf8'),
            cacheControl: String(res.headers['cache-control'] || ''),
          });
        });
      });

      const onAbort = () => {
        req.destroy();
        done(new ProductionReadOnlyJwtError('key_fetch_aborted'));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        req.destroy();
        done(new ProductionReadOnlyJwtError('key_fetch_timeout'));
      }, timeoutMs);
      timer.unref();

      req.on('error', err => {
        const code = err && err.code;
        if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
          done(new ProductionReadOnlyJwtError('tls_hostname_mismatch', code));
        } else if (code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
                   code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'CERT_HAS_EXPIRED') {
          done(new ProductionReadOnlyJwtError('tls_certificate_untrusted', code));
        } else {
          done(new ProductionReadOnlyJwtError('key_fetch_failed', code || 'network_error'));
        }
      });
      req.end();
    });
  };
}

function createProductionReadOnlyJwtVerifier(rawOptions) {
  if (!rawOptions || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
    fail('missing_config');
  }
  for (const key of Object.keys(rawOptions)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) fail('unexpected_config_key', key);
  }

  const enabled = rawOptions.enabled === undefined ? false : rawOptions.enabled;
  if (typeof enabled !== 'boolean') fail('invalid_config', 'enabled must be boolean');

  if (rawOptions.projectId !== PRODUCTION_PROJECT_ID) {
    fail('invalid_project_id', `projectId must be exact ${PRODUCTION_PROJECT_ID}`);
  }

  const keySourceUrl = validateGoogleSigningKeyUrl(rawOptions.keySourceUrl);
  if (typeof rawOptions.fetchKeys !== 'function') {
    fail('missing_key_fetcher', 'explicit offline key-fetch transport is required in Phase 21C');
  }

  const clock = rawOptions.clock === undefined ? Date.now : rawOptions.clock;
  if (typeof clock !== 'function') fail('invalid_config', 'clock must be a function');

  const clockSkewMs = rawOptions.clockSkewMs === undefined ? DEFAULT_CLOCK_SKEW_MS : rawOptions.clockSkewMs;
  if (!Number.isInteger(clockSkewMs) || clockSkewMs < 0 || clockSkewMs > 15_000) fail('invalid_clock_skew');

  const marginMs = rawOptions.marginMs === undefined ? 0 : rawOptions.marginMs;
  if (!Number.isInteger(marginMs) || marginMs < 0 || marginMs > 300_000) fail('invalid_refresh_margin');

  const fetchTimeoutMs = rawOptions.fetchTimeoutMs === undefined ? DEFAULT_FETCH_TIMEOUT_MS : rawOptions.fetchTimeoutMs;
  if (!Number.isInteger(fetchTimeoutMs) || fetchTimeoutMs < 50 || fetchTimeoutMs > 10_000) fail('invalid_fetch_timeout');

  const maxResponseBytes = rawOptions.maxResponseBytes === undefined
    ? DEFAULT_MAX_KEY_RESPONSE_BYTES
    : rawOptions.maxResponseBytes;
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 256 || maxResponseBytes > 131_072) {
    fail('invalid_max_response_bytes');
  }

  const minCacheMaxAgeSec = rawOptions.minCacheMaxAgeSec === undefined
    ? DEFAULT_MIN_CACHE_MAX_AGE_SEC
    : rawOptions.minCacheMaxAgeSec;
  const maxCacheMaxAgeSec = rawOptions.maxCacheMaxAgeSec === undefined
    ? DEFAULT_MAX_CACHE_MAX_AGE_SEC
    : rawOptions.maxCacheMaxAgeSec;
  if (!Number.isInteger(minCacheMaxAgeSec) || minCacheMaxAgeSec < 1 ||
      !Number.isInteger(maxCacheMaxAgeSec) || maxCacheMaxAgeSec < minCacheMaxAgeSec ||
      maxCacheMaxAgeSec > 86_400) {
    fail('invalid_cache_bounds');
  }

  const logger = rawOptions.logger || (() => {});
  const fetchKeys = rawOptions.fetchKeys;

  let closed = false;
  let cachedKeys = null;
  let cacheExpiresAtMs = 0;
  let inFlightRefresh = null;
  let activeController = null;
  const stats = {
    keyFetches: 0,
    cacheHits: 0,
    unknownKidRefreshes: 0,
    verifiedCount: 0,
    rejectedCount: 0,
  };

  const trustBoundary = Object.freeze({
    cryptographicSignatureVerified: true,
    keySource: 'offline-mocked-google-key-url-only',
    genuineGoogleKeys: false,
    revocationChecked: false,
    liveNetworkApproved: LIVE_NETWORK_APPROVED,
    realProductionPermitted: REAL_PRODUCTION_PERMITTED,
    externalNetworkPermitted: false,
    liveRulesAuthorized: false,
  });

  emitSafeLog(logger, 'prod_readonly_jwt_verifier_initialized');

  async function refreshKeys() {
    if (closed) fail('verifier_closed');
    if (inFlightRefresh) return inFlightRefresh;

    const controller = new AbortController();
    activeController = controller;
    let timer;

    const job = (async () => {
      stats.keyFetches++;
      try {
        assertSafeEnvironment();
        const response = await Promise.race([
          Promise.resolve().then(() => fetchKeys(keySourceUrl.href, {
            signal: controller.signal,
            timeoutMs: fetchTimeoutMs,
            redirect: 'error',
          })),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              reject(new ProductionReadOnlyJwtError('key_fetch_timeout'));
              controller.abort();
            }, fetchTimeoutMs);
            timer.unref();
            controller.signal.addEventListener('abort', () => {
              reject(new ProductionReadOnlyJwtError('key_fetch_aborted'));
            }, { once: true });
          }),
        ]);

        if (closed) fail('verifier_closed');
        if (!response || typeof response !== 'object') fail('invalid_key_response');
        if (response.redirected === true || (response.status >= 300 && response.status < 400)) {
          fail('key_fetch_redirect_forbidden');
        }
        if (response.status !== 200) fail('key_fetch_http_error');
        if (typeof response.body !== 'string') fail('invalid_key_response');
        if (Buffer.byteLength(response.body, 'utf8') > maxResponseBytes) fail('key_response_too_large');

        const nowMs = clock();
        const parsedKeys = parseTrustedKeyResponse(response.body, nowMs);
        const maxAgeSec = parseCacheControlMaxAge(response.cacheControl || '', minCacheMaxAgeSec, maxCacheMaxAgeSec);

        if (closed) fail('verifier_closed');
        cachedKeys = parsedKeys;
        cacheExpiresAtMs = maxAgeSec > 0 ? nowMs + (maxAgeSec * 1000) : 0;
        emitSafeLog(logger, 'prod_readonly_jwt_keys_refreshed');
        return parsedKeys;
      } catch (error) {
        if (cacheExpiresAtMs <= clock()) {
          cachedKeys = null;
          cacheExpiresAtMs = 0;
        }
        emitSafeLog(logger, 'prod_readonly_jwt_keys_refresh_failed');
        if (error instanceof ProductionReadOnlyJwtError) throw error;
        fail('key_fetch_failed');
      } finally {
        clearTimeout(timer);
        if (activeController === controller) activeController = null;
      }
    })();

    inFlightRefresh = job;
    try {
      return await job;
    } finally {
      if (inFlightRefresh === job) inFlightRefresh = null;
    }
  }

  async function resolveSigningKey(kid) {
    const nowMs = clock();
    if (cachedKeys && cacheExpiresAtMs > nowMs) {
      const existing = cachedKeys.get(kid);
      if (existing) {
        stats.cacheHits++;
        return existing;
      }
      stats.unknownKidRefreshes++;
      const refreshed = await refreshKeys();
      const found = refreshed.get(kid);
      if (!found) fail('unknown_kid');
      return found;
    }
    cachedKeys = null;
    cacheExpiresAtMs = 0;
    const fresh = await refreshKeys();
    const found = fresh.get(kid);
    if (!found) fail('unknown_kid');
    return found;
  }

  function validateClaims(payload, nowMs) {
    if (payload.aud === CUSTOM_TOKEN_AUDIENCE ||
        (typeof payload.uid === 'string' && payload.sub !== EXPECTED_READONLY_UID && !payload.auth_time)) {
      fail('custom_token_rejected');
    }
    if (payload.aud !== PRODUCTION_PROJECT_ID) fail('invalid_audience');
    if (payload.iss !== `https://securetoken.google.com/${PRODUCTION_PROJECT_ID}`) fail('invalid_issuer');

    // Reject human roles, administrator privileges, and device identities explicitly.
    if (payload.role !== undefined || payload.admin === true || payload.super_admin === true) {
      fail('human_or_admin_role_forbidden');
    }
    if (payload.device === true || Boolean(payload.device) ||
        payload.device_id !== undefined || payload.logical_node !== undefined) {
      fail('device_token_identity_forbidden');
    }

    if (payload.sub !== EXPECTED_READONLY_UID) fail('invalid_readonly_identity');
    if (payload.user_id !== undefined && payload.user_id !== EXPECTED_READONLY_UID) {
      fail('invalid_readonly_identity');
    }
    if (payload.service !== EXPECTED_READONLY_SERVICE) fail('invalid_readonly_service');
    if (payload.environment !== EXPECTED_READONLY_ENVIRONMENT) fail('unauthorized_environment');

    for (const [field, errCode] of [['exp', 'invalid_exp'], ['iat', 'invalid_iat'], ['auth_time', 'invalid_auth_time']]) {
      const value = payload[field];
      if (!Number.isSafeInteger(value) || value <= 0) fail(errCode);
    }

    const expMs = payload.exp * 1000;
    const iatMs = payload.iat * 1000;
    const authTimeMs = payload.auth_time * 1000;
    if (expMs <= nowMs) fail('token_expired');
    if (expMs <= nowMs + marginMs) fail('token_within_refresh_margin');
    if (iatMs > nowMs + clockSkewMs) fail('future_iat');
    if (authTimeMs > nowMs + clockSkewMs) fail('future_auth_time');
    if (iatMs > expMs) fail('invalid_iat');
    if (authTimeMs > expMs) fail('invalid_auth_time');
    if ((expMs - iatMs) > MAX_LEASE_LIFETIME_MS || (expMs - nowMs) > MAX_LEASE_LIFETIME_MS) {
      fail('excessive_token_lifetime');
    }
  }

  async function verify(token) {
    try {
      if (closed) fail('verifier_closed');
      if (!enabled) fail('verifier_disarmed');
      if (typeof token !== 'string' || token.length === 0) fail('malformed_jwt');
      if (Buffer.byteLength(token, 'utf8') > MAX_TOKEN_BYTES) fail('token_too_large');
      if (/[\r\n\s]/.test(token)) fail('malformed_jwt');

      const parts = token.split('.');
      if (parts.length !== 3) fail('malformed_jwt');
      const [headerB64, payloadB64, sigB64] = parts;

      const header = decodeStrictBase64UrlJson(headerB64);
      const payload = decodeStrictBase64UrlJson(payloadB64);
      const signature = decodeStrictBase64UrlBuffer(sigB64);

      if (header.alg !== ALLOWED_ALGORITHM) fail('unsupported_algorithm', String(header.alg || 'missing'));
      if (header.typ !== undefined && header.typ !== 'JWT') fail('invalid_jwt_type');
      if (typeof header.kid !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(header.kid)) fail('invalid_kid');

      const keyEntry = await resolveSigningKey(header.kid);
      if (closed) fail('verifier_closed');

      const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
      if (!crypto.verify('rsa-sha256', signingInput, keyEntry.publicKey, signature)) {
        fail('invalid_signature');
      }

      validateClaims(payload, clock());
      stats.verifiedCount++;
      emitSafeLog(logger, 'prod_readonly_jwt_verified');

      return Object.freeze({
        verified: true,
        alg: ALLOWED_ALGORITHM,
        kid: header.kid,
        aud: payload.aud,
        iss: payload.iss,
        sub: payload.sub,
        service: payload.service,
        environment: payload.environment,
        exp: payload.exp,
        iat: payload.iat,
        authTime: payload.auth_time,
        expiresAtMs: payload.exp * 1000,
        trustBoundary,
      });
    } catch (error) {
      stats.rejectedCount++;
      emitSafeLog(logger, 'prod_readonly_jwt_rejected');
      if (error instanceof ProductionReadOnlyJwtError) throw error;
      fail('verification_failed');
    }
  }

  function clearCache() {
    cachedKeys = null;
    cacheExpiresAtMs = 0;
  }

  function close() {
    if (closed) return;
    closed = true;
    if (activeController) {
      try { activeController.abort(); } catch {}
      activeController = null;
    }
    clearCache();
    emitSafeLog(logger, 'prod_readonly_jwt_verifier_closed');
  }

  return Object.freeze({
    enabled,
    projectId: PRODUCTION_PROJECT_ID,
    keySourceUrl: keySourceUrl.href,
    trustBoundary,
    isClosed: () => closed,
    stats: () => Object.freeze({ ...stats }),
    verify,
    clearCache,
    close,
  });
}

module.exports = {
  ProductionReadOnlyJwtError,
  OFFICIAL_GOOGLE_X509_URL,
  OFFICIAL_GOOGLE_JWKS_URL,
  OFFICIAL_GOOGLE_SIGNING_KEY_HOST,
  ALLOWED_ALGORITHM,
  EXPECTED_READONLY_UID,
  EXPECTED_READONLY_SERVICE,
  EXPECTED_READONLY_ENVIRONMENT,
  isApprovedGoogleKeySourceUrl,
  validateGoogleSigningKeyUrl,
  createMockedGoogleHttpsKeyFetcher,
  createProductionReadOnlyJwtVerifier,
};
