'use strict';

const { prepareNodeUpdate, stableJson } = require('../multi-node-write-guard.cjs');
const { integrity } = require('./stage10-store.cjs');

function atomicWriter(node, { identity, patch, markSent, signal, checkpoint }) {
  return { async dispatch(changes, grant) {
    const reading = Object.keys(changes).find(key => key.startsWith(`sensor_reading/${node.sid}/`));
    const expected = reading && prepareNodeUpdate(node.sid, changes[reading], null);
    if (!expected || Object.keys(changes).length !== 2 || stableJson(changes) !== stableJson(expected)) {
      throw integrity('Invalid atomic telemetry scope');
    }
    const verified = await identity();
    if (verified?.uid !== node.expectedUid || typeof verified.token !== 'string' || !verified.token) {
      throw integrity('Device writer UID mismatch');
    }
    await checkpoint('before-device-patch', { sid: node.sid });
    signal.throwIfAborted();
    grant.startOperation();
    markSent(grant);
    await checkpoint('device-patch-attempted', { sid: node.sid });
    signal.throwIfAborted();
    await patch(verified.token, changes, signal);
  } };
}

module.exports = { atomicWriter };
