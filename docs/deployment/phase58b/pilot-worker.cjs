'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
const protocol = require('../../../backend/ingestion-phase7/src/protocol.cjs');
const fault = require('../../../backend/fault-worker.js');
const faultService = require('../../../backend/fault-service.js');
const energy = require('../../../backend/energy-service.js');
const { assertRootDiffStrictlyNode1Only } = require('../phase56/node1-write-guard.cjs');
const { bounded } = require('./pilot-firebase.cjs');
const { binding } = require('./pilot-store.cjs');

const cursorPath = 'backend_state/energy/1';
const round6 = n => Math.round(n * 1e6) / 1e6;

function compact(value) {
  if (value == null) return null;
  if (typeof value !== 'object') return value;
  const entries = Object.entries(value).map(([k, v]) => [k, compact(v)]).filter(([,v]) => v !== null);
  return entries.length ? Object.fromEntries(entries) : null;
}

function equal(actual, expected, label) {
  if (!require('node:util').isDeepStrictEqual(compact(actual), compact(expected))) {
    throw new Error('Worker scope mismatch: ' + label);
  }
}

function assertFresh(before, row, now) {
  const readings = before.sensor_reading?.[1];
  const node = before.streetlight?.[1];
  equal(readings?.[row.reading_id], row, 'reading');
  assert.equal(node?.last_seen, row.timestamp, 'Heartbeat differs from receipt');
  assert.ok(faultService.isHardwareTelemetryFresh(row, node, now), 'Receipt aged out');
  const sampleTime = protocol.utc(row.timestamp);
  for (const [id, item] of Object.entries(readings || {})) {
    if (id === row.reading_id) continue;
    const t = protocol.utc(item?.timestamp);
    if (t > sampleTime || (t === sampleTime && id > row.reading_id)) throw new Error('Receipt is no longer latest');
  }
}

function assertFaultUpdate(before, after, row, now) {
  assertRootDiffStrictlyNode1Only(before, after);
  assertFresh(before, row, now);
  const old = before.backend_state?.fault || {};
  const next = after.backend_state?.fault || {};
  const journal = next.nodes?.[1];
  const key = journal?.event_key;
  const event = next.events?.[key];
  assert.ok(event && event.sid === '1' && key === '1|' + journal.sequence);
  const expected = structuredClone(before);
  expected.backend_state ??= {};
  expected.backend_state.fault ??= {};
  expected.backend_state.fault.nodes ??= {};
  expected.backend_state.fault.events ??= {};
  const target = expected.backend_state.fault;
  if (journal.phase === 'pending') {
    assert.notEqual(old.nodes?.[1]?.phase, 'pending');
    assert.equal(journal.sequence, (old.nodes?.[1]?.sequence || 0) + 1);
    assert.equal(event.status, 'pending');
    assert.equal(event.sequence, journal.sequence);
    assert.ok(!old.events?.[key]);
    const pending = Object.entries(before.fault_report || {}).filter(([, item]) =>
      String(item?.streetlight_id) === '1' && item.status === 'Pending').map(([id,item]) => ({ ...item, fault_id: id }));
    const { hw, offline } = faultService.planFaultActions({
      node: before.streetlight[1], reading: row, pending,
      heartbeatTimeoutMin: before.system_config?.heartbeat_timeout_minutes, nowMs: now,
    });
    const hardware = item => faultService.HARDWARE_FAULT_TYPES.includes(item.fault_type);
    const createdType = hw?.kind === 'ensure' && !pending.some(x => x.fault_type === hw.type) ? hw.type : null;
    const resolution = pending.filter(item =>
      (hardware(item) && (hw?.kind === 'resolve' || (hw?.kind === 'ensure' && item.fault_type !== hw.type))) ||
      (offline === 'resolve' && item.fault_type === faultService.NODE_OFFLINE_TYPE));
    equal([...(event.resolve_ids || [])].sort(), resolution.map(item => item.fault_id).sort(), 'resolved fault identifiers');
    const expectedFaults = createdType ? [{
      fault_id: fault.nextFaultIdLocked(expected), streetlight_id: before.streetlight[1].streetlight_id ?? '1',
      reading_id: row.reading_id, fault_type: createdType, severity: faultService.FAULT_SEVERITY[createdType],
      description: faultService.FAULT_DESCRIPTION[createdType], status: 'Pending', detected_at: event.started_at,
    }] : [];
    equal(event.faults || [], expectedFaults, 'new faults');
    const remaining = pending.filter(x => !resolution.some(item => item.fault_id === x.fault_id)).concat(expectedFaults);
    const desired = faultService.computeDesiredStatus({
      node: before.streetlight[1], pending: remaining,
      heartbeatTimeoutMin: before.system_config?.heartbeat_timeout_minutes, nowMs: now,
    });
    assert.equal(event.desired_status, desired);
    const notices = [];
    for (const item of expectedFaults) notices.push(...fault.buildNotificationPlanLocked(expected, {
      fault_id: item.fault_id, notification_type: 'Fault Alert',
      message: faultService.faultAlertMessage(item, before.streetlight[1]), sent_at: event.started_at,
    }));
    if (resolution.length && desired === 'Active') {
      const item = [...resolution].sort((a,b) =>
        String(b.detected_at).localeCompare(String(a.detected_at)) || a.fault_id.localeCompare(b.fault_id))[0];
      notices.push(...fault.buildNotificationPlanLocked(expected, {
        fault_id: item.fault_id, notification_type: 'Resolution',
        message: faultService.resolutionMessage(item, before.streetlight[1]), sent_at: event.started_at,
      }));
    }
    equal(event.notifications || [], notices, 'notification fan-out');
    assert.ok(Math.abs(now - protocol.utc(event.started_at)) <= 15_000);
  } else {
    const prior = old.events?.[key];
    assert.ok(prior?.status === 'pending' && old.nodes?.[1]?.event_key === key);
    assert.equal(journal.phase, 'applied');
    assert.equal(event.status, 'applied');
    assert.ok(Math.abs(now - protocol.utc(event.applied_at)) <= 15_000);
    equal(event, { ...prior, status: 'applied', applied_at: event.applied_at,
      ...(event.outcome === 'superseded' ? { outcome: 'superseded' } : {}) }, 'applied event');
    if (event.outcome !== 'superseded') {
      expected.fault_report ??= {};
      for (const item of prior.faults || []) expected.fault_report[item.fault_id] = item;
      for (const id of prior.resolve_ids || []) {
        const item = expected.fault_report[id];
        if (item?.status === 'Pending') Object.assign(item, { status: 'Resolved', resolved_at: prior.started_at });
      }
      assert.equal(after.streetlight[1].status, prior.desired_status);
      expected.streetlight[1].status = prior.desired_status;
      expected.notification ??= {};
      for (const item of prior.notifications || []) expected.notification[item.notification_id] = item;
    }
  }
  target.nodes[1] = journal;
  target.events[key] = event;
  equal(after, expected, 'entire fault transaction');
}

function energyPolicy(cursor, row, now, rate) {
  const plan = energy.planIntervals(cursor, [{ ...row, key: row.reading_id }], now);
  const interval = plan.intervals[0];
  const key = interval && energy.intervalKey('1', interval.prevTs, interval.curTs);
  const processed = 'backend_state/energy/processed/1/' + key;
  const nowIso = new Date(now).toISOString();
  function verify(path, before, after) {
    if (after === undefined) return;
    if (path === processed && interval) {
      const payload = { sid: '1', key, status: 'pending', prevTs: interval.prevTs, curTs: interval.curTs,
        kwh: interval.kwh, segments: interval.segments };
      if (!before) equal(after, { ...payload, started_at: nowIso }, 'energy claim');
      else {
        assert.ok(Number.isFinite(protocol.utc(before.started_at)));
        equal(before, { ...payload, started_at: before.started_at }, 'pending energy claim');
        equal(after, { ...before, status: 'applied', applied_at: nowIso }, 'energy finalization');
      }
      return;
    }
    const month = path.startsWith('energy_monthly/') ? path.slice(15) : '';
    const segments = interval?.segments.filter(segment => segment.monthKey === month);
    if (!segments?.length || before?._applied?.[key]) throw new Error('Unexpected energy month dispatch');
    const nodes = { ...before?.nodes };
    const today = { ...before?.today };
    let kwh = nodes[1]?.total_kwh || 0;
    for (const segment of segments) {
      kwh = round6(kwh + segment.kwh);
      today[segment.dayKey] = round6((Number(today[segment.dayKey]) || 0) + segment.kwh);
    }
    nodes[1] = { streetlight_id: 1, total_kwh: kwh, cost: round6(kwh * rate), updated_at: nowIso };
    const total = round6(Object.values(nodes).reduce((sum, node) => sum + (node?.total_kwh || 0), 0));
    equal(after, { ...before, month, nodes, today, total_kwh: total, cost: round6(total * rate),
      updated_at: nowIso, _applied: { ...before?._applied, [key]: true } }, 'energy month');
  }
  return { cursor: plan.newState, processed, verify };
}

function workerDb(db, row, grant, checkpoint, policy) {
  return {
    ref(path = '') {
      const raw = path ? db.ref(path) : db.ref();
      if (policy && path === 'sensor_reading/1') {
        return { once: async () => ({ val: () => ({ [row.reading_id]: row }) }) };
      }
      return {
        key: raw.key,
        once: event => raw.once(event),
        orderByChild(field) {
          assert.ok(!policy && path === 'sensor_reading/1' && field === 'timestamp');
          return {
            startAt: first => ({
              endAt: last => ({
                limitToLast: count => ({
                  once: event => raw.orderByChild(field).startAt(first).endAt(last).limitToLast(count).once(event),
                }),
              }),
            }),
          };
        },
        async set(value) {
          assert.ok(policy && path === cursorPath);
          equal(value, policy.cursor, 'cursor');
          await bounded(() => {
            grant.startOperation();
            return raw.set(value);
          }, 8_000, () => db.goOffline());
          await checkpoint('after-energy-cursor');
        },
        async transaction(updater, completion, applyLocally) {
          assert.ok(policy ? path === policy.processed || /^energy_monthly\/20\d\d-\d\d$/.test(path) : path === '');
          // Keep a live server snapshot through retries so the first callback
          // does not validate a null cache as an authoritative empty journal.
          let observe;
          try {
            await bounded(() => new Promise((resolve, reject) => {
              observe = () => resolve();
              raw.on('value', observe, reject);
            }), 4_000);
            let denied;
            const result = await bounded(() => {
              grant.startOperation();
              return raw.transaction(current => {
                try {
                  if (!grant.isOpen()) throw new Error('Worker cutoff closed during retry');
                  const before = structuredClone(current);
                  if (!policy && !before) throw new Error('Missing fault data');
                  const after = updater(current);
                  if (after === undefined) return after;
                  if (policy) policy.verify(path, before, after);
                  else assertFaultUpdate(before, after, row, checkpoint.now());
                  return after;
                } catch (error) {
                  denied = error;
                  return undefined;
                }
              }, completion, applyLocally);
            }, 8_000, () => db.goOffline());
            if (denied) throw denied;
            if (result.committed) await checkpoint(policy ? 'after-energy-transaction' : 'after-fault-transaction', path);
            return result;
          } finally {
            if (observe) raw.off('value', observe);
          }
        },
      };
    },
  };
}

function loadEnergyWorker(guardedDb) {
  const file = require.resolve('../../../backend/energy-worker.js');
  const original = Module._load;
  delete require.cache[file];
  Module._load = function (request, parent, isMain) {
    if (request === './firebase-admin' && parent?.filename === file) return { db: guardedDb };
    return original.call(this, request, parent, isMain);
  };
  try { return require(file); } finally { Module._load = original; }
}

async function processReceipt({ db, reader, entry, clock, checkpoint }) {
  const { row, grant } = entry;
  const [input, cursor] = await Promise.all([reader.faultInputs(), reader.read(cursorPath)]);
  const confirmed = await reader.pair(row.reading_id);
  equal(confirmed.row, row, 'independent receipt readback');
  assert.equal(confirmed.heartbeat, row.timestamp);
  const now = clock();
  assert.ok(faultService.isHardwareTelemetryFresh(row, input.streetlight?.[1], now));
  const faultResult = await fault.createFaultWorker(workerDb(db, row, grant, checkpoint), {
    clock, debug: false,
  }).processNode('1', input, now);
  const rate = input.system_config?.energy_rate_per_kwh ?? 13.6;
  assert.ok(typeof rate === 'number' && Number.isFinite(rate) && rate > 0);
  const energyResult = await loadEnergyWorker(workerDb(db, row, grant, checkpoint,
    energyPolicy(cursor, row, now, rate))).processNode('1', rate, { nowMs: now, debug: false });
  return { fault: faultResult.action, energy: energyResult.intervals };
}

async function runWorker({ store, runId, cutoff, db, reader, clock, checkpoint, onFailure, log, pollMs = 200 }) {
  while (!cutoff.state().closedReason) {
    let entry;
    try {
      entry = store.workerClaim(runId, () => cutoff.reserve(binding));
      if (!entry) { await delay(pollMs); continue; }
      const result = await bounded(() => processReceipt({ db, reader, entry, clock, checkpoint }),
        30_000, () => db.goOffline());
      store.workerDone(entry.seq);
      entry.grant.finish('confirmed');
      log({ event: 'worker_applied', requestId: entry.request_id, readingId: entry.row.reading_id, ...result });
    } catch (error) {
      if (entry && cutoff.state().inFlight) entry.grant.finish('unknown');
      log({ event: 'worker_failure', code: error.code || error.name,
        ...(checkpoint.emulator ? { boundary: error.stack } : {}) });
      onFailure('worker_pass_unconfirmed');
      break;
    }
  }
}

module.exports = { runWorker, processReceipt };
