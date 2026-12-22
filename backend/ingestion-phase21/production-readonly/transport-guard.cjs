'use strict';

// Phase 21C: Isolated Production Read-Only Transport Guard (OFFLINE ONLY).
//
// SECURITY LIMITATION NOTICE:
// JavaScript-level hooks (faye-websocket.Client, outbound socket.send frame allowlist,
// globalThis.fetch, globalThis.XMLHttpRequest) are defense-in-depth inside Node.js ONLY.
// They do NOT replace operating-system firewall confinement or server-side Firebase RTDB
// Rules enforcement. Direct node:net/node:tls sockets, native addons, or child processes
// bypass JS hooks. OS-level outbound egress filtering and server-side read-only Rules are
// mandatory prerequisites before any future authorized live read.

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const {
  LIVE_NETWORK_APPROVED,
  REAL_PRODUCTION_PERMITTED,
  assertSafeEnvironment,
  validateProductionReadOnlyConfig,
} = require('./config.cjs');

const PHASE7_PKG = path.resolve(__dirname, '../../ingestion-phase7/package.json');
const loadPhase7 = createRequire(PHASE7_PKG);

const PINNED_VERSIONS = Object.freeze({
  node: '24.22.3',
  sqlite: '3.54.1',
  firebase: '13.4.0',
  database: '1.1.6',
  auth: '1.13.11',
  fayeWebsocket: '0.11.4',
  websocketDriver: '0.8.0',
});

const ALLOWED_GUARD_OPTION_KEYS = new Set([
  'sensitiveTokens', 'authMockTransport', 'wsMockFactory', 'tlsCa',
]);
const ALLOWED_WS_QUERY_KEYS = new Set(['v', 'ns', 'p']);
const FORBIDDEN_QUERY_KEYS = new Set([
  'auth', 'ac', 'token', 'id_token', 'access_token', 'refresh_token',
  'secret', 'cred', 's', 'ls', 'd0', 'password',
]);
const ALLOWED_AUTH_ENDPOINTS = new Map([
  ['identitytoolkit.googleapis.com', new Set(['/v1/accounts:signInWithCustomToken', '/v1/accounts:lookup'])],
  ['securetoken.googleapis.com', new Set(['/v1/token'])],
]);

// Established directly from pinned @firebase/database@1.1.6 RTDB v5 wire protocol:
// - 's'      : client SDK stats frame on open
// - 'auth'   : credential frame { cred: <idToken> }
// - 'unauth' : credential clear frame on signOut/teardown
// - 'g'      : single-shot get() read frame, further pinned to exact allowedReadPath
// ALL mutations ('p', 'm', 'o', 'om', 'oc'), persistent listens ('q', 'n'),
// 'appcheck'/'unappeck', and unknown actions fail closed.
const ALLOWED_OUTBOUND_RTDB_ACTIONS = Object.freeze(new Set(['s', 'auth', 'unauth', 'g']));
const MAX_OUTBOUND_WS_FRAME_BYTES = 12_288;

const EAGER_SDK_PATH_PATTERNS = [
  /[\\/]@firebase[\\/]auth[\\/]/i,
  /[\\/]firebase[\\/]auth[\\/]/i,
  /[\\/]@firebase[\\/]database[\\/]/i,
  /[\\/]firebase[\\/]database[\\/]/i,
];
const ADMIN_SDK_PATH_PATTERN = /[\\/]firebase-admin[\\/]/i;

let activeGuard = null;

class ProductionReadOnlyGuardError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ProductionReadOnlyGuardError';
    this.code = code;
  }
}

function deny(code, detail) {
  throw new ProductionReadOnlyGuardError(code, detail);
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

function assertSdkNotLoaded() {
  for (const cacheKey of Object.keys(require.cache)) {
    if (ADMIN_SDK_PATH_PATTERN.test(cacheKey)) {
      deny('firebase_admin_forbidden', 'firebase-admin must never be loaded in the production read-only reader');
    }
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

function validateOutboundRtdbFrame(rawData, config) {
  if (typeof rawData !== 'string' || rawData.length === 0) {
    deny('rtdb_outbound_frame_forbidden', 'non-string or empty frame');
  }
  if (Buffer.byteLength(rawData, 'utf8') > MAX_OUTBOUND_WS_FRAME_BYTES) {
    deny('rtdb_outbound_frame_forbidden', 'oversized_frame');
  }
  // RTDB v5 keepalive ping frame is literal '0'.
  if (rawData === '0') {
    return Object.freeze({ kind: 'keepalive' });
  }
  // Reject multi-frame length prefixes (chunked sends are never needed for small read-only frames).
  if (/^\d+$/.test(rawData)) {
    deny('rtdb_outbound_frame_forbidden', 'chunked_frame_forbidden');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    deny('rtdb_outbound_frame_forbidden', 'malformed_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    deny('rtdb_outbound_frame_forbidden', 'non_object_frame');
  }
  if (parsed.t !== 'd' || !parsed.d || typeof parsed.d !== 'object' || Array.isArray(parsed.d)) {
    deny('rtdb_outbound_frame_forbidden', `unexpected_frame_type:${String(parsed.t)}`);
  }

  const action = parsed.d.a;
  const body = parsed.d.b;
  if (typeof action !== 'string' || !ALLOWED_OUTBOUND_RTDB_ACTIONS.has(action)) {
    deny('rtdb_outbound_frame_forbidden', `disallowed_action:${String(action || 'missing')}`);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    deny('rtdb_outbound_frame_forbidden', 'invalid_action_body');
  }

  if (action === 'g') {
    if (typeof body.p !== 'string') {
      deny('rtdb_outbound_frame_forbidden', 'missing_read_path');
    }
    const normalizedPath = body.p.replace(/^\/+/, '').replace(/\/+$/, '');
    if (normalizedPath !== config.readOnly.allowedReadPath) {
      deny('unapproved_read_path_frame', normalizedPath);
    }
    if (body.q !== undefined) {
      if (!body.q || typeof body.q !== 'object' || Array.isArray(body.q) || Object.keys(body.q).length > 0) {
        deny('rtdb_outbound_frame_forbidden', 'query_params_forbidden_on_probe');
      }
    }
  } else if (action === 'auth') {
    if (typeof body.cred !== 'string' || body.cred.length === 0) {
      deny('rtdb_outbound_frame_forbidden', 'invalid_auth_frame');
    }
  } else if (action === 'unauth') {
    if (Object.keys(body).length > 0) {
      deny('rtdb_outbound_frame_forbidden', 'invalid_unauth_frame');
    }
  } else if (action === 's') {
    if (!body.c || typeof body.c !== 'object' || Array.isArray(body.c)) {
      deny('rtdb_outbound_frame_forbidden', 'invalid_stats_frame');
    }
  }

  return Object.freeze({ kind: 'data', action });
}

function validateWebSocketRequest(target, settings, config, { secretValues, tlsCa } = {}) {
  assertSafeEnvironment();
  if (!config.enabled) deny('production_readonly_disarmed');

  const url = parseUrlStrict(target);
  assertNoRegisteredSecretsInUrl(url, secretValues);

  if (url.pathname === '/.lp') deny('long_poll_fallback_forbidden');
  if (url.pathname.endsWith('.json')) deny('rest_fallback_forbidden');
  if (url.protocol !== 'wss:') deny('unapproved_ws_protocol', url.protocol);
  if (url.pathname !== '/.ws') deny('unapproved_ws_path', url.pathname);

  const host = url.hostname.toLowerCase();
  const port = effectivePort(url);
  const allowedHosts = new Set([config.firebase.databaseHost, ...config.firebase.allowedShardHosts]);
  if (!allowedHosts.has(host) || port !== 443) {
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

  if (settings && typeof settings !== 'object') deny('invalid_ws_settings');
  if (settings && settings.proxy) deny('proxy_forbidden');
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
  hardenedSettings.tls = {
    ...(settings?.tls || {}),
    rejectUnauthorized: true,
    minVersion: config.transport.minTlsVersion,
    servername: host,
  };
  if (tlsCa !== undefined) {
    hardenedSettings.tls.ca = tlsCa;
  }
  return { url, settings: hardenedSettings };
}

function validateHttpRequest(target, requestOptions, config, { secretValues, authMockTransport } = {}) {
  assertSafeEnvironment();
  if (!config.enabled) deny('production_readonly_disarmed');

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
  if (url.pathname.endsWith('.json')) deny('rest_fallback_forbidden');

  const host = url.hostname.toLowerCase();
  const port = effectivePort(url);
  const method = String(requestOptions?.method || 'GET').toUpperCase();

  const isApprovedAuthHost = url.protocol === 'https:' &&
    config.firebase.authHosts.includes(host) &&
    ALLOWED_AUTH_ENDPOINTS.has(host);
  const isApprovedAuthTarget = isApprovedAuthHost &&
    ALLOWED_AUTH_ENDPOINTS.get(host).has(url.pathname);
  const isConfiguredDbOrShard = host === config.firebase.databaseHost ||
    config.firebase.allowedShardHosts.includes(host);

  if (url.searchParams.has('key') && !isApprovedAuthTarget && (isApprovedAuthHost || isConfiguredDbOrShard)) {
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
      deny('external_network_forbidden', 'live external Auth egress is forbidden in Phase 21C');
    }
    return { route: 'auth-mock', url };
  }

  deny('external_network_forbidden');
}

function installProductionReadOnlyGuard(rawConfig, options = {}) {
  if (activeGuard) deny('transport_guard_already_installed');
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    deny('invalid_guard_options');
  }
  if (options.allowExternalNetwork === true || options.liveNetworkApproved === true || options.realProductionPermitted === true) {
    deny('live_network_not_authorized_in_phase21c');
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_GUARD_OPTION_KEYS.has(key)) deny('unexpected_guard_option', key);
  }

  const config = validateProductionReadOnlyConfig(rawConfig);
  const pinned = assertPinnedRuntime();
  assertSafeEnvironment();
  assertSdkNotLoaded();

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
    wsFramesAllowed: 0,
    wsFramesBlocked: 0,
    allowedActionsSeen: [],
    httpAllowed: 0,
    httpBlocked: 0,
    xhrBlocked: 0,
    blockedReasons: [],
  };

  function recordBlocked(kind, error) {
    if (kind === 'ws') stats.wsBlocked++;
    else if (kind === 'ws_frame') stats.wsFramesBlocked++;
    else if (kind === 'http') stats.httpBlocked++;
    else if (kind === 'xhr') stats.xhrBlocked++;
    const code = error instanceof ProductionReadOnlyGuardError ? error.code : 'blocked';
    if (stats.blockedReasons.length < 256) stats.blockedReasons.push({ kind, code });
  }

  function wrapSocketWithFrameGate(socket) {
    if (!socket || typeof socket.send !== 'function') {
      deny('invalid_ws_mock_socket');
    }
    const rawSend = socket.send.bind(socket);
    socket.send = function guardedReadOnlySend(data) {
      let frameInfo;
      try {
        frameInfo = validateOutboundRtdbFrame(data, config);
      } catch (error) {
        recordBlocked('ws_frame', error);
        try { socket.close(); } catch {}
        try { socket._stream?.destroy(); } catch {}
        openSockets.delete(socket);
        throw error;
      }
      stats.wsFramesAllowed++;
      if (frameInfo.action && stats.allowedActionsSeen.length < 256) {
        stats.allowedActionsSeen.push(frameInfo.action);
      }
      return rawSend(data);
    };
    return socket;
  }

  function GuardedReadOnlyClient(target, protocols, settings) {
    let checked;
    try {
      checked = validateWebSocketRequest(target, settings, config, { secretValues, tlsCa });
      // Phase 21C is strictly offline: live external WebSocket egress is permanently blocked.
      if (typeof wsMockFactory !== 'function') {
        deny('external_network_forbidden', 'live production WebSocket egress is forbidden in Phase 21C');
      }
    } catch (error) {
      recordBlocked('ws', error);
      throw error;
    }
    stats.wsAllowed++;
    const socket = wrapSocketWithFrameGate(
      wsMockFactory(checked.url.href, protocols, checked.settings, { RealClient }),
    );
    openSockets.add(socket);
    const release = () => openSockets.delete(socket);
    socket.on?.('close', release);
    socket.on?.('error', release);
    return socket;
  }

  function guardedFetch(target, requestOptions) {
    let checked;
    try {
      checked = validateHttpRequest(target, requestOptions, config, { secretValues, authMockTransport });
    } catch (error) {
      recordBlocked('http', error);
      throw error;
    }
    stats.httpAllowed++;
    return authMockTransport(checked.url.href, { ...(requestOptions || {}), redirect: 'error' });
  }

  class BlockedXMLHttpRequest {
    constructor() {
      const error = new ProductionReadOnlyGuardError('xhr_rest_fallback_forbidden');
      recordBlocked('xhr', error);
      throw error;
    }
  }

  let installed = true;
  Object.defineProperty(faye, 'Client', {
    value: GuardedReadOnlyClient,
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
      try { socket.close(); } catch {}
      try { socket._stream?.destroy(); } catch {}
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
      liveNetworkApproved: LIVE_NETWORK_APPROVED,
      realProductionPermitted: REAL_PRODUCTION_PERMITTED,
      externalNetworkPermitted: false,
      osFirewallRequired: true,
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
      wsFramesAllowed: stats.wsFramesAllowed,
      wsFramesBlocked: stats.wsFramesBlocked,
      allowedActionsSeen: Object.freeze([...stats.allowedActionsSeen]),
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
  ALLOWED_OUTBOUND_RTDB_ACTIONS,
  LIVE_NETWORK_APPROVED,
  REAL_PRODUCTION_PERMITTED,
  ProductionReadOnlyGuardError,
  assertPinnedRuntime,
  assertSdkNotLoaded,
  validateOutboundRtdbFrame,
  validateWebSocketRequest,
  validateHttpRequest,
  installProductionReadOnlyGuard,
};
