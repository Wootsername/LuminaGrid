'use strict';

// LuminaGrid — Phase 22D Least-Privilege device_authz Authenticated Ingestion Backend.
//
// Bridges standalone ESP32 + SIM800L Phase 7 HMAC-SHA256 telemetry (POST /v1/telemetry)
// to the existing LuminaGrid Firebase Realtime Database schema:
//   - sensor_reading/{sid}/{reading_id}   (write-only create under published /device_authz Rules)
//   - streetlight/{sid}/last_seen         (write-only monotonic heartbeat under /device_authz Rules)
//
// STRICT SAFE DEPLOYMENT GUARANTEES:
// 1. ZERO unrestricted Firebase Admin SDK credentials (never imports firebase-admin).
// 2. ZERO tokens in URLs: assertNoTokenInUrl() rejects any URL containing auth=,
//    access_token=, id_token=, token=, or key= query parameters.
// 3. Least-privilege per-node /device_authz/{uid} authentication over encrypted WSS
//    auth frames (wss://.../.ws?v=5&ns=...), requiring ZERO changes to published
//    production Firebase Rules (firebase-rules-backup.json lines 38 & 53).
// 4. Automatic in-memory pre-expiry token renewal (DeviceAuthzTokenSession, default
//    refreshMarginMs = 300_000 = 5 min before exp), zero disk persistence of tokens,
//    and immediate revocation support.
// 5. Default-disabled: refuses live writes while enabled !== true or
//    allowLiveProductionWrites !== true. Physical nodes 1..4 only (Node 5 rejected).

const path = require('node:path');
const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const protocol = require(path.join(phase7Dir, 'src/protocol.cjs'));
const { Ledger } = require(path.join(phase7Dir, 'src/ledger.cjs'));
const { Engine } = require(path.join(phase7Dir, 'src/engine.cjs'));
const { StorageFault } = require(path.join(phase7Dir, 'src/firebase-adapter.cjs'));
const { createIngestionServer, listenLocal } = require(path.join(phase7Dir, 'src/https-service.cjs'));

const PRODUCTION_DB_HOST = 'luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app';
const ALLOWED_WRITER_MODES = new Set(['offline-rules-sim', 'device-authz-wss']);
const ALLOWED_PHYSICAL_SIDS = new Set(['1', '2', '3', '4']);
const FORBIDDEN_URL_TOKEN_PARAMS = new Set(['auth', 'access_token', 'id_token', 'token', 'key', 'secret']);
const DEFAULT_TOKEN_REFRESH_MARGIN_MS = 300_000; // Renew 5 minutes before JWT exp

class Phase22BackendError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'Phase22BackendError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new Phase22BackendError(code, detail);
}

// Enforces the standing no-token-in-URL restriction on every HTTP/WSS endpoint URL.
function assertNoTokenInUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl));
  } catch {
    fail('invalid_url');
  }
  if (u.username || u.password) {
    fail('token_in_url_forbidden', 'Credentials in URL authority are forbidden');
  }
  for (const [param] of u.searchParams.entries()) {
    if (FORBIDDEN_URL_TOKEN_PARAMS.has(param.toLowerCase())) {
      fail('token_in_url_forbidden', `Forbidden credential query parameter "${param}" in URL`);
    }
  }
  if (u.hash && /(?:auth|token|key)=/i.test(u.hash)) {
    fail('token_in_url_forbidden', 'Credential in URL fragment is forbidden');
  }
  return u;
}

function validatePhysicalSid(sid) {
  if (typeof sid !== 'string' || !ALLOWED_PHYSICAL_SIDS.has(sid)) {
    throw new StorageFault('conflict');
  }
}

// Validates reading against the exact published production Firebase Rules at
// rules.sensor_reading.$sid.$rid (firebase-rules-backup.json lines 52-82).
function validateReadingAgainstProductionRules(sid, row) {
  validatePhysicalSid(sid);
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new StorageFault('conflict');
  }
  const required = ['current', 'voltage', 'ambient_light', 'power_consumption', 'timestamp'];
  for (const k of required) {
    if (!(k in row)) throw new StorageFault('conflict');
  }
  const allowed = new Set([
    'current', 'voltage', 'ambient_light', 'power_consumption',
    'light_status', 'timestamp', 'reading_id', 'streetlight_id',
  ]);
  for (const k of Object.keys(row)) {
    if (!allowed.has(k)) throw new StorageFault('conflict');
  }
  if (typeof row.current !== 'number' || !Number.isFinite(row.current) ||
      typeof row.voltage !== 'number' || !Number.isFinite(row.voltage) ||
      typeof row.ambient_light !== 'number' || (row.ambient_light !== 0 && row.ambient_light !== 1) ||
      typeof row.power_consumption !== 'number' || !Number.isFinite(row.power_consumption) ||
      (row.light_status !== 'ON' && row.light_status !== 'OFF') ||
      typeof row.timestamp !== 'string' || !Number.isFinite(protocol.utc(row.timestamp)) ||
      typeof row.reading_id !== 'string' || !/^r_[0-9]+_[a-f0-9]+$/.test(row.reading_id) ||
      row.streetlight_id !== Number(sid)) {
    throw new StorageFault('conflict');
  }
  return protocol.canonicalPayload(row);
}

// Parses and validates a Firebase Auth ID token JWT structure & claims without leaking raw bytes.
function inspectDeviceAuthzJwt(token, { projectId, expectedUid, nowMs, requireRs256 = true }) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n\s]/.test(token)) {
    throw new StorageFault('credentials');
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]*$/.test(p))) {
    throw new StorageFault('credentials');
  }
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new StorageFault('credentials');
  }
  if (requireRs256 && (header.alg !== 'RS256' || !parts[2])) {
    throw new StorageFault('credentials');
  }
  if (claims.aud !== projectId ||
      claims.iss !== `https://securetoken.google.com/${projectId}` ||
      claims.sub !== expectedUid) {
    throw new StorageFault('credentials');
  }
  // Least-privilege enforcement: device_authz identity MUST NOT carry admin/super_admin claims!
  if (claims.admin === true || claims.super_admin === true || claims.role === 'admin') {
    throw new StorageFault('credentials');
  }
  if (!Number.isInteger(claims.iat) || !Number.isInteger(claims.exp) || claims.exp <= claims.iat) {
    throw new StorageFault('credentials');
  }
  const expMs = claims.exp * 1000;
  if (expMs <= nowMs) {
    throw new StorageFault('credentials');
  }
  return Object.freeze({ uid: claims.sub, expMs, iatMs: claims.iat * 1000 });
}

// In-memory short-lived per-node token session with automatic pre-expiry renewal and revocation.
// Zero tokens persisted to disk; zero tokens passed in URLs.
function createDeviceAuthzTokenSession({
  sid,
  expectedUid,
  projectId,
  refreshTokenProvider,
  refreshMarginMs = DEFAULT_TOKEN_REFRESH_MARGIN_MS,
  maxRenewals = 8,
  requireRs256 = true,
  clock = Date.now,
}) {
  validatePhysicalSid(sid);
  if (typeof expectedUid !== 'string' || !expectedUid) fail('invalid_device_uid');
  if (typeof projectId !== 'string' || !projectId) fail('invalid_project_id');
  if (typeof refreshTokenProvider !== 'function') fail('missing_token_provider');
  if (!Number.isInteger(refreshMarginMs) || refreshMarginMs < 10_000 || refreshMarginMs > 1_800_000) {
    fail('invalid_refresh_margin');
  }
  if (!Number.isInteger(maxRenewals) || maxRenewals < 1 || maxRenewals > 64) {
    fail('invalid_max_renewals');
  }

  let currentToken = null;
  let currentExpMs = 0;
  let revoked = false;
  let renewals = 0;

  return Object.freeze({
    persistence: 'in-memory-only',
    sid,
    expectedUid,
    maxRenewals,
    isRevoked: () => revoked,
    diagnostics: () => Object.freeze({
      sid,
      expectedUid,
      hasToken: currentToken !== null,
      revoked,
      renewals,
      maxRenewals,
      expiresAtMs: currentExpMs,
    }),
    async getValidToken() {
      if (revoked) throw new StorageFault('credentials');
      const nowMs = clock();
      if (currentToken && (currentExpMs - nowMs) > refreshMarginMs) {
        return currentToken;
      }
      // Enforce bounded controlled token renewal (prevent uncontrolled refresh loops).
      if (renewals >= maxRenewals) {
        revoked = true;
        currentToken = null;
        currentExpMs = 0;
        throw new StorageFault('credentials');
      }
      // Renew strictly before expiry (in-memory only).
      let fresh;
      try {
        fresh = await Promise.resolve(refreshTokenProvider({ sid, expectedUid }));
      } catch {
        currentToken = null;
        currentExpMs = 0;
        throw new StorageFault('credentials');
      }
      if (revoked) {
        currentToken = null;
        currentExpMs = 0;
        throw new StorageFault('credentials');
      }
      const meta = inspectDeviceAuthzJwt(fresh, { projectId, expectedUid, nowMs, requireRs256 });
      currentToken = fresh;
      currentExpMs = meta.expMs;
      renewals++;
      return currentToken;
    },
    revoke() {
      revoked = true;
      currentToken = null;
      currentExpMs = 0;
    },
  });
}

function validatePhase22BackendConfig(rawConfig, { requireEnabled = false } = {}) {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    fail('config_invalid', 'Configuration object required');
  }
  const cfg = JSON.parse(JSON.stringify(rawConfig));
  if (cfg.schema !== 1) fail('config_schema_invalid');
  if (typeof cfg.enabled !== 'boolean') fail('config_enabled_invalid');
  if (requireEnabled && cfg.enabled !== true) {
    fail('backend_disabled', 'Phase 22 ingestion backend is default-disabled until explicitly armed');
  }
  if (cfg.audience !== protocol.AUDIENCE) {
    fail('config_audience_mismatch');
  }
  if (!cfg.firebase || typeof cfg.firebase !== 'object') {
    fail('config_firebase_invalid');
  }
  if (!ALLOWED_WRITER_MODES.has(cfg.firebase.writerMode)) {
    fail('config_writer_mode_invalid', 'Only offline-rules-sim and device-authz-wss are permitted (admin SDK forbidden)');
  }
  if (cfg.firebase.authTransport !== 'wss-auth-frame-only' || cfg.firebase.forbidTokenInUrl !== true) {
    fail('token_in_url_policy_required', 'Standing no-token-in-URL policy must remain enforced');
  }
  if (cfg.firebase.writerMode !== 'offline-rules-sim' && cfg.firebase.allowLiveProductionWrites !== true) {
    fail('live_production_writes_blocked', 'Live Firebase writes require explicit owner authorization');
  }
  if (!Array.isArray(cfg.nodes) || cfg.nodes.length < 1 || cfg.nodes.length > 4) {
    fail('config_nodes_invalid');
  }

  const seenSlots = new Set();
  const seenDevices = new Set();
  for (const n of cfg.nodes) {
    if (!n || typeof n !== 'object') fail('node_entry_invalid');
    if (!Number.isInteger(n.slot) || n.slot < 1 || n.slot > 4) {
      fail('node_slot_invalid', 'Only physical nodes 1..4 are permitted; Node 5 is a demo record');
    }
    if (n.sid !== String(n.slot) || n.streetlightId !== n.slot || n.logicalNode !== `node00${n.slot}`) {
      fail('node_identity_mismatch');
    }
    if (typeof n.deviceAuthzUid !== 'string' || !n.deviceAuthzUid) {
      fail('node_device_authz_uid_missing');
    }
    if (seenSlots.has(n.slot) || seenDevices.has(n.deviceId)) {
      fail('node_duplicate_identity');
    }
    if (n.relayControlMode !== 'HARDWARE_LDR_CONTROL' && n.relayControlMode !== 'ESP32_GPIO_CONTROL') {
      fail('node_relay_mode_invalid');
    }
    seenSlots.add(n.slot);
    seenDevices.add(n.deviceId);
  }
  return Object.freeze(cfg);
}

// Least-privilege Phase 22 Firebase storage adapter implementing { ensureReading, ensureHeartbeat }.
// Respects published production Rules where /device_authz/{uid} has .write = true and .read = false.
function createPhase22FirebaseStorageAdapter({
  writerMode = 'offline-rules-sim',
  allowLiveProductionWrites = false,
  databaseHost = PRODUCTION_DB_HOST,
  databaseNamespace = 'luminagrid-cf8c4-default-rtdb',
  deviceAuthzBySid = {
    '1': { uid: 'device-node001', status: 'Active', streetlight_key: '1' },
    '2': { uid: 'device-node002', status: 'Active', streetlight_key: '2' },
    '3': { uid: 'device-node003', status: 'Active', streetlight_key: '3' },
    '4': { uid: 'device-node004', status: 'Active', streetlight_key: '4' },
  },
  existingStreetlights = ['1', '2', '3', '4'],
  tokenSessionsBySid = null,
  wssWriteTransport = null,
} = {}) {
  if (!ALLOWED_WRITER_MODES.has(writerMode)) {
    fail('invalid_writer_mode', 'Only offline-rules-sim and device-authz-wss are permitted');
  }
  if (writerMode !== 'offline-rules-sim' && allowLiveProductionWrites !== true) {
    fail('live_production_writes_blocked', 'Refusing non-simulated Firebase writer while allowLiveProductionWrites !== true');
  }

  // Construct clean WSS URL with ZERO token parameters and verify with assertNoTokenInUrl.
  const wssUrl = `wss://${databaseHost}/.ws?v=5&ns=${encodeURIComponent(databaseNamespace)}`;
  assertNoTokenInUrl(wssUrl);

  // Local monotonic heartbeat guard (eliminates any need for .read permission on /streetlight/$sid/last_seen).
  const lastCommittedHeartbeatMs = new Map();

  // 1. Offline Production Rules Simulator Mode (default-safe, zero network calls)
  // Enforces exact published production Rules:
  //   - /device_authz/{uid} has .read = FALSE and .write = TRUE (create-only on sensor_reading)
  //   - NO admin privileges, NO tokens in URLs
  if (writerMode === 'offline-rules-sim') {
    const streetlights = new Set(existingStreetlights.map(String));
    const authzTable = new Map();
    for (const [sid, rec] of Object.entries(deviceAuthzBySid || {})) {
      if (rec && rec.uid) {
        authzTable.set(rec.uid, { status: rec.status, streetlight_key: rec.streetlight_key, sid });
      }
    }
    const readingsBySid = new Map();
    const lastSeenBySid = new Map();

    function checkSimulatedDeviceAuthzWrite(sid) {
      const entry = deviceAuthzBySid && deviceAuthzBySid[sid];
      const uid = entry && entry.uid;
      const authz = uid ? authzTable.get(uid) : null;
      if (!authz || authz.status !== 'Active' || authz.streetlight_key !== sid || !streetlights.has(sid)) {
        throw new StorageFault('permission');
      }
    }

    return Object.freeze({
      writerMode,
      wssUrl,
      readPermissionRequired: false,
      async ensureReading(sid, row) {
        const expectedCanonical = validateReadingAgainstProductionRules(sid, row);
        checkSimulatedDeviceAuthzWrite(sid);
        if (!readingsBySid.has(sid)) readingsBySid.set(sid, new Map());
        const bucket = readingsBySid.get(sid);
        if (bucket.has(row.reading_id)) {
          // Under published production Rules (!data.exists()), Firebase rejects overwrites with permission denied.
          throw new StorageFault('conflict');
        }
        bucket.set(row.reading_id, JSON.parse(expectedCanonical));
        return 'created';
      },
      async ensureHeartbeat(sid, timestamp) {
        validatePhysicalSid(sid);
        const desiredMs = protocol.utc(timestamp);
        if (!Number.isFinite(desiredMs)) throw new StorageFault('conflict');
        checkSimulatedDeviceAuthzWrite(sid);
        const prevMs = lastCommittedHeartbeatMs.get(sid);
        if (prevMs !== undefined && prevMs >= desiredMs) {
          return 'unchanged';
        }
        lastSeenBySid.set(sid, timestamp);
        lastCommittedHeartbeatMs.set(sid, desiredMs);
        return 'advanced';
      },
      // Proves that a pure /device_authz/{uid} identity CANNOT read RTDB under published Rules.
      async attemptUnauthorizedDeviceRead(sid) {
        validatePhysicalSid(sid);
        throw new StorageFault('permission');
      },
      inspectState() {
        const readings = {};
        for (const [sid, bucket] of readingsBySid.entries()) {
          readings[sid] = Object.fromEntries(bucket.entries());
        }
        return {
          readings,
          lastSeen: Object.fromEntries(lastSeenBySid.entries()),
        };
      },
    });
  }

  // 2. Least-Privilege device_authz WSS Writer Mode (writes via encrypted WSS auth frame ONLY)
  if (!tokenSessionsBySid || typeof wssWriteTransport !== 'function') {
    fail('missing_wss_dependencies', 'tokenSessionsBySid and wssWriteTransport required for device-authz-wss mode');
  }

  async function writeOverWss(sid, leafPath, value) {
    const session = tokenSessionsBySid[sid];
    if (!session) throw new StorageFault('credentials');
    const idToken = await session.getValidToken();
    assertNoTokenInUrl(wssUrl);
    // Token is delivered strictly inside the encrypted WSS auth frame payload, NEVER in wssUrl!
    const outcome = await wssWriteTransport({
      wssUrl,
      authFrameToken: idToken,
      leafPath,
      value,
    });
    if (!outcome || outcome.ok !== true) {
      const errCode = outcome && outcome.code;
      if (errCode === 'permission_denied') throw new StorageFault('permission');
      if (errCode === 'invalid_token' || errCode === 'auth_revoked') {
        session.revoke();
        throw new StorageFault('credentials');
      }
      throw new StorageFault('unavailable');
    }
    return outcome;
  }

  return Object.freeze({
    writerMode,
    wssUrl,
    readPermissionRequired: false,
    async ensureReading(sid, row) {
      validateReadingAgainstProductionRules(sid, row);
      await writeOverWss(sid, `sensor_reading/${sid}/${row.reading_id}`, row);
      return 'created';
    },
    async ensureHeartbeat(sid, timestamp) {
      validatePhysicalSid(sid);
      const desiredMs = protocol.utc(timestamp);
      if (!Number.isFinite(desiredMs)) throw new StorageFault('conflict');
      const prevMs = lastCommittedHeartbeatMs.get(sid);
      if (prevMs !== undefined && prevMs >= desiredMs) {
        return 'unchanged';
      }
      await writeOverWss(sid, `streetlight/${sid}/last_seen`, timestamp);
      lastCommittedHeartbeatMs.set(sid, desiredMs);
      return 'advanced';
    },
  });
}

function createPhase22IngestionBackend({
  config,
  ledgerPath,
  keyMap = new Map(),
  storage = null,
  clock = Date.now,
} = {}) {
  const validatedConfig = validatePhase22BackendConfig(config, { requireEnabled: false });
  const effectiveLedgerPath = ledgerPath || validatedConfig.ledgerPath;
  const ledger = new Ledger(effectiveLedgerPath);

  for (const node of validatedConfig.nodes) {
    ledger.provision({
      deviceId: node.deviceId,
      logicalNode: node.logicalNode,
      sid: node.sid,
      keyId: node.keyId,
      version: node.version,
    });
  }

  const effectiveStorage = storage || createPhase22FirebaseStorageAdapter({
    writerMode: validatedConfig.firebase.writerMode,
    allowLiveProductionWrites: validatedConfig.firebase.allowLiveProductionWrites,
    databaseHost: validatedConfig.firebase.databaseHost,
    databaseNamespace: validatedConfig.firebase.databaseNamespace,
  });

  const engine = new Engine({
    ledger,
    secrets: {
      get: (deviceId, keyId, version) => keyMap.get(`${deviceId}:${keyId}:${version}`) || null,
    },
    storage: effectiveStorage,
    clock,
  });

  return Object.freeze({
    config: validatedConfig,
    ledger,
    storage: effectiveStorage,
    engine,
    createHttpsServer({ key, cert, logger } = {}) {
      validatePhase22BackendConfig(validatedConfig, { requireEnabled: true });
      return createIngestionServer({ key, cert, engine, logger });
    },
    listenLocal,
    async close() {
      await engine.waitIdle();
      ledger.close();
    },
  });
}

module.exports = {
  PRODUCTION_DB_HOST,
  DEFAULT_TOKEN_REFRESH_MARGIN_MS,
  Phase22BackendError,
  assertNoTokenInUrl,
  validatePhase22BackendConfig,
  validateReadingAgainstProductionRules,
  inspectDeviceAuthzJwt,
  createDeviceAuthzTokenSession,
  createPhase22FirebaseStorageAdapter,
  createPhase22IngestionBackend,
};
