'use strict';

// LuminaGrid Phase 60 - Multi-Node Authorized Device Registry (Offline Preparation).
// Supports physical Nodes 1..4 (permanently rejects Node 5 demo record).
// Enforces unique deviceId, sid, keyId, unique 32-byte HMAC secret per node,
// and unique existing Firebase Auth /device_authz UID per node.
// Never authorizes Nodes 3 or 4 unless explicitly included in authorizedSids.

const ALLOWED_PHYSICAL_SIDS = Object.freeze(new Set(['1', '2', '3', '4']));

function isOrderedPhysicalSidSet(sids) {
  return Array.isArray(sids) && sids.length > 0 &&
    sids.every((sid, index) => ALLOWED_PHYSICAL_SIDS.has(sid) && (index === 0 || sids[index - 1] < sid));
}

// Verified existing /device_authz UIDs from live Firebase RTDB (read-only audit 2026-11-25).
// Nodes 3 & 4 UIDs exist in /device_authz with blank mappings and remain unauthorized here.
const DEFAULT_NODE_CATALOG = Object.freeze({
  '1': Object.freeze({
    slot: 1,
    sid: '1',
    streetlightId: 1,
    logicalNode: 'node001',
    poleNumber: 'P-001',
    deviceId: 'lg22-node001',
    keyId: 'k_node001_v1',
    version: '1',
    expectedUid: '4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2',
  }),
  '2': Object.freeze({
    slot: 2,
    sid: '2',
    streetlightId: 2,
    logicalNode: 'node002',
    poleNumber: 'P-002',
    deviceId: 'lg22-node002',
    keyId: 'k_node002_v1',
    version: '1',
    expectedUid: 'AUTxrmpmUka9R9w0SX42AlMdAc42',
  }),
  '3': Object.freeze({
    slot: 3,
    sid: '3',
    streetlightId: 3,
    logicalNode: 'node003',
    poleNumber: 'P-003',
    deviceId: 'lg22-node003',
    keyId: 'k_node003_v1',
    version: '1',
    expectedUid: null, // Verify mapping between DMSNaGGlVlXi9YEfSQ6LuSIIqBv1 and zT8cq05weaPxqYiXUla4QxhVwRZ2 before commissioning
  }),
  '4': Object.freeze({
    slot: 4,
    sid: '4',
    streetlightId: 4,
    logicalNode: 'node004',
    poleNumber: 'P-004',
    deviceId: 'lg22-node004',
    keyId: 'k_node004_v1',
    version: '1',
    expectedUid: null, // Verify mapping between DMSNaGGlVlXi9YEfSQ6LuSIIqBv1 and zT8cq05weaPxqYiXUla4QxhVwRZ2 before commissioning
  }),
});

function createNodeRegistry(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('At least one authorized physical node is required');
  }

  const bySid = new Map();
  const byDeviceId = new Map();
  const seenUids = new Set();
  const seenKeyIds = new Set();
  const seenSecretsHex = new Set();

  for (const raw of entries) {
    const sid = String(raw.sid || '');
    if (!ALLOWED_PHYSICAL_SIDS.has(sid)) {
      throw new Error(`Invalid or non-physical streetlight SID: ${sid}`);
    }
    const base = DEFAULT_NODE_CATALOG[sid];
    if (bySid.has(sid)) throw new Error(`Duplicate node SID in registry: ${sid}`);

    const deviceId = String(raw.deviceId || base.deviceId);
    const logicalNode = String(raw.logicalNode || base.logicalNode);
    const keyId = String(raw.keyId || base.keyId);
    const version = String(raw.version || base.version);
    const expectedUid = String(raw.expectedUid || base.expectedUid || '');

    if (deviceId !== base.deviceId || logicalNode !== base.logicalNode || keyId !== base.keyId) {
      throw new Error(`Node ${sid} identity mismatch with canonical profile`);
    }
    if (!expectedUid) {
      throw new Error(`Node ${sid} lacks verified existing Firebase Auth UID`);
    }
    if (!Buffer.isBuffer(raw.hmacKey) || raw.hmacKey.length !== 32) {
      throw new Error(`Node ${sid} requires a unique 32-byte HMAC secret Buffer`);
    }

    const secretFingerprint = raw.hmacKey.toString('hex');
    if (seenSecretsHex.has(secretFingerprint)) {
      throw new Error(`Security violation: Node ${sid} reuses another node's HMAC secret`);
    }
    if (seenUids.has(expectedUid)) {
      throw new Error(`Security violation: Node ${sid} reuses another node's Firebase Auth UID`);
    }
    if (seenKeyIds.has(keyId) || byDeviceId.has(deviceId)) {
      throw new Error(`Duplicate deviceId/keyId for Node ${sid}`);
    }

    seenSecretsHex.add(secretFingerprint);
    seenUids.add(expectedUid);
    seenKeyIds.add(keyId);

    const record = Object.freeze({
      slot: base.slot,
      sid,
      streetlightId: base.streetlightId,
      logicalNode,
      poleNumber: base.poleNumber,
      deviceId,
      keyId,
      version,
      expectedUid,
      hmacKey: Buffer.from(raw.hmacKey), // Defensive copy
    });
    bySid.set(sid, record);
    byDeviceId.set(deviceId, record);
  }

  return Object.freeze({
    list() {
      return [...bySid.values()];
    },
    sids() {
      return [...bySid.keys()];
    },
    hasSid(sid) {
      return bySid.has(String(sid));
    },
    bySid(sid) {
      return bySid.get(String(sid)) || null;
    },
    byDeviceId(deviceId) {
      return byDeviceId.get(String(deviceId)) || null;
    },
    secretLookup() {
      return {
        get(deviceId, keyId, version) {
          const rec = byDeviceId.get(String(deviceId));
          if (!rec || rec.keyId !== keyId || rec.version !== version) return null;
          return rec.hmacKey;
        },
      };
    },
    zeroSecrets() {
      for (const rec of bySid.values()) rec.hmacKey.fill(0);
    },
  });
}

module.exports = {
  isOrderedPhysicalSidSet,
  ALLOWED_PHYSICAL_SIDS,
  DEFAULT_NODE_CATALOG,
  createNodeRegistry,
};
