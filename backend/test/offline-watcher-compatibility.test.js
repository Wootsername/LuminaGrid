'use strict';

// ============================================================
// LuminaGrid — Phase 2D Offline Watcher Compatibility &
// Shared-Worker Integrity Test Suite (31 Isolated Scenarios)
// ------------------------------------------------------------
// Uses strictly in-memory RTDB mocks and disposable SQLite/temp
// fixtures. Zero network calls, zero production Firebase access,
// zero production SQLite access.
// ============================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sweepOfflineNodes, DEFAULT_ALLOWLIST } = require('../offline-watcher');
const faultSvc = require('../fault-service');
const { qualifyReceipt } = require('../../docs/deployment/phase60/stage10-runtime/stage10-workers.cjs');
const { createApiServer } = require('../api-server');

const NOW = Date.parse('2026-12-16T08:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));

function makeReading(sid, tsMs, overrides = {}) {
  const readingId = overrides.reading_id || `r_${Math.floor(tsMs / 1000)}_a1b2c3d4`;
  const voltage = overrides.voltage ?? 12.1;
  const current = overrides.current ?? 1.25;
  const ambient = overrides.ambient_light ?? 1;
  const power = overrides.power_consumption ?? Math.round(voltage * current * 100) / 100;
  const lightStatus = overrides.light_status ?? (ambient === 1 && voltage >= 3 && current >= 0.5 ? 'ON' : 'OFF');
  return {
    reading_id: readingId,
    streetlight_id: Number(sid),
    voltage,
    current,
    ambient_light: ambient,
    power_consumption: power,
    light_status: lightStatus,
    timestamp: iso(tsMs),
    ...overrides,
  };
}

// Optimistic in-memory RTDB mock supporting ref().once(), set(), update(), remove(),
// on()/off(), orderByChild/startAt/endAt/limitToLast, and full optimistic retry transactions.
function createMockRtdb(initial = {}) {
  const store = clone({
    streetlight: {
      '1': { streetlight_id: 1, node_id: 'node001', pole_number: 'P-001', barangay: 'Guadalupe', location: 'Pole 1', latitude: 10.32, longitude: 123.88, installation_date: '2026-01-01', status: 'Active', last_seen: iso(NOW - 10_000) },
      '2': { streetlight_id: 2, node_id: 'node002', pole_number: 'P-002', barangay: 'Guadalupe', location: 'Pole 2', latitude: 10.321, longitude: 123.881, installation_date: '2026-01-01', status: 'Active', last_seen: iso(NOW - 10_000) },
      '3': { streetlight_id: 3, node_id: 'node003', pole_number: 'P-003', barangay: 'Guadalupe', location: 'Pole 3', latitude: 10.322, longitude: 123.882, installation_date: '2026-01-01', status: 'Active', last_seen: iso(NOW - 10_000) },
      '4': { streetlight_id: 4, node_id: 'node004', pole_number: 'P-004', barangay: 'Guadalupe', location: 'Pole 4', latitude: 10.323, longitude: 123.883, installation_date: '2026-01-01', status: 'Active', last_seen: iso(NOW - 10_000) },
    },
    user: {
      u000: { user_id: 'u000', auth_uid: 'uid-super', email: 'super@test.local', first_name: 'Super', last_name: 'Admin', role: 'super', status: 'Active' },
      u001: { user_id: 'u001', auth_uid: 'uid-admin', email: 'admin@test.local', first_name: 'Lgu', last_name: 'Admin', role: 'admin', status: 'Active' },
      u002: { user_id: 'u002', auth_uid: 'uid-elec', email: 'elec@test.local', first_name: 'Juan', last_name: 'Elec', role: 'electrician', status: 'Active' },
      u003: { user_id: 'u003', auth_uid: 'uid-fin', email: 'fin@test.local', first_name: 'Maria', last_name: 'Fin', role: 'finance', status: 'Active' },
      u004: { user_id: 'u004', auth_uid: 'uid-deact', email: 'old@test.local', first_name: 'Old', last_name: 'Elec', role: 'electrician', status: 'Deactivated' },
    },
    authz: {
      'uid-super': { user_id: 'u000', role: 'super', status: 'Active' },
      'uid-admin': { user_id: 'u001', role: 'admin', status: 'Active' },
      'uid-elec': { user_id: 'u002', role: 'electrician', status: 'Active' },
      'uid-fin': { user_id: 'u003', role: 'finance', status: 'Active' },
    },
    system_config: {
      energy_rate_per_kwh: 13.6,
      current_threshold_high: 0.5,
      current_threshold_low: 0.1,
      voltage_threshold_low: 200,
      heartbeat_timeout_minutes: 10,
      dusk_lux_threshold: 50,
      dawn_lux_threshold: 150,
    },
    sensor_reading: { '1': {}, '2': {}, '3': {}, '4': {} },
    fault_report: {},
    notification: {},
    maintenance_record: {},
    counter: { fault: 500, notification: 0 },
    energy_monthly: {},
    backend_state: {
      fault: {
        nodes: {
          '1': { phase: 'applied', sequence: 1, event_key: '1|1' },
          '2': { phase: 'applied', sequence: 1, event_key: '2|1' },
          '3': { phase: 'applied', sequence: 1, event_key: '3|1' },
          '4': { phase: 'applied', sequence: 1, event_key: '4|1' },
        },
        events: {
          '1|1': { status: 'applied', sid: '1', sequence: 1, faults: [], resolve_ids: [], notifications: [], desired_status: 'Active', started_at: iso(NOW - 300_000), applied_at: iso(NOW - 300_000) },
          '2|1': { status: 'applied', sid: '2', sequence: 1, faults: [], resolve_ids: [], notifications: [], desired_status: 'Active', started_at: iso(NOW - 300_000), applied_at: iso(NOW - 300_000) },
          '3|1': { status: 'applied', sid: '3', sequence: 1, faults: [], resolve_ids: [], notifications: [], desired_status: 'Active', started_at: iso(NOW - 300_000), applied_at: iso(NOW - 300_000) },
          '4|1': { status: 'applied', sid: '4', sequence: 1, faults: [], resolve_ids: [], notifications: [], desired_status: 'Active', started_at: iso(NOW - 300_000), applied_at: iso(NOW - 300_000) },
        },
      },
      energy: {},
    },
    ...initial,
  });

  const hooks = {
    beforeRead: null,
    beforeCommit: null,
    afterCommit: null,
    failReadPath: null,
    failTxOnce: false,
    failTxPath: null,
    txCount: 0,
    rootTxCount: 0,
  };

  function norm(p = '') {
    return String(p || '').replace(/^\/+|\/+$/g, '');
  }
  function readPath(p = '') {
    const k = norm(p);
    if (!k) return store;
    return k.split('/').reduce((cur, part) => (cur == null ? undefined : cur[part]), store) ?? null;
  }
  function writePath(p, value) {
    const k = norm(p);
    if (!k) {
      for (const key of Object.keys(store)) delete store[key];
      if (value && typeof value === 'object') Object.assign(store, clone(value));
      return;
    }
    const parts = k.split('/');
    let cur = store;
    for (const part of parts.slice(0, -1)) {
      if (!cur[part] || typeof cur[part] !== 'object') cur[part] = {};
      cur = cur[part];
    }
    if (value === null || value === undefined) delete cur[parts[parts.length - 1]];
    else cur[parts[parts.length - 1]] = clone(value);
  }
  function updatePath(p, patch) {
    const base = norm(p);
    for (const [k, v] of Object.entries(patch || {})) {
      const full = base ? `${base}/${k}` : k;
      writePath(full, v);
    }
  }

  function makeSnap(pathStr, val) {
    const v = clone(val);
    const key = norm(pathStr).split('/').pop() || null;
    return {
      key,
      val: () => clone(v),
      exists: () => v !== null && v !== undefined,
    };
  }

  const db = {
    store,
    hooks,
    goOffline() {},
    ref(p = '') {
      const np = norm(p);
      const refObj = {
        key: np.split('/').pop() || null,
        on(ev, cb) {
          queueMicrotask(() => cb(makeSnap(np, readPath(np))));
          return cb;
        },
        off() {},
        async once() {
          if (hooks.beforeRead) await hooks.beforeRead(np);
          if (hooks.failReadPath && hooks.failReadPath(np)) {
            throw new Error(`Simulated Firebase disconnect on ${np}`);
          }
          return makeSnap(np, readPath(np));
        },
        async set(val) {
          writePath(np, val);
        },
        async update(patch) {
          updatePath(np, patch);
        },
        async remove() {
          writePath(np, null);
        },
        orderByChild(field) {
          let lower, upper, limit;
          const rank = (v) => (v == null ? 0 : v === false ? 1 : v === true ? 2 : typeof v === 'number' ? 3 : typeof v === 'string' ? 4 : 5);
          const cmp = (a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
          const q = {
            startAt(v) { lower = v; return q; },
            endAt(v) { upper = v; return q; },
            limitToLast(n) { limit = n; return q; },
            async once() {
              if (hooks.failReadPath && hooks.failReadPath(np)) {
                throw new Error(`Simulated Firebase disconnect on ${np}`);
              }
              let entries = Object.entries(readPath(np) || {})
                .filter(([, r]) => (lower === undefined || cmp(r?.[field], lower) >= 0) && (upper === undefined || cmp(r?.[field], upper) <= 0))
                .sort(([ak, a], [bk, b]) => cmp(a?.[field], b?.[field]) || (ak < bk ? -1 : ak > bk ? 1 : 0));
              if (limit !== undefined) entries = entries.slice(-limit);
              const obj = entries.length ? clone(Object.fromEntries(entries)) : null;
              return {
                key: np.split('/').pop() || null,
                val: () => clone(obj),
                exists: () => obj !== null,
                forEach(fn) {
                  for (const [k, v] of entries) {
                    if (fn({ key: k, val: () => clone(v) }) === true) return true;
                  }
                  return false;
                },
              };
            },
          };
          return q;
        },
        async transaction(updater) {
          hooks.txCount++;
          if (np === '') hooks.rootTxCount++;
          if (hooks.failTxPath && hooks.failTxPath(np)) {
            throw new Error(`Simulated transaction network failure on ${np || '/'}`);
          }
          if (hooks.failTxOnce) {
            hooks.failTxOnce = false;
            throw new Error('Simulated transient transaction error');
          }
          for (let retry = 0; retry < 30; retry++) {
            const beforeStr = JSON.stringify(readPath(np));
            const current = clone(readPath(np));
            const next = updater(current);
            if (next === undefined) {
              return { committed: false, snapshot: makeSnap(np, readPath(np)) };
            }
            await Promise.resolve();
            if (hooks.beforeCommit) {
              const fn = hooks.beforeCommit;
              await fn({ path: np, next, store, retry });
            }
            if (beforeStr !== JSON.stringify(readPath(np))) continue;
            writePath(np, next);
            if (hooks.afterCommit) {
              const fn = hooks.afterCommit;
              await fn({ path: np, store });
            }
            return { committed: true, snapshot: makeSnap(np, readPath(np)) };
          }
          throw new Error('Simulated RTDB retry limit exceeded');
        },
      };
      return refObj;
    },
  };

  const firebase = {
    db,
    async read(p = '') {
      return clone(readPath(p));
    },
  };

  return { store, db, firebase, hooks, readPath, writePath };
}

function makeMockAudit() {
  const heartbeats = [];
  const audits = [];
  const smsEvents = [];
  return {
    _isMockAudit: true,
    heartbeats,
    audits,
    smsEvents,
    appendJsonl() {},
    async publishHeartbeat(component, extra = {}) {
      heartbeats.push({ component, ...extra });
    },
    async recordAudit(entry) {
      audits.push(entry);
      return entry;
    },
    async recordSmsEvent(entry) {
      smsEvents.push(entry);
      return entry;
    },
  };
}

function makeMemoryLedger() {
  const plans = new Map();
  const proofs = new Map();
  return {
    plans,
    proofs,
    savePlan(seq, plan) { plans.set(seq, clone(plan)); },
    verifyWorker(seq, proof) { proofs.set(seq, clone(proof)); },
  };
}

async function ingestAndQualify({ mock, ledger, seq, sid, row, nowMs, checkpoint = async () => {} }) {
  // Simulate atomic gateway delivery: sensor_reading/<sid>/<id> + streetlight/<sid>/last_seen
  mock.store.sensor_reading[sid] ||= {};
  mock.store.sensor_reading[sid][row.reading_id] = clone(row);
  mock.store.streetlight[sid].last_seen = row.timestamp;
  const entry = { seq, sid: String(sid), row: clone(row), plan: null };
  let sharedTouched = false;
  const gate = {
    readOnly: false,
    now: () => nowMs,
    touchShared() { sharedTouched = true; },
    check() {},
  };
  const ac = new AbortController();
  const proof = await qualifyReceipt({
    entry,
    store: ledger,
    firebase: mock.firebase,
    gate,
    signal: ac.signal,
    checkpoint,
  });
  return { proof, sharedTouched };
}

// ============================================================
// GROUP A: OFFLINE CLASSIFICATION (Scenarios 1–8)
// ============================================================

test('A1. Fresh heartbeat remains online with zero offline mutations', async () => {
  const mock = createMockRtdb();
  const audit = makeMockAudit();
  const res = await sweepOfflineNodes({ db: mock.db, sids: ['1', '2', '3', '4'], nowMs: NOW, audit });
  assert.equal(res.actions, 0);
  assert.equal(mock.hooks.rootTxCount, 0, 'Fresh online nodes must trigger ZERO root transactions');
  assert.equal(Object.keys(mock.store.fault_report).length, 0);
  for (const sid of ['1', '2', '3', '4']) {
    assert.equal(mock.store.streetlight[sid].status, 'Active');
  }
});

test('A2. Stale heartbeat (> 10 min) is classified Offline with Node Offline fault and fan-out notifications', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['2'].last_seen = iso(NOW - 11 * 60_000);
  const audit = makeMockAudit();
  const res = await sweepOfflineNodes({ db: mock.db, sids: ['1', '2', '3', '4'], nowMs: NOW, audit });
  assert.equal(res.actions, 1);
  assert.equal(mock.store.streetlight['2'].status, 'Offline');
  assert.equal(mock.store.streetlight['1'].status, 'Active');
  const faults = Object.values(mock.store.fault_report);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].fault_type, 'Node Offline');
  assert.equal(String(faults[0].streetlight_id), '2');
  assert.equal(faults[0].status, 'Pending');
  const notifs = Object.values(mock.store.notification);
  assert.deepEqual(notifs.map((n) => n.user_id).sort(), ['u000', 'u002'], 'Only active super + electrician notified');
  assert.equal(audit.audits.length, 1);
  assert.ok(audit.audits[0].details.fault_ids?.length === 1 || audit.audits[0].details.created?.length === 1,
    `Audit record must include created fault details, got: ${JSON.stringify(audit.audits[0].details)}`);
});

test('A3. Missing heartbeat (NEVER_SEEN) is handled safely without creating Node Offline fault', async () => {
  const mock = createMockRtdb();
  delete mock.store.streetlight['4'].last_seen;
  mock.store.streetlight['4'].status = 'Offline';
  const res = await sweepOfflineNodes({ db: mock.db, sids: ['4'], nowMs: NOW });
  assert.equal(res.actions, 0);
  assert.equal(Object.keys(mock.store.fault_report).length, 0);
  assert.equal(mock.store.streetlight['4'].status, 'Offline');
});

test('A4. Invalid heartbeat timestamp is rejected safely (NEVER_SEEN, zero Node Offline fault)', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['4'].last_seen = 'uptime-12345';
  mock.store.streetlight['4'].status = 'Offline';
  const res = await sweepOfflineNodes({ db: mock.db, sids: ['4'], nowMs: NOW });
  assert.equal(res.actions, 0);
  assert.equal(Object.keys(mock.store.fault_report).length, 0);
  assert.equal(faultSvc.heartbeatState(mock.store.streetlight['4'], 10, NOW), 'NEVER_SEEN');
});

test('A5. Future timestamp beyond allowed 15s skew is rejected; <= 15s skew accepted as fresh', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['1'].last_seen = iso(NOW + 10_000); // within +15s skew -> OK
  mock.store.streetlight['4'].last_seen = iso(NOW + 60_000); // beyond +15s skew -> NEVER_SEEN
  mock.store.streetlight['4'].status = 'Offline';
  assert.equal(faultSvc.heartbeatState(mock.store.streetlight['1'], 10, NOW), 'OK');
  assert.equal(faultSvc.heartbeatState(mock.store.streetlight['4'], 10, NOW), 'NEVER_SEEN');
  const res = await sweepOfflineNodes({ db: mock.db, sids: ['1', '4'], nowMs: NOW });
  assert.equal(res.actions, 0);
  assert.equal(mock.store.streetlight['1'].status, 'Active');
  assert.equal(Object.keys(mock.store.fault_report).length, 0);
});

test('A6. Exact heartbeat timeout boundary (600,000 ms OK vs 600,001 ms TIMED_OUT)', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['2'].last_seen = iso(NOW - 600_000); // exactly 10 min -> OK
  mock.store.streetlight['3'].last_seen = iso(NOW - 600_001); // 1 ms past 10 min -> TIMED_OUT
  const res = await sweepOfflineNodes({ db: mock.db, sids: ['2', '3'], nowMs: NOW });
  assert.equal(res.actions, 1);
  assert.equal(mock.store.streetlight['2'].status, 'Active');
  assert.equal(mock.store.streetlight['3'].status, 'Offline');
  const faults = Object.values(mock.store.fault_report);
  assert.equal(faults.length, 1);
  assert.equal(String(faults[0].streetlight_id), '3');
});

test('A7. Uncommissioned, demonstration-only, and non-allowlisted nodes are excluded', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['1'].deployment_status = 'uncommissioned';
  mock.store.streetlight['1'].last_seen = iso(NOW - 30 * 60_000);
  mock.store.streetlight['1'].status = 'Offline';
  mock.store.streetlight['4'].deployment_status = 'demo';
  mock.store.streetlight['4'].last_seen = iso(NOW - 30 * 60_000);
  mock.store.streetlight['4'].status = 'Offline';
  mock.store.streetlight['5'] = { streetlight_id: 5, node_id: 'node005', pole_number: 'P-005', status: 'Active', last_seen: iso(NOW - 30 * 60_000) };

  const res = await sweepOfflineNodes({ db: mock.db, sids: ['1', '4', '5'], nowMs: NOW });
  assert.deepEqual(res.scopedSids, ['1', '4'], 'SID 5 must be excluded by allowlist');
  assert.equal(res.actions, 0);
  assert.equal(Object.keys(mock.store.fault_report).length, 0);
  assert.equal(mock.store.streetlight['5'].status, 'Active', 'SID 5 must remain untouched');
});

test('A8. Daytime lamp OFF with fresh heartbeat is NOT treated as offline or faulty', async () => {
  const mock = createMockRtdb();
  const dayReading = makeReading('2', NOW - 15_000, { ambient_light: 0, voltage: 12.1, current: 0.0, power_consumption: 0.0, light_status: 'OFF' });
  mock.store.sensor_reading['2'][dayReading.reading_id] = dayReading;
  mock.store.streetlight['2'].last_seen = dayReading.timestamp;
  const res = await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW });
  assert.equal(res.actions, 0);
  assert.equal(mock.store.streetlight['2'].status, 'Active');
  assert.equal(Object.keys(mock.store.fault_report).length, 0);
});

// ============================================================
// GROUP B: FAULT PRESERVATION AND RECOVERY (Scenarios 9–15)
// ============================================================

test('B9. Existing Pending Power Fault is preserved when node goes offline', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['2'].status = 'Faulty';
  mock.store.streetlight['2'].last_seen = iso(NOW - 12 * 60_000);
  mock.store.fault_report.f501 = {
    fault_id: 'f501', streetlight_id: 2, fault_type: 'Power Fault', severity: 'High',
    status: 'Pending', detected_at: iso(NOW - 15 * 60_000), resolved_at: null,
  };
  mock.store.counter.fault = 501;

  const res = await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW });
  assert.equal(res.actions, 1);
  assert.equal(mock.store.fault_report.f501.status, 'Pending', 'Power Fault must stay Pending');
  assert.equal(mock.store.fault_report.f501.resolved_at, null);
  assert.equal(mock.store.streetlight['2'].status, 'Offline');
  const offlineFaults = Object.values(mock.store.fault_report).filter((f) => f.fault_type === 'Node Offline' && f.status === 'Pending');
  assert.equal(offlineFaults.length, 1);
});

test('B10. Existing Pending Bulb Fault is preserved when node goes offline', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['3'].status = 'Faulty';
  mock.store.streetlight['3'].last_seen = iso(NOW - 12 * 60_000);
  mock.store.fault_report.f501 = {
    fault_id: 'f501', streetlight_id: 3, fault_type: 'Bulb Fault', severity: 'Medium',
    status: 'Pending', detected_at: iso(NOW - 15 * 60_000), resolved_at: null,
  };
  mock.store.counter.fault = 501;

  const res = await sweepOfflineNodes({ db: mock.db, sids: ['3'], nowMs: NOW });
  assert.equal(res.actions, 1);
  assert.equal(mock.store.fault_report.f501.status, 'Pending', 'Bulb Fault must stay Pending');
  assert.equal(mock.store.streetlight['3'].status, 'Offline');
  const offlineFaults = Object.values(mock.store.fault_report).filter((f) => f.fault_type === 'Node Offline' && f.status === 'Pending');
  assert.equal(offlineFaults.length, 1);
});

test('B11. Stale electrical readings (voltage=0, current=0, >90s old) do NOT create Power or Bulb Fault', async () => {
  const mock = createMockRtdb();
  const staleBad = makeReading('2', NOW - 120_000, { ambient_light: 1, voltage: 0.0, current: 0.0, power_consumption: 0.0, light_status: 'OFF' });
  mock.store.sensor_reading['2'][staleBad.reading_id] = staleBad;
  mock.store.streetlight['2'].last_seen = iso(NOW - 120_000);
  const res = await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW });
  assert.equal(res.actions, 0);
  assert.equal(Object.keys(mock.store.fault_report).length, 0);
});

test('B12 & B13. Reconnection through qualifyReceipt resolves Node Offline & healthy night resolves HW fault', async () => {
  const mock = createMockRtdb();
  const ledger = makeMemoryLedger();
  mock.store.streetlight['2'].status = 'Faulty';
  mock.store.streetlight['2'].last_seen = iso(NOW - 12 * 60_000);
  mock.store.fault_report.f501 = {
    fault_id: 'f501', streetlight_id: 2, fault_type: 'Bulb Fault', severity: 'Medium',
    status: 'Pending', detected_at: iso(NOW - 15 * 60_000), resolved_at: null,
  };
  mock.store.counter.fault = 501;

  // Step 1: Offline watcher marks Node 2 Offline while preserving Bulb Fault
  await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW });
  assert.equal(mock.store.streetlight['2'].status, 'Offline');
  assert.equal(mock.store.fault_report.f501.status, 'Pending');

  // Step 2: Node 2 reconnects with a fresh healthy nighttime reading -> embedded qualifyReceipt resolves both
  const tReconnect = NOW + 30_000;
  const row = makeReading('2', tReconnect, { ambient_light: 1, voltage: 12.2, current: 1.35, light_status: 'ON' });
  const { proof } = await ingestAndQualify({ mock, ledger, seq: 1, sid: '2', row, nowMs: tReconnect });
  assert.ok(proof);
  assert.equal(proof.status, 'Active');
  assert.equal(mock.store.streetlight['2'].status, 'Active');
  assert.equal(mock.store.fault_report.f501.status, 'Resolved');
  const pendingOffline = Object.values(mock.store.fault_report).filter((f) => f.fault_type === 'Node Offline' && f.status === 'Pending');
  assert.equal(pendingOffline.length, 0);
});

test('B14. Daylight reconnection resolves Node Offline ONLY and preserves Pending hardware fault', async () => {
  const mock = createMockRtdb();
  const ledger = makeMemoryLedger();
  mock.store.streetlight['2'].status = 'Faulty';
  mock.store.streetlight['2'].last_seen = iso(NOW - 12 * 60_000);
  mock.store.fault_report.f501 = {
    fault_id: 'f501', streetlight_id: 2, fault_type: 'Power Fault', severity: 'High',
    status: 'Pending', detected_at: iso(NOW - 15 * 60_000), resolved_at: null,
  };
  mock.store.counter.fault = 501;

  await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW });
  assert.equal(mock.store.streetlight['2'].status, 'Offline');

  const tDay = NOW + 30_000;
  const dayRow = makeReading('2', tDay, { ambient_light: 0, voltage: 12.1, current: 0.0, power_consumption: 0.0, light_status: 'OFF' });
  const { proof } = await ingestAndQualify({ mock, ledger, seq: 1, sid: '2', row: dayRow, nowMs: tDay });
  assert.ok(proof);
  assert.equal(proof.status, 'Faulty', 'Daylight must NOT clear Power Fault');
  assert.equal(mock.store.fault_report.f501.status, 'Pending');
  const offlineFault = Object.values(mock.store.fault_report).find((f) => f.fault_type === 'Node Offline');
  assert.equal(offlineFault.status, 'Resolved');
});

test('B15. Offline detection does not generate duplicate faults or unintended notifications across repeated sweeps', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['3'].last_seen = iso(NOW - 12 * 60_000);
  const r1 = await sweepOfflineNodes({ db: mock.db, sids: ['3'], nowMs: NOW });
  const r2 = await sweepOfflineNodes({ db: mock.db, sids: ['3'], nowMs: NOW + 30_000 });
  const r3 = await sweepOfflineNodes({ db: mock.db, sids: ['3'], nowMs: NOW + 60_000 });
  assert.equal(r1.actions, 1);
  assert.equal(r2.actions, 0);
  assert.equal(r3.actions, 0);
  assert.equal(Object.keys(mock.store.fault_report).length, 1);
  assert.equal(Object.keys(mock.store.notification).length, 2);
});

// ============================================================
// GROUP C: CONCURRENCY AND TRANSACTION SAFETY (Scenarios 16–25)
// ============================================================

test('C16. Fresh heartbeat arriving after initial stale read prevents obsolete Offline write', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['2'].last_seen = iso(NOW - 12 * 60_000);
  let injected = false;
  mock.hooks.beforeCommit = async ({ path: p, store }) => {
    if (p === '' && !injected) {
      injected = true;
      // Simulate fresh heartbeat landing right before watcher commits
      store.streetlight['2'].last_seen = iso(NOW - 1000);
    }
  };
  const res = await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW });
  assert.equal(res.actions, 0);
  assert.equal(mock.store.streetlight['2'].status, 'Active');
  assert.equal(Object.keys(mock.store.fault_report).length, 0);
});

test('C17. Concurrent embedded Fault Worker (qualifyReceipt) on active Bulb Fault node does NOT collide with Offline Watcher', async () => {
  const mock = createMockRtdb();
  const ledger = makeMemoryLedger();
  const t0 = NOW;
  // Node 2 uploads a fresh Bulb Fault reading
  const faultRow = makeReading('2', t0, { ambient_light: 1, voltage: 12.1, current: 0.0, power_consumption: 0.0, light_status: 'OFF' });

  // Run Offline Watcher concurrently right inside qualifyReceipt's checkpoint (after makePlan, before/during transaction)!
  const watcherRuns = [];
  const { proof } = await ingestAndQualify({
    mock,
    ledger,
    seq: 1,
    sid: '2',
    row: faultRow,
    nowMs: t0,
    checkpoint: async (kind) => {
      if (kind === 'worker-after-write') {
        watcherRuns.push(await sweepOfflineNodes({ db: mock.db, sids: ['1', '2', '3', '4'], nowMs: t0 }));
      }
    },
  });

  assert.ok(proof, 'qualifyReceipt must succeed without shared_worker_integrity');
  assert.equal(proof.status, 'Faulty');
  assert.equal(mock.store.streetlight['2'].status, 'Faulty');
  const bulbFaults = Object.values(mock.store.fault_report).filter((f) => f.fault_type === 'Bulb Fault' && f.status === 'Pending');
  assert.equal(bulbFaults.length, 1);
  // Offline watcher must NOT have performed hardware fault actions on online Node 2!
  assert.ok(watcherRuns.every((r) => r.actions === 0), `Offline watcher must not mutate online Node 2: ${JSON.stringify(watcherRuns)}`);
});

test('C17b. Offline Watcher does NOT steal or interfere with active online node before qualifyReceipt runs', async () => {
  const mock = createMockRtdb();
  const ledger = makeMemoryLedger();
  const t0 = NOW;
  const faultRow = makeReading('2', t0, { ambient_light: 1, voltage: 12.1, current: 0.0, power_consumption: 0.0, light_status: 'OFF' });
  // Gateway writes reading + last_seen, then Offline Watcher ticks BEFORE qualifyReceipt runs
  mock.store.sensor_reading['2'][faultRow.reading_id] = clone(faultRow);
  mock.store.streetlight['2'].last_seen = faultRow.timestamp;

  const watchRes = await sweepOfflineNodes({ db: mock.db, sids: ['1', '2', '3', '4'], nowMs: t0 });
  assert.equal(watchRes.actions, 0, 'Offline Watcher must NOT run hardware fault detection on fresh online nodes');
  assert.equal(mock.store.streetlight['2'].status, 'Active', 'Hardware fault ownership belongs to embedded Fault Worker');
  assert.equal(Object.keys(mock.store.fault_report).length, 0);

  // Now embedded qualifyReceipt runs and owns the Bulb Fault cleanly
  const { proof } = await ingestAndQualify({ mock, ledger, seq: 1, sid: '2', row: faultRow, nowMs: t0 });
  assert.ok(proof);
  assert.equal(proof.status, 'Faulty');
  assert.equal(Object.values(mock.store.fault_report).length, 1);
});

test('C18. Concurrent embedded Energy Worker integration remains unaffected by Offline Watcher', async () => {
  const mock = createMockRtdb();
  const ledger = makeMemoryLedger();
  mock.store.streetlight['4'].last_seen = iso(NOW - 15 * 60_000); // Node 4 timed out

  // Bootstrap energy cursor on Node 2
  const r1 = makeReading('2', NOW - 30_000, { reading_id: 'r_1000_aaaaaaaa', voltage: 12.0, current: 1.5, power_consumption: 18.0 });
  await ingestAndQualify({ mock, ledger, seq: 1, sid: '2', row: r1, nowMs: NOW - 30_000 });

  // Second reading 30s later -> 18W * (30/3600) / 1000 = 0.00015 kWh while Offline Watcher marks Node 4 Offline!
  const r2 = makeReading('2', NOW, { reading_id: 'r_1030_bbbbbbbb', voltage: 12.0, current: 1.5, power_consumption: 18.0 });
  const [qRes, wRes] = await Promise.all([
    ingestAndQualify({ mock, ledger, seq: 2, sid: '2', row: r2, nowMs: NOW }),
    sweepOfflineNodes({ db: mock.db, sids: ['1', '2', '3', '4'], nowMs: NOW }),
  ]);

  assert.ok(qRes.proof);
  assert.equal(qRes.proof.months['2026-12'].sidKwh, 0.00015);
  assert.equal(wRes.actions, 1);
  assert.equal(mock.store.streetlight['4'].status, 'Offline');
  assert.equal(mock.store.streetlight['2'].status, 'Active');
});

test('C19 & C20. Two-node and four-node concurrent activity remain isolated with consistent proof records', async () => {
  const mock = createMockRtdb();
  const ledger = makeMemoryLedger();
  // Nodes 1 & 4 timed out; Nodes 2 & 3 actively uploading
  mock.store.streetlight['1'].last_seen = iso(NOW - 15 * 60_000);
  mock.store.streetlight['4'].last_seen = iso(NOW - 20 * 60_000);

  const row2 = makeReading('2', NOW, { reading_id: 'r_2000_22222222', voltage: 12.0, current: 0.1, power_consumption: 1.2, light_status: 'OFF' }); // Bulb Fault
  const row3 = makeReading('3', NOW, { reading_id: 'r_2000_33333333', voltage: 12.2, current: 1.3, power_consumption: 15.86, light_status: 'ON' }); // Normal

  // Run Offline Watcher concurrently with sequential FIFO qualifyReceipt (mirroring pilot-runtime-four-node.cjs)
  const wPromise = sweepOfflineNodes({ db: mock.db, sids: ['1', '2', '3', '4'], nowMs: NOW });
  const q2 = await ingestAndQualify({ mock, ledger, seq: 1, sid: '2', row: row2, nowMs: NOW });
  const q3 = await ingestAndQualify({ mock, ledger, seq: 2, sid: '3', row: row3, nowMs: NOW });
  const wRes = await wPromise;

  assert.equal(wRes.actions, 2);
  assert.equal(mock.store.streetlight['1'].status, 'Offline');
  assert.equal(mock.store.streetlight['4'].status, 'Offline');
  assert.equal(q2.proof.status, 'Faulty');
  assert.equal(q3.proof.status, 'Active');
  assert.equal(ledger.proofs.size, 2);
  assert.equal(ledger.proofs.get(1).status, 'Faulty');
  assert.equal(ledger.proofs.get(2).status, 'Active');
});

test('C21 & C22. verifyRootTouch enforces invariants and unauthorized concurrent changes trigger fail-closed violation', async () => {
  const mock = createMockRtdb();
  const ledger = makeMemoryLedger();
  // Unauthorized external actor leaves backend_state/fault/nodes/2 in pending phase
  mock.store.backend_state.fault.nodes['2'] = { phase: 'pending', sequence: 99, event_key: '2|99' };
  const row = makeReading('2', NOW, { reading_id: 'r_3000_cccccccc' });
  await assert.rejects(
    () => ingestAndQualify({ mock, ledger, seq: 1, sid: '2', row, nowMs: NOW }),
    (err) => err && err.code === 'GLOBAL_SECURITY_VIOLATION' && /Unsettled worker baseline/.test(err.message)
  );
});

test('C23. Management API backend_health heartbeat updates do NOT trigger false integrity violations', async () => {
  const mock = createMockRtdb();
  const ledger = makeMemoryLedger();
  const row = makeReading('2', NOW, { reading_id: 'r_3100_dddddddd', voltage: 12.1, current: 0.0, power_consumption: 0.0, light_status: 'OFF' });

  const { proof } = await ingestAndQualify({
    mock,
    ledger,
    seq: 1,
    sid: '2',
    row,
    nowMs: NOW,
    checkpoint: async () => {
      await mock.db.ref('backend_health/api_server').set({
        component: 'api_server',
        status: 'healthy',
        last_heartbeat_utc: iso(NOW),
        pid: 1234,
        port: 8787,
      });
    },
  });
  assert.ok(proof);
  assert.equal(proof.status, 'Faulty');
  assert.equal(mock.store.backend_health.api_server.status, 'healthy');
});

test('C24. Authorized Management API writes tested against shared-worker ownership & fail-closed boundaries', async () => {
  const mock = createMockRtdb();
  const ledger = makeMemoryLedger();
  const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-2d-api-'));
  const authMock = {
    async verifyIdToken(tok) {
      if (tok === 'tok-super') return { uid: 'uid-super', email: 'super@test.local' };
      if (tok === 'tok-elec') return { uid: 'uid-elec', email: 'elec@test.local' };
      throw new Error('bad token');
    },
  };
  const { server } = createApiServer({ auth: authMock, db: mock.db, logDir: tmpLogDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const callApi = async (method, urlPath, token, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    // Seed an automatic fault on SID 2
    mock.store.fault_report.f501 = {
      fault_id: 'f501', streetlight_id: 2, fault_type: 'Bulb Fault', severity: 'Medium',
      status: 'Pending', detected_at: iso(NOW - 60_000), resolved_at: null,
    };
    mock.store.streetlight['2'].status = 'Faulty';

    // 1. Safe concurrent API operations during qualifyReceipt (acknowledge fault + location metadata edit)
    const rowRecover = makeReading('2', NOW, { reading_id: 'r_4000_eeeeeeee', voltage: 12.2, current: 1.35, light_status: 'ON' });
    let ackRes, metaRes, autoResolveRes, statusOverwriteRes;
    const { proof } = await ingestAndQualify({
      mock,
      ledger,
      seq: 1,
      sid: '2',
      row: rowRecover,
      nowMs: NOW,
      checkpoint: async (kind) => {
        if (kind === 'worker-after-write' && !ackRes) {
          ackRes = await callApi('POST', '/api/v1/maintenance/acknowledge', 'tok-elec', { fault_id: 'f501', remarks: 'Checking bulb' });
          metaRes = await callApi('PATCH', '/api/v1/streetlights/2', 'tok-super', { location: 'Updated Pole 2 Location' });
          autoResolveRes = await callApi('POST', '/api/v1/faults/f501/resolve', 'tok-elec');
          statusOverwriteRes = await callApi('PATCH', '/api/v1/streetlights/2', 'tok-super', { status: 'Offline' });
        }
      },
    });
    assert.ok(proof);
    assert.equal(proof.status, 'Active');
    assert.equal(ackRes.status, 200);
    assert.equal(metaRes.status, 200);
    assert.equal(autoResolveRes.status, 409, 'Automatic fault cannot be manually resolved via API');
    assert.equal(statusOverwriteRes.status, 400, 'Worker-owned status cannot be modified via API');

    // 2. Documented fail-closed boundary: changing energy_rate_per_kwh mid-qualification triggers GLOBAL_SECURITY_VIOLATION
    const mock2 = createMockRtdb();
    const ledger2 = makeMemoryLedger();
    const e1 = makeReading('3', NOW - 20_000, { reading_id: 'r_4030_11111111', voltage: 12.0, current: 1.5, power_consumption: 18.0 });
    await ingestAndQualify({ mock: mock2, ledger: ledger2, seq: 1, sid: '3', row: e1, nowMs: NOW - 20_000 });
    const e2 = makeReading('3', NOW, { reading_id: 'r_4040_22222222', voltage: 12.0, current: 1.5, power_consumption: 18.0 });
    let mutatedConfig = false;
    mock2.hooks.beforeRead = async (p) => {
      if (p === 'system_config' && !mutatedConfig) {
        mutatedConfig = true;
        mock2.store.system_config.energy_rate_per_kwh = 15.0;
      }
    };
    await assert.rejects(
      () => ingestAndQualify({ mock: mock2, ledger: ledger2, seq: 2, sid: '3', row: e2, nowMs: NOW }),
      (err) => err && err.code === 'GLOBAL_SECURITY_VIOLATION' && /Unexpected shared energy update/.test(err.message)
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpLogDir, { recursive: true, force: true });
  }
});

test('C25. Duplicate concurrent Offline Watcher sweeps cannot produce conflicting or duplicate updates', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['2'].last_seen = iso(NOW - 12 * 60_000);
  const [r1, r2, r3] = await Promise.all([
    sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW }),
    sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW }),
    sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW }),
  ]);
  const totalActions = r1.actions + r2.actions + r3.actions;
  assert.equal(totalActions, 1, `Exactly one concurrent watcher may commit offline transition, got ${totalActions}`);
  assert.equal(Object.keys(mock.store.fault_report).length, 1);
  assert.equal(Object.keys(mock.store.notification).length, 2);
});

// ============================================================
// GROUP D: RECOVERY AND FAILURE HANDLING (Scenarios 26–31)
// ============================================================

test('D26. Firebase connection interruption during sweep fails gracefully without crashing', async () => {
  const mock = createMockRtdb();
  mock.hooks.failReadPath = () => true;
  await assert.rejects(
    () => sweepOfflineNodes({ db: mock.db, sids: ['1', '2'], nowMs: NOW }),
    /Simulated Firebase disconnect/
  );
});

test('D27. Transient transaction failure is handled safely and subsequent sweep succeeds cleanly', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['2'].last_seen = iso(NOW - 12 * 60_000);
  mock.hooks.failTxOnce = true;

  const r1 = await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW });
  assert.ok(r1.results[0].error, 'First pass captures per-node transaction error');
  assert.equal(mock.store.backend_state.fault.nodes['2'].phase, 'applied', 'No pending orphan left after failed tx');

  const r2 = await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW + 1000 });
  assert.equal(r2.actions, 1);
  assert.equal(mock.store.streetlight['2'].status, 'Offline');
  assert.equal(Object.keys(mock.store.fault_report).length, 1);
});

test('D28. Atomic offline commit leaves ZERO pending phase orphans even on crash/interruption', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['2'].last_seen = iso(NOW - 12 * 60_000);
  let sawPending = false;
  mock.hooks.afterCommit = async ({ store }) => {
    if (store.backend_state?.fault?.nodes?.['2']?.phase === 'pending') {
      sawPending = true;
    }
  };
  await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW });
  assert.equal(sawPending, false, 'Offline watcher must NEVER leave phase=pending intermediate state that trips makePlan()');
  assert.equal(mock.store.backend_state.fault.nodes['2'].phase, 'applied');
  assert.equal(mock.hooks.rootTxCount, 1, 'Offline transition must commit in ONE atomic root transaction');
});

test('D29. Repeated stale heartbeat evaluations are idempotent with zero unnecessary root transactions', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['2'].last_seen = iso(NOW - 12 * 60_000);
  await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW });
  const txAfterFirst = mock.hooks.rootTxCount;
  for (let i = 1; i <= 5; i++) {
    const r = await sweepOfflineNodes({ db: mock.db, sids: ['2'], nowMs: NOW + i * 30_000 });
    assert.equal(r.actions, 0);
  }
  assert.equal(mock.hooks.rootTxCount, txAfterFirst, 'Steady offline node must incur ZERO additional root transactions');
});

test('D30. Default allowlist strictly matches commissioned physical SIDs 1-4', () => {
  assert.deepEqual(DEFAULT_ALLOWLIST, ['1', '2', '3', '4']);
});

test('D31. One node failing does not prevent processing other nodes in the same sweep', async () => {
  const mock = createMockRtdb();
  mock.store.streetlight['2'].last_seen = iso(NOW - 12 * 60_000);
  mock.store.streetlight['3'].last_seen = iso(NOW - 12 * 60_000);
  let failuresRemaining = 2; // fail batch attempt + Node 2 fallback attempt; Node 3 fallback must still succeed
  mock.hooks.failTxPath = () => {
    if (failuresRemaining > 0) {
      failuresRemaining--;
      return true;
    }
    return false;
  };
  const res = await sweepOfflineNodes({ db: mock.db, sids: ['2', '3'], nowMs: NOW });
  assert.equal(res.results.length, 2);
  assert.ok(res.results[0].error, 'Node 2 reports error');
  assert.equal(mock.store.streetlight['3'].status, 'Offline', 'Node 3 still processed despite Node 2 error');
  assert.equal(Object.values(mock.store.fault_report).filter((f) => String(f.streetlight_id) === '3').length, 1);
});
