'use strict';

const protocol = require('../../../backend/ingestion-phase7/src/protocol.cjs');
const { validateReadingAgainstProductionRules } =
  require('../../../backend/ingestion-phase22n/src/phase22-ingestion-backend.cjs');

function heartbeatTime(value) {
  if (value === null) return -Infinity;
  const millis = protocol.utc(value);
  if (!Number.isFinite(millis)) throw new Error('Heartbeat is malformed or unverified');
  return millis;
}

function prepareNode1Update(row, confirmedHeartbeat) {
  const canonical = validateReadingAgainstProductionRules('1', row);
  if (protocol.utc(row.timestamp) <= heartbeatTime(confirmedHeartbeat)) {
    throw new Error('Node 1 heartbeat must increase strictly');
  }
  return {
    ['sensor_reading/1/' + row.reading_id]: JSON.parse(canonical),
    'streetlight/1/last_seen': row.timestamp,
  };
}

// Read-only classification of an uncertain result. Use a separately authorized
// reader and a consistent observation of the two leaves after writer drain.
function reconcileNode1Update(expected, storedReading, confirmedHeartbeat) {
  const canonical = validateReadingAgainstProductionRules('1', expected);
  const advanced = heartbeatTime(confirmedHeartbeat) >= protocol.utc(expected.timestamp);
  if (storedReading === null) return advanced ? 'inconsistent' : 'absent';
  let stored;
  try {
    stored = validateReadingAgainstProductionRules('1', storedReading);
  } catch {
    return 'conflict';
  }
  if (stored !== canonical) return 'conflict';
  return advanced ? 'confirmed' : 'inconsistent';
}

module.exports = { prepareNode1Update, reconcileNode1Update };
