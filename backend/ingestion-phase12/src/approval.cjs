'use strict';
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createHash, createPublicKey, verify } = require('node:crypto');

const digest = (data) => createHash('sha256').update(data).digest('hex');
const hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const identifier = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const generation = (value) => Number.isSafeInteger(value) && value >= 1;
const exact = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

function parseHead(bytes) {
  const head = JSON.parse(bytes.toString('utf8'));
  if (!exact(head, ['schema', 'generation', 'approvalSha256']) || head.schema !== 1 ||
      !generation(head.generation) || !hex(head.approvalSha256)) throw Error('approval_rejected');
  return head;
}

function validateApproval(data, head, config, now) {
  const approval = JSON.parse(data.toString('utf8'));
  if (!exact(approval, ['schema', 'generation', 'hostname', 'audience', 'snapshotSha256',
    'issuedAt', 'expiresAt', 'devices']) || approval.schema !== 1 ||
      approval.generation !== head.generation || approval.hostname !== config.hostname ||
      approval.audience !== config.audience || !hex(approval.snapshotSha256) ||
      !Number.isSafeInteger(approval.issuedAt) || !Number.isSafeInteger(approval.expiresAt) ||
      !Number.isSafeInteger(now) || approval.issuedAt > now || approval.expiresAt <= now ||
      approval.expiresAt - approval.issuedAt > 24 * 60 * 60 * 1000 ||
      !Array.isArray(approval.devices) || approval.devices.length !== config.keyReferences.length) {
    throw Error('approval_rejected');
  }
  const devices = new Set(), streets = new Set(), refs = new Set();
  for (const device of approval.devices) {
    if (!exact(device, ['deviceId', 'keyId', 'version', 'reference', 'sid', 'logicalNode',
      'active', 'keySha256']) || !['deviceId', 'keyId', 'reference'].every(k => identifier(device[k])) ||
        typeof device.version !== 'string' || !/^[1-9][0-9]{0,8}$/.test(device.version) ||
        !['1', '2', '3', '4'].includes(device.sid) ||
        device.logicalNode !== 'node00' + device.sid ||
        typeof device.active !== 'boolean' ||
        (device.active ? !hex(device.keySha256) : device.keySha256 !== null) ||
        devices.has(device.deviceId) || streets.has(device.sid) || refs.has(device.reference) ||
        !config.keyReferences.some(ref => ['deviceId', 'keyId', 'version', 'reference']
          .every(key => ref[key] === device[key]))) throw Error('approval_rejected');
    devices.add(device.deviceId);
    streets.add(device.sid);
    refs.add(device.reference);
    Object.freeze(device);
  }
  Object.freeze(approval.devices);
  return Object.freeze(approval);
}

// The head is the independently retained current pointer. The signed package
// may be restored with the ledger, but a restore cannot select its own head.
function createApprovalSource({ readFile, headPath, packageDirectory, signerPath, config, clock }) {
  async function head(signal) {
    return parseHead(await readFile(headPath, 1024, signal));
  }

  async function assertCurrent(expected, approval, deadline, state, signal) {
    try {
      const observed = await head(signal);
      const now = clock();
      if (observed.generation !== expected.generation ||
          observed.approvalSha256 !== expected.approvalSha256) state.closed = true;
      if (!Number.isSafeInteger(now) || now < approval.issuedAt ||
          now >= approval.expiresAt || performance.now() >= deadline) state.closed = true;
      if (state.closed) throw Error();
      signal?.throwIfAborted();
    } catch { throw Error('approval_not_current'); }
  }

  async function load(signal) {
    try {
      const current = await head(signal);
      const approvalBytes = await readFile(path.join(packageDirectory, 'approval.json'), 16384, signal);
      const signature = await readFile(path.join(packageDirectory, 'approval.sig'), 64, signal);
      const pem = await readFile(signerPath, 2048, signal);
      const marker = Buffer.from('-----BEGIN PUBLIC KEY-----');
      if (!pem.subarray(0, marker.length).equals(marker) ||
          !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=]+\r?\n-----END PUBLIC KEY-----\r?\n?$/
            .test(pem.toString('ascii'))) throw Error();
      const signer = createPublicKey(pem);
      if (signature.length !== 64 || signer.asymmetricKeyType !== 'ed25519' ||
          digest(approvalBytes) !== current.approvalSha256 ||
          !verify(null, approvalBytes, signer, signature)) throw Error();
      const now = clock();
      const approval = validateApproval(approvalBytes, current, config, now);
      const deadline = performance.now() + approval.expiresAt - now;
      const state = { closed: false };
      await assertCurrent(current, approval, deadline, state, signal);
      return Object.freeze({ approval, assertCurrent: (signal) =>
        assertCurrent(current, approval, deadline, state, signal) });
    } catch { throw Error('approval_rejected'); }
  }

  return Object.freeze({ load });
}

module.exports = { createApprovalSource, digest };
