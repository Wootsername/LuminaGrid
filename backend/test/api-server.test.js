'use strict';

// Backend Management REST API & Guarded Offline Watcher Integration Tests
// Run: node --test backend/test/api-server.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApiServer } = require('../api-server');
const { sweepOfflineNodes } = require('../offline-watcher');

function createInMemoryRtdb(initial) {
  const store = JSON.parse(JSON.stringify(initial));
  const clone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

  function getAt(p) {
    if (!p) return store;
    const parts = p.split('/').filter(Boolean);
    let cur = store;
    for (const k of parts) {
      if (cur == null || typeof cur !== 'object') return null;
      cur = cur[k];
    }
    return cur === undefined ? null : cur;
  }

  function setAt(p, val) {
    if (!p) throw new Error('Cannot replace root');
    const parts = p.split('/').filter(Boolean);
    let cur = store;
    for (const k of parts.slice(0, -1)) {
      if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    const last = parts[parts.length - 1];
    if (val === null || val === undefined) delete cur[last];
    else cur[last] = clone(val);
  }

  function ref(p = '') {
    const clean = String(p || '').replace(/^\/+|\/+$/g, '');
    const api = {
      orderByChild() { return api; },
      startAt() { return api; },
      endAt() { return api; },
      limitToLast() { return api; },
      equalTo() { return api; },
      child(c) { return ref(clean ? `${clean}/${c}` : c); },
      async once() {
        const val = clone(getAt(clean));
        return { val: () => val, exists: () => val !== null };
      },
      async set(val) {
        setAt(clean, val);
      },
      async remove() {
        setAt(clean, null);
      },
      async update(patch) {
        for (const [k, v] of Object.entries(patch || {})) {
          const target = clean ? `${clean}/${k}` : k;
          setAt(target, v);
        }
      },
      async transaction(fn) {
        const current = clone(getAt(clean));
        const next = fn(current);
        if (next === undefined) return { committed: false, snapshot: { val: () => current } };
        if (clean) setAt(clean, next);
        else Object.assign(store, clone(next));
        return { committed: true, snapshot: { val: () => clone(next) } };
      },
    };
    return api;
  }

  return { ref, store };
}

function createFakeAuth() {
  const tokens = {
    'tok-super': { uid: 'uid-super', email: 'super@luminagrid.test' },
    'tok-admin': { uid: 'uid-admin', email: 'admin@luminagrid.test' },
    'tok-elec': { uid: 'uid-elec', email: 'elec@luminagrid.test' },
    'tok-finance': { uid: 'uid-finance', email: 'fin@luminagrid.test' },
    'tok-deact': { uid: 'uid-deact', email: 'deact@luminagrid.test' },
  };
  const authUsers = new Map([
    ['uid-elec', { uid: 'uid-elec', email: 'elec@luminagrid.test', disabled: false, revokedCount: 0 }],
    ['uid-finance', { uid: 'uid-finance', email: 'fin@luminagrid.test', disabled: false, revokedCount: 0 }],
  ]);
  let seq = 1;
  return {
    authUsers,
    async verifyIdToken(tok) {
      if (!tokens[tok]) throw new Error('Invalid token');
      return tokens[tok];
    },
    async createUser({ email, password, displayName, disabled }) {
      const uid = `uid-created-${seq++}`;
      const u = { uid, email, displayName, disabled: !!disabled, revokedCount: 0 };
      authUsers.set(uid, u);
      return u;
    },
    async updateUser(uid, updates) {
      const u = authUsers.get(uid) || { uid, disabled: false, revokedCount: 0 };
      Object.assign(u, updates);
      authUsers.set(uid, u);
      return u;
    },
    async revokeRefreshTokens(uid) {
      const u = authUsers.get(uid) || { uid, disabled: false, revokedCount: 0 };
      u.revokedCount = (u.revokedCount || 0) + 1;
      authUsers.set(uid, u);
    },
    async deleteUser(uid) {
      authUsers.delete(uid);
    },
  };
}

let server, baseUrl, db, auth, tmpDir;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-api-test-'));
  db = createInMemoryRtdb({
    authz: {
      'uid-super': { user_id: 'u000', role: 'super', status: 'Active' },
      'uid-admin': { user_id: 'u001', role: 'admin', status: 'Active' },
      'uid-elec': { user_id: 'u002', role: 'electrician', status: 'Active' },
      'uid-finance': { user_id: 'u003', role: 'finance', status: 'Active' },
      'uid-deact': { user_id: 'u005', role: 'electrician', status: 'Deactivated' },
    },
    user: {
      u000: { user_id: 'u000', auth_uid: 'uid-super', email: 'super@luminagrid.test', first_name: 'Super', last_name: 'Admin', role: 'super', status: 'Active', contact_number: '09170000000' },
      u001: { user_id: 'u001', auth_uid: 'uid-admin', email: 'admin@luminagrid.test', first_name: 'Lgu', last_name: 'Admin', role: 'admin', status: 'Active', contact_number: '09171111111' },
      u002: { user_id: 'u002', auth_uid: 'uid-elec', email: 'elec@luminagrid.test', first_name: 'Juan', last_name: 'Elec', role: 'electrician', status: 'Active', contact_number: '09172222222' },
      u003: { user_id: 'u003', auth_uid: 'uid-finance', email: 'fin@luminagrid.test', first_name: 'Maria', last_name: 'Fin', role: 'finance', status: 'Active', contact_number: '09173333333' },
    },
    streetlight: {
      1: { streetlight_id: 1, node_id: 'NODE-001', pole_number: 'P-001', barangay: 'Guadalupe', location: 'Pole 1', latitude: 10.32, longitude: 123.88, installation_date: '2026-01-01', status: 'Active', last_seen: '2026-12-03T00:00:00.000Z' },
      2: { streetlight_id: 2, node_id: 'NODE-002', pole_number: 'P-002', barangay: 'Guadalupe', location: 'Pole 2', latitude: 10.321, longitude: 123.881, installation_date: '2026-01-01', status: 'Faulty', last_seen: '2026-12-03T00:00:00.000Z' },
    },
    fault_report: {
      f501: { fault_id: 'f501', streetlight_id: 2, fault_type: 'Power Fault', severity: 'High', status: 'Pending', detected_at: '2026-12-03T00:00:00.000Z' },
      f502: { fault_id: 'f502', streetlight_id: 1, fault_type: 'Wiring Damage', severity: 'Medium', status: 'Pending', detected_at: '2026-12-03T00:01:00.000Z' },
    },
    maintenance_record: {},
    notification: {},
    counter: { notification: 10, fault: 502 },
    system_config: {
      energy_rate_per_kwh: 13.6,
      current_threshold_high: 3.0,
      current_threshold_low: 0.5,
      voltage_threshold_low: 200,
      heartbeat_timeout_minutes: 10,
      dusk_lux_threshold: 50,
      dawn_lux_threshold: 100,
    },
    energy_monthly: {
      '2026-11': { month: 'November', total_kwh: 20.5, cost: 278.8, nodes: { 1: { total_kwh: 12.5 }, 2: { total_kwh: 8.0 } }, today: { '2026-11-30': 2.5 } },
    },
  });
  auth = createFakeAuth();
  const created = createApiServer({ auth, db, logDir: path.join(tmpDir, 'logs') });
  server = created.server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(method, rel, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${rel}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    return { status: res.status, headers: res.headers, body: await res.json() };
  }
  return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
}

test('1. Health is public; protected routes reject missing, invalid, and deactivated tokens', async () => {
  const health = await api('GET', '/api/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);

  assert.equal((await api('GET', '/api/v1/streetlights')).status, 401);
  assert.equal((await api('GET', '/api/v1/streetlights', { token: 'bogus' })).status, 401);
  assert.equal((await api('GET', '/api/v1/streetlights', { token: 'tok-deact' })).status, 403);
});

test('2. User lifecycle API: server-side Firebase Auth create/disable/revoke + strict Admin vs Super RBAC + audit log', async () => {
  // Admin CANNOT create admin or super
  assert.equal((await api('POST', '/api/v1/users', {
    token: 'tok-admin',
    body: { email: 'a2@luminagrid.test', password: 'Password123!', first_name: 'Bad', last_name: 'Admin', role: 'admin' },
  })).status, 403);

  // Admin CAN create electrician -> creates Firebase Auth + user/u004 + authz/uid
  const created = await api('POST', '/api/v1/users', {
    token: 'tok-admin',
    body: { email: 'new.elec@luminagrid.test', password: 'Password123!', first_name: 'Carlos', last_name: 'Tech', role: 'electrician', contact_number: '09178888888' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.user.user_id, 'u004');
  assert.equal(created.body.user.password, undefined, 'Password must never be stored/returned');
  assert.ok(db.store.authz[created.body.user.auth_uid]);

  // Admin deactivates u004 -> disables Firebase Auth user & revokes refresh tokens!
  const deact = await api('POST', '/api/v1/users/u004/deactivate', { token: 'tok-admin' });
  assert.equal(deact.status, 200);
  assert.equal(deact.body.user.status, 'Deactivated');
  assert.equal(deact.body.user.auth_synced, true);
  const authRec = auth.authUsers.get(created.body.user.auth_uid);
  assert.equal(authRec.disabled, true);
  assert.equal(authRec.revokedCount, 1);

  // Admin CANNOT deactivate Super Admin
  assert.equal((await api('POST', '/api/v1/users/u000/deactivate', { token: 'tok-admin' })).status, 403);

  // Finance can update OWN profile, cannot update another user
  assert.equal((await api('PATCH', '/api/v1/users/u003', { token: 'tok-finance', body: { contact_number: '09179990000' } })).status, 200);
  assert.equal((await api('PATCH', '/api/v1/users/u002', { token: 'tok-finance', body: { contact_number: '09179990000' } })).status, 403);
});

test('3. Streetlight API: registration, allowlisted metadata update, worker-field protection, and safe deletion', async () => {
  // Electrician DENIED registration & deletion
  assert.equal((await api('POST', '/api/v1/streetlights', {
    token: 'tok-elec',
    body: { node_id: 'NODE-009', pole_number: 'P-009', location: 'Loc 9', latitude: 10.33, longitude: 123.89 },
  })).status, 403);
  assert.equal((await api('DELETE', '/api/v1/streetlights/1', { token: 'tok-elec' })).status, 403);

  // Admin registers new node -> initial status='Offline', no fake last_seen
  const reg = await api('POST', '/api/v1/streetlights', {
    token: 'tok-admin',
    body: { node_id: 'NODE-003', pole_number: 'P-003', location: 'Guadalupe Pole 3', latitude: 10.325, longitude: 123.885 },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.streetlight.streetlight_id, '3');
  assert.equal(reg.body.streetlight.status, 'Offline');
  assert.equal(reg.body.streetlight.last_seen, undefined);

  // Reject duplicate pole_number
  assert.equal((await api('POST', '/api/v1/streetlights', {
    token: 'tok-admin',
    body: { node_id: 'NODE-099', pole_number: 'P-003', location: 'Dup', latitude: 10.325, longitude: 123.885 },
  })).status, 409);

  // Reject overwriting worker-owned status/last_seen
  assert.equal((await api('PATCH', '/api/v1/streetlights/1', {
    token: 'tok-admin',
    body: { status: 'Offline' },
  })).status, 400);

  // Allowlisted metadata edit succeeds and preserves status/last_seen
  const edit = await api('PATCH', '/api/v1/streetlights/1', {
    token: 'tok-admin',
    body: { location: 'Updated Pole 1' },
  });
  assert.equal(edit.status, 200);
  assert.equal(edit.body.streetlight.status, 'Active');
  assert.equal(edit.body.streetlight.location, 'Updated Pole 1');

  // Delete node 3
  assert.equal((await api('DELETE', '/api/v1/streetlights/3', { token: 'tok-admin' })).status, 200);
  assert.equal(db.store.streetlight['3'], undefined);
});

test('4. Maintenance & Fault API: duplicate-safe ack, immutable audit fields, auto-fault resolution blocked', async () => {
  // Finance DENIED maintenance
  assert.equal((await api('GET', '/api/v1/maintenance', { token: 'tok-finance' })).status, 403);

  // Electrician acknowledges automatic fault f501
  const ack1 = await api('POST', '/api/v1/maintenance/acknowledge', {
    token: 'tok-elec',
    body: { fault_id: 'f501', streetlight_id: 2 },
  });
  assert.equal(ack1.status, 200);
  assert.equal(ack1.body.duplicate, false);
  assert.equal(ack1.body.record.repair_status, 'In Progress');
  assert.ok(ack1.body.record.acknowledged_at);

  // Duplicate ack returns duplicate: true
  const ack2 = await api('POST', '/api/v1/maintenance/acknowledge', {
    token: 'tok-elec',
    body: { fault_id: 'f501', streetlight_id: 2 },
  });
  assert.equal(ack2.status, 200);
  assert.equal(ack2.body.duplicate, true);

  // Immutable acknowledged_at cannot be modified
  assert.equal((await api('PATCH', `/api/v1/maintenance/${ack1.body.record.maintenance_id}`, {
    token: 'tok-elec',
    body: { acknowledged_at: '2020-01-01T00:00:00.000Z' },
  })).status, 400);

  // Automatic Power Fault CANNOT be manually resolved
  assert.equal((await api('POST', '/api/v1/faults/f501/resolve', { token: 'tok-elec' })).status, 409);

  // Manual Wiring Damage fault CAN be resolved
  const resolved = await api('POST', '/api/v1/faults/f502/resolve', { token: 'tok-elec' });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.fault.status, 'Resolved');
});

test('5. Authorized Energy Analytics & Server-Side CSV/PDF/DOCX Exports + Audit Log + System Status', async () => {
  // Electrician DENIED energy reports & exports
  assert.equal((await api('GET', '/api/v1/reports/energy', { token: 'tok-elec' })).status, 403);
  assert.equal((await api('GET', '/api/v1/reports/export?format=pdf', { token: 'tok-elec' })).status, 403);

  // Finance gets JSON report + valid CSV, PDF (%PDF-), and DOCX (PK zip header) exports
  const rep = await api('GET', '/api/v1/reports/energy', { token: 'tok-finance' });
  assert.equal(rep.status, 200);
  assert.equal(rep.body.report.totals.totalKwh, 20.5);

  const csv = await api('GET', '/api/v1/reports/export?format=csv', { token: 'tok-finance' });
  assert.equal(csv.status, 200);
  assert.match(csv.bytes.toString('utf8'), /LuminaGrid/);

  const pdf = await api('GET', '/api/v1/reports/export?format=pdf', { token: 'tok-finance' });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.bytes.subarray(0, 5).toString('ascii'), '%PDF-');

  const docx = await api('GET', '/api/v1/reports/export?format=docx', { token: 'tok-finance' });
  assert.equal(docx.status, 200);
  assert.equal(docx.bytes.subarray(0, 2).toString('ascii'), 'PK');

  // Admin can read audit_log and system/status; Finance DENIED
  assert.equal((await api('GET', '/api/v1/audit-logs', { token: 'tok-finance' })).status, 403);
  const logs = await api('GET', '/api/v1/audit-logs', { token: 'tok-admin' });
  assert.equal(logs.status, 200);
  assert.ok(logs.body.items.length >= 5, 'Expected audit_log entries from API mutations & exports');

  const sys = await api('GET', '/api/v1/system/status', { token: 'tok-super' });
  assert.equal(sys.status, 200);
  assert.equal(sys.body.firebase.rtdbReachable, true);
});

test('6. Guarded Offline Watcher: raises Node Offline on timed-out commissioned node 1 and NEVER touches excluded SID 5', async () => {
  const watchDb = createInMemoryRtdb({
    streetlight: {
      1: { streetlight_id: 1, node_id: 'NODE-001', pole_number: 'P-001', status: 'Active', last_seen: '2026-12-03T00:00:00.000Z' },
      5: { streetlight_id: 5, node_id: 'NODE-005', pole_number: 'P-005', status: 'Active', last_seen: '2026-12-03T00:00:00.000Z' },
    },
    sensor_reading: {},
    fault_report: {},
    notification: {},
    user: { u000: { user_id: 'u000', role: 'super', status: 'Active' } },
    counter: { fault: 500, notification: 0 },
    system_config: { heartbeat_timeout_minutes: 10 },
    backend_state: {},
  });

  // 20 minutes after last_seen -> Node 1 must go Offline with Node Offline fault; SID 5 must be untouched!
  await sweepOfflineNodes({
    db: watchDb,
    sids: ['1', '5'], // even if someone passes '5', allowlist strictly filters it out!
    nowMs: Date.parse('2026-12-03T00:20:00.000Z'),
  });

  assert.equal(watchDb.store.streetlight['1'].status, 'Offline');
  const faults = Object.values(watchDb.store.fault_report || {});
  assert.equal(faults.length, 1);
  assert.equal(faults[0].fault_type, 'Node Offline');
  assert.equal(String(faults[0].streetlight_id), '1');
  assert.equal(watchDb.store.streetlight['5'].status, 'Active', 'Excluded SID 5 must never be modified');
});
