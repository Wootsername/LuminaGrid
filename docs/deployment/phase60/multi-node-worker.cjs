'use strict';

// LuminaGrid Phase 60 - Multi-Node Scoped Fault & Energy Worker Runner (Offline Preparation).
// Reuses existing backend/fault-worker.js and backend/energy-worker.js unchanged while
// wrapping every write with strict per-SID scope verification (assertRootDiffStrictlyForSid
// & assertEnergyMonthlyDiffStrictlyForSid) so each worker pass only mutates the target
// authorized node's records and shared totals/counters safely.

const assert = require('node:assert/strict');
const Module = require('node:module');
const fault = require('../../../backend/fault-worker.js');
const faultService = require('../../../backend/fault-service.js');
const energy = require('../../../backend/energy-service.js');
const {
  assertRootDiffStrictlyForSid,
  assertEnergyMonthlyDiffStrictlyForSid,
} = require('./multi-node-write-guard.cjs');

function createScopedWorkerDb(rawDb, sid, { mode, row = null, onAudit = () => {} }) {
  const s = String(sid);
  const allowedEnergySet = `backend_state/energy/${s}`;
  const energyProcessedRe = new RegExp(`^backend_state/energy/processed/${s}/${s}:[0-9]+:[0-9]+$`);
  const energyMonthlyRe = /^energy_monthly\/20[0-9]{2}-(0[1-9]|1[0-2])$/;

  function wrapRef(refObj, normPath) {
    return {
      get key() { return refObj.key; },
      once(ev) {
        if (mode === 'energy' && normPath === `sensor_reading/${s}` && row) {
          return Promise.resolve({ val: () => ({ [row.reading_id]: row }) });
        }
        return refObj.once(ev);
      },
      orderByChild(field) { return wrapRef(refObj.orderByChild(field), normPath); },
      startAt(v) { return wrapRef(refObj.startAt(v), normPath); },
      endAt(v) { return wrapRef(refObj.endAt(v), normPath); },
      limitToLast(n) { return wrapRef(refObj.limitToLast(n), normPath); },
      async set(value) {
        if (mode !== 'energy' || normPath !== allowedEnergySet) {
          throw new Error(`NODE${s}_WRITE_SCOPE_VIOLATION: forbidden set(${normPath})`);
        }
        const r = await refObj.set(value);
        onAudit({ sid: s, op: 'set', path: normPath });
        return r;
      },
      async update() { throw new Error(`NODE${s}_WRITE_SCOPE_VIOLATION: update forbidden`); },
      async remove() { throw new Error(`NODE${s}_WRITE_SCOPE_VIOLATION: remove forbidden`); },
      push() { throw new Error(`NODE${s}_WRITE_SCOPE_VIOLATION: push forbidden`); },
      async transaction(updater, onComplete, applyLocally) {
        const isRoot = normPath === '';
        const isProc = energyProcessedRe.test(normPath);
        const isMonth = energyMonthlyRe.test(normPath);
        if (mode === 'fault' && !isRoot) {
          throw new Error(`NODE${s}_WRITE_SCOPE_VIOLATION: fault worker forbidden tx(${normPath})`);
        }
        if (mode === 'energy' && !isProc && !isMonth) {
          throw new Error(`NODE${s}_WRITE_SCOPE_VIOLATION: energy worker forbidden tx(${normPath})`);
        }
        let guardError = null;
        const result = await refObj.transaction(current => {
          try {
            const before = current == null ? current : structuredClone(current);
            const after = updater(current);
            if (after === undefined) return undefined;
            if (isRoot) {
              if (before === null && after === null) return null;
              assertRootDiffStrictlyForSid(s, before, after);
            } else if (isMonth && after !== null) {
              assertEnergyMonthlyDiffStrictlyForSid(s, before || {}, after);
            }
            return after;
          } catch (err) {
            guardError = err;
            return undefined;
          }
        }, onComplete, applyLocally);
        if (guardError) throw guardError;
        onAudit({ sid: s, op: 'transaction', path: normPath || '/', committed: Boolean(result?.committed) });
        return result;
      },
    };
  }

  return {
    ref(p = '') {
      const norm = String(p || '').replace(/^\/+|\/+$/g, '');
      return wrapRef(norm ? rawDb.ref(norm) : rawDb.ref(), norm);
    },
  };
}

function loadScopedEnergyWorker(guardedDb) {
  const file = require.resolve('../../../backend/energy-worker.js');
  const original = Module._load;
  delete require.cache[file];
  Module._load = function (request, parent, isMain) {
    if (request === './firebase-admin' && parent?.filename === file) return { db: guardedDb };
    return original.call(this, request, parent, isMain);
  };
  try {
    return require(file);
  } finally {
    Module._load = original;
  }
}

async function processNodeReceipt({ db, sid, row, nowMs, onAudit }) {
  const s = String(sid);
  const [stSnap, frSnap, cfgSnap, fnSnap] = await Promise.all([
    db.ref(`streetlight/${s}`).once('value'),
    db.ref('fault_report').once('value'),
    db.ref('system_config').once('value'),
    db.ref(`backend_state/fault/nodes/${s}`).once('value'),
  ]);
  const input = {
    streetlight: { [s]: stSnap.val() },
    fault_report: frSnap.val() || {},
    system_config: cfgSnap.val() || {},
    backend_state: { fault: { nodes: { [s]: fnSnap.val() } } },
  };
  assert.ok(input.streetlight[s], `Missing streetlight/${s}`);
  assert.ok(faultService.isHardwareTelemetryFresh(row, input.streetlight[s], nowMs), `Node ${s} receipt not fresh`);

  const faultDb = createScopedWorkerDb(db, s, { mode: 'fault', onAudit });
  const faultResult = await fault.createFaultWorker(faultDb, { clock: () => nowMs, debug: false })
    .processNode(s, input, nowMs);

  const rate = input.system_config?.energy_rate_per_kwh ?? 13.6;
  const energyDb = createScopedWorkerDb(db, s, { mode: 'energy', row, onAudit });
  const energyResult = await loadScopedEnergyWorker(energyDb)
    .processNode(s, rate, { nowMs, debug: false });

  return { sid: s, fault: faultResult, energy: energyResult };
}

async function checkOfflineForAuthorizedNodes({ db, sids, nowMs, onAudit }) {
  const results = [];
  const [frSnap, cfgSnap] = await Promise.all([
    db.ref('fault_report').once('value'),
    db.ref('system_config').once('value'),
  ]);
  const sharedFaultReport = frSnap.val() || {};
  const sharedConfig = cfgSnap.val() || {};

  for (const sid of sids) {
    const s = String(sid);
    const [stSnap, fnSnap] = await Promise.all([
      db.ref(`streetlight/${s}`).once('value'),
      db.ref(`backend_state/fault/nodes/${s}`).once('value'),
    ]);
    const input = {
      streetlight: { [s]: stSnap.val() },
      fault_report: sharedFaultReport,
      system_config: sharedConfig,
      backend_state: { fault: { nodes: { [s]: fnSnap.val() } } },
    };
    const faultDb = createScopedWorkerDb(db, s, { mode: 'fault', onAudit });
    const res = await fault.createFaultWorker(faultDb, { clock: () => nowMs, debug: false })
      .processNode(s, input, nowMs);
    results.push({ sid: s, ...res });
  }
  return results;
}

module.exports = {
  createScopedWorkerDb,
  processNodeReceipt,
  checkOfflineForAuthorizedNodes,
};
