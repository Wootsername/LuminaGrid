'use strict';

const Module = require('node:module');
const fault = require('../../../../backend/fault-worker.js');
const faults = require('../../../../backend/fault-service.js');
const energy = require('../../../../backend/energy-service.js');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { bounded } = require('../../phase58b/pilot-firebase.cjs');
const { assertRootDiffStrictlyForSid, stableJson, reconcileNodeUpdate } = require('../multi-node-write-guard.cjs');
const { integrity, READ_MS, WORKER_OP_MS } = require('./qualification-firebase.cjs');
const { SID } = require('./qualification-store.cjs');

const cursorPath = `backend_state/energy/${SID}`;
const faultPath = `backend_state/fault/nodes/${SID}`;
const round6 = n => Math.round(n * 1e6) / 1e6;

function equal(a, b, label) {
  if (stableJson(a) !== stableJson(b)) throw integrity(`${label} differs from the verified plan`);
}

function checkPair(row, pair) {
  if (pair.heartbeat !== row.timestamp || reconcileNodeUpdate(SID, row, pair.row, pair.heartbeat) !== 'confirmed') {
    throw integrity('SID 2 row and heartbeat do not match the receipt');
  }
}

function pendingFaults(records) {
  return Object.entries(records || {}).filter(([, fault]) => String(fault?.streetlight_id) === SID && fault.status === 'Pending')
    .map(([id, fault]) => ({ ...fault, fault_id: id }));
}

function faultPlan(input, row, now) {
  const node = input.streetlight[SID];
  const pending = pendingFaults(input.fault_report);
  const state = input.backend_state.fault.nodes[SID];
  const timeout = input.system_config?.heartbeat_timeout_minutes;
  const { hw, offline } = faults.planFaultActions({ node, reading: row, pending, heartbeatTimeoutMin: timeout, nowMs: now });
  const create = hw?.kind === 'ensure' && !pending.some(f => f.fault_type === hw.type) ? hw.type : null;
  const resolve = pending.filter(f => (faults.HARDWARE_FAULT_TYPES.includes(f.fault_type) &&
    (hw?.kind === 'resolve' || (hw?.kind === 'ensure' && f.fault_type !== hw.type))) ||
    (offline === 'resolve' && f.fault_type === faults.NODE_OFFLINE_TYPE)).map(f => f.fault_id).sort();
  const remaining = pending.filter(f => !resolve.includes(f.fault_id));
  if (create) remaining.push({ fault_type: create, status: 'Pending' });
  const desired = faults.computeDesiredStatus({ node, pending: remaining, heartbeatTimeoutMin: timeout, nowMs: now });
  const transition = !state || create || resolve.length || desired !== node.status;
  return { create, resolve, desired, eventKey: transition ? `${SID}|${(state?.sequence || 0) + 1}` : null };
}

async function faultInput(reader) {
  const [node, records, config, state] = await Promise.all([
    reader.read(`streetlight/${SID}`), reader.read('fault_report'), reader.read('system_config'), reader.read(faultPath),
  ]);
  if (!node || Number(node.streetlight_id) !== Number(SID)) throw integrity('Missing SID 2 registration');
  return { streetlight: { [SID]: node }, fault_report: records || {}, system_config: config || {},
    backend_state: { fault: { nodes: { [SID]: state } } } };
}

function verifyFaultSnapshot(input, event, plan, row) {
  const state = input.backend_state.fault.nodes[SID];
  if (input.streetlight[SID].status !== plan.desired || state?.phase !== 'applied') return null;
  if (!plan.eventKey) return { status: plan.desired, resolved: [], created: [], notifications: 0 };
  if (state.event_key !== plan.eventKey || event?.status !== 'applied' || event.sid !== SID || event.outcome === 'superseded') return null;
  equal([...(event.resolve_ids || [])].sort(), plan.resolve, 'Fault resolution scope');
  if (!plan.resolve.every(id => input.fault_report[id]?.status === 'Resolved')) return null;
  const created = (event.faults || []).map(f => f.fault_id);
  if (created.length !== Number(Boolean(plan.create))) return null;
  if (plan.create && !created.every(id => {
    const f = input.fault_report[id];
    return String(f?.streetlight_id) === SID && f.fault_type === plan.create && f.reading_id === row.reading_id && f.status === 'Pending';
  })) return null;
  return { status: plan.desired, resolved: plan.resolve, created, notifications: (event.notifications || []).length, eventKey: plan.eventKey };
}

async function verifyFault(reader, plan, row) {
  const [input, event] = await Promise.all([faultInput(reader), plan.eventKey && reader.read(`backend_state/fault/events/${plan.eventKey}`)]);
  const proof = verifyFaultSnapshot(input, event, plan, row);
  if (!proof) return null;
  const notices = await Promise.all((event?.notifications || []).map(n => reader.read(`notification/${n.notification_id}`)));
  if (!notices.every((n, i) => n && ['Read', 'Unread'].includes(n.status) &&
    stableJson({ ...n, status: 'Unread' }) === stableJson(event.notifications[i]))) return null;
  return proof;
}

function verifyFaultMutation(before, after, row, plan) {
  assertRootDiffStrictlyForSid(SID, before, after);
  if (row) {
    checkPair(row, { row: before.sensor_reading?.[SID]?.[row.reading_id], heartbeat: before.streetlight?.[SID]?.last_seen });
    const time = protocol.utc(row.timestamp);
    if (Object.entries(before.sensor_reading?.[SID] || {}).some(([id, item]) =>
      protocol.utc(item.timestamp) > time || (protocol.utc(item.timestamp) === time && id > row.reading_id))) {
      throw integrity('SID 2 receipt is no longer the latest reading');
    }
  }
  if (!plan?.eventKey) throw integrity('Unexpected fault transaction');
  const old = before.backend_state?.fault || {};
  const next = after.backend_state?.fault || {};
  const state = next.nodes?.[SID];
  const event = next.events?.[plan.eventKey];
  if (state?.event_key !== plan.eventKey || !event || event.sid !== SID || event.desired_status !== plan.desired) {
    throw integrity('Unexpected SID 2 fault event');
  }
  equal([...(event.resolve_ids || [])].sort(), plan.resolve, 'Planned fault resolutions');
  equal((event.faults || []).map(f => f.fault_type), plan.create ? [plan.create] : [], 'Planned fault creation');
  for (const key of new Set([...Object.keys(old.events || {}), ...Object.keys(next.events || {})])) {
    if (key !== plan.eventKey) equal(old.events?.[key], next.events?.[key], 'Earlier fault event');
  }
  const expected = structuredClone(before);
  expected.backend_state ??= {};
  expected.backend_state.fault ??= {};
  const journal = expected.backend_state.fault;
  journal.nodes ??= {};
  journal.events ??= {};
  journal.nodes[SID] = state;
  journal.events[plan.eventKey] = event;
  if (state.phase === 'pending' && event.status === 'pending' && !old.events?.[plan.eventKey]) {
    for (const created of event.faults || []) {
      if (created.fault_id !== fault.nextFaultIdLocked(expected) || String(created.streetlight_id) !== SID ||
          created.reading_id !== (plan.create === faults.NODE_OFFLINE_TYPE ? null : row?.reading_id) || created.status !== 'Pending') {
        throw integrity('Unexpected new SID 2 fault record');
      }
    }
    const notices = [];
    for (const created of event.faults || []) notices.push(...fault.buildNotificationPlanLocked(expected, {
      fault_id: created.fault_id, notification_type: 'Fault Alert',
      message: faults.faultAlertMessage(created, before.streetlight[SID]), sent_at: event.started_at,
    }));
    if (plan.resolve.length && plan.desired === 'Active') {
      const representative = plan.resolve.map(id => before.fault_report[id]).sort((a, b) =>
        String(b.detected_at).localeCompare(String(a.detected_at)) || a.fault_id.localeCompare(b.fault_id))[0];
      notices.push(...fault.buildNotificationPlanLocked(expected, {
        fault_id: representative.fault_id, notification_type: 'Resolution',
        message: faults.resolutionMessage(representative, before.streetlight[SID]), sent_at: event.started_at,
      }));
    }
    equal(event.notifications || [], notices, 'Notification fan-out');
  } else {
    const prior = old.events?.[plan.eventKey];
    if (state.phase !== 'applied' || prior?.status !== 'pending' || event.status !== 'applied' || event.outcome) {
      throw integrity('Unverified fault transition');
    }
    equal(event, { ...prior, status: 'applied', applied_at: event.applied_at }, 'Applied fault event');
    expected.streetlight[SID].status = plan.desired;
    for (const f of prior.faults || []) (expected.fault_report ??= {})[f.fault_id] = f;
    for (const id of plan.resolve) Object.assign(expected.fault_report[id], { status: 'Resolved', resolved_at: prior.started_at });
    for (const n of prior.notifications || []) (expected.notification ??= {})[n.notification_id] = n;
  }
  equal(after, expected, 'Fault write');
}

function loadEnergyWorker(db) {
  const file = require.resolve('../../../../backend/energy-worker.js');
  const load = Module._load;
  const cached = require.cache[file];
  delete require.cache[file];
  Module._load = function (name, parent, isMain) {
    if (name === './firebase-admin' && parent?.filename === file) return { db };
    return load.call(this, name, parent, isMain);
  };
  try { return require(file); }
  finally {
    Module._load = load;
    if (cached) require.cache[file] = cached;
    else delete require.cache[file];
  }
}

async function makeEnergyPlan(reader, row, now, rate) {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) throw integrity('Invalid energy tariff');
  const cursor = await reader.read(cursorPath);
  const { intervals, newState } = energy.planIntervals(cursor, [{ ...row, key: row.reading_id }], now);
  if (newState?.last_reading_id !== row.reading_id || newState.last_timestamp !== new Date(protocol.utc(row.timestamp)).toISOString()) {
    throw integrity('Energy cursor is ahead of or conflicts with the receipt');
  }
  const interval = intervals[0] ?? null;
  const key = interval && energy.intervalKey(SID, interval.prevTs, interval.curTs);
  const months = interval ? [...new Set(interval.segments.map(s => s.monthKey))] : [];
  const baseline = Object.fromEntries(await Promise.all(months.map(async month => [month, await reader.read(`energy_monthly/${month}`)])));
  return { cursor, newState, interval, key, baseline, rate };
}

function expectedMonth(before, plan, month, stamp) {
  const nodes = { ...before?.nodes };
  const today = { ...before?.today };
  let kwh = nodes[SID]?.total_kwh || 0;
  for (const segment of plan.interval.segments.filter(s => s.monthKey === month)) {
    kwh = round6(kwh + segment.kwh);
    today[segment.dayKey] = round6((Number(today[segment.dayKey]) || 0) + segment.kwh);
  }
  nodes[SID] = { streetlight_id: Number(SID), total_kwh: kwh, cost: round6(kwh * plan.rate), updated_at: stamp };
  const total = round6(Object.values(nodes).reduce((sum, node) => sum + (node.total_kwh || 0), 0));
  return { ...before, month, nodes, today, total_kwh: total, cost: round6(total * plan.rate), updated_at: stamp,
    _applied: { ...before?._applied, [plan.key]: true } };
}

function energyClaim(plan) {
  return { sid: SID, key: plan.key, prevTs: plan.interval.prevTs, curTs: plan.interval.curTs,
    kwh: plan.interval.kwh, segments: plan.interval.segments };
}

function claimPath(plan) { return `backend_state/energy/processed/${SID}/${plan.key}`; }

function verifyEnergyMutation(path, before, after, plan, nowIso) {
  if (plan.interval && path === claimPath(plan)) {
    const fields = energyClaim(plan);
    if (!before) equal(after, { ...fields, status: 'pending', started_at: nowIso }, 'Energy interval claim');
    else {
      equal(before, { ...fields, status: 'pending', started_at: before.started_at }, 'Pending energy interval');
      equal(after, { ...before, status: 'applied', applied_at: nowIso }, 'Energy interval finalization');
    }
    return;
  }
  const month = path.slice('energy_monthly/'.length);
  if (!Object.hasOwn(plan.baseline, month)) throw integrity('Unexpected energy month');
  equal(before, plan.baseline[month], 'Shared energy baseline');
  equal(after, expectedMonth(before, plan, month, nowIso), 'Shared energy update');
}

async function verifyEnergy(reader, plan) {
  const cursor = await reader.read(cursorPath);
  if (stableJson(cursor) !== stableJson(plan.newState)) return null;
  const months = {};
  if (plan.interval) {
    const claim = await reader.read(claimPath(plan));
    if (claim?.status !== 'applied' || !Number.isFinite(protocol.utc(claim.applied_at))) return null;
    equal(claim, { ...energyClaim(plan), status: 'applied', started_at: claim.started_at, applied_at: claim.applied_at }, 'Committed energy interval');
    for (const [key, baseline] of Object.entries(plan.baseline)) {
      const actual = await reader.read(`energy_monthly/${key}`);
      if (actual?._applied?.[plan.key] !== true || !Number.isFinite(protocol.utc(actual.updated_at))) return null;
      equal(actual, expectedMonth(baseline, plan, key, actual.updated_at), 'Committed shared energy month');
      months[key] = { sid2Kwh: actual.nodes[SID].total_kwh, totalKwh: actual.total_kwh };
    }
  }
  return { readingId: cursor.last_reading_id, timestamp: cursor.last_timestamp, intervalKey: plan.key,
    intervalKwh: plan.interval?.kwh ?? 0, months };
}

function guardedDb(db, { row, faultPlan: fp, energyPlan: ep, now, gate, checkpoint }) {
  function wrap(ref, path) {
    return {
      key: ref.key,
      once(event) { return bounded(() => ref.once(event), READ_MS); },
      orderByChild(field) { return wrap(ref.orderByChild(field), path); },
      startAt(value) { return wrap(ref.startAt(value), path); },
      endAt(value) { return wrap(ref.endAt(value), path); },
      limitToLast(count) { return wrap(ref.limitToLast(count), path); },
      async set(value) {
        if (!ep || path !== cursorPath) throw integrity('Forbidden worker set');
        equal(value, ep.newState, 'Energy cursor');
        equal((await bounded(() => ref.once('value'), READ_MS)).val(), ep.cursor, 'Energy cursor baseline');
        gate.reserve(path);
        await bounded(() => ref.set(value), WORKER_OP_MS, gate.disconnect);
        await checkpoint('worker-after-set', path);
      },
      async transaction(updater, completion, applyLocally) {
        if (ep ? !(path === claimPath(ep) || path.startsWith('energy_monthly/') && Object.hasOwn(ep.baseline, path.slice(15))) : path !== '') {
          throw integrity('Forbidden worker transaction');
        }
        let observer;
        let denied;
        let attempts = 0;
        try {
          if (ref.on) await bounded(() => new Promise((resolve, reject) => {
            observer = () => resolve();
            ref.on('value', observer, reject);
          }), READ_MS);
          gate.reserve(path || '/');
          const result = await bounded(() => ref.transaction(current => {
            try {
              gate.check();
              if (++attempts > 3) throw integrity('Worker transaction contention limit');
              const before = structuredClone(current);
              const next = updater(current);
              if (next === undefined) return undefined;
              if (ep) verifyEnergyMutation(path, before, next, ep, new Date(now).toISOString());
              else verifyFaultMutation(before, next, row, fp);
              return next;
            } catch (error) {
              denied = error;
              return undefined;
            }
          }, completion, applyLocally), WORKER_OP_MS, gate.disconnect);
          if (denied) throw denied;
          if (result.committed) await checkpoint('worker-after-transaction', path || '/');
          return result;
        } finally { if (observer) ref.off('value', observer); }
      },
    };
  }
  return { ref(path = '') {
    if (ep && path === `sensor_reading/${SID}`) return { once: async () => ({ val: () => ({ [row.reading_id]: row }) }) };
    return wrap(path ? db.ref(path) : db.ref(), path);
  } };
}

async function recoverWorkerProof({ store, reader, entry }) {
  store.markStarted(entry.seq);
  checkPair(entry.row, await reader.pair(SID, entry.row.reading_id));
  for (const [kind, verify] of [['fault', verifyFault], ['energy', verifyEnergy]]) {
    const plan = store.step(entry.seq, kind, 'plan');
    if (!plan || store.step(entry.seq, kind, 'proof')) continue;
    const proof = await verify(reader, plan, entry.row);
    if (proof) store.step(entry.seq, kind, 'proof', proof);
  }
}

async function processReceipt({ db, reader, store, entry, clock, gate, checkpoint }) {
  const { row, seq } = entry;
  await recoverWorkerProof({ store, reader, entry });
  if (store.step(seq, 'fault', 'proof') && store.step(seq, 'energy', 'proof')) return;
  const now = clock();
  const input = await faultInput(reader);
  if (!faults.isHardwareTelemetryFresh(row, input.streetlight[SID], now)) throw integrity('SID 2 receipt is stale');
  if (!store.step(seq, 'fault', 'proof')) {
    let plan = store.step(seq, 'fault', 'plan');
    if (!plan) {
      if (input.backend_state.fault.nodes[SID]?.phase === 'pending') throw integrity('Pre-existing SID 2 fault work');
      plan = faultPlan(input, row, now);
      store.step(seq, 'fault', 'plan', plan);
    }
    const scoped = guardedDb(db, { row, faultPlan: plan, now, gate, checkpoint });
    await fault.createFaultWorker(scoped, { clock, debug: false }).processNode(SID, input, now);
    const proof = await verifyFault(reader, plan, row);
    if (!proof) throw integrity('Fault worker completion is unverified');
    store.step(seq, 'fault', 'proof', proof);
    await checkpoint('fault-proof', SID);
  }
  if (!store.step(seq, 'energy', 'proof')) {
    let plan = store.step(seq, 'energy', 'plan');
    if (!plan) {
      plan = await makeEnergyPlan(reader, row, now, input.system_config.energy_rate_per_kwh ?? 13.6);
      store.step(seq, 'energy', 'plan', plan);
    }
    const scoped = guardedDb(db, { row, energyPlan: plan, now, gate, checkpoint });
    await loadEnergyWorker(scoped).processNode(SID, plan.rate, { nowMs: now, debug: false });
    const proof = await verifyEnergy(reader, plan);
    if (!proof) throw integrity('Energy worker completion is unverified');
    store.step(seq, 'energy', 'proof', proof);
  }
}

module.exports = { processReceipt, recoverWorkerProof };
