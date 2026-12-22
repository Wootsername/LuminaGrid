'use strict';

// Fail-closed offline JavaScript transport guard for the pinned Firebase SDK stack.
//
// SECURITY LIMITATION: JavaScript-level hooks (faye-websocket.Client, globalThis.fetch,
// globalThis.XMLHttpRequest) are defense-in-depth inside Node.js, NOT a complete
// operating-system egress boundary. Direct node:net/node:tls calls, native addons,
// child processes, or privileged host processes bypass JS hooks. Any future staging host
// still requires OS-level outbound egress filtering and process confinement.

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const {
  STAGING_WRITER_MODES,
  isProductionFirebaseTarget,
  validateStagingWriterConfig,
} = require('./config.cjs');

const PHASE7_PKG = path.resolve(__dirname, '../../ingestion-phase7/package.json');
const loadPhase7 = createRequire(PHASE7_PKG);

const REAL_STAGING_PERMITTED = false;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const ALLOWED_GUARD_OPTION_KEYS = new Set([
  'sensitiveTokens', 'allowLoopbackEmulatorSetup', 'authMockTransport', 'wsMockFactory', 'tlsCa',
]);

const PINNED_VERSIONS = Object.freeze({
  node: '24.22.3',
  sqlite: '3.54.1',
  firebase: '13.4.0',
  database: '1.1.6',
  auth: '1.13.11',
  fayeWebsocket: '0.11.4',
  websocketDriver: '0.8.0',
});

const ALLOWED_WS_QUERY_KEYS = new Set(['v', 'ns', 'p']);
const FORBIDDEN_QUERY_KEYS = new Set([
  'auth', 'ac', 'token', 'id_token', 'access_token', 'refresh_token',
  'secret', 'cred', 's', 'ls', 'd0', 'password',
]);
const ALLOWED_AUTH_ENDPOINTS = new Map([
  ['identitytoolkit.googleapis.com', new Set(['/v1/accounts:signInWithCustomToken', '/v1/accounts:lookup'])],
  ['securetoken.googleapis.com', new Set(['/v1/token'])],
]);

const FORBIDDEN_ENV_REGEX = /^(?:https?_proxy|all_proxy|no_proxy|node_tls_reject_unauthorized|sslkeylogfile|node_debug|node_debug_native|debug|google_application_credentials|firebase_service_account|firebase_database_url|firebase_token|firebase_database_emulator_host|firebase_auth_emulator_host)$/i;

const EAGER_SDK_PATH_PATTERNS = [
  /[\\/]@firebase[\\/]auth[\\/]/i,
  /[\\/]firebase[\\/]auth[\\/]/i,
  /[\\/]@firebase[\\/]database[\\/]/i,
  /[\\/]firebase[\\/]database[\\/]/i,
];

let activeGuard = null;

class TransportGuardError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'TransportGuardError';
    this.code = code;
  }
}

function deny(code, detail) {
  throw new TransportGuardError(code, detail);
}

function readPinnedPackageVersion(specifier) {
  const manifestPath = loadPhase7.resolve(specifier);
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version;
}

function assertPinnedRuntime() {
  const actual = {
    node: process.versions.node,
    sqlite: process.versions.sqlite,
    firebase: readPinnedPackageVersion('firebase/package.json'),
    database: readPinnedPackageVersion('@firebase/database/package.json'),
    auth: readPinnedPackageVersion('@firebase/auth/package.json'),
    fayeWebsocket: readPinnedPackageVersion('faye-websocket/package.json'),
    websocketDriver: readPinnedPackageVersion('websocket-driver/package.json'),
  };
  for (const [name, expected] of Object.entries(PINNED_VERSIONS)) {
    if (actual[name] !== expected) {
      deny('unpinned_runtime_or_sdk', `${name} expected ${expected}`);
    }
  }
  return Object.freeze(actual);
}

function assertSafeEnvironment(env = process.env) {
  for (const key of Object.keys(env)) {
    if (FORBIDDEN_ENV_REGEX.test(key) && env[key] !== undefined && String(env[key]).length > 0) {
      deny('unsafe_runtime_env', key);
    }
  }
}

function assertSdkNotLoaded() {
  for (const cacheKey of Object.keys(require.cache)) {
    if (EAGER_SDK_PATH_PATTERNS.some(pattern => pattern.test(cacheKey))) {
      deny('sdk_loaded_before_transport_guard', 'firebase/auth or firebase/database loaded before guard installation');
    }
  }
}

function parseUrlStrict(target) {
  const raw = typeof target === 'string' || target instanceof URL
    ? String(target)
    : (target && typeof target.url === 'string' ? target.url : null);
  if (!raw || raw.length > 4096 || /[\r\n]/.test(raw)) {
    deny('malformed_url');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    deny('malformed_url');
  }
  if (url.username || url.password) deny('url_userinfo_forbidden');
  if (url.hash) deny('url_fragment_forbidden');
  if (isProductionFirebaseTarget(url.href)) deny('production_firebase_forbidden');
  return url;
}

function effectivePort(url) {
  if (url.port) return Number(url.port);
  if (url.protocol === 'wss:' || url.protocol === 'https:') return 443;
  if (url.protocol === 'ws:' || url.protocol === 'http:') return 80;
  return NaN;
}

function hasDuplicateSearchParam(url) {
  const seen = new Set();
  for (const [key] of url.searchParams.entries()) {
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function assertNoRegisteredSecretsInUrl(url, secretValues) {
  if (!secretValues || secretValues.size === 0) return;
  for (const secret of secretValues) {
    if (secret && url.href.includes(secret)) {
      deny('confidential_token_in_url');
    }
  }
}

function validateWebSocketRequest(target, settings, config, { secretValues, tlsCa } = {}) {
  assertSafeEnvironment();
  if (!config.enabled) deny('staging_writer_disarmed');

  const url = parseUrlStrict(target);
  assertNoRegisteredSecretsInUrl(url, secretValues);

  if (url.pathname === '/.lp') deny('long_poll_fallback_forbidden');
  if (url.pathname.endsWith('.json')) deny('rest_fallback_forbidden');
  if (url.protocol !== config.firebase.protocol) {
    deny('unapproved_ws_protocol', url.protocol);
  }
  if (url.pathname !== '/.ws') {
    deny('unapproved_ws_path', url.pathname);
  }

  const host = url.hostname.toLowerCase();
  const port = effectivePort(url);
  const allowedHosts = new Set([config.firebase.databaseHost, ...config.firebase.allowedShardHosts]);
  if (!allowedHosts.has(host) || port !== config.firebase.databasePort) {
    deny('unapproved_ws_destination');
  }

  if (hasDuplicateSearchParam(url)) deny('duplicate_query_parameter');

  for (const key of url.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower === 'ac') deny('app_check_url_leak_forbidden');
    if (lower === 's' || lower === 'ls') deny('reconnect_session_param_forbidden');
    if (FORBIDDEN_QUERY_KEYS.has(lower)) deny('forbidden_query_parameter', lower);
    if (!ALLOWED_WS_QUERY_KEYS.has(key)) deny('unknown_query_parameter', key);
  }

  if (url.searchParams.get('ns') !== config.firebase.namespace) {
    deny('namespace_mismatch');
  }

  if (settings && typeof settings !== 'object') {
    deny('invalid_ws_settings');
  }
  if (settings && settings.proxy) {
    deny('proxy_forbidden');
  }
  if (settings && (settings.rejectUnauthorized === false || settings.tls?.rejectUnauthorized === false)) {
    deny('insecure_tls_forbidden');
  }
  if (settings && (typeof settings.checkServerIdentity === 'function' || typeof settings.tls?.checkServerIdentity === 'function')) {
    deny('tls_identity_override_forbidden');
  }
  if (settings && settings.tls?.minVersion && settings.tls.minVersion !== 'TLSv1.2' && settings.tls.minVersion !== 'TLSv1.3') {
    deny('insecure_tls_version');
  }

  const hardenedSettings = { ...(settings || {}) };
  delete hardenedSettings.proxy;
  if (url.protocol === 'wss:') {
    hardenedSettings.tls = {
      ...(settings?.tls || {}),
      rejectUnauthorized: true,
      minVersion: config.transport.minTlsVersion,
      servername: host,
    };
    if (tlsCa !== undefined) {
      hardenedSettings.tls.ca = tlsCa;
    }
  }
  return { url, settings: hardenedSettings };
}

function validateHttpRequest(target, requestOptions, config, {
  secretValues,
  authMockTransport,
  allowLoopbackEmulatorSetup = false,
} = {}) {
  assertSafeEnvironment();
  if (!config.enabled) deny('staging_writer_disarmed');

  const url = parseUrlStrict(target);
  assertNoRegisteredSecretsInUrl(url, secretValues);

  if (hasDuplicateSearchParam(url)) deny('duplicate_query_parameter');

  for (const key of url.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower === 'ac') deny('app_check_url_leak_forbidden');
    if (lower === 's' || lower === 'ls') deny('reconnect_session_param_forbidden');
    if (FORBIDDEN_QUERY_KEYS.has(lower)) deny('forbidden_query_parameter', lower);
  }

  if (url.pathname === '/.lp') deny('long_poll_fallback_forbidden');

  const host = url.hostname.toLowerCase();
  const port = effectivePort(url);
  const method = String(requestOptions?.method || 'GET').toUpperCase();

  // Optional strictly-scoped loopback emulator setup route for local test harnesses only.
  if (allowLoopbackEmulatorSetup &&
    config.mode === STAGING_WRITER_MODES.OFFLINE_LOOPBACK &&
    url.protocol === 'http:' &&
    host === config.firebase.databaseHost &&
    port === config.firebase.databasePort &&
    LOOPBACK_HOSTS.has(host)) {
    if (url.searchParams.has('key')) deny('api_key_query_forbidden_on_non_auth_url');
    return { route: 'loopback-emulator-setup', url };
  }

  if (url.pathname.endsWith('.json')) {
    deny('rest_fallback_forbidden');
  }

  // Strictly scoped Auth SDK POST endpoints (offline mocked transport ONLY in Gate A Part 3A).
  const isApprovedAuthHost = url.protocol === 'https:' &&
    config.firebase.authHosts.includes(host) &&
    ALLOWED_AUTH_ENDPOINTS.has(host);
  const isApprovedAuthTarget = isApprovedAuthHost &&
    ALLOWED_AUTH_ENDPOINTS.get(host).has(url.pathname);
  const isConfiguredDatabaseOrShardHost = host === config.firebase.databaseHost ||
    config.firebase.allowedShardHosts.includes(host);

  if (url.searchParams.has('key') && !isApprovedAuthTarget &&
    (isApprovedAuthHost || isConfiguredDatabaseOrShardHost)) {
    deny('api_key_query_forbidden_on_non_auth_url');
  }

  if (isApprovedAuthTarget) {
    if (port !== 443) deny('unapproved_auth_port', String(port));
    if (method !== 'POST') deny('unapproved_auth_method', method);
    const keys = [...url.searchParams.keys()];
    if (keys.length !== 1 || keys[0] !== 'key') deny('unapproved_auth_query_keys');
    if (!config.firebase.authApiKey || url.searchParams.get('key') !== config.firebase.authApiKey) {
      deny('auth_api_key_mismatch');
    }
    if (secretValues && secretValues.has(config.firebase.authApiKey)) {
      deny('auth_api_key_secret_collision');
    }
    if (requestOptions?.redirect && requestOptions.redirect !== 'error') {
      deny('redirects_forbidden');
    }
    if (typeof authMockTransport !== 'function') {
      deny('external_network_forbidden', 'live external Auth requests remain blocked in Gate A Part 3A');
    }
    return { route: 'auth-mock', url };
  }

  deny('external_network_forbidden');
}

function installTransportGuard(rawConfig, options = {}) {
  if (activeGuard) deny('transport_guard_already_installed');
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    deny('invalid_guard_options');
  }
  if (options.allowExternalNetwork === true || options.realStagingPermitted === true) {
    deny('real_staging_not_permitted');
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_GUARD_OPTION_KEYS.has(key)) deny('unexpected_guard_option', key);
  }

  const config = validateStagingWriterConfig(rawConfig);
  const pinned = assertPinnedRuntime();
  assertSafeEnvironment();
  assertSdkNotLoaded();

  const isCloudMode = config.mode === STAGING_WRITER_MODES.STAGING_CLOUD;
  const allowLoopbackEmulatorSetup = options.allowLoopbackEmulatorSetup === true;
  if (isCloudMode && allowLoopbackEmulatorSetup) {
    deny('loopback_emulator_forbidden_in_cloud_mode');
  }

  const faye = loadPhase7('faye-websocket');
  const origClientDesc = Object.getOwnPropertyDescriptor(faye, 'Client');
  const origFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const origXhrDesc = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest');
  const RealClient = faye.Client;
  const realFetch = globalThis.fetch;

  const secretValues = new Set(options.sensitiveTokens || []);
  if (config.firebase.authApiKey && secretValues.has(config.firebase.authApiKey)) {
    deny('auth_api_key_secret_collision');
  }
  const authMockTransport = options.authMockTransport || null;
  const wsMockFactory = options.wsMockFactory || null;
  const tlsCa = options.tlsCa;
  const openSockets = new Set();
  const stats = {
    wsAllowed: 0,
    wsBlocked: 0,
    httpAllowed: 0,
    httpBlocked: 0,
    xhrBlocked: 0,
    blockedReasons: [],
  };

  function recordBlocked(kind, error) {
    if (kind === 'ws') stats.wsBlocked++;
    else if (kind === 'http') stats.httpBlocked++;
    else if (kind === 'xhr') stats.xhrBlocked++;
    const code = error instanceof TransportGuardError ? error.code : 'blocked';
    if (stats.blockedReasons.length < 256) stats.blockedReasons.push({ kind, code });
  }

  function GuardedClient(target, protocols, settings) {
    let checked;
    try {
      checked = validateWebSocketRequest(target, settings, config, { secretValues, tlsCa });
      // In Gate A Part 3A, all external/cloud network traffic remains blocked.
      // Any validated staging-cloud WebSocket target may only execute through an explicit
      // local synthetic/loopback wsMockFactory; real outbound internet sockets are refused.
      if (isCloudMode || !LOOPBACK_HOSTS.has(checked.url.hostname.toLowerCase())) {
        if (typeof wsMockFactory !== 'function') {
          deny('external_network_forbidden', 'live cloud WebSocket egress remains blocked in Gate A Part 3A');
        }
      }
    } catch (error) {
      recordBlocked('ws', error);
      throw error;
    }
    stats.wsAllowed++;
    const socket = (isCloudMode || !LOOPBACK_HOSTS.has(checked.url.hostname.toLowerCase()))
      ? wsMockFactory(checked.url.href, protocols, checked.settings, { RealClient })
      : new RealClient(checked.url.href, protocols, checked.settings);
    openSockets.add(socket);
    const release = () => openSockets.delete(socket);
    socket.on?.('close', release);
    socket.on?.('error', release);
    return socket;
  }

  function guardedFetch(target, requestOptions) {
    let checked;
    try {
      checked = validateHttpRequest(target, requestOptions, config, {
        secretValues,
        authMockTransport,
        allowLoopbackEmulatorSetup,
      });
    } catch (error) {
      recordBlocked('http', error);
      throw error;
    }
    stats.httpAllowed++;
    if (checked.route === 'auth-mock') {
      return authMockTransport(checked.url.href, { ...(requestOptions || {}), redirect: 'error' });
    }
    return realFetch(target, { ...(requestOptions || {}), redirect: 'error' });
  }

  class BlockedXMLHttpRequest {
    constructor() {
      const error = new TransportGuardError('xhr_rest_fallback_forbidden');
      recordBlocked('xhr', error);
      throw error;
    }
  }

  let installed = true;
  Object.defineProperty(faye, 'Client', {
    value: GuardedClient,
    writable: false,
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'fetch', {
    value: guardedFetch,
    writable: false,
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'XMLHttpRequest', {
    value: BlockedXMLHttpRequest,
    writable: false,
    enumerable: true,
    configurable: true,
  });

  function abortActiveSockets() {
    for (const socket of [...openSockets]) {
      try { socket.close(); } catch { }
      try { socket._stream?.destroy(); } catch { }
      openSockets.delete(socket);
    }
  }

  function uninstall() {
    if (!installed) return;
    installed = false;
    try {
      abortActiveSockets();
    } finally {
      if (origClientDesc) Object.defineProperty(faye, 'Client', origClientDesc);
      else faye.Client = RealClient;
      if (origFetchDesc) Object.defineProperty(globalThis, 'fetch', origFetchDesc);
      else globalThis.fetch = realFetch;
      if (origXhrDesc) Object.defineProperty(globalThis, 'XMLHttpRequest', origXhrDesc);
      else delete globalThis.XMLHttpRequest;
      secretValues.clear();
      if (activeGuard === handle) activeGuard = null;
    }
  }

  function configureFirebaseDatabase(dbSdk) {
    if (!installed) deny('transport_guard_not_installed');
    if (!dbSdk || typeof dbSdk.enableLogging !== 'function' || typeof dbSdk.forceWebSockets !== 'function') {
      deny('invalid_database_sdk');
    }
    dbSdk.enableLogging(false);
    dbSdk.forceWebSockets();
  }

  const handle = Object.freeze({
    config,
    pinned,
    trustBoundary: Object.freeze({
      realStagingPermitted: false,
      externalNetworkPermitted: false,
      mode: config.mode,
    }),
    isInstalled: () => installed,
    activeSocketCount: () => openSockets.size,
    registerSensitiveToken(token) {
      if (typeof token === 'string' && token.length > 0) {
        if (config.firebase.authApiKey && token === config.firebase.authApiKey) {
          deny('auth_api_key_secret_collision');
        }
        secretValues.add(token);
      }
    },
    stats: () => Object.freeze({
      wsAllowed: stats.wsAllowed,
      wsBlocked: stats.wsBlocked,
      httpAllowed: stats.httpAllowed,
      httpBlocked: stats.httpBlocked,
      xhrBlocked: stats.xhrBlocked,
      blockedReasons: stats.blockedReasons.map(item => Object.freeze({ ...item })),
    }),
    configureFirebaseDatabase,
    abortActiveSockets,
    uninstall,
  });

  activeGuard = handle;
  return handle;
}

module.exports = {
  PINNED_VERSIONS,
  REAL_STAGING_PERMITTED,
  TransportGuardError,
  assertPinnedRuntime,
  assertSafeEnvironment,
  assertSdkNotLoaded,
  validateWebSocketRequest,
  validateHttpRequest,
  installTransportGuard,
};
