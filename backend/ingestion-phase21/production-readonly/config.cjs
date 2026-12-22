'use strict';

// Phase 21C: Isolated Production Read-Only Configuration Validator (OFFLINE ONLY).
//
// SECURITY & SCOPE NOTICE:
// - Default DISARMED (enabled: false, liveNetworkApproved: false, realProductionPermitted: false).
// - Strictly pinned to existing production project 'luminagrid-cf8c4' in 'asia-southeast1'
//   and single read-only leaf path 'streetlight/1/last_seen'.
// - Permanently forbids live network connections in Phase 21C (liveNetworkApproved must be false).
// - Never initializes Firebase, opens sockets, reads .env/service-account files, or modifies
//   any existing Phase 7-20K production exclusion guard.

const PRODUCTION_PROJECT_ID = 'luminagrid-cf8c4';
const PRODUCTION_NAMESPACE = 'luminagrid-cf8c4-default-rtdb';
const PRODUCTION_DATABASE_HOST = 'luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app';
const PRODUCTION_REGION = 'asia-southeast1';
const PRODUCTION_ALLOWED_READ_PATH = 'streetlight/1/last_seen';
const READONLY_MODE = 'production-readonly';

const LIVE_NETWORK_APPROVED = false;
const REAL_PRODUCTION_PERMITTED = false;

const ALLOWED_TOP_KEYS = new Set([
  'enabled', 'mode', 'liveNetworkApproved', 'realProductionPermitted', 'node', 'firebase', 'readOnly', 'transport',
]);
const ALLOWED_NODE_KEYS = new Set(['logicalNode', 'sid', 'streetlightId']);
const ALLOWED_FIREBASE_KEYS = new Set([
  'projectId', 'namespace', 'databaseHost', 'region', 'databasePort', 'protocol',
  'allowedShardHosts', 'appCheckRequired', 'authApiKey', 'authHosts',
]);
const ALLOWED_READONLY_KEYS = new Set(['allowedReadPath', 'allowWrites']);
const ALLOWED_TRANSPORT_KEYS = new Set([
  'operationTimeoutMs', 'allowRedirects', 'allowProxies', 'minTlsVersion',
  'requireTlsVerification', 'allowRestFallback', 'allowLongPollFallback',
  'allowReconnectSessionParams',
]);

const REAL_GOOGLE_API_KEY_PATTERN = /^AIza[0-9A-Za-z_-]{20,64}$/;
const SYNTHETIC_READONLY_API_KEY_PATTERN = /^test-only-prod-readonly-key-[a-z0-9-]{4,48}$/;
const PRODUCTION_SHARD_HOST_PATTERN = /^s-[a-z0-9-]+\.asia-southeast1\.firebasedatabase\.app$/;
const MAX_ALLOWED_SHARD_HOSTS = 2;
const REQUIRED_AUTH_HOSTS = Object.freeze([
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
]);
const FORBIDDEN_ENV_REGEX = /^(?:https?_proxy|all_proxy|no_proxy|node_tls_reject_unauthorized|sslkeylogfile|node_debug|node_debug_native|debug|google_application_credentials|firebase_service_account|firebase_database_url|firebase_token|firebase_database_emulator_host|firebase_auth_emulator_host)$/i;

class ProductionReadOnlyConfigError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ProductionReadOnlyConfigError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new ProductionReadOnlyConfigError(code, detail);
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object') {
    Object.freeze(obj);
    for (const value of Object.values(obj)) deepFreeze(value);
  }
  return obj;
}

const DEFAULT_DISARMED_CONFIG = deepFreeze({
  enabled: false,
  liveNetworkApproved: false,
  realProductionPermitted: false,
});

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('invalid_config', `${label} must be a plain object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    fail('invalid_config', `${label} must be a plain object`);
  }
}

function assertExactKeys(obj, allowed, required, label) {
  assertPlainObject(obj, label);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail('unexpected_config_key', `${label}.${key}`);
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
      fail('missing_config_key', `${label}.${key}`);
    }
  }
}

function assertSafeHostname(host, label) {
  if (typeof host !== 'string' || host.length < 1 || host.length > 253) {
    fail('invalid_hostname', label);
  }
  if (/[\s/:?#@*\\]/.test(host) || host !== host.toLowerCase()) {
    fail('invalid_hostname', label);
  }
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)) {
    fail('invalid_hostname', label);
  }
  return host;
}

function assertSafeEnvironment(env = process.env) {
  for (const key of Object.keys(env)) {
    if (FORBIDDEN_ENV_REGEX.test(key) && env[key] !== undefined && String(env[key]).length > 0) {
      fail('unsafe_runtime_env', key);
    }
  }
}

function validateProductionReadOnlyConfig(raw) {
  assertSafeEnvironment();
  if (raw === undefined || raw === null) {
    fail('missing_config', 'configuration object is required');
  }
  assertExactKeys(raw, ALLOWED_TOP_KEYS, ['mode', 'node', 'firebase', 'readOnly', 'transport'], 'config');

  const enabled = raw.enabled === undefined ? false : raw.enabled;
  if (typeof enabled !== 'boolean') {
    fail('invalid_config', 'config.enabled must be boolean');
  }

  const liveNetworkApproved = raw.liveNetworkApproved === undefined ? false : raw.liveNetworkApproved;
  if (typeof liveNetworkApproved !== 'boolean') {
    fail('invalid_config', 'config.liveNetworkApproved must be boolean');
  }
  if (liveNetworkApproved !== false) {
    fail('live_network_not_authorized_in_phase21c', 'live production network connections remain permanently disabled in Phase 21C');
  }

  const realProductionPermitted = raw.realProductionPermitted === undefined ? false : raw.realProductionPermitted;
  if (typeof realProductionPermitted !== 'boolean') {
    fail('invalid_config', 'config.realProductionPermitted must be boolean');
  }
  if (realProductionPermitted !== false) {
    fail('real_production_not_authorized_in_phase21c', 'real production connections remain permanently disabled in Phase 21C');
  }

  if (raw.mode !== READONLY_MODE) {
    fail('unsupported_mode', 'only production-readonly mode is permitted');
  }

  assertExactKeys(raw.node, ALLOWED_NODE_KEYS, ['logicalNode', 'sid', 'streetlightId'], 'config.node');
  if (raw.node.logicalNode !== 'node001' || raw.node.sid !== '1' || raw.node.streetlightId !== 1) {
    fail('invalid_node_identity', 'only physical Node 1 (node001, sid "1", streetlightId 1) is permitted');
  }

  assertExactKeys(
    raw.firebase,
    ALLOWED_FIREBASE_KEYS,
    ['projectId', 'namespace', 'databaseHost', 'region', 'databasePort', 'protocol', 'appCheckRequired', 'authApiKey', 'authHosts'],
    'config.firebase',
  );
  const fb = raw.firebase;

  if (fb.projectId !== PRODUCTION_PROJECT_ID) {
    fail('invalid_project_id', `projectId must be exact ${PRODUCTION_PROJECT_ID}`);
  }
  if (fb.namespace !== PRODUCTION_NAMESPACE) {
    fail('invalid_namespace', `namespace must be exact ${PRODUCTION_NAMESPACE}`);
  }
  const databaseHost = assertSafeHostname(fb.databaseHost, 'config.firebase.databaseHost');
  if (databaseHost !== PRODUCTION_DATABASE_HOST) {
    fail('unapproved_database_host', `databaseHost must be exact ${PRODUCTION_DATABASE_HOST}`);
  }
  if (fb.region !== PRODUCTION_REGION) {
    fail('invalid_region', `region must be exact ${PRODUCTION_REGION}`);
  }
  if (fb.protocol !== 'wss:') {
    fail('insecure_ws_forbidden', 'production-readonly requires wss: protocol');
  }
  if (fb.databasePort !== 443) {
    fail('invalid_database_port', 'production-readonly requires port 443');
  }
  if (fb.appCheckRequired !== false) {
    fail('app_check_unsupported_on_pinned_sdk', 'pinned @firebase/database leaks App Check tokens in ?ac=');
  }

  const allowedShardHosts = fb.allowedShardHosts === undefined ? [] : fb.allowedShardHosts;
  if (!Array.isArray(allowedShardHosts)) {
    fail('invalid_shard_allowlist', 'allowedShardHosts must be an array');
  }
  if (allowedShardHosts.length > MAX_ALLOWED_SHARD_HOSTS) {
    fail('invalid_shard_allowlist', 'production-readonly permits at most 2 exact pinned shard hosts');
  }
  const normalizedShards = [];
  const seenShards = new Set();
  for (const shard of allowedShardHosts) {
    const clean = assertSafeHostname(shard, 'config.firebase.allowedShardHosts');
    if (seenShards.has(clean)) {
      fail('invalid_shard_allowlist', 'duplicate shard host');
    }
    if (!PRODUCTION_SHARD_HOST_PATTERN.test(clean)) {
      fail('unapproved_shard_host', 'shard host must be an exact s-*.asia-southeast1.firebasedatabase.app host');
    }
    seenShards.add(clean);
    normalizedShards.push(clean);
  }

  if (typeof fb.authApiKey !== 'string' ||
      (!REAL_GOOGLE_API_KEY_PATTERN.test(fb.authApiKey) &&
       !SYNTHETIC_READONLY_API_KEY_PATTERN.test(fb.authApiKey))) {
    fail('invalid_auth_api_key', 'explicit restricted public Web API key or synthetic offline key required');
  }

  if (!Array.isArray(fb.authHosts)) {
    fail('invalid_auth_hosts', 'authHosts must be an array');
  }
  const normalizedAuthHosts = [];
  const seenAuthHosts = new Set();
  for (const host of fb.authHosts) {
    const clean = assertSafeHostname(host, 'config.firebase.authHosts');
    if (seenAuthHosts.has(clean)) fail('invalid_auth_hosts', 'duplicate authHost');
    if (!REQUIRED_AUTH_HOSTS.includes(clean)) fail('unapproved_auth_host', clean);
    seenAuthHosts.add(clean);
    normalizedAuthHosts.push(clean);
  }
  for (const reqHost of REQUIRED_AUTH_HOSTS) {
    if (!seenAuthHosts.has(reqHost)) {
      fail('missing_auth_hosts', 'both identitytoolkit.googleapis.com and securetoken.googleapis.com are required');
    }
  }

  assertExactKeys(raw.readOnly, ALLOWED_READONLY_KEYS, ['allowedReadPath'], 'config.readOnly');
  if (raw.readOnly.allowedReadPath !== PRODUCTION_ALLOWED_READ_PATH) {
    fail('unapproved_read_path', `only exact path ${PRODUCTION_ALLOWED_READ_PATH} is permitted`);
  }
  const allowWrites = raw.readOnly.allowWrites === undefined ? false : raw.readOnly.allowWrites;
  if (allowWrites !== false) {
    fail('writes_forbidden_in_readonly_profile', 'config.readOnly.allowWrites must remain false');
  }

  assertExactKeys(
    raw.transport,
    ALLOWED_TRANSPORT_KEYS,
    [
      'operationTimeoutMs', 'allowRedirects', 'allowProxies', 'minTlsVersion',
      'requireTlsVerification', 'allowRestFallback', 'allowLongPollFallback',
      'allowReconnectSessionParams',
    ],
    'config.transport',
  );
  const tr = raw.transport;
  if (!Number.isInteger(tr.operationTimeoutMs) || tr.operationTimeoutMs < 100 || tr.operationTimeoutMs > 30_000) {
    fail('invalid_timeout', 'operationTimeoutMs must be an integer between 100 and 30000');
  }
  if (tr.allowRedirects !== false) fail('redirects_forbidden');
  if (tr.allowProxies !== false) fail('proxies_forbidden');
  if (tr.minTlsVersion !== 'TLSv1.2' && tr.minTlsVersion !== 'TLSv1.3') fail('invalid_tls_version');
  if (tr.requireTlsVerification !== true) fail('insecure_tls_forbidden');
  if (tr.allowRestFallback !== false) fail('rest_fallback_forbidden');
  if (tr.allowLongPollFallback !== false) fail('long_poll_fallback_forbidden');
  if (tr.allowReconnectSessionParams !== false) fail('reconnect_params_forbidden');

  return deepFreeze({
    enabled,
    mode: READONLY_MODE,
    liveNetworkApproved: false,
    realProductionPermitted: false,
    node: {
      logicalNode: raw.node.logicalNode,
      sid: raw.node.sid,
      streetlightId: raw.node.streetlightId,
    },
    firebase: {
      projectId: PRODUCTION_PROJECT_ID,
      namespace: PRODUCTION_NAMESPACE,
      databaseHost,
      region: PRODUCTION_REGION,
      databasePort: 443,
      protocol: 'wss:',
      allowedShardHosts: normalizedShards,
      appCheckRequired: false,
      authApiKey: fb.authApiKey,
      authHosts: normalizedAuthHosts,
    },
    readOnly: {
      allowedReadPath: PRODUCTION_ALLOWED_READ_PATH,
      allowWrites: false,
    },
    transport: {
      operationTimeoutMs: tr.operationTimeoutMs,
      allowRedirects: false,
      allowProxies: false,
      minTlsVersion: tr.minTlsVersion,
      requireTlsVerification: true,
      allowRestFallback: false,
      allowLongPollFallback: false,
      allowReconnectSessionParams: false,
    },
  });
}

function assertArmedReadOnlyConfig(raw) {
  const validated = validateProductionReadOnlyConfig(raw);
  if (!validated.enabled) {
    fail('production_readonly_disarmed', 'production read-only adapter is disabled by default');
  }
  return validated;
}

module.exports = {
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
  assertSafeEnvironment,
  validateProductionReadOnlyConfig,
  assertArmedReadOnlyConfig,
};
