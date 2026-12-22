'use strict';

const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const faults = require('../../../../backend/fault-service.js');
const { faultNotificationRecipientIds } = require('../../../../backend/fault-worker.js');
const energy = require('../../../../backend/energy-service.js');
const { processNodeReceipt } = require('../multi-node-worker.cjs');
const { stableJson, reconcileNodeUpdate } = require('../multi-node-write-guard.cjs');
const { integrity } = require('./stage10-store.cjs');

const round6 = n => Math.round(n * 1e6) / 1e6;
const same = (a, b) => stableJson(a) === stableJson(b);
const need = (value, message) => { if (!value) throw integrity(message); };

function assertPair(sid, row, pair) {
  need(pair.heartbeat === row.timestamp && reconcileNodeUpdate(sid, row, pair.row, pair.heartbeat) === 'confirmed',
    'Receipt does not match authoritative reading and heartbeat');
}

function makePlan(root, sid, row, nowMs) {
  const node = root.streetlight?.[sid];
  const state = root.backend_state?.fault?.nodes?.[sid];
  const pending = Object.entries(root.fault_report || {}).filter(([, item]) => String(item.streetlight_id) === sid && item.status === 'Pending')
    .map(([id, item]) => ({ ...item, fault_id: id }));
  const heartbeatTimeoutMin = root.system_config?.heartbeat_timeout_minutes;
  const rate = root.system_config?.energy_rate_per_kwh ?? 13.6;
  need(node && state?.phase !== 'pending' && Number.isFinite(rate) && rate > 0, 'Unsettled worker baseline');
  const decision = faults.planFaultActions({ node, reading: row, pending, heartbeatTimeoutMin, nowMs });
  const type = decision.hw?.kind === 'ensure' ? decision.hw.type : null;
  const create = type && !pending.some(item => item.fault_type === type) ? type : null;
  const resolved = pending.filter(item => (faults.HARDWARE_FAULT_TYPES.includes(item.fault_type) &&
    (decision.hw?.kind === 'resolve' || (type && type !== item.fault_type))) ||
    (decision.offline === 'resolve' && item.fault_type === faults.NODE_OFFLINE_TYPE)).map(item => item.fault_id).sort();
  const remaining = pending.filter(item => !resolved.includes(item.fault_id));
  if (create) remaining.push({ fault_type: create, status: 'Pending' });
  const desired = faults.computeDesiredStatus({ node, pending: remaining, heartbeatTimeoutMin, nowMs });
  const event = !state || create || resolved.length || desired !== node.status ? `${sid}|${(state?.sequence || 0) + 1}` : null;
  const noticeType = create ? 'Fault Alert' : resolved.length && desired === 'Active' ? 'Resolution' : null;
  const recipients = noticeType ? faultNotificationRecipientIds(root.user).sort() : [];
  const computed = energy.planIntervals(root.backend_state?.energy?.[sid], [{ key: row.reading_id, ...row }], nowMs);
  const interval = computed.intervals[0] || null;
  need(computed.newState?.last_reading_id === row.reading_id && computed.newState.last_timestamp === new Date(protocol.utc(row.timestamp)).toISOString(),
    'Current energy cursor is newer than the receipt or invalid');
  const days = {};
  for (const segment of interval?.segments || []) {
    const totals = days[segment.monthKey] ??= {};
    const day = segment.dayKey;
    const baseline = root.energy_monthly?.[segment.monthKey]?.today?.[day] ?? 0;
    totals[day] = round6((totals[day] ?? baseline) + segment.kwh);
  }
  return { desired, event, resolved, create, recipients, noticeType, interval, rate, days,
    intervalKey: interval && energy.intervalKey(sid, interval.prevTs, interval.curTs), cursor: computed.newState,
    monthBase: Object.fromEntries([...new Set(interval?.segments.map(s => s.monthKey) || [])]
      .map(key => [key, root.energy_monthly?.[key]?.nodes?.[sid]?.total_kwh ?? 0])) };
}

function expectedMonth(current, sid, month, plan, stamp) {
  const nodes = { ...current?.nodes };
  const today = { ...current?.today };
  let total = nodes[sid]?.total_kwh || 0;
  for (const seg of plan.interval.segments.filter(s => s.monthKey === month)) {
    total = round6(total + seg.kwh);
    today[seg.dayKey] = round6((Number(today[seg.dayKey]) || 0) + seg.kwh);
  }
  nodes[sid] = { streetlight_id: Number(sid), total_kwh: total, cost: round6(total * plan.rate), updated_at: stamp };
  const totalKwh = round6(Object.values(nodes).reduce((sum, n) => sum + (n?.total_kwh || 0), 0));
  return { ...current, month, nodes, today, updated_at: stamp, total_kwh: totalKwh, cost: round6(totalKwh * plan.rate),
    _applied: { ...current?._applied, [plan.intervalKey]: true } };
}

function verifyRootTouch(before, after, sid, row, plan) {
  assertPair(sid, row, { row: before.sensor_reading?.[sid]?.[row.reading_id], heartbeat: before.streetlight?.[sid]?.last_seen });
  const event = after.backend_state?.fault?.events?.[plan.event];
  need(plan.event && event?.sid === sid && event.desired_status === plan.desired && !event.outcome &&
    same([...(event.resolve_ids || [])].sort(), plan.resolved) &&
    same((event.faults || []).map(f => f.fault_type), plan.create ? [plan.create] : []), 'Unexpected fault journal transaction');
  need(same((event.notifications || []).map(n => n.user_id).sort(), plan.recipients) &&
    (event.notifications || []).every(n => n.notification_type === plan.noticeType), 'Unexpected notification fan-out');
  const oldEvents = before.backend_state?.fault?.events || {};
  const newEvents = after.backend_state?.fault?.events || {};
  for (const key of new Set([...Object.keys(oldEvents), ...Object.keys(newEvents)])) {
    if (key !== plan.event) need(same(oldEvents[key], newEvents[key]), 'Historical fault event changed');
  }
  const beforeCounter = before.counter || {};
  const afterCounter = after.counter || {};
  if (event.status === 'pending') {
    need(!oldEvents[plan.event] && same(before.fault_report, after.fault_report) && same(before.notification, after.notification) &&
      before.streetlight[sid].status === after.streetlight[sid].status, 'Fault claim applied side effects prematurely');
    for (const [branch, prefix, records] of [['fault', 'f', event.faults || []], ['notification', 'n', event.notifications || []]]) {
      const start = Math.max(Number(beforeCounter[branch]) || 0, branch === 'fault' ? 500 : 0,
        ...Object.keys(before[branch === 'fault' ? 'fault_report' : 'notification'] || {}).filter(id => new RegExp(`^${prefix}[0-9]+$`).test(id)).map(id => Number(id.slice(1))));
      const idField = branch === 'fault' ? 'fault_id' : 'notification_id';
      need(records.every((r, i) => Number(r[idField]?.slice(1)) === start + i + 1) &&
        (records.length ? afterCounter[branch] === start + records.length : same(beforeCounter[branch], afterCounter[branch])), 'Invalid counter reservation');
    }
  } else {
    need(event.status === 'applied' && oldEvents[plan.event]?.status === 'pending' && same(beforeCounter, afterCounter), 'Invalid fault application');
    const expectedFaults = structuredClone(before.fault_report || {});
    for (const fault of event.faults || []) expectedFaults[fault.fault_id] = fault;
    for (const id of plan.resolved) Object.assign(expectedFaults[id], { status: 'Resolved', resolved_at: event.started_at });
    const expectedNotices = { ...before.notification };
    for (const n of event.notifications || []) expectedNotices[n.notification_id] = n;
    need(same(after.fault_report || {}, expectedFaults) && same(after.notification || {}, expectedNotices) &&
      after.streetlight[sid].status === plan.desired, 'Unexpected fault effects');
  }
}

async function bounded(action, signal, disconnect) {
  const operationSignal = AbortSignal.any([signal, AbortSignal.timeout(7_000)]);
  operationSignal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => { disconnect?.(); reject(operationSignal.reason); };
    operationSignal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([cancelled, Promise.resolve().then(action)]); }
  finally { operationSignal.removeEventListener('abort', abort); }
}

function qualifyDb(raw, entry, plan, gate, signal, checkpoint) {
  const { sid, row } = entry;
  const cursor = `backend_state/energy/${sid}`;
  const claim = `backend_state/energy/processed/${sid}/${plan.intervalKey}`;
  const stamp = new Date(gate.now()).toISOString();
  const disconnect = () => raw.goOffline();

  function wrap(ref, name) {
    return {
      key: ref.key,
      once: event => bounded(() => ref.once(event), signal),
      orderByChild: key => wrap(ref.orderByChild(key), name),
      startAt: value => wrap(ref.startAt(value), name),
      endAt: value => wrap(ref.endAt(value), name),
      limitToLast: value => wrap(ref.limitToLast(value), name),
      async set(value) {
        need(name === cursor && same(value, plan.cursor), 'Unexpected cursor update');
        gate.check();
        await bounded(() => { gate.check(); return ref.set(value); }, signal, disconnect);
        await checkpoint('worker-after-write', { sid, path: name });
      },
      async transaction(updater, complete, applyLocally) {
        const shared = name === '' || name.startsWith('energy_monthly/');
        const month = name.slice('energy_monthly/'.length);
        need(name === '' || (plan.intervalKey && (name === claim || Object.hasOwn(plan.monthBase, month))), 'Unexpected worker transaction');
        let listener;
        try {
          await bounded(() => new Promise((resolve, reject) => {
            listener = () => resolve();
            ref.on('value', listener, reject);
          }), signal);
          let guardError;
          let attempts = 0;
          const result = await bounded(() => {
            gate.check();
            if (shared) gate.touchShared();
            return ref.transaction(current => {
              try {
                gate.check();
                need(++attempts <= 4, 'Worker transaction retry bound exceeded');
                const before = structuredClone(current);
                const after = updater(current);
                if (after === undefined) return undefined;
                if (name === '') verifyRootTouch(before, after, sid, row, plan);
                else if (name === claim) {
                  const { prevTs, curTs, kwh, segments } = plan.interval;
                  const payload = { sid, key: plan.intervalKey, prevTs, curTs, kwh, segments };
                  if (before) {
                    need(same(before, { ...payload, status: 'pending', started_at: before.started_at }) &&
                      same(after, { ...before, status: 'applied', applied_at: stamp }), 'Unexpected energy finalization');
                  } else need(same(after, { ...payload, status: 'pending', started_at: stamp }), 'Unexpected energy claim');
                } else need(same(after, expectedMonth(before, sid, month, plan, stamp)), 'Unexpected shared energy update');
                return after;
              } catch (error) { guardError = error; return undefined; }
            }, complete, applyLocally);
          }, signal, disconnect);
          if (guardError) throw guardError;
          if (result.committed) await checkpoint('worker-after-write', { sid, path: name || '/' });
          return result;
        } finally { if (listener) ref.off('value', listener); }
      },
    };
  }
  return {
    ref(name = '') {
      const normalized = String(name || '').replace(/^\/+|\/+$/g, '');
      return wrap(normalized ? raw.ref(normalized) : raw.ref(), normalized);
    },
  };
}

function readProof(root, { sid, row }, plan) {
  assertPair(sid, row, { row: root.sensor_reading?.[sid]?.[row.reading_id], heartbeat: root.streetlight?.[sid]?.last_seen });
  if (root.streetlight[sid].status !== plan.desired || !same(root.backend_state?.energy?.[sid], plan.cursor)) return null;
  const state = root.backend_state?.fault?.nodes?.[sid];
  if (state?.phase !== 'applied') return null;
  let notifications = [];
  if (plan.event) {
    const event = root.backend_state.fault.events?.[plan.event];
    if (state.event_key !== plan.event || event?.status !== 'applied' || event.outcome || event.sid !== sid) return null;
    need(same([...(event.resolve_ids || [])].sort(), plan.resolved) &&
      same((event.faults || []).map(f => f.fault_type), plan.create ? [plan.create] : []), 'Unexpected reconciled fault event');
    if (!plan.resolved.every(id => root.fault_report?.[id]?.status === 'Resolved') ||
        !(event.faults || []).every(f => same(root.fault_report?.[f.fault_id], f))) return null;
    notifications = event.notifications || [];
    need(same(notifications.map(n => n.user_id).sort(), plan.recipients) && notifications.every(n => {
      const actual = root.notification?.[n.notification_id];
      return actual && ['Read', 'Unread'].includes(actual.status) && same({ ...actual, status: 'Unread' }, n);
    }), 'Unexpected reconciled notification state');
  }
  const months = {};
  if (plan.interval) {
    const claim = root.backend_state.energy.processed?.[sid]?.[plan.intervalKey];
    if (claim?.status !== 'applied') return null;
    const { prevTs, curTs, kwh, segments } = plan.interval;
    need(claim.sid === sid && claim.key === plan.intervalKey && claim.prevTs === prevTs && claim.curTs === curTs &&
      claim.kwh === kwh && same(claim.segments, segments), 'Unexpected reconciled energy claim');
    for (const [key, baseline] of Object.entries(plan.monthBase)) {
      const month = root.energy_monthly?.[key];
      const expected = segments.filter(s => s.monthKey === key).reduce((sum, seg) => round6(sum + seg.kwh), baseline);
      need(month?._applied?.[plan.intervalKey] === true && month.nodes?.[sid]?.total_kwh === expected &&
        Object.entries(plan.days[key]).every(([day, kwh]) => month.today?.[day] === kwh) &&
        month.total_kwh === round6(Object.values(month.nodes).reduce((sum, n) => sum + (n?.total_kwh || 0), 0)), 'Unexpected reconciled monthly aggregate');
      months[key] = { sidKwh: expected, totalKwh: month.total_kwh };
    }
  }
  return { status: plan.desired, faultEvent: plan.event, resolved: plan.resolved,
    notices: notifications.map(n => n.notification_id), intervalKey: plan.intervalKey, months };
}

async function qualifyReceipt({ entry, store, firebase, gate, signal, checkpoint }) {
  if (gate.readOnly && !entry.plan) return null;
  const root = await firebase.read('');
  assertPair(entry.sid, entry.row, { row: root.sensor_reading?.[entry.sid]?.[entry.row.reading_id],
    heartbeat: root.streetlight?.[entry.sid]?.last_seen });
  const now = gate.now();
  const plan = entry.plan || makePlan(root, entry.sid, entry.row, now);
  if (!entry.plan) store.savePlan(entry.seq, plan);
  let proof = readProof(root, entry, plan);
  if (!proof && !gate.readOnly) {
    gate.check();
    await processNodeReceipt({ db: qualifyDb(firebase.db, entry, plan, { ...gate, now: () => now }, signal, checkpoint),
      sid: entry.sid, row: entry.row, nowMs: now });
    proof = readProof(await firebase.read(''), entry, plan);
  }
  if (proof) store.verifyWorker(entry.seq, proof);
  else if (!gate.readOnly) throw integrity('Worker completion is unverified');
  return proof;
}

module.exports = { qualifyReceipt, readProof };
