'use strict';

// Offline-only Firebase RS256 ID-token cryptographic verifier (Phase 20K, Gate A, Parts 1 & 3B).
//
// TRUST & SCOPE NOTICE:
// - Uses built-in node:crypto RSA-SHA256 verification against locally injected synthetic keys
//   or a controlled local loopback HTTPS signing-key fixture ONLY.
// - Part 3B adds an offline 'staging-cloud' signing-key verification profile that recognizes ONLY
//   Google's exact official Firebase securetoken X.509 and JWK Set signing-key endpoints over
//   HTTPS port 443 with verified TLS, while still requiring an explicit offline/loopback-routed
//   fetchKeys transport and making ZERO external Google or Firebase network requests.
// - Synthetic RSA verification does NOT prove authenticity against Google's real signing keys.
// - Local JWT signature verification CANNOT by itself detect Firebase user disablement or
//   token revocation; revocation requires separate server/Rules/Auth checks.
// - Real cloud staging remains disabled (REAL_STAGING_PERMITTED = false).

const crypto = require('node:crypto');
const https = require('node:https');
const { isProductionFirebaseTarget } = require('./config.cjs');

const OFFICIAL_GOOGLE_X509_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const OFFICIAL_GOOGLE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const OFFICIAL_GOOGLE_SIGNING_KEY_HOST = 'www.googleapis.com';

const VERIFIER_MODES = Object.freeze({
  OFFLINE_SYNTHETIC: 'offline-synthetic',
  STAGING_CLOUD: 'staging-cloud',
});
const REAL_STAGING_PERMITTED = false;

const ALLOWED_ALGORITHM = 'RS256';
const EXPECTED_SERVICE_UID = 'phase7-ingress';
const EXPECTED_SERVICE_CLAIM = 'telemetry-ingress';
const EXPECTED_ENVIRONMENT_CLAIM = 'phase7-staging';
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
const FORBIDDEN_ENV_REGEX = /^(?:https?_proxy|all_proxy|no_proxy|node_tls_reject_unauthorized|sslkeylogfile|google_application_credentials|firebase_service_account)$/i;

const ALLOWED_CONFIG_KEYS = new Set([
  'enabled', 'mode', 'projectId', 'keySourceUrl', 'fetchKeys',
  'clock', 'clockSkewMs', 'marginMs', 'fetchTimeoutMs', 'maxResponseBytes',
  'minCacheMaxAgeSec', 'maxCacheMaxAgeSec', 'logger',
]);

const ALLOWED_LOG_EVENTS = new Set([
  'jwt_verifier_initialized',
  'jwt_keys_refreshed',
  'jwt_keys_refresh_failed',
  'jwt_verified',
  'jwt_rejected',
  'jwt_verifier_closed',
]);

class JwtVerifierError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'JwtVerifierError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new JwtVerifierError(code, detail);
}

function emitSafeLog(logger, event) {
  if (typeof logger !== 'function') return;
  const safe = ALLOWED_LOG_EVENTS.has(event) ? event : 'jwt_rejected';
  try {
    logger(Object.freeze({ event: safe }));
  } catch {}
}

function isApprovedCloudKeySourceUrl(urlString) {
  return urlString === OFFICIAL_GOOGLE_X509_URL || urlString === OFFICIAL_GOOGLE_JWKS_URL;
}

function assertSafeEnv(env = process.env) {
  for (const key of Object.keys(env)) {
    if (FORBIDDEN_ENV_REGEX.test(key) && env[key] !== undefined && String(env[key]).length > 0) {
      fail('unsafe_runtime_env', key);
    }
  }
}

function validateOfflineKeySourceUrl(rawUrl) {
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
  if (isProductionFirebaseTarget(url.href)) fail('production_firebase_forbidden');

  const host = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    fail('external_network_forbidden', 'offline-synthetic mode permits only controlled loopback HTTPS key sources');
  }
  if (!url.port) fail('invalid_key_source_url', 'explicit loopback port required');
  return url;
}

function validateCloudKeySourceUrl(rawUrl) {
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
  if (isProductionFirebaseTarget(url.href)) fail('production_firebase_forbidden');

  const host = url.hostname.toLowerCase();
  if (host !== OFFICIAL_GOOGLE_SIGNING_KEY_HOST) {
    fail('unapproved_cloud_key_source_url', 'cloud signing-key host must be exact www.googleapis.com');
  }
  if (url.port !== '') {
    fail('invalid_key_source_port', 'cloud signing-key URL must use HTTPS port 443');
  }
  if (!/^https:\/\/www\.googleapis\.com(?::443)?\//.test(rawUrl) || !isApprovedCloudKeySourceUrl(url.href)) {
    fail('unapproved_cloud_key_source_url', 'only exact official Firebase Google signing-key URLs are permitted');
  }
  return url;
}

function decodeStrictBase64UrlBuffer(segment) {
  if (typeof segment !== 'string' || segment.length === 0 || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    fail('invalid_base64url');
  }
  if (segment.length % 4 === 1) {
    fail('invalid_base64url');
  }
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
  if (typeof headerValue !== 'string' || !headerValue.trim()) {
    return 0;
  }
  const lower = headerValue.toLowerCase();
  if (/\bno-store\b|\bno-cache\b/.test(lower)) {
    return 0;
  }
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
  if (typeof rawBody !== 'string' || !rawBody.trim()) {
    fail('invalid_key_response');
  }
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
    // JWK Set format: { keys: [{ kty: 'RSA', alg: 'RS256', use: 'sig', kid, n, e }] }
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
    // Google X.509 PEM certificate map format: { "<kid>": "-----BEGIN CERTIFICATE-----..." }
    const entries = Object.entries(parsed);
    if (entries.length === 0 || entries.length > MAX_KEYS_PER_RESPONSE) {
      fail('invalid_key_response');
    }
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

// Controlled loopback-only HTTPS key fetcher for offline testing.
// Enforces TLS >= 1.2, rejectUnauthorized: true, SNI/hostname match, zero redirects,
// zero proxies, strict response size cap, and bounded timeout.
function createLoopbackHttpsKeyFetcher({
  ca,
  servername,
  rejectUnauthorized = true,
  minVersion = 'TLSv1.2',
  maxResponseBytes = DEFAULT_MAX_KEY_RESPONSE_BYTES,
} = {}) {
  if (rejectUnauthorized !== true) {
    fail('insecure_tls_forbidden', 'rejectUnauthorized must remain true');
  }
  if (minVersion !== 'TLSv1.2' && minVersion !== 'TLSv1.3') {
    fail('invalid_tls_version');
  }
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 256 || maxResponseBytes > 131_072) {
    fail('invalid_config', 'maxResponseBytes out of bounds');
  }

  return function fetchLoopbackHttpsKeys(rawUrl, { signal, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, redirect } = {}) {
    assertSafeEnv();
    if (redirect && redirect !== 'error') {
      fail('key_fetch_redirect_forbidden');
    }
    const url = validateOfflineKeySourceUrl(rawUrl);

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

      const reqOptions = {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: 'GET',
        servername: servername || url.hostname,
        rejectUnauthorized: true,
        minVersion,
        agent: false,
        headers: { Accept: 'application/json', Connection: 'close' },
      };
      if (ca !== undefined) reqOptions.ca = ca;

      const req = https.request(reqOptions, res => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          req.destroy();
          done(new JwtVerifierError('key_fetch_redirect_forbidden', `HTTP ${status}`));
          return;
        }
        if (status !== 200) {
          res.resume();
          req.destroy();
          done(new JwtVerifierError('key_fetch_http_error', `HTTP ${status}`));
          return;
        }

        const chunks = [];
        let totalBytes = 0;
        res.on('data', chunk => {
          totalBytes += chunk.length;
          if (totalBytes > maxResponseBytes) {
            res.destroy();
            req.destroy();
            done(new JwtVerifierError('key_response_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () => done(new JwtVerifierError('key_fetch_failed')));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          done(null, {
            status,
            body,
            cacheControl: String(res.headers['cache-control'] || ''),
          });
        });
      });

      const onAbort = () => {
        req.destroy();
        done(new JwtVerifierError('key_fetch_aborted'));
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
        done(new JwtVerifierError('key_fetch_timeout'));
      }, timeoutMs);
      timer.unref();

      req.on('error', err => {
        const code = err && err.code;
        if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
          done(new JwtVerifierError('tls_hostname_mismatch', code));
        } else if (code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
                   code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'CERT_HAS_EXPIRED') {
          done(new JwtVerifierError('tls_certificate_untrusted', code));
        } else {
          done(new JwtVerifierError('key_fetch_failed', code || 'network_error'));
        }
      });
      req.end();
    });
  };
}

// Controlled offline cloud-profile HTTPS key fetcher for Phase 20K Gate A Part 3B.
// Validates that the configured key source URL is strictly one of Google's two official
// Firebase signing-key URLs over HTTPS port 443, enforces TLS >= 1.2, rejectUnauthorized: true,
// and SNI/SAN verification against exact servername 'www.googleapis.com', while binding the
// underlying socket exclusively to a local loopback fixture port (never contacting Google).
function createMockedCloudHttpsKeyFetcher({
  ca,
  servername = OFFICIAL_GOOGLE_SIGNING_KEY_HOST,
  rejectUnauthorized = true,
  minVersion = 'TLSv1.2',
  maxResponseBytes = DEFAULT_MAX_KEY_RESPONSE_BYTES,
  loopbackPort,
  loopbackHost = '127.0.0.1',
} = {}) {
  if (rejectUnauthorized !== true) {
    fail('insecure_tls_forbidden', 'rejectUnauthorized must remain true');
  }
  if (minVersion !== 'TLSv1.2' && minVersion !== 'TLSv1.3') {
    fail('invalid_tls_version');
  }
  if (servername !== OFFICIAL_GOOGLE_SIGNING_KEY_HOST) {
    fail('invalid_tls_servername', 'cloud signing-key TLS servername must be exact www.googleapis.com');
  }
  if (ca === undefined || ca === null || ca === '') {
    fail('missing_tls_trust_anchor', 'explicit offline test CA is required');
  }
  if (typeof loopbackHost !== 'string' || !LOOPBACK_HOSTS.has(loopbackHost.toLowerCase())) {
    fail('external_network_forbidden', 'offline cloud-profile key fetcher may only bind to a local loopback fixture');
  }
  if (!Number.isInteger(loopbackPort) || loopbackPort < 1 || loopbackPort > 65535) {
    fail('external_network_forbidden', 'explicit local loopback fixture port required; live Google connections are forbidden in Part 3B');
  }
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 256 || maxResponseBytes > 131_072) {
    fail('invalid_config', 'maxResponseBytes out of bounds');
  }

  const targetLoopbackHost = loopbackHost.toLowerCase();

  return function fetchMockedCloudHttpsKeys(rawUrl, { signal, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, redirect } = {}) {
    assertSafeEnv();
    if (redirect && redirect !== 'error') {
      fail('key_fetch_redirect_forbidden');
    }
    const url = validateCloudKeySourceUrl(rawUrl);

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

      const reqOptions = {
        hostname: targetLoopbackHost,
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
      };

      const req = https.request(reqOptions, res => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          req.destroy();
          done(new JwtVerifierError('key_fetch_redirect_forbidden', `HTTP ${status}`));
          return;
        }
        if (status !== 200) {
          res.resume();
          req.destroy();
          done(new JwtVerifierError('key_fetch_http_error', `HTTP ${status}`));
          return;
        }

        const chunks = [];
        let totalBytes = 0;
        res.on('data', chunk => {
          totalBytes += chunk.length;
          if (totalBytes > maxResponseBytes) {
            res.destroy();
            req.destroy();
            done(new JwtVerifierError('key_response_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () => done(new JwtVerifierError('key_fetch_failed')));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          done(null, {
            status,
            body,
            cacheControl: String(res.headers['cache-control'] || ''),
          });
        });
      });

      const onAbort = () => {
        req.destroy();
        done(new JwtVerifierError('key_fetch_aborted'));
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
        done(new JwtVerifierError('key_fetch_timeout'));
      }, timeoutMs);
      timer.unref();

      req.on('error', err => {
        const code = err && err.code;
        if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
          done(new JwtVerifierError('tls_hostname_mismatch', code));
        } else if (code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
                   code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'CERT_HAS_EXPIRED') {
          done(new JwtVerifierError('tls_certificate_untrusted', code));
        } else {
          done(new JwtVerifierError('key_fetch_failed', code || 'network_error'));
        }
      });
      req.end();
    });
  };
}

function createOfflineRs256Verifier(rawOptions) {
  if (!rawOptions || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
    fail('missing_config');
  }
  for (const key of Object.keys(rawOptions)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) fail('unexpected_config_key', key);
  }

  const enabled = rawOptions.enabled === undefined ? false : rawOptions.enabled;
  if (typeof enabled !== 'boolean') fail('invalid_config', 'enabled must be boolean');

  const mode = rawOptions.mode;
  if (mode !== VERIFIER_MODES.OFFLINE_SYNTHETIC && mode !== VERIFIER_MODES.STAGING_CLOUD) {
    fail('unsupported_mode', 'mode must be offline-synthetic or staging-cloud');
  }
  const isCloudMode = mode === VERIFIER_MODES.STAGING_CLOUD;

  const projectId = rawOptions.projectId;
  if (typeof projectId !== 'string' || !projectId || isProductionFirebaseTarget(projectId)) {
    fail('production_firebase_forbidden', 'projectId');
  }
  if (isCloudMode && /^demo-/i.test(projectId)) {
    fail('unsupported_mode', 'staging-cloud mode does not permit demo-* emulator project IDs');
  }
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(projectId) || (isCloudMode && projectId.endsWith('-'))) {
    fail('invalid_project_id');
  }

  const keySourceUrl = isCloudMode
    ? validateCloudKeySourceUrl(rawOptions.keySourceUrl)
    : validateOfflineKeySourceUrl(rawOptions.keySourceUrl);

  if (typeof rawOptions.fetchKeys !== 'function') {
    fail('missing_key_fetcher', 'explicit offline key-fetch transport is required; implicit network fetch is forbidden');
  }

  const clock = rawOptions.clock === undefined ? Date.now : rawOptions.clock;
  if (typeof clock !== 'function') fail('invalid_config', 'clock must be a function');

  const clockSkewMs = rawOptions.clockSkewMs === undefined ? DEFAULT_CLOCK_SKEW_MS : rawOptions.clockSkewMs;
  if (!Number.isInteger(clockSkewMs) || clockSkewMs < 0 || clockSkewMs > 15_000) {
    fail('invalid_clock_skew');
  }

  const marginMs = rawOptions.marginMs === undefined ? 0 : rawOptions.marginMs;
  if (!Number.isInteger(marginMs) || marginMs < 0 || marginMs > 300_000) {
    fail('invalid_refresh_margin');
  }

  const fetchTimeoutMs = rawOptions.fetchTimeoutMs === undefined ? DEFAULT_FETCH_TIMEOUT_MS : rawOptions.fetchTimeoutMs;
  if (!Number.isInteger(fetchTimeoutMs) || fetchTimeoutMs < 50 || fetchTimeoutMs > 10_000) {
    fail('invalid_fetch_timeout');
  }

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

  emitSafeLog(logger, 'jwt_verifier_initialized');

  async function refreshKeys() {
    if (closed) fail('verifier_closed');
    if (inFlightRefresh) return inFlightRefresh;

    const controller = new AbortController();
    activeController = controller;
    let timer;

    const job = (async () => {
      stats.keyFetches++;
      try {
        assertSafeEnv();
        const response = await Promise.race([
          Promise.resolve().then(() => fetchKeys(keySourceUrl.href, {
            signal: controller.signal,
            timeoutMs: fetchTimeoutMs,
            redirect: 'error',
          })),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              reject(new JwtVerifierError('key_fetch_timeout'));
              controller.abort();
            }, fetchTimeoutMs);
            timer.unref();
            controller.signal.addEventListener('abort', () => {
              reject(new JwtVerifierError('key_fetch_aborted'));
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
        if (Buffer.byteLength(response.body, 'utf8') > maxResponseBytes) {
          fail('key_response_too_large');
        }

        const nowMs = clock();
        const parsedKeys = parseTrustedKeyResponse(response.body, nowMs);
        const maxAgeSec = parseCacheControlMaxAge(response.cacheControl || '', minCacheMaxAgeSec, maxCacheMaxAgeSec);

        if (closed) fail('verifier_closed');
        cachedKeys = parsedKeys;
        cacheExpiresAtMs = maxAgeSec > 0 ? nowMs + (maxAgeSec * 1000) : 0;
        emitSafeLog(logger, 'jwt_keys_refreshed');
        return parsedKeys;
      } catch (error) {
        // Never retain stale/expired cache on refresh failure.
        if (cacheExpiresAtMs <= clock()) {
          cachedKeys = null;
          cacheExpiresAtMs = 0;
        }
        emitSafeLog(logger, 'jwt_keys_refresh_failed');
        if (error instanceof JwtVerifierError) throw error;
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
      // Unknown kid with a valid cache: permit at most ONE controlled key refresh.
      stats.unknownKidRefreshes++;
      const refreshed = await refreshKeys();
      const found = refreshed.get(kid);
      if (!found) fail('unknown_kid');
      return found;
    }

    // Cache absent or expired: must refresh before verifying (never use expired cache).
    cachedKeys = null;
    cacheExpiresAtMs = 0;
    const fresh = await refreshKeys();
    const found = fresh.get(kid);
    if (!found) fail('unknown_kid');
    return found;
  }

  function validateClaims(payload, nowMs) {
    if (payload.aud === CUSTOM_TOKEN_AUDIENCE ||
        (typeof payload.uid === 'string' && payload.sub !== EXPECTED_SERVICE_UID && !payload.auth_time)) {
      fail('custom_token_rejected', 'Firebase custom tokens are not accepted as ID tokens');
    }

    if (payload.aud !== projectId || isProductionFirebaseTarget(String(payload.aud || ''))) {
      fail('invalid_audience');
    }

    const expectedIssuer = `https://securetoken.google.com/${projectId}`;
    if (payload.iss !== expectedIssuer || isProductionFirebaseTarget(String(payload.iss || ''))) {
      fail('invalid_issuer');
    }

    if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 128) {
      fail('invalid_subject');
    }
    if (payload.sub !== EXPECTED_SERVICE_UID) {
      fail('invalid_service_identity');
    }
    if (payload.user_id !== undefined && payload.user_id !== EXPECTED_SERVICE_UID) {
      fail('invalid_service_identity');
    }

    if (payload.service !== EXPECTED_SERVICE_CLAIM) {
      fail('invalid_service_purpose');
    }
    if (payload.environment !== EXPECTED_ENVIRONMENT_CLAIM) {
      fail('unauthorized_environment');
    }
    if (payload.device === true || Boolean(payload.device) ||
        payload.device_id !== undefined || payload.logical_node !== undefined) {
      fail('device_token_identity_forbidden');
    }

    // Validate required numeric UNIX-second timestamps: exp, iat, auth_time.
    for (const [field, errCode] of [['exp', 'invalid_exp'], ['iat', 'invalid_iat'], ['auth_time', 'invalid_auth_time']]) {
      const value = payload[field];
      if (!Number.isSafeInteger(value) || value <= 0) {
        fail(errCode);
      }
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

      if (header.alg !== ALLOWED_ALGORITHM) {
        fail('unsupported_algorithm', String(header.alg || 'missing'));
      }
      if (header.typ !== undefined && header.typ !== 'JWT') {
        fail('invalid_jwt_type');
      }
      if (typeof header.kid !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(header.kid)) {
        fail('invalid_kid');
      }

      const keyEntry = await resolveSigningKey(header.kid);
      if (closed) fail('verifier_closed');

      const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
      const signatureValid = crypto.verify('rsa-sha256', signingInput, keyEntry.publicKey, signature);
      if (!signatureValid) {
        fail('invalid_signature');
      }

      const nowMs = clock();
      validateClaims(payload, nowMs);

      stats.verifiedCount++;
      emitSafeLog(logger, 'jwt_verified');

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
        trustBoundary: Object.freeze({
          cryptographicSignatureVerified: true,
          keySource: isCloudMode
            ? 'offline-mocked-google-key-url-only'
            : 'offline-synthetic-rsa-only',
          genuineGoogleKeys: false,
          revocationChecked: false,
          realStagingPermitted: false,
          externalNetworkPermitted: false,
        }),
      });
    } catch (error) {
      stats.rejectedCount++;
      emitSafeLog(logger, 'jwt_rejected');
      if (error instanceof JwtVerifierError) throw error;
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
    emitSafeLog(logger, 'jwt_verifier_closed');
  }

  return Object.freeze({
    enabled,
    mode,
    projectId,
    keySourceUrl: keySourceUrl.href,
    trustBoundary: Object.freeze({
      cryptographicSignatureVerified: true,
      keySource: isCloudMode
        ? 'offline-mocked-google-key-url-only'
        : 'offline-synthetic-rsa-only',
      genuineGoogleKeys: false,
      revocationChecked: false,
      realStagingPermitted: false,
      externalNetworkPermitted: false,
    }),
    isClosed: () => closed,
    stats: () => Object.freeze({ ...stats }),
    verify,
    clearCache,
    close,
  });
}

module.exports = {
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
  MAX_TOKEN_BYTES,
  isApprovedCloudKeySourceUrl,
  validateOfflineKeySourceUrl,
  validateCloudKeySourceUrl,
  createLoopbackHttpsKeyFetcher,
  createMockedCloudHttpsKeyFetcher,
  createOfflineRs256Verifier,
};
