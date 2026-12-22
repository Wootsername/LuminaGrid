'use strict';

// Offline-only Firebase Auth session and token lifecycle controller (Phase 20J Stage 2).
//
// TRUST BOUNDARY NOTICE:
// Local JWT decoding and mocked offline verifiers DO NOT establish cryptographic token
// signature authenticity, genuine Firebase Auth issuance, or cloud revocation.
// Real cryptographic verification and live Firebase staging remain NOT VERIFIED and
// disabled in this milestone.
//
// Phase 20K Gate A Part 2B2: an explicit opt-in 'offline-synthetic-rs256' verification mode
// uses the EXISTING jwt-verifier.cjs implementation against LOCAL synthetic RSA test keys
// served from a controlled loopback HTTPS endpoint. A successful result proves only that the
// token signature validates against a locally trusted synthetic key. It does NOT establish
// genuine Google signing keys, genuine Firebase issuance, or revocation status.
//
// Phase 20K Gate A Part 3C: an explicit opt-in 'staging-cloud-rs256' verification mode binds
// config.mode === 'staging-cloud' to the Part 3B jwt-verifier.cjs staging-cloud profile and
// requires an explicitly injected offline signing-key fetcher. Real Google key fetching,
// genuine Google issuance, and live cloud staging remain NOT VERIFIED and disabled.

const path = require('node:path');
const { createRequire } = require('node:module');
const { STAGING_WRITER_MODES, assertArmedConfig, isProductionFirebaseTarget } = require('./config.cjs');
const { REAL_STAGING_PERMITTED, installTransportGuard } = require('./transport-guard.cjs');
const { TokenLeaseModel } = require('../../../docs/security/phase9/validation/token-lease-model.cjs');
const {
  VERIFIER_MODES,
  OFFICIAL_GOOGLE_SIGNING_KEY_HOST,
  validateCloudKeySourceUrl,
  createOfflineRs256Verifier,
  createLoopbackHttpsKeyFetcher,
} = require('./jwt-verifier.cjs');

const AUTH_VERIFICATION_MODES = Object.freeze({
  LEGACY_EMULATOR: 'legacy-emulator',
  OFFLINE_SYNTHETIC_RS256: 'offline-synthetic-rs256',
  STAGING_CLOUD_RS256: 'staging-cloud-rs256',
});
const ALLOWED_RS256_OPTION_KEYS = new Set([
  'keySourceUrl', 'ca', 'servername', 'fetchTimeoutMs', 'clockSkewMs',
  'minCacheMaxAgeSec', 'maxCacheMaxAgeSec',
]);
const ALLOWED_CLOUD_RS256_OPTION_KEYS = new Set([
  'keySourceUrl', 'ca', 'servername', 'fetchKeys', 'fetchTimeoutMs', 'clockSkewMs',
  'minCacheMaxAgeSec', 'maxCacheMaxAgeSec',
]);

const PHASE7_PKG = path.resolve(__dirname, '../../ingestion-phase7/package.json');
const loadPhase7 = createRequire(PHASE7_PKG);

const EXPECTED_SERVICE_UID = 'phase7-ingress';
const EXPECTED_SERVICE_CLAIM = 'telemetry-ingress';
const EXPECTED_ENVIRONMENT_CLAIM = 'phase7-staging';
const DEFAULT_REFRESH_MARGIN_MS = 60_000;
const SDK_INTERNAL_REFRESH_THRESHOLD_MS = 300_000;
const DEFAULT_BRIDGE_REFRESH_MARGIN_MS = 360_000;
const MAX_BRIDGE_REFRESH_MARGIN_MS = 900_000;
const CLEANUP_TIMEOUT_MS = 250;
const MAX_TOKEN_LENGTH = 8192;
const MAX_CUSTOM_TOKEN_LENGTH = 4096;
const MAX_LEASE_LIFETIME_MS = 3_600_000;

const ALLOWED_LOG_EVENTS = new Set([
  'auth_session_started',
  'token_lease_ready',
  'token_lease_unavailable',
  'auth_session_invalidated',
  'auth_session_revoked',
  'auth_session_closed',
  'auth_bridge_clone_created',
  'auth_bridge_clone_revoked',
  'auth_bridge_clone_closed',
  'auth_bridge_clone_denied',
  'rs256_token_verified',
  'rs256_token_rejected',
  'read_only_probe_started',
  'read_only_probe_succeeded',
  'read_only_probe_failed',
]);

class AuthSessionError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'AuthSessionError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new AuthSessionError(code, detail);
}

function emitSafeLog(logger, event) {
  if (typeof logger !== 'function') return;
  const name = ALLOWED_LOG_EVENTS.has(event) ? event : 'token_lease_unavailable';
  try {
    logger(Object.freeze({ event: name }));
  } catch {}
}

function decodeBase64UrlJson(segment) {
  if (typeof segment !== 'string' || !segment || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    fail('invalid_token_format');
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    fail('invalid_token_format');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('invalid_token_format');
  }
  return parsed;
}

// Local shape/claim pre-check ONLY. Never establishes cryptographic authenticity.
function inspectUnverifiedJwtClaims(token, {
  expectedProjectId,
  clock = Date.now,
  marginMs = DEFAULT_REFRESH_MARGIN_MS,
  allowUnsignedMock = true,
} = {}) {
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH || /[\r\n\s]/.test(token)) {
    fail('invalid_token_format');
  }
  if (typeof expectedProjectId !== 'string' || !expectedProjectId || isProductionFirebaseTarget(expectedProjectId)) {
    fail('invalid_project_context');
  }

  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]*$/.test(part))) {
    fail('invalid_token_format');
  }

  const header = decodeBase64UrlJson(parts[0]);
  const claims = decodeBase64UrlJson(parts[1]);

  if (allowUnsignedMock) {
    if (header.alg !== 'none' && header.alg !== 'RS256') {
      fail('invalid_token_algorithm');
    }
    if (header.alg === 'RS256' && !parts[2]) {
      fail('invalid_token_format');
    }
  } else {
    if (header.alg !== 'RS256' || !parts[2]) {
      fail('invalid_token_algorithm');
    }
  }

  if (typeof claims.iss !== 'string' || !claims.iss) {
    fail('missing_issuer');
  }
  const expectedIssuer = `https://securetoken.google.com/${expectedProjectId}`;
  if (claims.iss !== expectedIssuer || isProductionFirebaseTarget(claims.iss)) {
    fail('invalid_issuer');
  }

  if (claims.aud !== expectedProjectId || isProductionFirebaseTarget(String(claims.aud || ''))) {
    fail('invalid_audience');
  }

  if (claims.sub !== EXPECTED_SERVICE_UID) {
    fail('invalid_service_identity');
  }
  if (claims.user_id !== undefined && claims.user_id !== EXPECTED_SERVICE_UID) {
    fail('invalid_service_identity');
  }
  if (claims.service !== EXPECTED_SERVICE_CLAIM) {
    fail('invalid_service_purpose');
  }
  if (claims.environment !== EXPECTED_ENVIRONMENT_CLAIM) {
    fail('unauthorized_environment');
  }
  if (claims.device === true || Boolean(claims.device) ||
      claims.device_id !== undefined || claims.logical_node !== undefined) {
    fail('device_token_identity_forbidden');
  }

  if (!Number.isInteger(claims.exp) || claims.exp <= 0) {
    fail('invalid_token_expiry');
  }
  const now = clock();
  const expiresAtMs = claims.exp * 1000;
  if (!Number.isFinite(now) || expiresAtMs <= now) {
    fail('expired_lease');
  }
  if (expiresAtMs <= now + marginMs) {
    fail('lease_within_refresh_margin');
  }
  if (expiresAtMs > now + MAX_LEASE_LIFETIME_MS) {
    fail('invalid_token_expiry');
  }

  return Object.freeze({
    alg: header.alg,
    aud: claims.aud,
    iss: claims.iss,
    sub: claims.sub,
    service: claims.service,
    environment: claims.environment,
    expiresAtMs,
    cryptographicallyVerified: false,
  });
}

function wrapMockAuthTransport(authMockTransport, guardRef) {
  return async function checkedAuthTransport(target, requestOptions) {
    if (!requestOptions || requestOptions.redirect !== 'error') {
      fail('auth_redirect_policy_missing');
    }
    const response = await authMockTransport(target, requestOptions);
    if (!response || typeof response !== 'object') {
      fail('invalid_auth_response');
    }
    if (response.redirected === true || response.type === 'opaqueredirect') {
      fail('auth_redirect_rejected');
    }
    if (typeof response.status === 'number' && response.status >= 300 && response.status < 400) {
      fail('auth_redirect_rejected');
    }
    if (response.headers && typeof response.headers.get === 'function' &&
        response.headers.get('location') && response.status !== 200) {
      fail('auth_redirect_rejected');
    }
    // Extract synthetic refreshToken from mocked JSON responses without logging it,
    // so transport-guard can verify it never leaks into any subsequent URL.
    if (typeof response.clone === 'function' && guardRef.current) {
      try {
        const cloned = await response.clone().json();
        if (typeof cloned?.refreshToken === 'string') guardRef.current.registerSensitiveToken(cloned.refreshToken);
        if (typeof cloned?.refresh_token === 'string') guardRef.current.registerSensitiveToken(cloned.refresh_token);
        if (typeof cloned?.idToken === 'string') guardRef.current.registerSensitiveToken(cloned.idToken);
        if (typeof cloned?.access_token === 'string') guardRef.current.registerSensitiveToken(cloned.access_token);
      } catch {}
    }
    return response;
  };
}

function boundedCleanup(promise, ms = CLEANUP_TIMEOUT_MS) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise(resolve => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function validateBridgeDatabaseUrl(databaseURL, config) {
  if (typeof databaseURL !== 'string' || !databaseURL || databaseURL.length > 512 || /[\r\n\s]/.test(databaseURL)) {
    fail('invalid_bridge_database_url');
  }
  let parsed;
  try {
    parsed = new URL(databaseURL);
  } catch {
    fail('invalid_bridge_database_url');
  }
  if (parsed.username || parsed.password || parsed.hash || isProductionFirebaseTarget(parsed.href)) {
    fail('invalid_bridge_database_url');
  }
  const expectedPort = String(config.firebase.databasePort);
  const actualPort = parsed.port ||
    (parsed.protocol === 'wss:' || parsed.protocol === 'https:'
      ? '443'
      : (parsed.protocol === 'ws:' || parsed.protocol === 'http:' ? '80' : ''));
  if (parsed.protocol !== config.firebase.protocol ||
      parsed.hostname.toLowerCase() !== config.firebase.databaseHost ||
      actualPort !== expectedPort ||
      (parsed.pathname !== '/' && parsed.pathname !== '') ||
      parsed.searchParams.get('ns') !== config.firebase.namespace ||
      [...parsed.searchParams.keys()].length !== 1) {
    fail('invalid_bridge_database_url');
  }
  return parsed.href;
}

function createOfflineAuthSession(rawConfig, {
  getCustomToken,
  verifyToken,
  authMockTransport,
  wsMockFactory,
  tlsCa,
  clock = Date.now,
  logger = () => {},
  marginMs,
  timeoutMs,
  appName,
  enableAppBridge = false,
  authVerificationMode = AUTH_VERIFICATION_MODES.LEGACY_EMULATOR,
  rs256,
} = {}) {
  // Step 1: Fail closed on disarmed or malformed configuration BEFORE touching guard or SDKs.
  const config = assertArmedConfig(rawConfig);

  if (typeof enableAppBridge !== 'boolean') {
    fail('invalid_bridge_option');
  }
  if (wsMockFactory !== undefined && typeof wsMockFactory !== 'function') {
    fail('invalid_ws_mock_factory');
  }
  if (authVerificationMode !== AUTH_VERIFICATION_MODES.LEGACY_EMULATOR &&
      authVerificationMode !== AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256 &&
      authVerificationMode !== AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256) {
    fail('invalid_auth_verification_mode');
  }

  const isCloudConfig = config.mode === STAGING_WRITER_MODES.STAGING_CLOUD;
  const isCloudAuthMode = authVerificationMode === AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256;
  if (isCloudAuthMode && !isCloudConfig) {
    fail('cloud_auth_requires_staging_cloud_config', 'staging-cloud-rs256 mode requires config.mode === staging-cloud');
  }
  if (isCloudConfig && !isCloudAuthMode) {
    fail('staging_cloud_requires_cloud_rs256_mode', 'staging-cloud config forbids implicit fallback to emulator or local-synthetic modes');
  }

  const rs256Mode = authVerificationMode === AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256 || isCloudAuthMode;

  if (typeof getCustomToken !== 'function') {
    fail('missing_custom_token_provider');
  }
  if (rs256Mode) {
    // A caller-supplied verifier callback can NEVER stand in for cryptographic proof in RS256 mode.
    if (verifyToken !== undefined) fail('verify_callback_forbidden_in_rs256_mode');
    if (!rs256 || typeof rs256 !== 'object' || Array.isArray(rs256)) fail('missing_rs256_options');
    const allowedOptionKeys = isCloudAuthMode ? ALLOWED_CLOUD_RS256_OPTION_KEYS : ALLOWED_RS256_OPTION_KEYS;
    for (const key of Object.keys(rs256)) {
      if (!allowedOptionKeys.has(key)) fail('unexpected_rs256_option', key);
    }
    if (rs256.ca === undefined || rs256.ca === null || rs256.ca === '') {
      fail('missing_rs256_trust_anchor', 'explicit local synthetic CA is required');
    }
    if (isCloudAuthMode) {
      validateCloudKeySourceUrl(rs256.keySourceUrl);
      if (rs256.servername !== undefined && rs256.servername !== OFFICIAL_GOOGLE_SIGNING_KEY_HOST) {
        fail('invalid_tls_servername', 'staging-cloud signing-key TLS servername must be exact www.googleapis.com');
      }
      if (typeof rs256.fetchKeys !== 'function') {
        fail('missing_cloud_key_fetcher', 'Part 3C requires an explicitly injected offline signing-key fetcher');
      }
    }
  } else {
    if (rs256 !== undefined) fail('rs256_options_require_rs256_mode');
    if (typeof verifyToken !== 'function') {
      fail('missing_token_verifier');
    }
  }
  if (typeof authMockTransport !== 'function') {
    fail('missing_mock_auth_transport', 'Stage 2 requires an explicit offline mocked Auth transport');
  }
  if (!config.firebase.authApiKey) {
    fail('missing_auth_api_key');
  }
  const requiredAuthHosts = ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com'];
  if (!requiredAuthHosts.every(host => config.firebase.authHosts.includes(host))) {
    fail('missing_auth_hosts', 'config.firebase.authHosts must explicitly allow both Auth endpoints');
  }

  // RS256 mode always uses the >300s margin: the post-verification exact-token check calls
  // getIdToken(user, false), which must never trigger an unverified SDK-internal refresh.
  const requiresSdkSafeMargin = enableAppBridge || rs256Mode;
  const effectiveMarginMs = marginMs === undefined
    ? (requiresSdkSafeMargin ? DEFAULT_BRIDGE_REFRESH_MARGIN_MS : DEFAULT_REFRESH_MARGIN_MS)
    : marginMs;
  if (requiresSdkSafeMargin) {
    // Bridge mode MUST refresh source App A strictly before @firebase/auth's 300s
    // internal StsTokenManager.isExpired threshold so cloned App B never triggers
    // an unexpected independent /v1/token refresh.
    if (!Number.isInteger(effectiveMarginMs) ||
        effectiveMarginMs <= SDK_INTERNAL_REFRESH_THRESHOLD_MS ||
        effectiveMarginMs > MAX_BRIDGE_REFRESH_MARGIN_MS) {
      fail('invalid_refresh_margin');
    }
  } else if (!Number.isInteger(effectiveMarginMs) || effectiveMarginMs < 1000 || effectiveMarginMs > 300_000) {
    fail('invalid_refresh_margin');
  }

  const effectiveTimeoutMs = timeoutMs === undefined ? config.transport.operationTimeoutMs : timeoutMs;
  if (!Number.isInteger(effectiveTimeoutMs) || effectiveTimeoutMs < 20 || effectiveTimeoutMs > config.transport.operationTimeoutMs) {
    fail('invalid_timeout');
  }

  // Construct the EXISTING jwt-verifier.cjs RS256 verifier (no network at construction).
  // - offline-synthetic-rs256 uses createLoopbackHttpsKeyFetcher (callers cannot inject keys).
  // - staging-cloud-rs256 uses the Part 3B staging-cloud verifier profile with the explicitly
  //   injected controlled offline signing-key fetcher (zero live Google requests).
  let rs256Verifier = null;
  if (rs256Mode) {
    rs256Verifier = createOfflineRs256Verifier({
      enabled: true,
      mode: isCloudAuthMode ? VERIFIER_MODES.STAGING_CLOUD : VERIFIER_MODES.OFFLINE_SYNTHETIC,
      projectId: config.firebase.projectId,
      keySourceUrl: rs256.keySourceUrl,
      fetchKeys: isCloudAuthMode
        ? rs256.fetchKeys
        : createLoopbackHttpsKeyFetcher({ ca: rs256.ca, servername: rs256.servername }),
      clock,
      marginMs: 0,
      ...(rs256.clockSkewMs !== undefined ? { clockSkewMs: rs256.clockSkewMs } : {}),
      ...(rs256.fetchTimeoutMs !== undefined ? { fetchTimeoutMs: rs256.fetchTimeoutMs } : {}),
      ...(rs256.minCacheMaxAgeSec !== undefined ? { minCacheMaxAgeSec: rs256.minCacheMaxAgeSec } : {}),
      ...(rs256.maxCacheMaxAgeSec !== undefined ? { maxCacheMaxAgeSec: rs256.maxCacheMaxAgeSec } : {}),
    });
    const expectedVerifierMode = isCloudAuthMode ? VERIFIER_MODES.STAGING_CLOUD : VERIFIER_MODES.OFFLINE_SYNTHETIC;
    if (rs256Verifier.mode !== expectedVerifierMode ||
        rs256Verifier.trustBoundary.genuineGoogleKeys !== false ||
        rs256Verifier.trustBoundary.revocationChecked !== false ||
        rs256Verifier.trustBoundary.realStagingPermitted !== false ||
        rs256Verifier.trustBoundary.externalNetworkPermitted !== false) {
      rs256Verifier.close();
      fail('trust_boundary_violation');
    }
  }

  // Step 2: Install transport guard BEFORE importing firebase/app or firebase/auth.
  // Fails closed with sdk_loaded_before_transport_guard if SDKs were already required.
  const guardRef = { current: null };
  let guard;
  try {
    guard = installTransportGuard(config, {
      authMockTransport: wrapMockAuthTransport(authMockTransport, guardRef),
      ...(wsMockFactory !== undefined ? { wsMockFactory } : {}),
      ...(tlsCa !== undefined ? { tlsCa } : {}),
    });
  } catch (error) {
    if (rs256Verifier) rs256Verifier.close();
    throw error;
  }
  guardRef.current = guard;

  let app = null;
  let auth = null;
  let initializeAppFn = null;
  let deleteAppFn = null;
  let initializeAuthFn = null;
  let inMemoryPersistenceRef = null;
  let signOutFn = null;
  let signInWithCustomTokenFn = null;
  let updateCurrentUserFn = null;
  let getIdTokenFn = null;

  try {
    const appSdk = loadPhase7('firebase/app');
    const authSdk = loadPhase7('firebase/auth');
    initializeAppFn = appSdk.initializeApp;
    deleteAppFn = appSdk.deleteApp;
    initializeAuthFn = authSdk.initializeAuth;
    inMemoryPersistenceRef = authSdk.inMemoryPersistence;
    signOutFn = authSdk.signOut;
    signInWithCustomTokenFn = authSdk.signInWithCustomToken;
    updateCurrentUserFn = authSdk.updateCurrentUser;
    getIdTokenFn = authSdk.getIdToken;

    const uniqueName = appName || `phase20j-auth-${process.pid}-${Date.now()}`;
    app = initializeAppFn(
      { projectId: config.firebase.projectId, apiKey: config.firebase.authApiKey },
      uniqueName,
    );
    auth = initializeAuthFn(app, { persistence: inMemoryPersistenceRef });
  } catch (error) {
    guard.uninstall();
    if (rs256Verifier) rs256Verifier.close();
    throw error;
  }

  let currentUser = null;
  let revoked = false;
  let closed = false;
  let sessionGeneration = 0;
  let cloneSequence = 0;
  const activeClones = new Set();
  const pendingTeardowns = new Set();
  const bridgeDiagnostics = {
    clonesCreated: 0,
    clonesClosed: 0,
    clonesRevoked: 0,
    clonesDeniedByFence: 0,
    proactiveRefreshesStopped: 0,
  };

  // RS256-mode token bindings (never hold tokens in diagnostics or logs).
  // issuedBinding: exact ID token most recently returned by the current Firebase Auth user.
  // verifiedBinding: the ONLY token value admitted for use; set solely after a successful
  // jwt-verifier.cjs result, an exact SDK-token match, and post-await generation fencing.
  let issuedBinding = null;
  let verifiedBinding = null;
  const rs256Diagnostics = {
    verificationAttempts: 0,
    verificationsSucceeded: 0,
    verificationsRejected: 0,
    verificationsSuperseded: 0,
    tokensAdmitted: 0,
    cloneTokenChecks: 0,
    lastRejectionCode: null,
  };

  function clearRs256Bindings() {
    issuedBinding = null;
    verifiedBinding = null;
  }

  function recordRs256Rejection(code) {
    rs256Diagnostics.verificationsRejected++;
    rs256Diagnostics.lastRejectionCode = typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code)
      ? code
      : 'verification_failed';
    emitSafeLog(logger, 'rs256_token_rejected');
  }

  function isVerifiedTokenAdmissible(token, generation) {
    return rs256Mode &&
      !closed &&
      !revoked &&
      verifiedBinding !== null &&
      typeof token === 'string' &&
      verifiedBinding.token === token &&
      verifiedBinding.generation === generation &&
      verifiedBinding.generation === sessionGeneration &&
      verifiedBinding.user === currentUser &&
      currentUser !== null;
  }

  function trackTeardown(promise) {
    pendingTeardowns.add(promise);
    const cleanup = () => pendingTeardowns.delete(promise);
    promise.then(cleanup, cleanup);
    return promise;
  }

  function teardownCloneRecord(record, { fromRevoke = false, onStep = null } = {}) {
    if (fromRevoke) record.revoked = true;
    if (record.teardownPromise) return record.teardownPromise;

    record.closed = true;
    const stepCb = typeof onStep === 'function' ? onStep : record.onTeardownStep;
    const listeners = [...record.revokeListeners];
    record.revokeListeners.clear();

    // Synchronous teardown prefix in strict required order:
    // 1. goOffline(dbB) -> 2. abort active sockets -> notify in-flight waiters.
    if (record.db && record.dbSdk) {
      try { record.dbSdk.goOffline(record.db); } catch {}
      if (typeof stepCb === 'function') { try { stepCb('goOffline'); } catch {} }
    }
    guard.abortActiveSockets();
    if (typeof stepCb === 'function') { try { stepCb('abortActiveSockets'); } catch {} }

    for (const listener of listeners) {
      try { listener({ revoked: record.revoked, closed: true }); } catch {}
    }

    const job = (async () => {
      try {
        // 3. signOut(authB) BEFORE deleteApp(appB): clears cloned currentUser & stops ProactiveRefresh.
        const clonedUserBeforeSignOut = record.auth ? record.auth.currentUser : null;
        if (record.auth && typeof signOutFn === 'function') {
          await boundedCleanup(signOutFn(record.auth), CLEANUP_TIMEOUT_MS);
          if (typeof stepCb === 'function') { try { stepCb('signOut'); } catch {} }
          if (clonedUserBeforeSignOut &&
              clonedUserBeforeSignOut.proactiveRefresh &&
              clonedUserBeforeSignOut.proactiveRefresh.isRunning === false) {
            bridgeDiagnostics.proactiveRefreshesStopped++;
          }
        }
        // 4. deleteApp(appB) bounded.
        if (record.app && typeof deleteAppFn === 'function') {
          await boundedCleanup(deleteAppFn(record.app), CLEANUP_TIMEOUT_MS);
          if (typeof stepCb === 'function') { try { stepCb('deleteApp'); } catch {} }
        }
      } finally {
        record.db = null;
        record.dbSdk = null;
        record.auth = null;
        record.app = null;
        activeClones.delete(record);
        bridgeDiagnostics.clonesClosed++;
        if (record.revoked) {
          bridgeDiagnostics.clonesRevoked++;
          emitSafeLog(logger, 'auth_bridge_clone_revoked');
        } else {
          emitSafeLog(logger, 'auth_bridge_clone_closed');
        }
      }
    })();

    record.teardownPromise = trackTeardown(job);
    return record.teardownPromise;
  }

  function teardownAllClones({ fromRevoke = false } = {}) {
    for (const record of [...activeClones]) {
      void teardownCloneRecord(record, { fromRevoke });
    }
  }

  async function exchangeWithSdk(signal) {
    if (closed) fail('session_closed');
    if (revoked) fail('session_revoked');
    if (signal && signal.aborted) fail('operation_aborted');

    // Never allow a prior verified token binding to carry across a new exchange or refresh.
    clearRs256Bindings();

    const generationAtStart = sessionGeneration;
    let idToken;

    if (!currentUser) {
      const customToken = await Promise.resolve().then(() => getCustomToken({ signal }));
      if (closed) fail('session_closed');
      if (revoked || generationAtStart !== sessionGeneration) fail('session_revoked');
      if (signal && signal.aborted) fail('operation_aborted');

      if (typeof customToken !== 'string' || !customToken ||
          customToken.length > MAX_CUSTOM_TOKEN_LENGTH || /[\r\n\s]/.test(customToken)) {
        fail('invalid_custom_token');
      }
      guard.registerSensitiveToken(customToken);

      const credential = await signInWithCustomTokenFn(auth, customToken);
      if (closed || revoked || generationAtStart !== sessionGeneration || (signal && signal.aborted)) {
        currentUser = null;
        fail(closed ? 'session_closed' : 'session_revoked');
      }
      const user = credential && credential.user;
      if (!user || user.uid !== EXPECTED_SERVICE_UID) {
        currentUser = null;
        fail('invalid_service_identity');
      }
      currentUser = user;
      idToken = await getIdTokenFn(user, false);
    } else {
      idToken = await getIdTokenFn(currentUser, true);
    }

    if (closed || revoked || generationAtStart !== sessionGeneration || (signal && signal.aborted)) {
      currentUser = null;
      clearRs256Bindings();
      fail(closed ? 'session_closed' : 'session_revoked');
    }

    if (typeof idToken !== 'string' || !idToken) {
      fail('invalid_refresh_response');
    }
    guard.registerSensitiveToken(idToken);

    let unverifiedClaims;
    try {
      unverifiedClaims = inspectUnverifiedJwtClaims(idToken, {
        expectedProjectId: config.firebase.projectId,
        clock,
        marginMs: effectiveMarginMs,
        allowUnsignedMock: !rs256Mode,
      });
    } catch (error) {
      if (rs256Mode) {
        recordRs256Rejection(error && error.code);
      }
      throw error;
    }

    if (rs256Mode) {
      issuedBinding = Object.freeze({
        token: idToken,
        generation: generationAtStart,
        user: currentUser,
      });
    }

    return {
      token: idToken,
      expiresAtMs: unverifiedClaims.expiresAtMs,
      unverifiedClaims,
      generation: generationAtStart,
    };
  }

  async function verifyLease(lease) {
    if (closed || revoked) return false;
    if (!lease || typeof lease.token !== 'string' || !lease.unverifiedClaims) return false;

    if (rs256Mode) {
      verifiedBinding = null;
      const expectedGen = lease.generation;
      if (!issuedBinding ||
          issuedBinding.token !== lease.token ||
          issuedBinding.generation !== expectedGen ||
          expectedGen !== sessionGeneration ||
          issuedBinding.user !== currentUser ||
          !currentUser) {
        recordRs256Rejection('token_session_mismatch');
        return false;
      }

      rs256Diagnostics.verificationAttempts++;
      let verified;
      try {
        verified = await rs256Verifier.verify(lease.token);
      } catch (error) {
        verifiedBinding = null;
        if (closed || revoked || expectedGen !== sessionGeneration) {
          rs256Diagnostics.verificationsSuperseded++;
        }
        recordRs256Rejection(error && error.code);
        return false;
      }

      // Generation & revocation fence after asynchronous key fetch + RSA verification.
      if (closed ||
          revoked ||
          !issuedBinding ||
          issuedBinding.token !== lease.token ||
          issuedBinding.generation !== expectedGen ||
          expectedGen !== sessionGeneration ||
          issuedBinding.user !== currentUser ||
          !currentUser) {
        verifiedBinding = null;
        rs256Diagnostics.verificationsSuperseded++;
        recordRs256Rejection('verification_superseded');
        return false;
      }

      // Confirm the verified token is still the exact ID token held by the active Auth user.
      let activeSdkToken = null;
      try {
        activeSdkToken = await getIdTokenFn(currentUser, false);
      } catch {
        activeSdkToken = null;
      }
      if (closed ||
          revoked ||
          expectedGen !== sessionGeneration ||
          activeSdkToken !== lease.token ||
          currentUser?.stsTokenManager?.accessToken !== lease.token) {
        verifiedBinding = null;
        recordRs256Rejection('sdk_token_mismatch');
        return false;
      }

      const expectedKeySource = isCloudAuthMode
        ? 'offline-mocked-google-key-url-only'
        : 'offline-synthetic-rsa-only';
      if (!verified ||
          verified.verified !== true ||
          verified.alg !== 'RS256' ||
          verified.aud !== config.firebase.projectId ||
          verified.sub !== EXPECTED_SERVICE_UID ||
          verified.service !== EXPECTED_SERVICE_CLAIM ||
          verified.environment !== EXPECTED_ENVIRONMENT_CLAIM ||
          verified.expiresAtMs !== lease.expiresAtMs ||
          !verified.trustBoundary ||
          verified.trustBoundary.cryptographicSignatureVerified !== true ||
          verified.trustBoundary.keySource !== expectedKeySource ||
          verified.trustBoundary.genuineGoogleKeys !== false ||
          verified.trustBoundary.revocationChecked !== false ||
          verified.trustBoundary.realStagingPermitted !== false ||
          verified.trustBoundary.externalNetworkPermitted !== false) {
        verifiedBinding = null;
        recordRs256Rejection('invalid_verifier_result');
        return false;
      }

      verifiedBinding = Object.freeze({
        token: lease.token,
        generation: expectedGen,
        user: currentUser,
        kid: verified.kid,
        expiresAtMs: verified.expiresAtMs,
      });
      rs256Diagnostics.verificationsSucceeded++;
      emitSafeLog(logger, 'rs256_token_verified');
      return true;
    }

    const result = await verifyToken(
      Object.freeze({
        token: lease.token,
        expiresAtMs: lease.expiresAtMs,
        unverifiedClaims: lease.unverifiedClaims,
      }),
      Object.freeze({
        expectedProjectId: config.firebase.projectId,
        expectedUid: EXPECTED_SERVICE_UID,
        expectedService: EXPECTED_SERVICE_CLAIM,
        expectedEnvironment: EXPECTED_ENVIRONMENT_CLAIM,
        mode: config.mode,
      }),
    );
    if (result === true) return true;
    return Boolean(result && typeof result === 'object' && result.verified === true);
  }

  const leaseModel = new TokenLeaseModel({
    exchange: exchangeWithSdk,
    verify: verifyLease,
    clock,
    logger: entry => emitSafeLog(logger, entry?.event),
    marginMs: effectiveMarginMs,
    timeoutMs: effectiveTimeoutMs,
  });

  emitSafeLog(logger, 'auth_session_started');

  async function getToken() {
    if (closed) fail('session_closed');
    if (revoked) fail('session_revoked');
    const generationBefore = sessionGeneration;
    let token;
    try {
      token = await leaseModel.get();
    } catch {
      if (rs256Mode) verifiedBinding = null;
      if (closed) fail('session_closed');
      if (revoked) fail('session_revoked');
      fail('credential_unavailable');
    }
    if (closed) fail('session_closed');
    if (revoked || generationBefore !== sessionGeneration) {
      if (rs256Mode) verifiedBinding = null;
      fail('session_revoked');
    }
    if (rs256Mode) {
      if (!isVerifiedTokenAdmissible(token, generationBefore) ||
          currentUser?.stsTokenManager?.accessToken !== token) {
        verifiedBinding = null;
        recordRs256Rejection('unverified_token_rejected');
        fail('credential_unavailable');
      }
      rs256Diagnostics.tokensAdmitted++;
    }
    return token;
  }

  // Opt-in Option B public SDK bridge: creates a tracked per-operation App B,
  // initializes Auth B in memory BEFORE Database B, transfers source userA via
  // supported public updateCurrentUser(authB, userA), and enforces generation
  // fencing before cloning, after async cloning, and before DB operations.
  async function createBridgedSession({
    databaseURL,
    appName: cloneAppName,
    onStage = () => {},
    onTeardownStep = null,
  } = {}) {
    if (!enableAppBridge) fail('auth_bridge_disabled');
    if (closed) fail('session_closed');
    if (revoked) fail('session_revoked');

    const safeDatabaseUrl = validateBridgeDatabaseUrl(databaseURL, config);

    // Ensure App A holds a verified, fresh lease with margin > 300s SDK threshold.
    const generationBeforeLease = sessionGeneration;
    const admittedToken = await getToken();

    // Generation fence #1: immediately before initializing/cloning App B.
    if (closed) fail('session_closed');
    if (revoked || sessionGeneration !== generationBeforeLease || !currentUser) {
      bridgeDiagnostics.clonesDeniedByFence++;
      emitSafeLog(logger, 'auth_bridge_clone_denied');
      fail('session_revoked');
    }
    if (rs256Mode && !isVerifiedTokenAdmissible(admittedToken, generationBeforeLease)) {
      bridgeDiagnostics.clonesDeniedByFence++;
      emitSafeLog(logger, 'auth_bridge_clone_denied');
      fail('credential_unavailable');
    }

    const boundGeneration = sessionGeneration;
    const sourceUser = currentUser;
    const cloneId = ++cloneSequence;
    const uniqueCloneName = cloneAppName || `phase20k-bridge-${process.pid}-${cloneId}`;

    const appB = initializeAppFn(
      {
        projectId: config.firebase.projectId,
        apiKey: config.firebase.authApiKey,
        databaseURL: safeDatabaseUrl,
      },
      uniqueCloneName,
    );
    const authB = initializeAuthFn(appB, { persistence: inMemoryPersistenceRef });

    const record = {
      id: cloneId,
      app: appB,
      auth: authB,
      db: null,
      dbSdk: null,
      generation: boundGeneration,
      admittedToken,
      revoked: false,
      closed: false,
      teardownPromise: null,
      revokeListeners: new Set(),
      onTeardownStep: typeof onTeardownStep === 'function' ? onTeardownStep : null,
    };

    // Track App B BEFORE any await so concurrent revoke()/close() always terminates it.
    activeClones.add(record);
    bridgeDiagnostics.clonesCreated++;

    function isRecordValid() {
      const baseValid = !closed &&
        !revoked &&
        !record.revoked &&
        !record.closed &&
        sessionGeneration === boundGeneration &&
        Boolean(record.auth && record.auth.currentUser && record.auth.currentUser.uid === EXPECTED_SERVICE_UID);
      if (!baseValid) return false;
      if (rs256Mode) {
        return isVerifiedTokenAdmissible(record.admittedToken, boundGeneration) &&
          record.auth.currentUser?.stsTokenManager?.accessToken === record.admittedToken;
      }
      return true;
    }

    try {
      await Promise.resolve(onStage('before_clone', { cloneId, generation: boundGeneration }));
      if (closed || revoked || record.revoked || sessionGeneration !== boundGeneration ||
          (rs256Mode && !isVerifiedTokenAdmissible(admittedToken, boundGeneration))) {
        bridgeDiagnostics.clonesDeniedByFence++;
        emitSafeLog(logger, 'auth_bridge_clone_denied');
        fail(closed ? 'session_closed' : 'session_revoked');
      }

      // Supported public API: clones userA into authB in memory with 0 extra Auth HTTP calls.
      await updateCurrentUserFn(authB, sourceUser);

      await Promise.resolve(onStage('after_clone', { cloneId, generation: boundGeneration }));

      if (rs256Mode && authB.currentUser) {
        const clonedToken = await getIdTokenFn(authB.currentUser, false);
        rs256Diagnostics.cloneTokenChecks++;
        if (clonedToken !== admittedToken) {
          recordRs256Rejection('cloned_token_mismatch');
          fail('credential_unavailable');
        }
      }

      // Generation fence #2: after async updateCurrentUser completes.
      if (!isRecordValid()) {
        bridgeDiagnostics.clonesDeniedByFence++;
        emitSafeLog(logger, 'auth_bridge_clone_denied');
        fail(closed ? 'session_closed' : 'session_revoked');
      }
    } catch (error) {
      await teardownCloneRecord(record, { fromRevoke: revoked || record.revoked, onStep: onTeardownStep });
      throw error;
    }

    emitSafeLog(logger, 'auth_bridge_clone_created');

    return Object.freeze({
      id: cloneId,
      app: appB,
      auth: authB,
      generation: boundGeneration,
      attachDatabase(db, dbSdk) {
        if (!isRecordValid()) {
          bridgeDiagnostics.clonesDeniedByFence++;
          emitSafeLog(logger, 'auth_bridge_clone_denied');
          fail(closed ? 'session_closed' : 'session_revoked');
        }
        record.db = db;
        record.dbSdk = dbSdk;
      },
      // Generation fence #3: called before starting database operations or mutations.
      assertValid() {
        if (!isRecordValid()) {
          bridgeDiagnostics.clonesDeniedByFence++;
          emitSafeLog(logger, 'auth_bridge_clone_denied');
          fail(closed ? 'session_closed' : 'session_revoked');
        }
      },
      isValid: isRecordValid,
      onRevoke(listener) {
        if (typeof listener !== 'function') return () => {};
        if (closed || revoked || record.revoked || record.closed) {
          try { listener({ revoked: true, closed }); } catch {}
          return () => {};
        }
        record.revokeListeners.add(listener);
        return () => record.revokeListeners.delete(listener);
      },
      teardown(opts) {
        return teardownCloneRecord(record, {
          fromRevoke: Boolean(opts?.fromRevoke || revoked || record.revoked),
          onStep: opts?.onStep || onTeardownStep,
        });
      },
    });
  }

  function invalidate() {
    if (closed) return;
    sessionGeneration++;
    currentUser = null;
    clearRs256Bindings();
    leaseModel.invalidate();
    teardownAllClones({ fromRevoke: false });
    emitSafeLog(logger, 'auth_session_invalidated');
  }

  function revoke() {
    if (revoked && closed) return;
    revoked = true;
    sessionGeneration++;
    currentUser = null;
    clearRs256Bindings();
    leaseModel.close();
    if (rs256Verifier) rs256Verifier.close();
    // Explicitly tear down EVERY tracked cloned App B (signing out App A alone
    // does NOT clear cloned credentials on App B).
    teardownAllClones({ fromRevoke: true });
    if (auth && typeof signOutFn === 'function') {
      trackTeardown(boundedCleanup(signOutFn(auth), CLEANUP_TIMEOUT_MS));
    }
    emitSafeLog(logger, 'auth_session_revoked');
  }

  async function waitForTeardowns() {
    while (pendingTeardowns.size > 0) {
      await Promise.allSettled([...pendingTeardowns]);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    sessionGeneration++;
    currentUser = null;
    clearRs256Bindings();
    leaseModel.close();
    if (rs256Verifier) rs256Verifier.close();
    teardownAllClones({ fromRevoke: revoked });
    try {
      await waitForTeardowns();
      if (auth && typeof signOutFn === 'function') {
        await boundedCleanup(signOutFn(auth), CLEANUP_TIMEOUT_MS);
      }
      if (app && typeof deleteAppFn === 'function') {
        await boundedCleanup(deleteAppFn(app), CLEANUP_TIMEOUT_MS);
      }
    } finally {
      app = null;
      auth = null;
      guard.uninstall();
      emitSafeLog(logger, 'auth_session_closed');
    }
  }

  return Object.freeze({
    config,
    guard,
    authVerificationMode,
    trustBoundary: Object.freeze({
      cryptographicVerification: false,
      syntheticRs256SignatureVerified: rs256Mode,
      keySource: isCloudAuthMode
        ? 'offline-mocked-google-key-url-only'
        : (rs256Mode ? 'offline-synthetic-local-rsa-only' : 'unverified-emulator-mock'),
      genuineCloudIssuance: false,
      genuineGoogleKeys: false,
      revocationChecked: false,
      mode: isCloudAuthMode
        ? 'offline-staging-cloud-rs256-mock-only'
        : (rs256Mode ? 'offline-synthetic-rs256-only' : 'offline-synthetic-mock-only'),
      verificationMode: authVerificationMode,
      realStagingPermitted: REAL_STAGING_PERMITTED,
      externalNetworkPermitted: false,
    }),
    bridgeEnabled: enableAppBridge,
    refreshMarginMs: effectiveMarginMs,
    isClosed: () => closed,
    isRevoked: () => revoked,
    generation: () => sessionGeneration,
    activeCloneCount: () => activeClones.size,
    bridgeDiagnostics: () => Object.freeze({ ...bridgeDiagnostics }),
    rs256Diagnostics: () => Object.freeze({
      ...rs256Diagnostics,
      verifierStats: rs256Verifier ? rs256Verifier.stats() : null,
    }),
    getToken,
    createBridgedSession,
    waitForTeardowns,
    invalidate,
    revoke,
    close,
  });
}

module.exports = {
  AuthSessionError,
  AUTH_VERIFICATION_MODES,
  EXPECTED_SERVICE_UID,
  EXPECTED_SERVICE_CLAIM,
  EXPECTED_ENVIRONMENT_CLAIM,
  DEFAULT_REFRESH_MARGIN_MS,
  SDK_INTERNAL_REFRESH_THRESHOLD_MS,
  DEFAULT_BRIDGE_REFRESH_MARGIN_MS,
  inspectUnverifiedJwtClaims,
  createOfflineAuthSession,
};
