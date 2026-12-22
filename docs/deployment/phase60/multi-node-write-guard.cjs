'use strict';

// LuminaGrid Phase 60 - Generalized Multi-Node RTDB Delivery & Write-Scope Guard.
// Extends Phase 56/58 Node 1-only guards to any single authorized physical SID (1..4)
// while strictly preventing cross-node writes, preserving historical records,
// enforcing monotonic per-node heartbeats, and validating shared energy/counter totals.

const protocol = require('../../../backend/ingestion-phase7/src/protocol.cjs');
const { validateReadingAgainstProductionRules } =
  require('../../../backend/ingestion-phase22n/src/phase22-ingestion-backend.cjs');
const { ALLOWED_PHYSICAL_SIDS } = require('./multi-node-registry.cjs');

const ALLOWED_ROOT_MUTABLE_KEYS = Object.freeze(new Set([
  'streetlight',
  'fault_report',
  'notification',
  'counter',
  'backend_state',
]));

function assertValidPhysicalSid(sid) {
  const s = String(sid || '');
  if (!ALLOWED_PHYSICAL_SIDS.has(s)) {
    throw new Error(`Invalid physical streetlight SID: ${s}`);
  }
  return s;
}

function stableJson(val) {
  if (val === undefined || val === null) return 'null';
  if (typeof val !== 'object') return JSON.stringify(val);
  const entries = [];
  const keys = Object.keys(val).sort();
  for (const k of keys) {
    const v = val[k];
    if (v === undefined || v === null) continue;
    entries.push(JSON.stringify(k) + ':' + stableJson(v));
  }
  return '{' + entries.join(',') + '}';
}

function failScope(sid, reason) {
  const err = new Error(`NODE${sid}_WRITE_SCOPE_VIOLATION: ${reason}`);
  err.code = 'NODE_WRITE_SCOPE_VIOLATION';
  err.sid = sid;
  throw err;
}

function heartbeatTime(value) {
  if (value === null || value === undefined) return -Infinity;
  const millis = protocol.utc(value);
  if (!Number.isFinite(millis)) throw new Error('Heartbeat is malformed or unverified');
  return millis;
}

function prepareNodeUpdate(sid, row, confirmedHeartbeat) {
  const s = assertValidPhysicalSid(sid);
  const canonical = validateReadingAgainstProductionRules(s, row);
  if (protocol.utc(row.timestamp) <= heartbeatTime(confirmedHeartbeat)) {
    throw new Error(`Node ${s} heartbeat must increase strictly`);
  }
  return {
    [`sensor_reading/${s}/${row.reading_id}`]: JSON.parse(canonical),
    [`streetlight/${s}/last_seen`]: row.timestamp,
  };
}

function reconcileNodeUpdate(sid, expected, storedReading, confirmedHeartbeat) {
  const s = assertValidPhysicalSid(sid);
  const canonical = validateReadingAgainstProductionRules(s, expected);
  const advanced = heartbeatTime(confirmedHeartbeat) >= protocol.utc(expected.timestamp);
  if (storedReading === null || storedReading === undefined) {
    return advanced ? 'inconsistent' : 'absent';
  }
  let stored;
  try {
    stored = validateReadingAgainstProductionRules(s, storedReading);
  } catch {
    return 'conflict';
  }
  if (stored !== canonical) return 'conflict';
  return advanced ? 'confirmed' : 'inconsistent';
}

function assertEnergyMonthlyDiffStrictlyForSid(sid, before, after) {
  const s = assertValidPhysicalSid(sid);
  const b = before || {};
  const a = after || {};
  const bNodes = b.nodes || {};
  const aNodes = a.nodes || {};

  // Every other node's energy entry must remain byte-identical
  for (const key of new Set([...Object.keys(bNodes), ...Object.keys(aNodes)])) {
    if (key === s) continue;
    if (stableJson(bNodes[key]) !== stableJson(aNodes[key])) {
      failScope(s, `energy_monthly mutated non-target entry nodes[${key}]`);
    }
  }

  // Every other node's _applied markers must remain byte-identical
  const bApp = b._applied || {};
  const aApp = a._applied || {};
  const prefix = `${s}:`;
  for (const k of new Set([...Object.keys(bApp), ...Object.keys(aApp)])) {
    if (k.startsWith(prefix)) continue;
    if (stableJson(bApp[k]) !== stableJson(aApp[k])) {
      failScope(s, `energy_monthly mutated non-target _applied marker ${k}`);
    }
  }
}

function assertRootDiffStrictlyForSid(sid, before, after) {
  const s = assertValidPhysicalSid(sid);
  if (!before || typeof before !== 'object' || !after || typeof after !== 'object') {
    failScope(s, 'Root transaction must operate on non-null root object');
  }

  // 1. Immutable top-level branches
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!ALLOWED_ROOT_MUTABLE_KEYS.has(key)) {
      if (stableJson(before[key]) !== stableJson(after[key])) {
        failScope(s, `Forbidden top-level root mutation on "${key}"`);
      }
    }
  }

  // 2. streetlight: all non-target SIDs byte-identical; target SID ONLY status may change
  const bSt = before.streetlight || {};
  const aSt = after.streetlight || {};
  for (const k of new Set([...Object.keys(bSt), ...Object.keys(aSt)])) {
    if (k !== s) {
      if (stableJson(bSt[k]) !== stableJson(aSt[k])) {
        failScope(s, `Forbidden mutation on streetlight/${k}`);
      }
    } else {
      const bt = bSt[s] || {};
      const at = aSt[s] || {};
      for (const f of new Set([...Object.keys(bt), ...Object.keys(at)])) {
        if (f === 'status') {
          if (!['Active', 'Faulty', 'Offline'].includes(at.status)) {
            failScope(s, `Invalid streetlight/${s}/status value: ${at.status}`);
          }
          continue;
        }
        if (stableJson(bt[f]) !== stableJson(at[f])) {
          failScope(s, `Forbidden mutation on streetlight/${s}/${f}`);
        }
      }
    }
  }

  // 3. fault_report: no deletions, other SIDs byte-identical, target SID Pending->Resolved only, new faults strictly target SID
  const bFr = before.fault_report || {};
  const aFr = after.fault_report || {};
  let newFaults = 0;
  for (const fid of Object.keys(bFr)) {
    if (!(fid in aFr)) failScope(s, `Forbidden deletion of fault_report/${fid}`);
    const bf = bFr[fid];
    const af = aFr[fid];
    if (String(bf?.streetlight_id) !== s) {
      if (stableJson(bf) !== stableJson(af)) {
        failScope(s, `Forbidden mutation of non-target fault_report/${fid} (sid=${bf?.streetlight_id})`);
      }
    } else if (stableJson(bf) !== stableJson(af)) {
      if (bf.status !== 'Pending' || af.status !== 'Resolved' || typeof af.resolved_at !== 'string') {
        failScope(s, `Invalid mutation on target fault_report/${fid}`);
      }
      for (const f of new Set([...Object.keys(bf), ...Object.keys(af)])) {
        if (f === 'status' || f === 'resolved_at') continue;
        if (stableJson(bf[f]) !== stableJson(af[f])) {
          failScope(s, `Forbidden field mutation on target fault_report/${fid}/${f}`);
        }
      }
    }
  }
  for (const fid of Object.keys(aFr)) {
    if (fid in bFr) continue;
    if (!/^f[0-9]+$/.test(fid)) failScope(s, `Invalid new fault_report ID: ${fid}`);
    const af = aFr[fid];
    if (String(af?.streetlight_id) !== s) {
      failScope(s, `Forbidden creation of non-target fault_report/${fid} (sid=${af?.streetlight_id})`);
    }
    newFaults++;
  }

  // 4. notification: append-only, every new notification must reference a fault belonging to target SID
  const bNo = before.notification || {};
  const aNo = after.notification || {};
  let newNotifs = 0;
  for (const nid of Object.keys(bNo)) {
    if (!(nid in aNo) || stableJson(bNo[nid]) !== stableJson(aNo[nid])) {
      failScope(s, `Forbidden modification or deletion of existing notification/${nid}`);
    }
  }
  for (const nid of Object.keys(aNo)) {
    if (nid in bNo) continue;
    if (!/^n[0-9]+$/.test(nid)) failScope(s, `Invalid new notification ID: ${nid}`);
    const an = aNo[nid];
    const targetFault = aFr[an?.fault_id];
    if (!targetFault || String(targetFault.streetlight_id) !== s) {
      failScope(s, `Forbidden notification/${nid} referencing non-target fault_id=${an?.fault_id}`);
    }
    newNotifs++;
  }

  // 5. counter: only counter.fault and counter.notification may increment monotonically
  const bCtr = before.counter || {};
  const aCtr = after.counter || {};
  for (const ck of new Set([...Object.keys(bCtr), ...Object.keys(aCtr)])) {
    if (ck !== 'fault' && ck !== 'notification') {
      if (stableJson(bCtr[ck]) !== stableJson(aCtr[ck])) {
        failScope(s, `Forbidden mutation of counter/${ck}`);
      }
      continue;
    }
    const bv = Number(bCtr[ck] || 0);
    const av = Number(aCtr[ck] || 0);
    if (!Number.isSafeInteger(av) || av < bv) {
      failScope(s, `Non-monotonic counter/${ck}: ${bv} -> ${av}`);
    }
  }

  // 6. backend_state: only backend_state.fault.nodes[s] and backend_state.fault.events[s|*] may change
  const bBs = before.backend_state || {};
  const aBs = after.backend_state || {};
  for (const k of new Set([...Object.keys(bBs), ...Object.keys(aBs)])) {
    if (k !== 'fault') {
      if (stableJson(bBs[k]) !== stableJson(aBs[k])) {
        failScope(s, `Forbidden root mutation of backend_state/${k}`);
      }
    }
  }
  const bFaultNodes = bBs.fault?.nodes || {};
  const aFaultNodes = aBs.fault?.nodes || {};
  for (const k of new Set([...Object.keys(bFaultNodes), ...Object.keys(aFaultNodes)])) {
    if (k !== s && stableJson(bFaultNodes[k]) !== stableJson(aFaultNodes[k])) {
      failScope(s, `Forbidden mutation of backend_state/fault/nodes/${k}`);
    }
  }
  const bFaultEvents = bBs.fault?.events || {};
  const aFaultEvents = aBs.fault?.events || {};
  const evPrefix = `${s}|`;
  for (const ek of new Set([...Object.keys(bFaultEvents), ...Object.keys(aFaultEvents)])) {
    if (!ek.startsWith(evPrefix) && stableJson(bFaultEvents[ek]) !== stableJson(aFaultEvents[ek])) {
      failScope(s, `Forbidden mutation of non-target backend_state/fault/events/${ek}`);
    }
  }

  return { newFaults, newNotifs };
}

module.exports = {
  prepareNodeUpdate,
  reconcileNodeUpdate,
  assertRootDiffStrictlyForSid,
  assertEnergyMonthlyDiffStrictlyForSid,
  stableJson,
};
