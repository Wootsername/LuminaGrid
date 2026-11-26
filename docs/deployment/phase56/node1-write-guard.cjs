'use strict';

// LuminaGrid Phase 56 — Application-Level Node 1 RTDB Write-Path Enforcement Proxy.
//
// Because Firebase Admin SDK bypasses RTDB client Security Rules, this proxy intercepts
// EVERY set(), update(), remove(), push(), and transaction() call made by fault-worker.js
// and energy-worker.js BEFORE it reaches Firebase RTDB:
//   1. Enforces bounded admission gate (deadline, .stop file, closing state).
//   2. Tracks in-flight writes/transactions so shutdown drains cleanly without cutting
//      an operation mid-flight.
//   3. Validates exact allowed leaf/scoped paths for energy-worker.js.
//   4. Computes a full structural diff on root db.ref().transaction() (fault-worker.js)
//      and ABORTS (throws NODE1_WRITE_SCOPE_VIOLATION) if any forbidden branch or any
//      record belonging to Nodes 2..5 would be created, modified, or deleted.

const NODE1_SID = '1';
const ALLOWED_ROOT_MUTABLE_KEYS = new Set([
  'streetlight',
  'fault_report',
  'notification',
  'counter',
  'backend_state',
]);
const ALLOWED_ENERGY_SET_PATHS = new Set(['backend_state/energy/1']);
const ENERGY_PROCESSED_RE = /^backend_state\/energy\/processed\/1\/1:[0-9]+:[0-9]+$/;
const ENERGY_MONTHLY_RE = /^energy_monthly\/20[0-9]{2}-(0[1-9]|1[0-2])$/;

function stableJson(val) {
  if (val === undefined || val === null) return 'null';
  if (typeof val !== 'object') return JSON.stringify(val);
  // Firebase RTDB treats absent keys and null identically, and deserializes
  // integer-keyed maps like { "1": v } as sparse arrays [null, v].
  const entries = [];
  const keys = Object.keys(val).sort();
  for (const k of keys) {
    const v = val[k];
    if (v === undefined || v === null) continue;
    entries.push(JSON.stringify(k) + ':' + stableJson(v));
  }
  return '{' + entries.join(',') + '}';
}

function deepClone(val) {
  return val === undefined ? undefined : JSON.parse(JSON.stringify(val));
}

function failScope(reason) {
  const err = new Error('NODE1_WRITE_SCOPE_VIOLATION: ' + reason);
  err.code = 'NODE1_WRITE_SCOPE_VIOLATION';
  throw err;
}

function assertEnergyMonthlyDiffNode1Only(before, after) {
  const b = before || {};
  const a = after || {};
  const bNodes = b.nodes || {};
  const aNodes = a.nodes || {};
  // All non-Node-1 entries in energy_monthly/{YYYY-MM}/nodes must remain byte-identical
  const allSids = new Set([...Object.keys(bNodes), ...Object.keys(aNodes)]);
  for (const sid of allSids) {
    if (sid === NODE1_SID) continue;
    if (stableJson(bNodes[sid]) !== stableJson(aNodes[sid])) {
      failScope(`energy_monthly mutated non-Node-1 entry nodes[${sid}]`);
    }
  }
  // All non-Node-1 markers in _applied must remain byte-identical
  const bApp = b._applied || {};
  const aApp = a._applied || {};
  for (const k of new Set([...Object.keys(bApp), ...Object.keys(aApp)])) {
    if (k.startsWith('1:')) continue;
    if (stableJson(bApp[k]) !== stableJson(aApp[k])) {
      failScope(`energy_monthly mutated non-Node-1 _applied marker ${k}`);
    }
  }
}

function assertRootDiffStrictlyNode1Only(before, after) {
  if (!before || typeof before !== 'object' || !after || typeof after !== 'object') {
    failScope('Root transaction must operate on non-null root object');
  }

  // 1. Immutable top-level branches
  const topKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of topKeys) {
    if (!ALLOWED_ROOT_MUTABLE_KEYS.has(key)) {
      if (stableJson(before[key]) !== stableJson(after[key])) {
        failScope(`Forbidden top-level root mutation on "${key}"`);
      }
    }
  }

  // 2. streetlight: Nodes 2..5 byte-identical; Node 1 ONLY status may change
  const bSt = before.streetlight || {};
  const aSt = after.streetlight || {};
  for (const sid of new Set([...Object.keys(bSt), ...Object.keys(aSt)])) {
    if (sid !== NODE1_SID) {
      if (stableJson(bSt[sid]) !== stableJson(aSt[sid])) {
        failScope(`Forbidden mutation on streetlight/${sid}`);
      }
    } else {
      const b1 = bSt['1'] || {};
      const a1 = aSt['1'] || {};
      for (const f of new Set([...Object.keys(b1), ...Object.keys(a1)])) {
        if (f === 'status') {
          if (!['Active', 'Faulty', 'Offline'].includes(a1.status)) {
            failScope(`Invalid streetlight/1/status value: ${a1.status}`);
          }
          continue;
        }
        if (stableJson(b1[f]) !== stableJson(a1[f])) {
          failScope(`Forbidden mutation on streetlight/1/${f}`);
        }
      }
    }
  }

  // 3. fault_report: no deletions, Nodes != 1 byte-identical, Node 1 existing records only Pending->Resolved (+resolved_at), new records must be sid===1
  const bFr = before.fault_report || {};
  const aFr = after.fault_report || {};
  let newNode1Faults = 0;
  for (const fid of Object.keys(bFr)) {
    if (!(fid in aFr)) failScope(`Forbidden deletion of fault_report/${fid}`);
    const bf = bFr[fid];
    const af = aFr[fid];
    if (String(bf?.streetlight_id) !== NODE1_SID) {
      if (stableJson(bf) !== stableJson(af)) {
        failScope(`Forbidden mutation of non-Node-1 fault_report/${fid}`);
      }
    } else if (stableJson(bf) !== stableJson(af)) {
      // Only legitimate transition allowed: Pending -> Resolved + setting resolved_at
      if (bf.status !== 'Pending' || af.status !== 'Resolved' || typeof af.resolved_at !== 'string') {
        failScope(`Invalid mutation on Node 1 fault_report/${fid}`);
      }
      for (const f of new Set([...Object.keys(bf), ...Object.keys(af)])) {
        if (f === 'status' || f === 'resolved_at') continue;
        if (stableJson(bf[f]) !== stableJson(af[f])) {
          failScope(`Forbidden field mutation on Node 1 fault_report/${fid}/${f}`);
        }
      }
    }
  }
  for (const fid of Object.keys(aFr)) {
    if (fid in bFr) continue;
    if (!/^f[0-9]+$/.test(fid)) failScope(`Invalid new fault_report ID: ${fid}`);
    const af = aFr[fid];
    if (String(af?.streetlight_id) !== NODE1_SID) {
      failScope(`Forbidden creation of non-Node-1 fault_report/${fid} (sid=${af?.streetlight_id})`);
    }
    newNode1Faults++;
  }

  // 4. notification: append-only, every new notification must reference a Node 1 fault_id
  const bNo = before.notification || {};
  const aNo = after.notification || {};
  let newNode1Notifs = 0;
  for (const nid of Object.keys(bNo)) {
    if (!(nid in aNo) || stableJson(bNo[nid]) !== stableJson(aNo[nid])) {
      failScope(`Forbidden modification or deletion of existing notification/${nid}`);
    }
  }
  for (const nid of Object.keys(aNo)) {
    if (nid in bNo) continue;
    if (!/^n[0-9]+$/.test(nid)) failScope(`Invalid new notification ID: ${nid}`);
    const an = aNo[nid];
    const targetFault = aFr[an?.fault_id];
    if (!targetFault || String(targetFault.streetlight_id) !== NODE1_SID) {
      failScope(`Forbidden notification/${nid} referencing non-Node-1 fault_id=${an?.fault_id}`);
    }
    newNode1Notifs++;
  }

  // 5. counter: only counter.fault and counter.notification may increment monotonically
  const bCtr = before.counter || {};
  const aCtr = after.counter || {};
  for (const ck of new Set([...Object.keys(bCtr), ...Object.keys(aCtr)])) {
    if (ck !== 'fault' && ck !== 'notification') {
      if (stableJson(bCtr[ck]) !== stableJson(aCtr[ck])) {
        failScope(`Forbidden mutation of counter/${ck}`);
      }
      continue;
    }
    const bv = Number(bCtr[ck] || 0);
    const av = Number(aCtr[ck] || 0);
    if (!Number.isSafeInteger(av) || av < bv) {
      failScope(`Non-monotonic counter/${ck}: ${bv} -> ${av}`);
    }
  }

  // 6. backend_state: only backend_state.fault.nodes['1'] and backend_state.fault.events['1|*'] may change
  const bBs = before.backend_state || {};
  const aBs = after.backend_state || {};
  for (const k of new Set([...Object.keys(bBs), ...Object.keys(aBs)])) {
    if (k !== 'fault') {
      if (stableJson(bBs[k]) !== stableJson(aBs[k])) {
        failScope(`Forbidden root mutation of backend_state/${k}`);
      }
    }
  }
  const bFaultNodes = bBs.fault?.nodes || {};
  const aFaultNodes = aBs.fault?.nodes || {};
  for (const sid of new Set([...Object.keys(bFaultNodes), ...Object.keys(aFaultNodes)])) {
    if (sid !== NODE1_SID && stableJson(bFaultNodes[sid]) !== stableJson(aFaultNodes[sid])) {
      failScope(`Forbidden mutation of backend_state/fault/nodes/${sid}`);
    }
  }
  const bFaultEvents = bBs.fault?.events || {};
  const aFaultEvents = aBs.fault?.events || {};
  for (const ek of new Set([...Object.keys(bFaultEvents), ...Object.keys(aFaultEvents)])) {
    if (!ek.startsWith('1|') && stableJson(bFaultEvents[ek]) !== stableJson(aFaultEvents[ek])) {
      failScope(`Forbidden mutation of non-Node-1 backend_state/fault/events/${ek}`);
    }
  }

  return { newNode1Faults, newNode1Notifs };
}

function createNode1WriteGuardedDb(rawDb, {
  isOpen = () => true,
  onWriteAudit = () => {},
  assertFaultTransaction,
} = {}) {
  let inFlight = 0;
  let closing = false;
  let drainResolvers = [];

  function assertOpen(op, normPath) {
    if (closing || !isOpen()) {
      const err = new Error(`WORKER_WINDOW_CLOSED: blocked ${op} on "${normPath || '/'}"`);
      err.code = 'WORKER_WINDOW_CLOSED';
      throw err;
    }
  }

  function enterWrite(op, normPath) {
    assertOpen(op, normPath);
    inFlight++;
  }

  function exitWrite() {
    inFlight = Math.max(0, inFlight - 1);
    if (inFlight === 0 && drainResolvers.length) {
      const list = drainResolvers;
      drainResolvers = [];
      for (const r of list) r();
    }
  }

  async function beginShutdownAndDrain(timeoutMs = 15000) {
    closing = true;
    if (inFlight === 0) return { drained: true, remaining: 0 };
    await Promise.race([
      new Promise(resolve => drainResolvers.push(resolve)),
      new Promise(resolve => setTimeout(resolve, timeoutMs)),
    ]);
    return { drained: inFlight === 0, remaining: inFlight };
  }

  function wrapRef(rawRef, normPath) {
    const proxy = {
      get key() { return rawRef.key; },
      orderByChild(f) { return wrapRef(rawRef.orderByChild(f), normPath); },
      startAt(v) { return wrapRef(rawRef.startAt(v), normPath); },
      endAt(v) { return wrapRef(rawRef.endAt(v), normPath); },
      limitToLast(n) { return wrapRef(rawRef.limitToLast(n), normPath); },
      once(ev) { return rawRef.once(ev); },
      async set(val) {
        if (assertFaultTransaction || !ALLOWED_ENERGY_SET_PATHS.has(normPath)) {
          failScope(`Forbidden set() path "${normPath}"`);
        }
        enterWrite('set', normPath);
        try {
          const r = await rawRef.set(val);
          onWriteAudit({ op: 'set', path: normPath, ok: true });
          return r;
        } finally {
          exitWrite();
        }
      },
      async update() { failScope(`update() is forbidden on guarded worker DB ("${normPath}")`); },
      async remove() { failScope(`remove() is forbidden on guarded worker DB ("${normPath}")`); },
      push() { failScope(`push() is forbidden on guarded worker DB ("${normPath}")`); },
      async transaction(updater, onComplete, applyLocally) {
        const isRoot = normPath === '';
        const isEnergyProc = ENERGY_PROCESSED_RE.test(normPath);
        const isEnergyMonth = ENERGY_MONTHLY_RE.test(normPath);
        if (!isRoot && (assertFaultTransaction || (!isEnergyProc && !isEnergyMonth))) {
          failScope(`Forbidden transaction() path "${normPath}"`);
        }
        enterWrite('transaction', normPath);
        try {
          let guardErr = null;
          let calls = 0;
          const wrappedUpdater = current => {
            calls++;
            try {
              assertOpen('transaction callback', normPath);
              const before = deepClone(current);
              const proposed = updater(current);
              if (proposed === undefined) return undefined;
              if (isRoot) {
                // Firebase uses a null proposal to fetch the current root on a cache miss.
                if (before === null && proposed === null) return null;
                assertRootDiffStrictlyNode1Only(before, proposed);
                if (assertFaultTransaction) assertFaultTransaction(before, proposed);
              } else if (isEnergyMonth) {
                if (proposed !== null) assertEnergyMonthlyDiffNode1Only(before ?? {}, proposed);
              }
              return proposed;
            } catch (err) {
              guardErr = err;
              return undefined;
            }
          };
          const res = await rawRef.transaction(wrappedUpdater, onComplete, applyLocally);
          if (guardErr) throw guardErr;
          onWriteAudit({ op: 'transaction', path: normPath || '/', committed: Boolean(res?.committed), calls });
          return res;
        } finally {
          exitWrite();
        }
      },
    };
    return proxy;
  }

  return {
    db: {
      ref(p = '') {
        const norm = String(p || '').replace(/^\/+|\/+$/g, '');
        return wrapRef(norm ? rawDb.ref(norm) : rawDb.ref(), norm);
      },
    },
    getInFlight: () => inFlight,
    beginShutdownAndDrain,
  };
}

module.exports = {
  createNode1WriteGuardedDb,
  assertRootDiffStrictlyNode1Only,
  assertEnergyMonthlyDiffNode1Only,
};
