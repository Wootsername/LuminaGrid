'use strict';

// Offline-only strict configuration validator for the proposed isolated staging writer.
// Never activates a writer, opens a socket, reads environment secrets, or loads credentials.

const ALLOWED_TOP_KEYS = new Set(['enabled', 'mode', 'node', 'firebase', 'transport']);
const ALLOWED_NODE_KEYS = new Set(['logicalNode', 'sid', 'streetlightId']);
const ALLOWED_FIREBASE_KEYS = new Set([
  'projectId', 'namespace', 'databaseHost', 'databasePort', 'protocol',
  'allowedShardHosts', 'appCheckRequired', 'authApiKey', 'authHosts',
]);
const ALLOWED_TRANSPORT_KEYS = new Set([
  'operationTimeoutMs', 'allowRedirects', 'allowProxies', 'minTlsVersion',
  'requireTlsVerification', 'allowRestFallback', 'allowLongPollFallback',
  'allowReconnectSessionParams',
]);

const PRODUCTION_PATTERNS = [
  /luminagrid-cf8c4/i,
  /luminagrid-cf8c4-default-rtdb/i,
];
const REAL_GOOGLE_API_KEY_PATTERN = /^AIza[0-9A-Za-z_-]{20,64}$/;
const CLOUD_SYNTHETIC_API_KEY_PATTERN = /^test-only-cloud-api-key-[a-z0-9-]{4,48}$/;
const OFFLINE_SYNTHETIC_API_KEY_PATTERN = /^test-only-[a-z0-9-]{1,64}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const CLOUD_AUTH_HOSTS = new Set([
  'identitytoolkit.googleapis.com', 'securetoken.googleapis.com',
]);
const SYNTHETIC_AUTH_HOSTS = new Set([
  '127.0.0.1', 'localhost', 'identitytoolkit.googleapis.com', 'securetoken.googleapis.com',
]);
const CLOUD_PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const CLOUD_SHARD_HOST_PATTERN = /^s-[a-z0-9-]+(?:\.[a-z]+-[a-z]+[0-9])?\.(?:firebaseio\.com|firebasedatabase\.app)$/;
const MAX_ALLOWED_SHARD_HOSTS = 2;

const STAGING_WRITER_MODES = Object.freeze({
  OFFLINE_LOOPBACK: 'offline-loopback',
  STAGING_CLOUD: 'staging-cloud',
});

class ConfigError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ConfigError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new ConfigError(code, detail);
}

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

function isProductionFirebaseTarget(value) {
  if (typeof value !== 'string') return false;
  return PRODUCTION_PATTERNS.some(pattern => pattern.test(value));
}

function assertSafeHostname(host, label) {
  if (typeof host !== 'string' || host.length < 1 || host.length > 253) {
    fail('invalid_hostname', label);
  }
  if (/[\s/:?#@*\\]/.test(host) || host !== host.toLowerCase()) {
    fail('invalid_hostname', label);
  }
  if (isProductionFirebaseTarget(host)) {
    fail('production_firebase_forbidden', label);
  }
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)) {
    fail('invalid_hostname', label);
  }
  return host;
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object') {
    Object.freeze(obj);
    for (const value of Object.values(obj)) deepFreeze(value);
  }
  return obj;
}

const DEFAULT_DISARMED_CONFIG = deepFreeze({ enabled: false });

function isApprovedCloudDatabaseHost(host, projectId) {
  if (LOOPBACK_HOSTS.has(host) || isProductionFirebaseTarget(host)) return false;
  if (host === `${projectId}-default-rtdb.firebaseio.com` || host === `${projectId}.firebaseio.com`) {
    return true;
  }
  const regionalPrefix = `${projectId}-default-rtdb.`;
  const regionalSuffix = '.firebasedatabase.app';
  if (host.startsWith(regionalPrefix) && host.endsWith(regionalSuffix)) {
    const region = host.slice(regionalPrefix.length, host.length - regionalSuffix.length);
    return /^[a-z]+-[a-z]+[0-9]$/.test(region);
  }
  return false;
}

function validateStagingWriterConfig(raw) {
  if (raw === undefined || raw === null) {
    fail('missing_config', 'configuration object is required');
  }
  assertExactKeys(raw, ALLOWED_TOP_KEYS, ['mode', 'node', 'firebase', 'transport'], 'config');

  const enabled = raw.enabled === undefined ? false : raw.enabled;
  if (typeof enabled !== 'boolean') {
    fail('invalid_config', 'config.enabled must be boolean');
  }

  if (raw.mode !== STAGING_WRITER_MODES.OFFLINE_LOOPBACK &&
      raw.mode !== STAGING_WRITER_MODES.STAGING_CLOUD) {
    fail('unsupported_mode', 'only offline-loopback and staging-cloud modes are defined');
  }
  const isCloudMode = raw.mode === STAGING_WRITER_MODES.STAGING_CLOUD;

  // Strict physical Node 1 binding; preserves Node 3 isolation.
  assertExactKeys(raw.node, ALLOWED_NODE_KEYS, ['logicalNode', 'sid', 'streetlightId'], 'config.node');
  if (raw.node.logicalNode !== 'node001' || raw.node.sid !== '1' || raw.node.streetlightId !== 1) {
    fail('invalid_node_identity', 'only physical Node 1 (node001, sid "1", streetlightId 1) is permitted');
  }

  // Strict Firebase target validation (no defaults for external hosts or credentials).
  assertExactKeys(
    raw.firebase,
    ALLOWED_FIREBASE_KEYS,
    ['projectId', 'namespace', 'databaseHost', 'databasePort', 'protocol', 'appCheckRequired'],
    'config.firebase',
  );

  const fb = raw.firebase;
  if (typeof fb.projectId !== 'string' || isProductionFirebaseTarget(fb.projectId)) {
    fail('production_firebase_forbidden', 'config.firebase.projectId');
  }

  if (isCloudMode) {
    if (fb.projectId.startsWith('demo-') || !CLOUD_PROJECT_ID_PATTERN.test(fb.projectId)) {
      fail('invalid_project_id', 'staging-cloud requires an explicit non-demo, non-production projectId');
    }
    if (typeof fb.namespace !== 'string' || isProductionFirebaseTarget(fb.namespace)) {
      fail('production_firebase_forbidden', 'config.firebase.namespace');
    }
    if (fb.namespace !== fb.projectId && fb.namespace !== `${fb.projectId}-default-rtdb`) {
      fail('invalid_namespace', 'staging-cloud namespace must match projectId or <projectId>-default-rtdb');
    }
  } else {
    if (!/^demo-[a-z0-9-]{1,50}$/.test(fb.projectId)) {
      fail('invalid_project_id', 'offline-loopback requires a demo-* projectId');
    }
    if (typeof fb.namespace !== 'string' || isProductionFirebaseTarget(fb.namespace) || fb.namespace !== fb.projectId) {
      fail('invalid_namespace', 'namespace must match demo projectId');
    }
  }

  const databaseHost = assertSafeHostname(fb.databaseHost, 'config.firebase.databaseHost');
  if (isCloudMode) {
    if (!isApprovedCloudDatabaseHost(databaseHost, fb.projectId)) {
      fail('unapproved_database_host', 'staging-cloud requires an exact project-bound Firebase RTDB host');
    }
  } else if (!LOOPBACK_HOSTS.has(databaseHost)) {
    fail('unapproved_database_host', 'offline-loopback permits only 127.0.0.1 or localhost');
  }

  if (!Number.isInteger(fb.databasePort) || fb.databasePort < 1 || fb.databasePort > 65535) {
    fail('invalid_database_port', 'databasePort must be an integer 1..65535');
  }
  if (fb.protocol !== 'ws:' && fb.protocol !== 'wss:') {
    fail('invalid_protocol', 'database protocol must be ws: or wss:');
  }
  if (isCloudMode) {
    if (fb.protocol !== 'wss:') {
      fail('insecure_ws_forbidden_in_cloud_mode', 'staging-cloud requires wss: protocol');
    }
    if (fb.databasePort !== 443) {
      fail('invalid_cloud_database_port', 'staging-cloud requires port 443');
    }
  }

  // App Check via ?ac= is prohibited on the pinned SDK; fail closed whenever requested/required.
  if (fb.appCheckRequired !== false) {
    fail('app_check_unsupported_on_pinned_sdk', 'pinned @firebase/database leaks App Check tokens in ?ac=');
  }

  const allowedShardHosts = fb.allowedShardHosts === undefined ? [] : fb.allowedShardHosts;
  if (!Array.isArray(allowedShardHosts)) {
    fail('invalid_shard_allowlist', 'allowedShardHosts must be an array');
  }
  if (isCloudMode && allowedShardHosts.length > MAX_ALLOWED_SHARD_HOSTS) {
    fail('invalid_shard_allowlist', 'staging-cloud permits at most 2 pinned shard hosts');
  }
  const normalizedShards = [];
  const seenShards = new Set();
  for (const shard of allowedShardHosts) {
    const clean = assertSafeHostname(shard, 'config.firebase.allowedShardHosts');
    if (seenShards.has(clean)) {
      fail('invalid_shard_allowlist', 'duplicate shard host in allowedShardHosts');
    }
    seenShards.add(clean);
    if (isCloudMode) {
      if (LOOPBACK_HOSTS.has(clean) || !CLOUD_SHARD_HOST_PATTERN.test(clean)) {
        fail('unapproved_shard_host', 'staging-cloud requires exact s-*.firebaseio.com or s-*.firebasedatabase.app shard hosts');
      }
    } else if (!LOOPBACK_HOSTS.has(clean)) {
      fail('unapproved_shard_host', 'offline-loopback forbids external shard hosts');
    }
    normalizedShards.push(clean);
  }

  let authApiKey = null;
  if (fb.authApiKey !== undefined && fb.authApiKey !== null) {
    if (typeof fb.authApiKey !== 'string') {
      fail('invalid_auth_api_key');
    }
    if (isCloudMode) {
      if (!REAL_GOOGLE_API_KEY_PATTERN.test(fb.authApiKey) &&
          !CLOUD_SYNTHETIC_API_KEY_PATTERN.test(fb.authApiKey)) {
        fail('invalid_auth_api_key', 'staging-cloud requires a restricted public Web API key or synthetic cloud key');
      }
    } else if (REAL_GOOGLE_API_KEY_PATTERN.test(fb.authApiKey) ||
               CLOUD_SYNTHETIC_API_KEY_PATTERN.test(fb.authApiKey) ||
               !OFFLINE_SYNTHETIC_API_KEY_PATTERN.test(fb.authApiKey)) {
      fail('invalid_auth_api_key', 'only explicit test-only-* synthetic API identifiers are allowed in offline-loopback');
    }
    authApiKey = fb.authApiKey;
  } else if (isCloudMode) {
    fail('missing_auth_api_key', 'staging-cloud requires an explicit restricted authApiKey');
  }

  const authHosts = fb.authHosts === undefined ? [] : fb.authHosts;
  if (!Array.isArray(authHosts)) {
    fail('invalid_auth_hosts', 'authHosts must be an array');
  }
  const normalizedAuthHosts = [];
  const seenAuthHosts = new Set();
  for (const host of authHosts) {
    const clean = assertSafeHostname(host, 'config.firebase.authHosts');
    if (seenAuthHosts.has(clean)) {
      fail('invalid_auth_hosts', 'duplicate entry in authHosts');
    }
    seenAuthHosts.add(clean);
    if (isCloudMode) {
      if (!CLOUD_AUTH_HOSTS.has(clean)) {
        fail('unapproved_auth_host', clean);
      }
    } else if (!SYNTHETIC_AUTH_HOSTS.has(clean)) {
      fail('unapproved_auth_host', clean);
    }
    normalizedAuthHosts.push(clean);
  }
  if (isCloudMode) {
    for (const requiredHost of CLOUD_AUTH_HOSTS) {
      if (!seenAuthHosts.has(requiredHost)) {
        fail('missing_auth_hosts', 'staging-cloud requires both identitytoolkit.googleapis.com and securetoken.googleapis.com');
      }
    }
  } else if (normalizedAuthHosts.length > 0 && !authApiKey) {
    fail('missing_auth_api_key', 'authHosts requires an explicit synthetic authApiKey');
  }

  // Strict transport security parameters.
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
  if (!Number.isInteger(tr.operationTimeoutMs) || tr.operationTimeoutMs < 100 || tr.operationTimeoutMs > 30000) {
    fail('invalid_timeout', 'operationTimeoutMs must be an integer between 100 and 30000');
  }
  if (tr.allowRedirects !== false) fail('redirects_forbidden', 'allowRedirects must be false');
  if (tr.allowProxies !== false) fail('proxies_forbidden', 'allowProxies must be false');
  if (tr.minTlsVersion !== 'TLSv1.2' && tr.minTlsVersion !== 'TLSv1.3') {
    fail('invalid_tls_version', 'minTlsVersion must be TLSv1.2 or TLSv1.3');
  }
  if (tr.requireTlsVerification !== true) {
    fail('insecure_tls_forbidden', 'requireTlsVerification must be true');
  }
  if (tr.allowRestFallback !== false) fail('rest_fallback_forbidden', 'allowRestFallback must be false');
  if (tr.allowLongPollFallback !== false) fail('long_poll_fallback_forbidden', 'allowLongPollFallback must be false');
  if (tr.allowReconnectSessionParams !== false) {
    fail('reconnect_params_forbidden', 'allowReconnectSessionParams must be false');
  }

  return deepFreeze({
    enabled,
    mode: raw.mode,
    node: {
      logicalNode: raw.node.logicalNode,
      sid: raw.node.sid,
      streetlightId: raw.node.streetlightId,
    },
    firebase: {
      projectId: fb.projectId,
      namespace: fb.namespace,
      databaseHost,
      databasePort: fb.databasePort,
      protocol: fb.protocol,
      allowedShardHosts: normalizedShards,
      appCheckRequired: false,
      authApiKey,
      authHosts: normalizedAuthHosts,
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

function assertArmedConfig(raw) {
  const validated = validateStagingWriterConfig(raw);
  if (!validated.enabled) {
    fail('staging_writer_disarmed', 'staging writer is disabled by default');
  }
  return validated;
}

module.exports = {
  ConfigError,
  DEFAULT_DISARMED_CONFIG,
  STAGING_WRITER_MODES,
  isProductionFirebaseTarget,
  isApprovedCloudDatabaseHost,
  validateStagingWriterConfig,
  assertArmedConfig,
};
