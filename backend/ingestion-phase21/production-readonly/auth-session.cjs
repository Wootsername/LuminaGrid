'use strict';

// Phase 21C: Isolated Production Read-Only Auth Session & App-Bridge Controller (OFFLINE ONLY).
//
// TRUST & SCOPE NOTICE:
// - Strictly pinned to existing production project 'luminagrid-cf8c4' in 'asia-southeast1'.
// - Requires cryptographic RS256 ID-token verification through jwt-verifier.cjs against an
//   explicitly injected offline key-fetch transport bound to official Google signing-key URLs.
// - Never permits unsigned tokens, emulator fallback, caller-supplied verify callbacks,
//   persistent refresh-token storage, human/admin/device identities, or firebase-admin.
// - Real Google key fetching, genuine Firebase issuance, cloud revocation checks, live
//   production Rules authorization, and live network connections remain FALSE / NOT VERIFIED.

const path = require('node:path');
const { createRequire } = require('node:module');
const {
  PRODUCTION_PROJECT_ID,
  LIVE_NETWORK_APPROVED,
  REAL_PRODUCTION_PERMITTED,
  assertArmedReadOnlyConfig,
} = require('./config.cjs');
const { installProductionReadOnlyGuard } = require('./transport-guard.cjs');
const { TokenLeaseModel } = require('../../../docs/security/phase9/validation/token-lease-model.cjs');
const {
  OFFICIAL_GOOGLE_SIGNING_KEY_HOST,
  EXPECTED_READONLY_UID,
  EXPECTED_READONLY_SERVICE,
  EXPECTED_READONLY_ENVIRONMENT,
  validateGoogleSigningKeyUrl,
  createProductionReadOnlyJwtVerifier,
} = require('./jwt-verifier.cjs');

const PHASE7_PKG = path.resolve(__dirname, '../../ingestion-phase7/package.json');
const loadPhase7 = createRequire(PHASE7_PKG);

const SDK_INTERNAL_REFRESH_THRESHOLD_MS = 300_000;
const DEFAULT_BRIDGE_REFRESH_MARGIN_MS = 360_000;
const MAX_BRIDGE_REFRESH_MARGIN_MS = 900_000;
const CLEANUP_TIMEOUT_MS = 250;
const MAX_TOKEN_LENGTH = 8192;
const MAX_CUSTOM_TOKEN_LENGTH = 4096;
const MAX_LEASE_LIFETIME_MS = 3_600_000;

const ALLOWED_RS256_OPTION_KEYS = new Set([
  'keySourceUrl', 'ca', 'servername', 'fetchKeys', 'fetchTimeoutMs',
  'clockSkewMs', 'minCacheMaxAgeSec', 'maxCacheMaxAgeSec',
]);

const ALLOWED_LOG_EVENTS = new Set([
  'prod_readonly_auth_started',
  'token_lease_ready',
  'token_lease_unavailable',
  'prod_readonly_auth_invalidated',
  'prod_readonly_auth_revoked',
  'prod_readonly_auth_closed',
  'prod_readonly_bridge_clone_created',
  'prod_readonly_bridge_clone_revoked',
  'prod_readonly_bridge_clone_closed',
  'prod_readonly_bridge_clone_denied',
  'prod_readonly_rs256_verified',
  'prod_readonly_rs256_rejected',
]);

class ProductionReadOnlyAuthError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ProductionReadOnlyAuthError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new ProductionReadOnlyAuthError(code, detail);
}

function emitSafeLog(logger, event) {
  if (typeof logger !== 'function') return;
  const safe = ALLOWED_LOG_EVENTS.has(event) ? event : 'token_lease_unavailable';
  try {
    logger(Object.freeze({ event: safe }));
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

// Local shape/claim pre-check ONLY. Cryptographic verification ALWAYS runs in jwt-verifier.cjs.
function inspectUnverifiedReadOnlyJwtClaims(token, {
  clock = Date.now,
  marginMs = DEFAULT_BRIDGE_REFRESH_MARGIN_MS,
} = {}) {
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH || /[\r\n\s]/.test(token)) {
    fail('invalid_token_format');
  }

  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]*$/.test(part))) {
    fail('invalid_token_format');
  }

  const header = decodeBase64UrlJson(parts[0]);
  const claims = decodeBase64UrlJson(parts[1]);

  if (header.alg !== 'RS256' || !parts[2]) {
    fail('invalid_token_algorithm');
  }

  const expectedIssuer = `https://securetoken.google.com/${PRODUCTION_PROJECT_ID}`;
  if (typeof claims.iss !== 'string' || claims.iss !== expectedIssuer) {
    fail('invalid_issuer');
  }
  if (claims.aud !== PRODUCTION_PROJECT_ID) {
    fail('invalid_audience');
  }

  if (claims.role !== undefined || claims.admin === true || claims.super_admin === true) {
    fail('human_or_admin_role_forbidden');
  }
  if (claims.device === true || Boolean(claims.device) ||
      claims.device_id !== undefined || claims.logical_node !== undefined) {
    fail('device_token_identity_forbidden');
  }

  if (claims.sub !== EXPECTED_READONLY_UID) {
    fail('invalid_readonly_identity');
  }
  if (claims.user_id !== undefined && claims.user_id !== EXPECTED_READONLY_UID) {
    fail('invalid_readonly_identity');
  }
  if (claims.service !== EXPECTED_READONLY_SERVICE) {
    fail('invalid_readonly_service');
  }
  if (claims.environment !== EXPECTED_READONLY_ENVIRONMENT) {
    fail('unauthorized_environment');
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
  return async function checkedReadOnlyAuthTransport(target, requestOptions) {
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
    // Register returned synthetic credentials with transport-guard so URLs can be checked
    // for zero credential leakage without ever logging or exposing credential values.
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
  if (parsed.username || parsed.password || parsed.hash) {
    fail('invalid_bridge_database_url');
  }
  const actualPort = parsed.port || (parsed.protocol === 'wss:' ? '443' : '');
  if (parsed.protocol !== 'wss:' ||
      parsed.hostname.toLowerCase() !== config.firebase.databaseHost ||
      actualPort !== '443' ||
      (parsed.pathname !== '/' && parsed.pathname !== '') ||
      parsed.searchParams.get('ns') !== config.firebase.namespace ||
      [...parsed.searchParams.keys()].length !== 1) {
    fail('invalid_bridge_database_url');
  }
  return parsed.href;
}

function createProductionReadOnlyAuthSession(rawConfig, {
  getCustomToken,
  verifyToken,
  authMockTransport,
  wsMockFactory,
  tlsCa,
  rs256,
  clock = Date.now,
  logger = () => {},
  marginMs,
  timeoutMs,
  appName,
} = {}) {
  // Step 1: Fail closed on disarmed or malformed config BEFORE touching guard or SDKs.
  const config = assertArmedReadOnlyConfig(rawConfig);

  if (verifyToken !== undefined) {
    fail('verify_callback_forbidden_in_readonly_mode', 'cryptographic RS256 verification cannot be bypassed');
  }
  if (typeof getCustomToken !== 'function') {
    fail('missing_custom_token_provider');
  }
  if (typeof authMockTransport !== 'function') {
    fail('missing_mock_auth_transport', 'Phase 21C requires an explicit offline mocked Auth transport');
  }
  if (wsMockFactory !== undefined && typeof wsMockFactory !== 'function') {
    fail('invalid_ws_mock_factory');
  }
  if (!rs256 || typeof rs256 !== 'object' || Array.isArray(rs256)) {
    fail('missing_rs256_options');
  }
  for (const key of Object.keys(rs256)) {
    if (!ALLOWED_RS256_OPTION_KEYS.has(key)) fail('unexpected_rs256_option', key);
  }
  if (rs256.ca === undefined || rs256.ca === null || rs256.ca === '') {
    fail('missing_rs256_trust_anchor', 'explicit local TLS trust anchor is required');
  }
  validateGoogleSigningKeyUrl(rs256.keySourceUrl);
  if (rs256.servername !== undefined && rs256.servername !== OFFICIAL_GOOGLE_SIGNING_KEY_HOST) {
    fail('invalid_tls_servername', 'signing-key TLS servername must be exact www.googleapis.com');
  }
  if (typeof rs256.fetchKeys !== 'function') {
    fail('missing_key_fetcher', 'Phase 21C requires an explicitly injected offline signing-key fetcher');
  }

  const effectiveMarginMs = marginMs === undefined ? DEFAULT_BRIDGE_REFRESH_MARGIN_MS : marginMs;
  if (!Number.isInteger(effectiveMarginMs) ||
      effectiveMarginMs <= SDK_INTERNAL_REFRESH_THRESHOLD_MS ||
      effectiveMarginMs > MAX_BRIDGE_REFRESH_MARGIN_MS) {
    fail('invalid_refresh_margin');
  }

  const effectiveTimeoutMs = timeoutMs === undefined ? config.transport.operationTimeoutMs : timeoutMs;
  if (!Number.isInteger(effectiveTimeoutMs) || effectiveTimeoutMs < 20 || effectiveTimeoutMs > config.transport.operationTimeoutMs) {
    fail('invalid_timeout');
  }

  // Step 2: Construct RS256 verifier (zero network calls at construction).
  const rs256Verifier = createProductionReadOnlyJwtVerifier({
    enabled: true,
    projectId: config.firebase.projectId,
    keySourceUrl: rs256.keySourceUrl,
    fetchKeys: rs256.fetchKeys,
    clock,
    marginMs: 0,
    ...(rs256.clockSkewMs !== undefined ? { clockSkewMs: rs256.clockSkewMs } : {}),
    ...(rs256.fetchTimeoutMs !== undefined ? { fetchTimeoutMs: rs256.fetchTimeoutMs } : {}),
    ...(rs256.minCacheMaxAgeSec !== undefined ? { minCacheMaxAgeSec: rs256.minCacheMaxAgeSec } : {}),
    ...(rs256.maxCacheMaxAgeSec !== undefined ? { maxCacheMaxAgeSec: rs256.maxCacheMaxAgeSec } : {}),
  });
  if (rs256Verifier.trustBoundary.genuineGoogleKeys !== false ||
      rs256Verifier.trustBoundary.revocationChecked !== false ||
      rs256Verifier.trustBoundary.liveNetworkApproved !== false ||
      rs256Verifier.trustBoundary.realProductionPermitted !== false ||
      rs256Verifier.trustBoundary.externalNetworkPermitted !== false ||
      rs256Verifier.trustBoundary.liveRulesAuthorized !== false) {
    rs256Verifier.close();
    fail('trust_boundary_violation');
  }

  // Step 3: Install production read-only transport guard BEFORE loading firebase/app or firebase/auth.
  const guardRef = { current: null };
  let guard;
  try {
    guard = installProductionReadOnlyGuard(config, {
      authMockTransport: wrapMockAuthTransport(authMockTransport, guardRef),
      ...(wsMockFactory !== undefined ? { wsMockFactory } : {}),
      ...(tlsCa !== undefined ? { tlsCa } : {}),
    });
  } catch (error) {
    rs256Verifier.close();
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

    const uniqueName = appName || `phase21c-prod-ro-auth-${process.pid}-${Date.now()}`;
    app = initializeAppFn(
      { projectId: config.firebase.projectId, apiKey: config.firebase.authApiKey },
      uniqueName,
    );
    auth = initializeAuthFn(app, { persistence: inMemoryPersistenceRef });
  } catch (error) {
    guard.uninstall();
    rs256Verifier.close();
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
    emitSafeLog(logger, 'prod_readonly_rs256_rejected');
  }

  function isVerifiedTokenAdmissible(token, generation) {
    return !closed &&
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
    // 1. goOffline(dbB) -> 2. abortActiveSockets -> notify in-flight waiters.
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
        // 3. signOut(authB) BEFORE deleteApp(appB)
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
        // 4. deleteApp(appB) bounded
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
          emitSafeLog(logger, 'prod_readonly_bridge_clone_revoked');
        } else {
          emitSafeLog(logger, 'prod_readonly_bridge_clone_closed');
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
      if (!user || user.uid !== EXPECTED_READONLY_UID) {
        currentUser = null;
        fail('invalid_readonly_identity');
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
      unverifiedClaims = inspectUnverifiedReadOnlyJwtClaims(idToken, {
        clock,
        marginMs: effectiveMarginMs,
      });
    } catch (error) {
      recordRs256Rejection(error && error.code);
      throw error;
    }

    issuedBinding = Object.freeze({
      token: idToken,
      generation: generationAtStart,
      user: currentUser,
    });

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

    if (!verified ||
        verified.verified !== true ||
        verified.alg !== 'RS256' ||
        verified.aud !== PRODUCTION_PROJECT_ID ||
        verified.sub !== EXPECTED_READONLY_UID ||
        verified.service !== EXPECTED_READONLY_SERVICE ||
        verified.environment !== EXPECTED_READONLY_ENVIRONMENT ||
        verified.expiresAtMs !== lease.expiresAtMs ||
        !verified.trustBoundary ||
        verified.trustBoundary.cryptographicSignatureVerified !== true ||
        verified.trustBoundary.keySource !== 'offline-mocked-google-key-url-only' ||
        verified.trustBoundary.genuineGoogleKeys !== false ||
        verified.trustBoundary.revocationChecked !== false ||
        verified.trustBoundary.liveNetworkApproved !== false ||
        verified.trustBoundary.realProductionPermitted !== false ||
        verified.trustBoundary.externalNetworkPermitted !== false ||
        verified.trustBoundary.liveRulesAuthorized !== false) {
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
    emitSafeLog(logger, 'prod_readonly_rs256_verified');
    return true;
  }

  const leaseModel = new TokenLeaseModel({
    exchange: exchangeWithSdk,
    verify: verifyLease,
    clock,
    logger: entry => emitSafeLog(logger, entry?.event),
    marginMs: effectiveMarginMs,
    timeoutMs: effectiveTimeoutMs,
  });

  emitSafeLog(logger, 'prod_readonly_auth_started');

  async function getToken() {
    if (closed) fail('session_closed');
    if (revoked) fail('session_revoked');
    const generationBefore = sessionGeneration;
    let token;
    try {
      token = await leaseModel.get();
    } catch {
      verifiedBinding = null;
      if (closed) fail('session_closed');
      if (revoked) fail('session_revoked');
      fail('credential_unavailable');
    }
    if (closed) fail('session_closed');
    if (revoked || generationBefore !== sessionGeneration) {
      verifiedBinding = null;
      fail('session_revoked');
    }
    if (!isVerifiedTokenAdmissible(token, generationBefore) ||
        currentUser?.stsTokenManager?.accessToken !== token) {
      verifiedBinding = null;
      recordRs256Rejection('unverified_token_rejected');
      fail('credential_unavailable');
    }
    rs256Diagnostics.tokensAdmitted++;
    return token;
  }

  async function createBridgedSession({
    databaseURL,
    appName: cloneAppName,
    onStage = () => {},
    onTeardownStep = null,
  } = {}) {
    if (closed) fail('session_closed');
    if (revoked) fail('session_revoked');

    const safeDatabaseUrl = validateBridgeDatabaseUrl(databaseURL, config);
    const generationBeforeLease = sessionGeneration;
    const admittedToken = await getToken();

    if (closed) fail('session_closed');
    if (revoked || sessionGeneration !== generationBeforeLease || !currentUser) {
      bridgeDiagnostics.clonesDeniedByFence++;
      emitSafeLog(logger, 'prod_readonly_bridge_clone_denied');
      fail('session_revoked');
    }
    if (!isVerifiedTokenAdmissible(admittedToken, generationBeforeLease)) {
      bridgeDiagnostics.clonesDeniedByFence++;
      emitSafeLog(logger, 'prod_readonly_bridge_clone_denied');
      fail('credential_unavailable');
    }

    const boundGeneration = sessionGeneration;
    const sourceUser = currentUser;
    const cloneId = ++cloneSequence;
    const uniqueCloneName = cloneAppName || `phase21c-prod-ro-bridge-${process.pid}-${cloneId}`;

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

    activeClones.add(record);
    bridgeDiagnostics.clonesCreated++;

    function isRecordValid() {
      return !closed &&
        !revoked &&
        !record.revoked &&
        !record.closed &&
        sessionGeneration === boundGeneration &&
        Boolean(record.auth && record.auth.currentUser && record.auth.currentUser.uid === EXPECTED_READONLY_UID) &&
        isVerifiedTokenAdmissible(record.admittedToken, boundGeneration) &&
        record.auth.currentUser?.stsTokenManager?.accessToken === record.admittedToken;
    }

    try {
      await Promise.resolve(onStage('before_clone', { cloneId, generation: boundGeneration }));
      if (closed || revoked || record.revoked || sessionGeneration !== boundGeneration ||
          !isVerifiedTokenAdmissible(admittedToken, boundGeneration)) {
        bridgeDiagnostics.clonesDeniedByFence++;
        emitSafeLog(logger, 'prod_readonly_bridge_clone_denied');
        fail(closed ? 'session_closed' : 'session_revoked');
      }

      await updateCurrentUserFn(authB, sourceUser);
      await Promise.resolve(onStage('after_clone', { cloneId, generation: boundGeneration }));

      if (authB.currentUser) {
        const clonedToken = await getIdTokenFn(authB.currentUser, false);
        rs256Diagnostics.cloneTokenChecks++;
        if (clonedToken !== admittedToken) {
          recordRs256Rejection('cloned_token_mismatch');
          fail('credential_unavailable');
        }
      }

      if (!isRecordValid()) {
        bridgeDiagnostics.clonesDeniedByFence++;
        emitSafeLog(logger, 'prod_readonly_bridge_clone_denied');
        fail(closed ? 'session_closed' : 'session_revoked');
      }
    } catch (error) {
      await teardownCloneRecord(record, { fromRevoke: revoked || record.revoked, onStep: onTeardownStep });
      throw error;
    }

    emitSafeLog(logger, 'prod_readonly_bridge_clone_created');

    return Object.freeze({
      id: cloneId,
      app: appB,
      auth: authB,
      generation: boundGeneration,
      attachDatabase(db, dbSdk) {
        if (!isRecordValid()) {
          bridgeDiagnostics.clonesDeniedByFence++;
          emitSafeLog(logger, 'prod_readonly_bridge_clone_denied');
          fail(closed ? 'session_closed' : 'session_revoked');
        }
        record.db = db;
        record.dbSdk = dbSdk;
      },
      assertValid() {
        if (!isRecordValid()) {
          bridgeDiagnostics.clonesDeniedByFence++;
          emitSafeLog(logger, 'prod_readonly_bridge_clone_denied');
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
    emitSafeLog(logger, 'prod_readonly_auth_invalidated');
  }

  function revoke() {
    if (revoked && closed) return;
    revoked = true;
    sessionGeneration++;
    currentUser = null;
    clearRs256Bindings();
    leaseModel.close();
    rs256Verifier.close();
    teardownAllClones({ fromRevoke: true });
    if (auth && typeof signOutFn === 'function') {
      trackTeardown(boundedCleanup(signOutFn(auth), CLEANUP_TIMEOUT_MS));
    }
    emitSafeLog(logger, 'prod_readonly_auth_revoked');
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
    rs256Verifier.close();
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
      emitSafeLog(logger, 'prod_readonly_auth_closed');
    }
  }

  const trustBoundary = Object.freeze({
    cryptographicSignatureVerified: true,
    keySource: 'offline-mocked-google-key-url-only',
    genuineGoogleKeys: false,
    genuineCloudIssuance: false,
    revocationChecked: false,
    liveNetworkApproved: LIVE_NETWORK_APPROVED,
    realProductionPermitted: REAL_PRODUCTION_PERMITTED,
    externalNetworkPermitted: false,
    liveRulesAuthorized: false,
    osFirewallRequired: true,
    mode: config.mode,
  });

  return Object.freeze({
    config,
    guard,
    trustBoundary,
    refreshMarginMs: effectiveMarginMs,
    isClosed: () => closed,
    isRevoked: () => revoked,
    generation: () => sessionGeneration,
    activeCloneCount: () => activeClones.size,
    bridgeDiagnostics: () => Object.freeze({ ...bridgeDiagnostics }),
    rs256Diagnostics: () => Object.freeze({
      ...rs256Diagnostics,
      verifierStats: rs256Verifier.stats(),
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
  ProductionReadOnlyAuthError,
  EXPECTED_READONLY_UID,
  EXPECTED_READONLY_SERVICE,
  EXPECTED_READONLY_ENVIRONMENT,
  SDK_INTERNAL_REFRESH_THRESHOLD_MS,
  DEFAULT_BRIDGE_REFRESH_MARGIN_MS,
  inspectUnverifiedReadOnlyJwtClaims,
  createProductionReadOnlyAuthSession,
};
