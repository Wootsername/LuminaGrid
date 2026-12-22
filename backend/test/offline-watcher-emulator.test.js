'use strict';

// ============================================================
// LuminaGrid — Phase 2D Real Firebase RTDB Emulator Integration
// Tests for Offline Watcher + Embedded Workers + Management API
// ------------------------------------------------------------
// Spawns firebase-database-emulator-v4.11.2.jar on a dedicated
// free loopback port using synthetic namespace demo-luminagrid-stage10.
// Zero network access to production Firebase.
// ============================================================

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { openEmulator, PROJECT } = require('../../docs/deployment/phase60/stage10-runtime/emulator-firebase.cjs');
const { qualifyReceipt } = require('../../docs/deployment/phase60/stage10-runtime/stage10-workers.cjs');
const { sweepOfflineNodes } = require('../offline-watcher');
const { createAuditHealthService } = require('../services/audit-health-service');

const NOW = Date.parse('2026-12-16T08:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));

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

function makeReading(sid, tsMs, overrides = {}) {
  const readingId = overrides.reading_id || `r_${Math.floor(tsMs / 1000)}_${sid}a2b3c4d`;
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

let emulatorProc = null;
let emulatorPort = null;
let emu = null;
let watcherEmu = null;
let apiEmu = null;
let tmpLogDir = null;

async function putSeed(data) {
  const res = await fetch(`http://127.0.0.1:${emulatorPort}/.json?ns=${PROJECT}`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(res.status, 200, `Seed PUT failed: ${await res.text()}`);
}

function baseSeed() {
  return {
    streetlight: {
      '1': { streetlight_id: 1, node_id: 'node001', pole_number: 'P-001', barangay: 'Guadalupe', location: 'Pole 1', latitude: 10.32, longitude: 123.88, installation_date: '2026-01-01', status: 'Active', last_seen: iso(NOW - 15 * 60_000) },
      '2': { streetlight_id: 2, node_id: 'node002', pole_number: 'P-002', barangay: 'Guadalupe', location: 'Pole 2', latitude: 10.321, longitude: 123.881, installation_date: '2026-01-01', status: 'Active', last_seen: iso(NOW - 10_000) },
      '3': { streetlight_id: 3, node_id: 'node003', pole_number: 'P-003', barangay: 'Guadalupe', location: 'Pole 3', latitude: 10.322, longitude: 123.882, installation_date: '2026-01-01', status: 'Active', last_seen: iso(NOW - 10_000) },
      '4': { streetlight_id: 4, node_id: 'node004', pole_number: 'P-004', barangay: 'Guadalupe', location: 'Pole 4', latitude: 10.323, longitude: 123.883, installation_date: '2026-01-01', status: 'Faulty', last_seen: iso(NOW - 15 * 60_000) },
    },
    user: {
      u000: { user_id: 'u000', auth_uid: 'uid-super', email: 'super@test.local', first_name: 'Super', last_name: 'Admin', role: 'super', status: 'Active' },
      u002: { user_id: 'u002', auth_uid: 'uid-elec', email: 'elec@test.local', first_name: 'Juan', last_name: 'Elec', role: 'electrician', status: 'Active' },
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
    fault_report: {
      f501: {
        fault_id: 'f501', streetlight_id: 4, fault_type: 'Bulb Fault', severity: 'Medium',
        status: 'Pending', detected_at: iso(NOW - 20 * 60_000), resolved_at: null,
      },
    },
    counter: { fault: 501, notification: 0 },
    backend_state: {
      fault: {
        nodes: {
          '1': { phase: 'applied', sequence: 1, event_key: '1|1' },
          '2': { phase: 'applied', sequence: 1, event_key: '2|1' },
          '3': { phase: 'applied', sequence: 1, event_key: '3|1' },
          '4': { phase: 'applied', sequence: 1, event_key: '4|1' },
        },
        events: {
          '1|1': { status: 'applied', sid: '1', sequence: 1, faults: [], resolve_ids: [], notifications: [], desired_status: 'Active', started_at: iso(NOW - 1800_000), applied_at: iso(NOW - 1800_000) },
          '2|1': { status: 'applied', sid: '2', sequence: 1, faults: [], resolve_ids: [], notifications: [], desired_status: 'Active', started_at: iso(NOW - 1800_000), applied_at: iso(NOW - 1800_000) },
          '3|1': { status: 'applied', sid: '3', sequence: 1, faults: [], resolve_ids: [], notifications: [], desired_status: 'Active', started_at: iso(NOW - 1800_000), applied_at: iso(NOW - 1800_000) },
          '4|1': { status: 'applied', sid: '4', sequence: 1, faults: [], resolve_ids: [], notifications: [], desired_status: 'Faulty', started_at: iso(NOW - 1200_000), applied_at: iso(NOW - 1200_000) },
        },
      },
      energy: {},
    },
  };
}

function makeLedger() {
  const plans = new Map();
  const proofs = new Map();
  return {
    plans,
    proofs,
    savePlan(seq, plan) { plans.set(seq, clone(plan)); },
    verifyWorker(seq, proof) { proofs.set(seq, clone(proof)); },
  };
}

async function deliverAndQualify(ledger, seq, sid, row, nowMs) {
  await emu.db.ref().update({
    [`sensor_reading/${sid}/${row.reading_id}`]: row,
    [`streetlight/${sid}/last_seen`]: row.timestamp,
  });
  const entry = { seq, sid: String(sid), row: clone(row), plan: null };
  const gate = { readOnly: false, now: () => nowMs, touchShared() {}, check() {} };
  const ac = new AbortController();
  return qualifyReceipt({
    entry,
    store: ledger,
    firebase: emu,
    gate,
    signal: ac.signal,
    checkpoint: async () => {},
  });
}

before(async () => {
  const javaBin = findJava();
  const jarPath = findEmulatorJar();
  emulatorPort = await getFreePort();
  tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-2d-emu-'));

  emulatorProc = spawn(javaBin, [
    '-jar', jarPath,
    '--host', '127.0.0.1',
    '--port', String(emulatorPort),
    '--project_id', PROJECT,
  ], { stdio: 'ignore' });

  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${emulatorPort}/.settings/rules.json?ns=${PROJECT}`, {
        headers: { Authorization: 'Bearer owner' },
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(ready, 'RTDB Emulator did not start within 20s');
  emu = openEmulator(emulatorPort);
  watcherEmu = openEmulator(emulatorPort);
  apiEmu = openEmulator(emulatorPort);
});

after(async () => {
  try { await emu?.close(); } catch (_) {}
  try { await watcherEmu?.close(); } catch (_) {}
  try { await apiEmu?.close(); } catch (_) {}
  if (emulatorProc && !emulatorProc.killed) emulatorProc.kill('SIGTERM');
  if (tmpLogDir) fs.rmSync(tmpLogDir, { recursive: true, force: true });
});

test('EMU1. Real RTDB Emulator: concurrent 4-node Offline Watcher + qualifyReceipt (Bulb Fault, Energy, API heartbeat) with zero integrity violations', async () => {
  await putSeed(baseSeed());
  const ledger = makeLedger();
  const audit = createAuditHealthService({ db: apiEmu.db, logDir: tmpLogDir });
  const watcherAudit = createAuditHealthService({ db: watcherEmu.db, logDir: tmpLogDir });

  // Bootstrap Node 3 energy baseline first
  const r3Base = makeReading('3', NOW - 30_000, { reading_id: 'r_900001_3333aaaa', voltage: 12.0, current: 1.5, power_consumption: 18.0 });
  const p3Base = await deliverAndQualify(ledger, 1, '3', r3Base, NOW - 30_000);
  assert.equal(p3Base.status, 'Active');

  // Concurrently run across THREE SEPARATE Firebase SDK clients (mirroring 3 real OS processes):
  //   1) Offline Watcher sweeping all 4 nodes (Nodes 1 & 4 timed out; Node 4 has Pending Bulb Fault!)
  //   2) Embedded qualifyReceipt on Node 2 (Bulb Fault) followed by Node 3 (Energy integration)
  //   3) Management API backend_health heartbeat write
  const r2Fault = makeReading('2', NOW, { reading_id: 'r_900031_2222bbbb', voltage: 12.1, current: 0.0, power_consumption: 0.0, light_status: 'OFF' });
  const r3Energy = makeReading('3', NOW, { reading_id: 'r_900031_3333cccc', voltage: 12.0, current: 1.5, power_consumption: 18.0, light_status: 'ON' });

  const [watchRes, qResult, hbResult] = await Promise.all([
    sweepOfflineNodes({ db: watcherEmu.db, sids: ['1', '2', '3', '4'], nowMs: NOW, audit: watcherAudit }),
    (async () => {
      const p2 = await deliverAndQualify(ledger, 2, '2', r2Fault, NOW);
      const p3 = await deliverAndQualify(ledger, 3, '3', r3Energy, NOW);
      return { p2, p3 };
    })(),
    audit.publishHeartbeat('api_server', { host: '127.0.0.1', port: 8787 }),
  ]);

  assert.equal(watchRes.actions, 2, `Only timed-out Nodes 1 & 4 must be transitioned by Offline Watcher: ${JSON.stringify(watchRes)}`);
  assert.equal(qResult.p2.status, 'Faulty');
  assert.equal(qResult.p3.status, 'Active');
  assert.equal(qResult.p3.months['2026-12'].sidKwh, 0.00015);
  assert.equal(hbResult.status, 'healthy');

  const root = await emu.read('');
  assert.equal(root.streetlight['1'].status, 'Offline');
  assert.equal(root.streetlight['2'].status, 'Faulty');
  assert.equal(root.streetlight['3'].status, 'Active');
  assert.equal(root.streetlight['4'].status, 'Offline');
  // Node 4's pre-existing Bulb Fault f501 MUST remain Pending!
  assert.equal(root.fault_report.f501.status, 'Pending');
  // Nodes 1 & 4 each have exactly 1 Pending Node Offline fault; Node 2 has 1 Pending Bulb Fault
  const pendingFaults = Object.values(root.fault_report).filter((f) => f.status === 'Pending');
  assert.equal(pendingFaults.filter((f) => String(f.streetlight_id) === '1' && f.fault_type === 'Node Offline').length, 1);
  assert.equal(pendingFaults.filter((f) => String(f.streetlight_id) === '4' && f.fault_type === 'Node Offline').length, 1);
  assert.equal(pendingFaults.filter((f) => String(f.streetlight_id) === '2' && f.fault_type === 'Bulb Fault').length, 1);
  assert.equal(pendingFaults.filter((f) => String(f.streetlight_id) === '4' && f.fault_type === 'Bulb Fault').length, 1);
  // Zero phase='pending' orphans anywhere
  for (const sid of ['1', '2', '3', '4']) {
    assert.equal(root.backend_state.fault.nodes[sid].phase, 'applied');
  }
});

test('EMU2. Real RTDB Emulator: offline Node 4 reconnects during daylight (preserves Bulb Fault), then healthy night (resolves Bulb Fault)', async () => {
  await putSeed(baseSeed());
  const ledger = makeLedger();

  // Step 1: Offline Watcher marks Node 4 Offline (preserving Bulb Fault f501)
  const w1 = await sweepOfflineNodes({ db: emu.db, sids: ['4'], nowMs: NOW });
  assert.equal(w1.actions, 1);

  // Step 2: Node 4 reconnects in daylight -> Node Offline resolves, Bulb Fault f501 stays Pending, status -> Faulty
  const tDay = NOW + 30_000;
  const rDay = makeReading('4', tDay, { reading_id: 'r_900060_4444dddd', ambient_light: 0, voltage: 12.1, current: 0.0, power_consumption: 0.0, light_status: 'OFF' });
  const pDay = await deliverAndQualify(ledger, 1, '4', rDay, tDay);
  assert.equal(pDay.status, 'Faulty');
  let root = await emu.read('');
  assert.equal(root.fault_report.f501.status, 'Pending', 'Daylight must preserve Bulb Fault');
  assert.equal(Object.values(root.fault_report).filter((f) => f.fault_type === 'Node Offline' && f.status === 'Pending').length, 0);

  // Step 3: Node 4 sends healthy nighttime telemetry -> Bulb Fault f501 resolves, status -> Active
  const tNight = tDay + 30_000;
  const rNight = makeReading('4', tNight, { reading_id: 'r_900090_4444eeee', ambient_light: 1, voltage: 12.2, current: 1.35, power_consumption: 16.47, light_status: 'ON' });
  const pNight = await deliverAndQualify(ledger, 2, '4', rNight, tNight);
  assert.equal(pNight.status, 'Active');
  root = await emu.read('');
  assert.equal(root.fault_report.f501.status, 'Resolved');
  assert.equal(root.streetlight['4'].status, 'Active');
});

test('EMU3. Real RTDB Emulator: two concurrent Offline Watcher instances serialize cleanly with zero duplicates', async () => {
  await putSeed(baseSeed());
  const [r1, r2] = await Promise.all([
    sweepOfflineNodes({ db: watcherEmu.db, sids: ['1', '4'], nowMs: NOW }),
    sweepOfflineNodes({ db: apiEmu.db, sids: ['1', '4'], nowMs: NOW }),
  ]);
  assert.equal(r1.actions + r2.actions, 2, `Exactly 2 total offline transitions across both concurrent watchers: r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`);
  const root = await emu.read('');
  const offlineFaults = Object.values(root.fault_report).filter((f) => f.fault_type === 'Node Offline');
  assert.equal(offlineFaults.length, 2);
});
