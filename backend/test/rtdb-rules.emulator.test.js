'use strict';

// Real Firebase Realtime Database Emulator Security Rules Verification Suite
// Run: node --test backend/test/rtdb-rules.emulator.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const RULES_PATH = path.join(REPO_ROOT, 'database.rules.json');
const NS = 'luminagrid-cf8c4-default-rtdb';

function findJava() {
  const candidates = [
    process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'),
    'C:\\Program Files\\Android\\openjdk\\jdk-21.0.8\\bin\\java.exe',
    'java',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'java' || fs.existsSync(c)) return c;
  }
  throw new Error('Java runtime not found for RTDB Emulator');
}

function findEmulatorJar() {
  const cacheDir = path.join(os.homedir(), '.cache', 'firebase', 'emulators');
  if (fs.existsSync(cacheDir)) {
    const jars = fs.readdirSync(cacheDir).filter((f) => /^firebase-database-emulator.*\.jar$/i.test(f)).sort().reverse();
    if (jars.length) return path.join(cacheDir, jars[0]);
  }
  throw new Error('firebase-database-emulator JAR not found in ~/.cache/firebase/emulators');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function makeEmulatorToken(uid, extra = {}) {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'none', typ: 'JWT' };
  const payload = {
    iss: 'https://securetoken.google.com/luminagrid-cf8c4',
    aud: 'luminagrid-cf8c4',
    auth_time: now - 10,
    user_id: uid,
    sub: uid,
    iat: now - 10,
    exp: now + 3600,
    email: `${uid}@luminagrid.test`,
    firebase: { sign_in_provider: 'password' },
    ...extra,
  };
  return `${b64u(header)}.${b64u(payload)}.`;
}

let emulatorProc = null;
let emulatorOrigin = '';

async function rtdb(method, relPath, { token = null, owner = false, body = undefined, query = {} } = {}) {
  const cleanPath = relPath.replace(/^\/+/, '');
  const url = new URL(`/${cleanPath}.json`, emulatorOrigin);
  url.searchParams.set('ns', NS);
  if (token && !owner) url.searchParams.set('auth', token);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers = {};
  if (owner) headers.Authorization = 'Bearer owner';
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, ok: res.ok, json, text };
}

const TOK = {
  super: makeEmulatorToken('uid-super'),
  admin: makeEmulatorToken('uid-admin'),
  elec: makeEmulatorToken('uid-elec'),
  elec2: makeEmulatorToken('uid-elec2'),
  finance: makeEmulatorToken('uid-finance'),
  deactivated: makeEmulatorToken('uid-deact'),
  dev1: makeEmulatorToken('uid-dev-1'),
  dev2: makeEmulatorToken('uid-dev-2'),
  dev3: makeEmulatorToken('uid-dev-3'),
  dev4: makeEmulatorToken('uid-dev-4'),
};

async function seedDatabase() {
  const seed = {
    authz: {
      'uid-super': { user_id: 'u000', role: 'super', status: 'Active' },
      'uid-admin': { user_id: 'u001', role: 'admin', status: 'Active' },
      'uid-elec': { user_id: 'u002', role: 'electrician', status: 'Active' },
      'uid-elec2': { user_id: 'u004', role: 'electrician', status: 'Active' },
      'uid-finance': { user_id: 'u003', role: 'finance', status: 'Active' },
      'uid-deact': { user_id: 'u005', role: 'electrician', status: 'Deactivated' },
    },
    user: {
      u000: { user_id: 'u000', auth_uid: 'uid-super', email: 'super@test.local', first_name: 'Super', last_name: 'Admin', role: 'super', status: 'Active', contact_number: '09170000000', created_at: '2026-01-01T00:00:00.000Z' },
      u001: { user_id: 'u001', auth_uid: 'uid-admin', email: 'admin@test.local', first_name: 'Lgu', last_name: 'Admin', role: 'admin', status: 'Active', contact_number: '09171111111', created_at: '2026-01-01T00:00:00.000Z' },
      u002: { user_id: 'u002', auth_uid: 'uid-elec', email: 'elec@test.local', first_name: 'Juan', last_name: 'Elec', role: 'electrician', status: 'Active', contact_number: '09172222222', created_at: '2026-01-01T00:00:00.000Z' },
      u003: { user_id: 'u003', auth_uid: 'uid-finance', email: 'fin@test.local', first_name: 'Maria', last_name: 'Fin', role: 'finance', status: 'Active', contact_number: '09173333333', created_at: '2026-01-01T00:00:00.000Z' },
      u004: { user_id: 'u004', auth_uid: 'uid-elec2', email: 'elec2@test.local', first_name: 'Pedro', last_name: 'Elec', role: 'electrician', status: 'Active', contact_number: '09174444444', created_at: '2026-01-01T00:00:00.000Z' },
      u005: { user_id: 'u005', auth_uid: 'uid-deact', email: 'deact@test.local', first_name: 'Old', last_name: 'User', role: 'electrician', status: 'Deactivated', contact_number: '09175555555', created_at: '2026-01-01T00:00:00.000Z' },
    },
    device_authz: {
      'uid-dev-1': { node_id: 'node001', streetlight_key: '1', status: 'Active' },
      'uid-dev-2': { node_id: 'node002', streetlight_key: '2', status: 'Active' },
      'uid-dev-3': { node_id: 'node003', streetlight_key: '3', status: 'Active' },
      'uid-dev-4': { node_id: 'node004', streetlight_key: '4', status: 'Active' },
    },
    streetlight: {
      '1': { streetlight_id: 1, node_id: 'NODE-001', pole_number: 'P-001', barangay: 'Guadalupe', location: 'Pole 1', latitude: 10.32, longitude: 123.88, installation_date: '2026-01-01', status: 'Active', last_seen: '2026-12-03T00:00:00.000Z' },
      '2': { streetlight_id: 2, node_id: 'NODE-002', pole_number: 'P-002', barangay: 'Guadalupe', location: 'Pole 2', latitude: 10.321, longitude: 123.881, installation_date: '2026-01-01', status: 'Faulty', last_seen: '2026-12-03T00:00:00.000Z' },
      '3': { streetlight_id: 3, node_id: 'NODE-003', pole_number: 'P-003', barangay: 'Guadalupe', location: 'Pole 3', latitude: 10.322, longitude: 123.882, installation_date: '2026-01-01', status: 'Active', last_seen: '2026-12-03T00:00:00.000Z' },
      '4': { streetlight_id: 4, node_id: 'NODE-004', pole_number: 'P-004', barangay: 'Guadalupe', location: 'Pole 4', latitude: 10.323, longitude: 123.883, installation_date: '2026-01-01', status: 'Offline' },
    },
    sensor_reading: {
      '1': {
        r001: { reading_id: 'r001', streetlight_id: 1, current: 1.4, voltage: 12.1, ambient_light: 1, power_consumption: 16.94, light_status: 'ON', timestamp: '2026-12-03T00:00:00.000Z' },
      },
    },
    fault_report: {
      f_auto: { fault_id: 'f_auto', streetlight_id: 2, fault_type: 'Power Fault', severity: 'High', status: 'Pending', detected_at: '2026-12-03T00:00:00.000Z', description: 'Voltage below 3V' },
      f_manual: { fault_id: 'f_manual', streetlight_id: 1, fault_type: 'Wiring Damage', severity: 'Medium', status: 'Pending', detected_at: '2026-12-03T00:00:00.000Z', description: 'Loose conduit' },
    },
    maintenance_record: {
      m001: { maintenance_id: 'm001', fault_id: 'f_auto', streetlight_id: 2, user_id: 'u002', repair_status: 'In Progress', repair_date: '2026-12-03T00:10:00.000Z', acknowledged_at: '2026-12-03T00:05:00.000Z', remarks: 'Inspecting supply' },
    },
    notification: {
      n001: { notification_id: 'n001', fault_id: 'f_auto', user_id: 'u002', notification_type: 'Fault Alert', status: 'Unread', sent_at: '2026-12-03T00:01:00.000Z', message: 'Fault at P-002' },
      n002: { notification_id: 'n002', fault_id: 'f_auto', user_id: 'u004', notification_type: 'Fault Alert', status: 'Unread', sent_at: '2026-12-03T00:01:00.000Z', message: 'Fault at P-002' },
    },
    counter: { notification: 2 },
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
      '2026-12': { month: 'December', total_kwh: 12.5, cost: 170.0, nodes: { '1': { total_kwh: 12.5 } }, today: { '2026-12-03': 1.2 } },
    },
    audit_log: {
      a001: { actor: 'u000', action: 'SYSTEM_BOOT', timestamp: '2026-12-03T00:00:00.000Z' },
    },
    backend_state: { secret_cursor: 42 },
  };
  const r = await rtdb('PUT', '', { owner: true, body: seed });
  assert.equal(r.status, 200, `Seed failed: ${r.text}`);
}

before(async () => {
  const javaBin = findJava();
  const jarPath = findEmulatorJar();
  const port = await getFreePort();
  emulatorOrigin = `http://127.0.0.1:${port}`;

  emulatorProc = spawn(javaBin, [
    '-jar', jarPath,
    '--host', '127.0.0.1',
    '--port', String(port),
    '--project_id', 'luminagrid-cf8c4',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  // Wait for emulator HTTP readiness
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${emulatorOrigin}/.settings/rules.json?ns=${NS}`, {
        headers: { Authorization: 'Bearer owner' },
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(ready, 'RTDB Emulator did not become ready within 20s');

  const rulesRaw = fs.readFileSync(RULES_PATH, 'utf8');
  const putRules = await fetch(`${emulatorOrigin}/.settings/rules.json?ns=${NS}`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: rulesRaw,
  });
  assert.equal(putRules.status, 200, `Rules load rejected by emulator: ${await putRules.text()}`);
  await seedDatabase();
});

after(async () => {
  if (emulatorProc && !emulatorProc.killed) {
    emulatorProc.kill('SIGTERM');
  }
});

test('1. Default-deny: unauthenticated & deactivated users denied everywhere, backend_state denied to all clients', async () => {
  for (const p of ['streetlight', 'sensor_reading', 'fault_report', 'maintenance_record', 'user', 'authz', 'energy_monthly', 'system_config', 'audit_log', 'backend_state']) {
    assert.equal((await rtdb('GET', p)).status, 401, `Unauth GET ${p} must be 401`);
    assert.equal((await rtdb('GET', p, { token: TOK.deactivated })).status, 401, `Deactivated GET ${p} must be 401`);
  }
  for (const tok of [TOK.super, TOK.admin, TOK.elec, TOK.finance, TOK.dev1]) {
    assert.equal((await rtdb('GET', 'backend_state', { token: tok })).status, 401, 'backend_state must be denied');
    assert.equal((await rtdb('PUT', 'backend_state/x', { token: tok, body: 1 })).status, 401, 'backend_state write denied');
  }
});

test('2. Finance isolation: allowed streetlight/system_config/energy_monthly/own user; DENIED sensor_reading, fault_report, maintenance_record, all users', async () => {
  assert.equal((await rtdb('GET', 'streetlight', { token: TOK.finance })).status, 200);
  assert.equal((await rtdb('GET', 'system_config', { token: TOK.finance })).status, 200);
  assert.equal((await rtdb('GET', 'energy_monthly', { token: TOK.finance })).status, 200);
  assert.equal((await rtdb('GET', 'user/u003', { token: TOK.finance })).status, 200);

  // Security fix: Finance DENIED raw sensor_reading, fault_report, maintenance_record, user list, audit_log
  assert.equal((await rtdb('GET', 'sensor_reading', { token: TOK.finance })).status, 401);
  assert.equal((await rtdb('GET', 'sensor_reading/1', { token: TOK.finance })).status, 401);
  assert.equal((await rtdb('GET', 'fault_report', { token: TOK.finance })).status, 401);
  assert.equal((await rtdb('GET', 'maintenance_record', { token: TOK.finance })).status, 401);
  assert.equal((await rtdb('GET', 'user', { token: TOK.finance })).status, 401);
  assert.equal((await rtdb('GET', 'audit_log', { token: TOK.finance })).status, 401);
  assert.equal((await rtdb('PUT', 'energy_monthly/2026-12', { token: TOK.finance, body: { month: 'December', total_kwh: 0, cost: 0 } })).status, 401);
});

test('3. Electrician isolation: allowed sensor_reading/fault_report/maintenance; DENIED energy_monthly, streetlight delete/edit, cross-user notifications', async () => {
  assert.equal((await rtdb('GET', 'sensor_reading', { token: TOK.elec })).status, 200);
  assert.equal((await rtdb('GET', 'fault_report', { token: TOK.elec })).status, 200);
  assert.equal((await rtdb('GET', 'maintenance_record', { token: TOK.elec })).status, 200);
  assert.equal((await rtdb('GET', 'energy_monthly', { token: TOK.elec })).status, 401);

  // Security fix: Electrician CANNOT delete or mutate streetlight
  assert.equal((await rtdb('DELETE', 'streetlight/4', { token: TOK.elec })).status, 401);
  assert.equal((await rtdb('PATCH', 'streetlight/1', { token: TOK.elec, body: { status: 'Offline' } })).status, 401);

  // Security fix: Electrician CANNOT read or modify another user's notification
  assert.equal((await rtdb('GET', 'notification/n002', { token: TOK.elec })).status, 401);
  assert.equal((await rtdb('PATCH', 'notification/n002', { token: TOK.elec, body: { status: 'Read' } })).status, 401);
  assert.equal((await rtdb('PATCH', 'notification/n002', { token: TOK.elec, body: { message: 'tampered' } })).status, 401);

  // Allowed: Electrician can mark OWN notification Unread -> Read
  assert.equal((await rtdb('GET', 'notification', { token: TOK.elec, query: { orderBy: '"user_id"', equalTo: '"u002"' } })).status, 200);
  assert.equal((await rtdb('PATCH', 'notification/n001', { token: TOK.elec, body: { status: 'Read' } })).status, 200);
  // Denied: Read -> Unread rollback
  assert.equal((await rtdb('PATCH', 'notification/n001', { token: TOK.elec, body: { status: 'Unread' } })).status, 401);
});

test('4. Streetlight rules: admin/super metadata update & delete allowed; worker-owned status & last_seen protected from human overwrite', async () => {
  // Allowed: Admin creates new node with initial status='Offline' and no last_seen
  assert.equal((await rtdb('PUT', 'streetlight/5', {
    token: TOK.admin,
    body: { streetlight_id: 5, node_id: 'NODE-005', pole_number: 'P-005', barangay: 'Guadalupe', location: 'Pole 5', latitude: 10.324, longitude: 123.884, installation_date: '2026-12-03', status: 'Offline' },
  })).status, 200);

  // Denied: Admin tries to create a fake Active node or spoof last_seen
  assert.equal((await rtdb('PUT', 'streetlight/6', {
    token: TOK.admin,
    body: { streetlight_id: 6, node_id: 'NODE-006', pole_number: 'P-006', barangay: 'Guadalupe', location: 'Pole 6', latitude: 10.325, longitude: 123.885, installation_date: '2026-12-03', status: 'Active' },
  })).status, 401);

  // Allowed: Admin partial metadata update on existing Active node 1 (preserves status & last_seen)
  assert.equal((await rtdb('PATCH', 'streetlight/1', { token: TOK.admin, body: { location: 'Guadalupe Main St Pole 1' } })).status, 200);

  // Security fix: Admin/Super CANNOT overwrite worker-owned status or last_seen
  assert.equal((await rtdb('PATCH', 'streetlight/1', { token: TOK.admin, body: { status: 'Offline' } })).status, 401);
  assert.equal((await rtdb('PATCH', 'streetlight/1', { token: TOK.super, body: { status: 'Faulty' } })).status, 401);
  assert.equal((await rtdb('PATCH', 'streetlight/1', { token: TOK.admin, body: { last_seen: '2026-12-03T12:00:00.000Z' } })).status, 401);

  // Allowed: Admin deletes newly created test node 5
  assert.equal((await rtdb('DELETE', 'streetlight/5', { token: TOK.admin })).status, 200);
});

test('5. Admin privilege escalation FIXED: admin cannot create/modify/deactivate super or admin in user/ or authz/', async () => {
  // Denied: Admin creating another admin or super
  assert.equal((await rtdb('PUT', 'user/u090', {
    token: TOK.admin,
    body: { user_id: 'u090', auth_uid: 'uid-evil-adm', email: 'evil@test.local', first_name: 'E', last_name: 'V', role: 'admin', status: 'Active' },
  })).status, 401);
  assert.equal((await rtdb('PUT', 'authz/uid-evil-adm', {
    token: TOK.admin,
    body: { user_id: 'u090', role: 'admin', status: 'Active' },
  })).status, 401);
  assert.equal((await rtdb('PUT', 'authz/uid-evil-sup', {
    token: TOK.admin,
    body: { user_id: 'u091', role: 'super', status: 'Active' },
  })).status, 401);

  // Denied: Admin deactivating Super Admin
  assert.equal((await rtdb('PATCH', 'user/u000', { token: TOK.admin, body: { status: 'Deactivated' } })).status, 401);
  assert.equal((await rtdb('PATCH', 'authz/uid-super', { token: TOK.admin, body: { status: 'Deactivated' } })).status, 401);

  // Allowed: Admin creating electrician/finance and updating own profile
  assert.equal((await rtdb('PUT', 'user/u092', {
    token: TOK.admin,
    body: { user_id: 'u092', auth_uid: 'uid-new-elec', email: 'newelec@test.local', first_name: 'New', last_name: 'Elec', role: 'electrician', status: 'Active' },
  })).status, 200);
  assert.equal((await rtdb('PUT', 'authz/uid-new-elec', {
    token: TOK.admin,
    body: { user_id: 'u092', role: 'electrician', status: 'Active' },
  })).status, 200);
  assert.equal((await rtdb('PATCH', 'user/u001', { token: TOK.admin, body: { contact_number: '09179999999' } })).status, 200);

  // Allowed: Super creating admin, DENIED password field in RTDB
  assert.equal((await rtdb('PUT', 'user/u093', {
    token: TOK.super,
    body: { user_id: 'u093', auth_uid: 'uid-new-adm', email: 'newadm@test.local', first_name: 'New', last_name: 'Admin', role: 'admin', status: 'Active' },
  })).status, 200);
  assert.equal((await rtdb('PUT', 'user/u094', {
    token: TOK.super,
    body: { user_id: 'u094', auth_uid: 'uid-pw', email: 'pw@test.local', first_name: 'Pw', last_name: 'Bad', role: 'finance', status: 'Active', password: 'secret' },
  })).status, 401);
});

test('6. Fault & maintenance immutability: auto faults blocked from client resolve, acknowledged_at immutable, admin blocked from forging maintenance', async () => {
  // Security fix: Client cannot manually resolve automatic Power Fault
  assert.equal((await rtdb('PATCH', 'fault_report/f_auto', { token: TOK.elec, body: { status: 'Resolved', resolved_at: '2026-12-03T01:00:00.000Z' } })).status, 401);
  // Allowed: Electrician resolves manual Wiring Damage fault
  assert.equal((await rtdb('PATCH', 'fault_report/f_manual', { token: TOK.elec, body: { status: 'Resolved', resolved_at: '2026-12-03T01:00:00.000Z' } })).status, 200);
  // Denied: Admin cannot write fault_report or maintenance_record
  assert.equal((await rtdb('PATCH', 'fault_report/f_auto', { token: TOK.admin, body: { status: 'Resolved' } })).status, 401);
  assert.equal((await rtdb('PATCH', 'maintenance_record/m001', { token: TOK.admin, body: { repair_status: 'Completed' } })).status, 401);

  // Allowed: Electrician progresses repair_status + remarks + repair_date
  assert.equal((await rtdb('PATCH', 'maintenance_record/m001', {
    token: TOK.elec,
    body: { repair_status: 'Pending Parts', repair_date: '2026-12-03T01:05:00.000Z', remarks: 'Waiting for relay' },
  })).status, 200);

  // Security fix: acknowledged_at is immutable once set!
  assert.equal((await rtdb('PATCH', 'maintenance_record/m001', {
    token: TOK.elec,
    body: { acknowledged_at: '2020-01-01T00:00:00.000Z' },
  })).status, 401);
});

test('7. Device authz isolation (Nodes 1-4): create-only sensor_reading + own last_seen allowed; overwrite, cross-node write & cross-reads DENIED', async () => {
  const reading = { reading_id: 'r_emu_1', streetlight_id: 1, current: 1.35, voltage: 12.05, ambient_light: 1, power_consumption: 16.27, light_status: 'ON', timestamp: '2026-12-03T01:10:00.000Z' };

  // Device 1: own mapping read OK, own telemetry create OK, own last_seen OK
  assert.equal((await rtdb('GET', 'device_authz/uid-dev-1', { token: TOK.dev1 })).status, 200);
  assert.equal((await rtdb('PUT', 'sensor_reading/1/r_emu_1', { token: TOK.dev1, body: reading })).status, 200);
  assert.equal((await rtdb('PUT', 'streetlight/1/last_seen', { token: TOK.dev1, body: '2026-12-03T01:10:00.000Z' })).status, 200);

  // Device 1: duplicate overwrite DENIED (create-only!)
  assert.equal((await rtdb('PUT', 'sensor_reading/1/r_emu_1', { token: TOK.dev1, body: reading })).status, 401);

  // Device 1: cross-node write DENIED (SID 2, 3, 4) & cross-device mapping read DENIED
  assert.equal((await rtdb('PUT', 'sensor_reading/2/r_emu_x', { token: TOK.dev1, body: { ...reading, streetlight_id: 2 } })).status, 401);
  assert.equal((await rtdb('PUT', 'streetlight/2/last_seen', { token: TOK.dev1, body: '2026-12-03T01:10:00.000Z' })).status, 401);
  assert.equal((await rtdb('GET', 'device_authz/uid-dev-2', { token: TOK.dev1 })).status, 401);
  assert.equal((await rtdb('GET', 'streetlight/1/last_seen', { token: TOK.dev1 })).status, 401);
  assert.equal((await rtdb('PATCH', 'streetlight/1', { token: TOK.dev1, body: { status: 'Active' } })).status, 401);

  // Devices 2, 3, 4: own telemetry create + own last_seen OK (including node 4 which had no initial last_seen!)
  for (const [sid, tok] of [['2', TOK.dev2], ['3', TOK.dev3], ['4', TOK.dev4]]) {
    assert.equal((await rtdb('PUT', `sensor_reading/${sid}/r_emu_${sid}`, { token: tok, body: { ...reading, reading_id: `r_emu_${sid}`, streetlight_id: Number(sid) } })).status, 200);
    assert.equal((await rtdb('PUT', `streetlight/${sid}/last_seen`, { token: tok, body: '2026-12-03T01:10:00.000Z' })).status, 200);
  }
});

test('8. Audit log & counter rules: audit_log read-only for super/admin; client writes, forgery, modification, deletion & cross-role reads denied; counter strictly +1', async () => {
  // Read isolation: super & admin allowed; electrician, finance, deactivated, and all 4 device accounts denied
  assert.equal((await rtdb('GET', 'audit_log', { token: TOK.super })).status, 200);
  assert.equal((await rtdb('GET', 'audit_log', { token: TOK.admin })).status, 200);
  assert.equal((await rtdb('GET', 'audit_log', { token: TOK.elec })).status, 401);
  assert.equal((await rtdb('GET', 'audit_log', { token: TOK.finance })).status, 401);
  assert.equal((await rtdb('GET', 'audit_log', { token: TOK.deactivated })).status, 401);
  for (const devTok of [TOK.dev1, TOK.dev2, TOK.dev3, TOK.dev4]) {
    assert.equal((await rtdb('GET', 'audit_log', { token: devTok })).status, 401);
  }

  // Client create & forgery denied across ALL roles & device accounts (trusted backend Admin SDK only)
  const forgedEntry = {
    timestamp: Date.now(),
    actor_uid: 'uid-super',
    actor_user_id: 'u000',
    actor_name: 'Spoofed Super',
    actor_role: 'super',
    action: 'deleted',
    entity_type: 'User',
    entity_id: 'u001',
    summary: 'Forged client audit record',
  };
  for (const tok of [TOK.super, TOK.admin, TOK.elec, TOK.finance, TOK.deactivated, TOK.dev1, TOK.dev2, TOK.dev3, TOK.dev4]) {
    assert.equal((await rtdb('PUT', 'audit_log/a999', { token: tok, body: forgedEntry })).status, 401);
    assert.equal((await rtdb('PATCH', 'audit_log/a001', { token: tok, body: { action: 'TAMPERED' } })).status, 401);
    assert.equal((await rtdb('DELETE', 'audit_log/a001', { token: tok })).status, 401);
    assert.equal((await rtdb('DELETE', 'audit_log', { token: tok })).status, 401);
  }

  assert.equal((await rtdb('PUT', 'counter/notification', { token: TOK.elec, body: 3 })).status, 200);
  assert.equal((await rtdb('PUT', 'counter/notification', { token: TOK.elec, body: 5 })).status, 401);
  assert.equal((await rtdb('PUT', 'counter/notification', { token: TOK.elec, body: 2 })).status, 401);
});

test('9. Profile self-edit, system_config, and admin notification message refresh work without privilege escalation', async () => {
  // Finance & electrician can edit own contact_number, CANNOT escalate own role or status
  assert.equal((await rtdb('PATCH', 'user/u003', { token: TOK.finance, body: { contact_number: '09173334444' } })).status, 200);
  assert.equal((await rtdb('PATCH', 'user/u003', { token: TOK.finance, body: { role: 'super' } })).status, 401);
  assert.equal((await rtdb('PATCH', 'user/u003', { token: TOK.finance, body: { status: 'Deactivated' } })).status, 401);
  // Finance CANNOT edit another user
  assert.equal((await rtdb('PATCH', 'user/u002', { token: TOK.finance, body: { contact_number: '09170001111' } })).status, 401);

  // Admin can update system_config; electrician & finance DENIED
  assert.equal((await rtdb('PATCH', 'system_config', { token: TOK.admin, body: { heartbeat_timeout_minutes: 5 } })).status, 200);
  assert.equal((await rtdb('PATCH', 'system_config', { token: TOK.elec, body: { heartbeat_timeout_minutes: 5 } })).status, 401);
  assert.equal((await rtdb('PATCH', 'system_config', { token: TOK.finance, body: { energy_rate_per_kwh: 1 } })).status, 401);

  // Admin can refresh Fault Alert message after node rename; cannot alter status or sent_at
  assert.equal((await rtdb('PATCH', 'notification/n002', { token: TOK.admin, body: { message: 'Fault at NODE-002 (P-002)' } })).status, 200);
  assert.equal((await rtdb('PATCH', 'notification/n002', { token: TOK.admin, body: { status: 'Read' } })).status, 401);
});
