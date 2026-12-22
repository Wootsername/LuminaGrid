'use strict';
const path = require('node:path');
const { createHash, timingSafeEqual } = require('node:crypto');
const { publicFixtureKey } = require('../../ingestion-phase10/src/receipt.cjs');

function createProtectedProvider({ approved, readFile, keyDirectory, assertSnapshot, localTest }) {
  const bindings = new Map(approved.approval.devices.map(entry => [entry.deviceId, entry]));

  async function readKey(ref, { signal } = {}) {
    const device = bindings.get(ref.deviceId);
    if (!device || !['deviceId', 'keyId', 'version', 'reference'].every(k => device[k] === ref[k])) {
      return Object.freeze({ state: 'missing' });
    }
    let key;
    try {
      await approved.assertCurrent(signal);
      assertSnapshot();
      if (!device.active) return Object.freeze({ state: 'revoked' });
      try {
        key = await readFile(path.join(keyDirectory, device.reference + '.key'), 32, signal);
      } catch (error) {
        if (error.code === 'ENOENT') return Object.freeze({ state: 'missing' });
        throw error;
      }
      if (key.length !== 32 || publicFixtureKey(key) ||
          !timingSafeEqual(createHash('sha256').update(key).digest(), Buffer.from(device.keySha256, 'hex'))) {
        throw Error('key_rejected');
      }
      await approved.assertCurrent(signal);
      assertSnapshot();
      signal?.throwIfAborted();
      const leased = key;
      key = undefined;
      // Phase 10 makes and clears its own copy. Its await continuation runs
      // before this immediate. The provider retains no reusable key cache.
      setImmediate(() => leased.fill(0));
      return Object.freeze({ deviceId: device.deviceId, keyId: device.keyId,
        version: device.version, reference: device.reference, state: 'active', key: leased });
    } catch {
      throw Error('protected_key_unavailable');
    } finally { key?.fill(0); }
  }

  return Object.freeze({ kind: localTest ? 'offline-synthetic' : 'protected-reference', readKey });
}

module.exports = { createProtectedProvider };
