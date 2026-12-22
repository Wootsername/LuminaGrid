'use strict';

// LuminaGrid — Phase 24 Isolated Firebase Emulator Vertical Slice,
// Frontend Hosting Audit, and Multi-Node Pilot (Nodes 1-4 / Node 5 Rejection) Suite.
//
// ZERO live production Firebase writes. Runs strictly against local loopback
// Java Firebase RTDB Emulator (firebase-database-emulator-v4.11.2.jar) with the
// exact published /device_authz Security Rules.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { createRequire } = require('node:module');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { after, before, beforeEach, test } = require('node:test');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '../../..');
const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const loadPhase7 = createRequire(path.join(phase7Dir, 'package.json'));
const protocol = require(path.join(phase7Dir, 'src/protocol.cjs'));
const { Ledger } = require(path.join(phase7Dir, 'src/ledger.cjs'));
const { Engine } = require(path.join(phase7Dir, 'src/engine.cjs'));
const sdk = loadPhase7('firebase/database');
const { initializeTestEnvironment } = loadPhase7('@firebase/rules-unit-testing');

const { startPhase22nIngressRuntime } = require('../src/run-phase22n-ingress.cjs');
const {
  createDeviceAuthzTokenSession,
  createPhase22FirebaseStorageAdapter,
  validateReadingAgainstProductionRules,
} = require('../src/phase22-ingestion-backend.cjs');
const faultService = require('../../fault-service.js');
const energyService = require('../../energy-service.js');

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

const PROJECT = 'demo-luminagrid-phase24-slice';
const HOST = '127.0.0.1';
const TEMP_ROOT = fs.realpathSync(os.tmpdir());

const PUBLISHED_DEVICE_AUTHZ_RULES = JSON.stringify({
  rules: {
    '.read': false,
    '.write': false,
    system_config: {
      '.read': "auth != null && root.child('authz').child(auth.uid).child('status').val() == 'Active'",
    },
    fault_report: {
      '.read': "auth != null && root.child('authz').child(auth.uid).child('status').val() == 'Active'",
    },
    streetlight: {
      '.read': "auth != null && root.child('authz').child(auth.uid).child('status').val() == 'Active'",
      $sid: {
        last_seen: {
          '.write': "auth != null && newData.exists() && root.child('device_authz').child(auth.uid).child('status').val() == 'Active' && root.child('device_authz').child(auth.uid).child('streetlight_key').val() == $sid && root.child('streetlight').child($sid).exists()",
          '.validate': 'newData.isString()',
        },
      },
    },
    sensor_reading: {
      '.read': "auth != null && root.child('authz').child(auth.uid).child('status').val() == 'Active'",
      $sid: {
        $rid: {
          '.write': "auth != null && !data.exists() && newData.exists() && root.child('device_authz').child(auth.uid).child('status').val() == 'Active' && root.child('device_authz').child(auth.uid).child('streetlight_key').val() == $sid && root.child('streetlight').child($sid).exists()",
          '.validate': "newData.hasChildren(['current','voltage','ambient_light','power_consumption','timestamp'])",
          current: { '.validate': 'newData.isNumber()' },
          voltage: { '.validate': 'newData.isNumber()' },
          ambient_light: { '.validate': 'newData.isNumber()' },
          power_consumption: { '.validate': 'newData.isNumber()' },
          light_status: { '.validate': "newData.val() == 'ON' || newData.val() == 'OFF'" },
          timestamp: { '.validate': 'newData.isString()' },
          reading_id: { '.validate': 'newData.isString()' },
          streetlight_id: { '.validate': 'newData.isString() || newData.isNumber()' },
          $other: { '.validate': false },
        },
      },
    },
  },
}, null, 2);

const FIVE_GUADALUPE_STREETLIGHTS = {
  '1': { streetlight_id: 1, node_id: 'NODE-001', pole_number: 'P-001', barangay: 'Guadalupe', location: 'Vicente Rama Ave #1', latitude: 10.32430, longitude: 123.88345, status: 'Active' },
  '2': { streetlight_id: 2, node_id: 'NODE-002', pole_number: 'P-002', barangay: 'Guadalupe', location: 'Vicente Rama Ave #2', latitude: 10.32286, longitude: 123.88388, status: 'Offline' },
  '3': { streetlight_id: 3, node_id: 'NODE-003', pole_number: 'P-003', barangay: 'Guadalupe', location: 'Vicente Rama Ave #3', latitude: 10.32214, longitude: 123.88402, status: 'Offline' },
  '4': { streetlight_id: 4, node_id: 'NODE-004', pole_number: 'P-004', barangay: 'Guadalupe', location: 'Vicente Rama Ave #4', latitude: 10.31548, longitude: 123.88550, status: 'Offline' },
  '5': { streetlight_id: 5, node_id: 'NODE-005', pole_number: 'P-005', barangay: 'Guadalupe', location: 'Demo Record Only', latitude: 10.31890, longitude: 123.88460, status: 'Offline' },
};

let sandbox;
let emulator;
let emulatorPort;
let testEnv;

async function assignPort() {
  const srv = net.createServer().listen(0, HOST);
  await once(srv, 'listening');
  const { port } = srv.address();
  await new Promise((resolve, reject) => srv.close(err => err ? reject(err) : resolve()));
  return port;
}

async function asAdmin(fn) {
  let out;
  await testEnv.withSecurityRulesDisabled(async ctx => {
    out = await fn(ctx.database());
  });
  return out;
}

function makeUnsignedEmulatorJwt(uid) {
  const nowSec = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const c = Buffer.from(JSON.stringify({
    aud: PROJECT,
    iss: `https://securetoken.google.com/${PROJECT}`,
    sub: uid,
    user_id: uid,
    iat: nowSec,
    exp: nowSec + 3600,
  })).toString('base64url');
  return `${h}.${c}.`;
}

function postLoopback(port, reqPath, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST,
      port,
      path: reqPath,
      method: 'POST',
      headers: { ...headers, 'content-length': String(Buffer.byteLength(bodyStr, 'utf8')) },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    req.on('error', reject);
    req.end(bodyStr);
  });
}

function signRequest(keyBuf, reqPath, deviceId, keyId, ts, nonce, reqId, bodyStr) {
  const meta = {
    method: 'POST',
    path: reqPath,
    audience: protocol.AUDIENCE,
    deviceId,
    keyId,
    version: '1',
    timestamp: ts,
    nonce,
    requestId: reqId,
  };
  const sig = protocol.mac(keyBuf, meta, protocol.sha(Buffer.from(bodyStr, 'utf8')));
  return {
    'content-type': 'application/json',
    'x-lg-device-id': deviceId,
    'x-lg-key-id': keyId,
    'x-lg-key-version': '1',
    'x-lg-timestamp': ts,
    'x-lg-nonce': nonce,
    'x-lg-request-id': reqId,
    'x-lg-signature': sig,
    'x-forwarded-proto': 'https',
    'x-forwarded-for': '203.0.113.10',
    'cf-connecting-ip': '203.0.113.10',
    'cf-ray': 'test-MNL',
  };
}

// Bridges the original browser dashboard scripts directly to live RTDB Emulator snapshots.
function createOriginalDashboardHarness({ readEmulatorPath, nowMs, pageOrigin = 'https://luminagrid-cf8c4.web.app' }) {
  const readJs = name => fs.readFileSync(path.join(repoRoot, 'js', `${name}.js`), 'utf8');
  const html = fs.readFileSync(path.join(repoRoot, 'dashboard.html'), 'utf8');
  const elements = {};
  for (const [, id] of html.matchAll(/id="([^"]+)"/g)) {
    let text = '';
    let markup = '';
    const classes = new Set();
    elements[id] = {
      style: {},
      className: '',
      disabled: false,
      classList: {
        add(...v) { v.forEach(x => classes.add(x)); },
        remove(...v) { v.forEach(x => classes.delete(x)); },
        contains(v) { return classes.has(v); },
      },
      addEventListener() {},
      set textContent(v) { text = String(v); markup = text; },
      get textContent() { return text; },
      set innerHTML(v) { markup = String(v); text = markup.replace(/<[^>]*>/g, ''); },
      get innerHTML() { return markup; },
    };
  }

  const db = {
    ref(p) {
      const q = { path: p, order: null, min: null, max: null, limit: null };
      const refObj = {
        orderByChild(v) { q.order = v; return refObj; },
        startAt(v) { q.min = v; return refObj; },
        endAt(v) { q.max = v; return refObj; },
        limitToLast(v) { q.limit = v; return refObj; },
        async once() {
          let val = await readEmulatorPath(q.path);
          if (q.order && val && typeof val === 'object') {
            const entries = Object.entries(val).filter(([, r]) =>
              typeof r?.[q.order] === 'string' &&
              r[q.order] >= q.min &&
              r[q.order] <= q.max);
            entries.sort(([ka, a], [kb, b]) => {
              const av = a[q.order];
              const bv = b[q.order];
              return av < bv ? -1 : av > bv ? 1 : ka < kb ? -1 : ka > kb ? 1 : 0;
            });
            val = Object.fromEntries(entries.slice(-q.limit));
          }
          return { val: () => val, exists: () => val !== null && val !== undefined };
        },
        on() { throw new Error('Unexpected RTDB listener'); },
        set() { throw new Error('Unexpected RTDB write from dashboard'); },
        update() { throw new Error('Unexpected RTDB write from dashboard'); },
        transaction() { throw new Error('Unexpected RTDB write from dashboard'); },
      };
      return refObj;
    },
  };

  const markerList = [];
  const L = {
    map: () => ({ setView() { return this; }, fitBounds() {}, flyTo() {} }),
    tileLayer: () => ({ addTo() {} }),
    divIcon: v => v,
    latLngBounds: () => ({ pad() { return this; } }),
    marker(coords, options) {
      const m = {
        coords,
        icon: options.icon,
        callbacks: {},
        addTo() { return this; },
        bindPopup(h) { this.popup = h; return this; },
        on(ev, cb) { this.callbacks[ev] = cb; return this; },
        setIcon(ic) { this.icon = ic; },
        setPopupContent(h) { this.popup = h; },
        openPopup() {},
        remove() { this.removed = true; },
      };
      markerList.push(m);
      return m;
    },
  };

  const clock = { now: nowMs };
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.now])); }
    static now() { return clock.now; }
  }

  const parsedOrigin = new URL(pageOrigin);
  let previewFetchCalls = 0;
  const errors = [];
  const intervals = [];
  const win = {
    location: { protocol: parsedOrigin.protocol, hostname: parsedOrigin.hostname, href: `${pageOrigin}/dashboard.html` },
    fetch: async () => { previewFetchCalls++; throw new Error('Should not fetch local 127.0.0.1 preview from hosted origin'); },
  };
  const context = vm.createContext({
    db,
    L,
    Date: FixedDate,
    window: win,
    location: win.location,
    fetch: win.fetch,
    document: {
      readyState: 'complete',
      getElementById(id) {
        return elements[id] || null;
      },
      addEventListener() {},
    },
    console: { ...console, error(...a) { errors.push(a); }, log() {} },
    setInterval(fn, ms) { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval() {},
  });
  win.document = context.document;
  win.setInterval = context.setInterval;
  win.clearInterval = context.clearInterval;

  vm.runInContext(readJs('utils'), context);
  vm.runInContext('requireRole = () => "admin"; paintUserChip = wireLogout = gateNavByRole = () => {};', context);
  vm.runInContext(readJs('telemetry-time'), context);
  vm.runInContext(`${readJs('data-service')}\nglobalThis.DataService = DataService;`, context);
  vm.runInContext(readJs('engineering-preview'), context);
  return {
    elements,
    markerList,
    errors,
    clock,
    intervals,
    getPreviewFetchCalls: () => previewFetchCalls,
    async loadDashboard() {
      await vm.runInContext(readJs('dashboard'), context);
      assert.deepEqual(errors, []);
    },
    async selectNode(sid) {
      await context.showNodeDetail(String(sid));
      assert.deepEqual(errors, []);
    },
    async refreshPoll() {
      assert.ok(intervals.length >= 1, 'Expected dashboard polling interval');
      await intervals[0].fn();
      assert.deepEqual(errors, []);
    },
  };
}

before(async () => {
  sandbox = fs.mkdtempSync(path.join(TEMP_ROOT, 'LuminaGrid-Phase24-Slice-'));
  const java = 'C:/Program Files/Android/openjdk/jdk-21.0.8/bin/java.exe';
  const jar = path.join(os.tmpdir(), 'LuminaGrid-Phase6-Emulators/firebase-database-emulator-v4.11.2.jar');
  assert.ok(fs.existsSync(java) && fs.existsSync(jar), 'Cached JDK and local RTDB emulator JAR required');

  emulatorPort = await assignPort();
  emulator = spawn(
    java,
    ['-jar', jar, '--host', HOST, '--port', String(emulatorPort), '--single_project_mode', 'Error'],
    {
      cwd: sandbox,
      stdio: 'ignore',
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, TEMP: sandbox, TMP: sandbox },
    },
  );
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`http://${HOST}:${emulatorPort}/.json?ns=${PROJECT}`, { signal: AbortSignal.timeout(300) });
      testEnv = await initializeTestEnvironment({
        projectId: PROJECT,
        database: { host: HOST, port: emulatorPort, rules: PUBLISHED_DEVICE_AUTHZ_RULES },
      });
      return;
    } catch (err) {
      if (err.name !== 'TimeoutError' && err.cause?.code !== 'ECONNREFUSED') throw err;
      await sleep(100);
    }
  }
  throw new Error('Timed out waiting for local RTDB emulator');
});

beforeEach(async () => {
  await testEnv.clearDatabase();
  await asAdmin(async db => {
    await sdk.set(sdk.ref(db, '/'), {
      authz: {
        'admin-user': { status: 'Active', role: 'admin' },
      },
      system_config: {
        heartbeat_timeout_minutes: 10,
      },
      fault_report: {},
      streetlight: FIVE_GUADALUPE_STREETLIGHTS,
      device_authz: {
        'device-node001': { status: 'Active', streetlight_key: '1', node_id: 'node001' },
        'device-node002': { status: 'Active', streetlight_key: '2', node_id: 'node002' },
        'device-node003': { status: 'Active', streetlight_key: '3', node_id: 'node003' },
        'device-node004': { status: 'Active', streetlight_key: '4', node_id: 'node004' },
      },
    });
  });
});

after(async () => {
  try { await testEnv?.cleanup(); } catch {}
  if (emulator && emulator.exitCode === null) {
    const exited = once(emulator, 'close').catch(() => {});
    try { emulator.kill(); } catch {}
    await Promise.race([exited, sleep(1500)]);
  }
  if (sandbox && fs.existsSync(sandbox)) {
    try { fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('1. Priority E+C: Locked Node 1 telemetry -> RTDB Emulator -> Original Dashboard (5 markers, P-001 detail, independent connection/lamp/fault, hosted origin safe)', async () => {
  const keyHex = crypto.randomBytes(32).toString('hex');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const hmacFile = path.join(sandbox, 'slice-hmac.hex');
  const receiptLog = path.join(sandbox, 'slice-receipts.jsonl');
  const ledgerPath = path.join(sandbox, 'slice.sqlite');
  fs.writeFileSync(hmacFile, keyHex, 'utf8');

  const rt = await startPhase22nIngressRuntime({
    mode: 'live-node1',
    port: 0,
    hmacFile,
    receiptLog,
    ledgerPath,
    allowLiveProductionWrites: false,
    emulatorPort,
    emulatorProjectId: PROJECT,
  });

  try {
    const baseMs = Date.now() - 20_000;
    const tOn1 = new Date(baseMs).toISOString();
    const tOn2 = new Date(baseMs + 10_000).toISOString();
    const tOff1 = new Date(baseMs + 14_000).toISOString();
    const tOff2 = new Date(baseMs + 18_000).toISOString();

    // Locked Priority A Node 1 Night ON readings (11.40 V, 1.72 A, 19.65 W)
    const reqOn1 = crypto.randomBytes(16).toString('hex');
    const nonceOn1 = crypto.randomBytes(16).toString('hex');
    const bodyOn1 = protocol.canonicalPayload({
      current: 1.72,
      voltage: 11.40,
      ambient_light: 1,
      power_consumption: 19.65,
      light_status: 'ON',
      timestamp: tOn1,
      reading_id: 'r_2401_0001',
      streetlight_id: 1,
    });
    const hdrsOn1 = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1', tOn1, nonceOn1, reqOn1, bodyOn1);
    const r1 = await postLoopback(rt.addr.port, protocol.PATH, hdrsOn1, bodyOn1);
    assert.equal(r1.status, 200);
    assert.equal(r1.body.code, 'committed');

    // Idempotent retry of exact same request_id + nonce returns cached receipt (replay: true)
    const r1Retry = await postLoopback(rt.addr.port, protocol.PATH, hdrsOn1, bodyOn1);
    assert.equal(r1Retry.status, 200);
    assert.equal(r1Retry.body.replay, true);

    // Reused nonce with a new request_id MUST be rejected (409 replay_denied)
    const bodyReplay = protocol.canonicalPayload({
      current: 1.72,
      voltage: 11.40,
      ambient_light: 1,
      power_consumption: 19.65,
      light_status: 'ON',
      timestamp: tOn1,
      reading_id: 'r_2401_0009',
      streetlight_id: 1,
    });
    const hdrsReplay = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1', tOn1, nonceOn1, crypto.randomBytes(16).toString('hex'), bodyReplay);
    const rReplay = await postLoopback(rt.addr.port, protocol.PATH, hdrsReplay, bodyReplay);
    assert.equal(rReplay.status, 409);

    // Second locked ON reading (+10 s) for exact energy integration verification
    const bodyOn2 = protocol.canonicalPayload({
      current: 1.72,
      voltage: 11.40,
      ambient_light: 1,
      power_consumption: 19.65,
      light_status: 'ON',
      timestamp: tOn2,
      reading_id: 'r_2401_0002',
      streetlight_id: 1,
    });
    const hdrsOn2 = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1', tOn2, crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'), bodyOn2);
    const r2 = await postLoopback(rt.addr.port, protocol.PATH, hdrsOn2, bodyOn2);
    assert.equal(r2.status, 200);

    // Read emulator directly as an authenticated dashboard admin user (enforcing live RTDB .read rules!)
    const adminDb = testEnv.authenticatedContext('admin-user').database();
    const readEmulatorPath = async p => (await sdk.get(sdk.ref(adminDb, p))).val();

    const dash = createOriginalDashboardHarness({
      readEmulatorPath,
      nowMs: baseMs + 12_000,
      pageOrigin: 'https://luminagrid-cf8c4.web.app',
    });
    await dash.loadDashboard();

    // Verify all 5 existing Guadalupe map markers render on Leaflet
    assert.equal(dash.markerList.length, 5, 'Original dashboard must render all 5 map markers');
    assert.equal(dash.elements.kpiTotal.textContent, '5');
    assert.equal(dash.elements.kpiActive.textContent, '1');
    assert.equal(dash.elements.kpiOffline.textContent, '4');

    // Select P-001 and confirm exact locked ON telemetry rendered from RTDB Emulator
    await dash.selectNode('1');
    assert.equal(dash.elements.detailPoleNo.textContent, 'P-001');
    assert.equal(dash.elements.detailVoltage.textContent, '11'); // sensorValue(11.40, 0)
    assert.equal(dash.elements.detailCurrent.textContent, '1.72');
    assert.equal(dash.elements.detailEnergy.textContent, (19.65).toFixed(1)); // sensorValue(19.65, 1) -> '19.6'
    assert.equal(dash.elements.detailAmbient.textContent, 'Night');
    assert.equal(dash.elements.detailConnection.textContent, 'ONLINE');
    assert.equal(dash.elements.detailLightStatus.textContent, 'ON');
    assert.equal(dash.elements.detailStatus.textContent, '● Active');
    assert.equal(dash.getPreviewFetchCalls(), 0, 'Hosted origin must not poll local 127.0.0.1 preview');

    // Submit locked OFF readings (0.00 V, 0.02 A, 0.00 W and residual 0.04 W) & mark worker operational status Faulty
    for (const [rid, ts, v, i, w] of [
      ['r_2401_0003', tOff1, 0.0, 0.02, 0.0],
      ['r_2401_0004', tOff2, 0.44, 0.08, 0.04],
    ]) {
      const offBody = protocol.canonicalPayload({
        current: i,
        voltage: v,
        ambient_light: 0,
        power_consumption: w,
        light_status: 'OFF',
        timestamp: ts,
        reading_id: rid,
        streetlight_id: 1,
      });
      const offHdrs = signRequest(keyBuf, protocol.PATH, 'lg22-node001', 'k_node001_v1', ts, crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'), offBody);
      const rOff = await postLoopback(rt.addr.port, protocol.PATH, offHdrs, offBody);
      assert.equal(rOff.status, 200);
    }

    // Worker marks operational status Faulty while node remains connected (fresh heartbeat) and lamp is OFF
    await asAdmin(async db => {
      await sdk.update(sdk.ref(db, 'streetlight/1'), { status: 'Faulty' });
    });
    dash.clock.now = baseMs + 19_000;
    await dash.refreshPoll();

    // Independence check: connection=ONLINE, lamp=OFF, operational status=Faulty all remain distinct
    assert.equal(dash.elements.detailConnection.textContent, 'ONLINE');
    assert.equal(dash.elements.detailLightStatus.textContent, 'OFF');
    assert.equal(dash.elements.detailStatus.textContent, '● Faulty');

    // Heartbeat expiry turns connection OFFLINE while keeping worker-owned Faulty status intact
    dash.clock.now = baseMs + 18_000 + (11 * 60_000);
    await dash.refreshPoll();
    assert.equal(dash.elements.detailConnection.textContent, 'OFFLINE');
    assert.equal(dash.elements.detailStatus.textContent, '● Faulty');

    // Verify Energy Integration on exact RTDB Emulator records (ON integrates kWh; OFF residual integrates 0 kWh; raw row unchanged)
    const rows = await asAdmin(async db => (await sdk.get(sdk.ref(db, 'sensor_reading/1'))).val());
    assert.equal(rows.r_2401_0004.power_consumption, 0.04, 'Raw OFF residual must remain untouched in Firebase');

    const onBoot = energyService.planIntervals(null, [{ key: 'r_2401_0001', ...rows.r_2401_0001 }], baseMs + 20_000);
    const onPlan = energyService.planIntervals(
      onBoot.newState,
      [{ key: 'r_2401_0001', ...rows.r_2401_0001 }, { key: 'r_2401_0002', ...rows.r_2401_0002 }],
      baseMs + 20_000,
    );
    assert.equal(onPlan.intervals.length, 1);
    const expectedOnKwh = (19.65 * 10) / 3_600_000;
    assert.ok(Math.abs(onPlan.intervals[0].kwh - expectedOnKwh) < 1e-12, `Expected ${expectedOnKwh}, got ${onPlan.intervals[0].kwh}`);

    const offBoot = energyService.planIntervals(null, [{ key: 'r_2401_0003', ...rows.r_2401_0003 }], baseMs + 20_000);
    const offPlan = energyService.planIntervals(
      offBoot.newState,
      [{ key: 'r_2401_0003', ...rows.r_2401_0003 }, { key: 'r_2401_0004', ...rows.r_2401_0004 }],
      baseMs + 20_000,
    );
    assert.equal(offPlan.intervals.length, 1);
    assert.equal(offPlan.intervals[0].kwh, 0, 'Verified OFF-state residual (0.04 W) must contribute 0 kWh');

    // Verify Fault Detection classifies ON, OFF, BULB_FAULT, POWER_FAULT, and NODE_OFFLINE independently
    assert.equal(faultService.classifyHardwareState(rows.r_2401_0001), 'NORMAL');
    assert.equal(faultService.classifyHardwareState(rows.r_2401_0003), 'DAYLIGHT');
    assert.equal(faultService.classifyHardwareState({ ambient_light: 1, voltage: 11.4, current: 0.05 }), 'BULB_FAULT');
    assert.equal(faultService.classifyHardwareState({ ambient_light: 1, voltage: 0.2, current: 0.01 }), 'POWER_FAULT');
    const offlinePlan = faultService.planFaultActions({
      node: { streetlight_id: '1', status: 'Active', last_seen: tOff2 },
      reading: rows.r_2401_0004,
      pending: [],
      heartbeatTimeoutMin: 10,
      nowMs: baseMs + 18_000 + (11 * 60_000),
    });
    assert.equal(offlinePlan.offline, 'create');
    assert.equal(offlinePlan.hw, null);
  } finally {
    await rt.shutdown();
  }
});

test('2. Priority D: Independent 4-node pilot registration, unique HMAC + device_authz isolation, and permanent Node 5 rejection', async () => {
  const ledger = new Ledger(path.join(sandbox, 'pilot4.sqlite'));
  const nodeKeys = new Map();
  const tokenSessionsBySid = {};

  for (const slot of [1, 2, 3, 4]) {
    const sid = String(slot);
    const logicalNode = `node00${slot}`;
    const deviceId = `lg22-${logicalNode}`;
    const keyId = `k_${logicalNode}_v1`;
    const uid = `device-${logicalNode}`;
    const keyBuf = crypto.randomBytes(32);

    ledger.provision({ deviceId, logicalNode, sid, keyId, version: '1' });
    nodeKeys.set(`${deviceId}:${keyId}:1`, keyBuf);
    tokenSessionsBySid[sid] = createDeviceAuthzTokenSession({
      sid,
      expectedUid: uid,
      projectId: PROJECT,
      requireRs256: false,
      refreshTokenProvider: () => makeUnsignedEmulatorJwt(uid),
    });
  }

  // Real RTDB Emulator write transport enforcing exact published /device_authz/{uid} Security Rules
  const wssWriteTransport = async ({ authFrameToken, leafPath, value }) => {
    const claims = JSON.parse(Buffer.from(String(authFrameToken).split('.')[1], 'base64url').toString('utf8'));
    const uid = claims.sub;
    const db = testEnv.authenticatedContext(uid).database();
    try {
      await sdk.set(sdk.ref(db, leafPath), value);
      return { ok: true };
    } catch (err) {
      if (/permission[_ -]?denied/i.test(`${err?.code || ''} ${err?.message || ''}`)) {
        return { ok: false, code: 'permission_denied' };
      }
      throw err;
    }
  };

  const storage = createPhase22FirebaseStorageAdapter({
    writerMode: 'device-authz-wss',
    allowLiveProductionWrites: true, // strictly loopback RTDB emulator via testEnv
    databaseHost: HOST,
    databaseNamespace: PROJECT,
    tokenSessionsBySid,
    wssWriteTransport,
  });

  const engine = new Engine({
    ledger,
    secrets: {
      get: (deviceId, keyId, version) => nodeKeys.get(`${deviceId}:${keyId}:${version}`) || null,
    },
    storage,
    clock: Date.now,
  });

  try {
    const nowIso = new Date().toISOString();

    // All 4 pilot nodes submit valid signed packets with unique keys -> isolated RTDB paths
    for (const slot of [1, 2, 3, 4]) {
      const sid = String(slot);
      const deviceId = `lg22-node00${slot}`;
      const keyId = `k_node00${slot}_v1`;
      const keyBuf = nodeKeys.get(`${deviceId}:${keyId}:1`);
      const rid = `r_240${slot}_aa0${slot}`;
      const bodyStr = protocol.canonicalPayload({
        current: 1.5 + slot * 0.1,
        voltage: 11.4,
        ambient_light: 1,
        power_consumption: Number((11.4 * (1.5 + slot * 0.1)).toFixed(2)),
        light_status: 'ON',
        timestamp: nowIso,
        reading_id: rid,
        streetlight_id: slot,
      });
      const nonce = crypto.randomBytes(16).toString('hex');
      const reqId = crypto.randomBytes(16).toString('hex');
      const meta = {
        method: 'POST',
        path: protocol.PATH,
        audience: protocol.AUDIENCE,
        deviceId,
        keyId,
        version: '1',
        timestamp: nowIso,
        nonce,
        requestId: reqId,
      };
      meta.signature = protocol.mac(keyBuf, meta, protocol.sha(Buffer.from(bodyStr, 'utf8')));
      const res = await engine.submit(meta, Buffer.from(bodyStr, 'utf8'));
      assert.equal(res.status, 200, `Node ${slot} failed: ${JSON.stringify(res)}`);
      assert.equal(res.body.code, 'committed');

      const stored = await asAdmin(async db => (await sdk.get(sdk.ref(db, `sensor_reading/${sid}/${rid}`))).val());
      const hb = await asAdmin(async db => (await sdk.get(sdk.ref(db, `streetlight/${sid}/last_seen`))).val());
      assert.equal(stored.streetlight_id, slot);
      assert.equal(hb, nowIso);
    }

    // Credential isolation: Node 1's key MUST NOT authenticate Node 2
    const node1Key = nodeKeys.get('lg22-node001:k_node001_v1:1');
    const n2Body = protocol.canonicalPayload({
      current: 1.6, voltage: 11.4, ambient_light: 1, power_consumption: 18.24,
      light_status: 'ON', timestamp: nowIso, reading_id: 'r_2402_bad1', streetlight_id: 2,
    });
    const badMeta = {
      method: 'POST', path: protocol.PATH, audience: protocol.AUDIENCE,
      deviceId: 'lg22-node002', keyId: 'k_node002_v1', version: '1',
      timestamp: nowIso, nonce: crypto.randomBytes(16).toString('hex'), requestId: crypto.randomBytes(16).toString('hex'),
    };
    badMeta.signature = protocol.mac(node1Key, badMeta, protocol.sha(Buffer.from(n2Body, 'utf8')));
    const rBadKey = await engine.submit(badMeta, Buffer.from(n2Body, 'utf8'));
    assert.equal(rBadKey.status, 401);

    // Cross-node isolation at backend: Node 2 targeting sid=3 MUST be denied (403)
    const node2Key = nodeKeys.get('lg22-node002:k_node002_v1:1');
    const spoofBody = protocol.canonicalPayload({
      current: 1.6, voltage: 11.4, ambient_light: 1, power_consumption: 18.24,
      light_status: 'ON', timestamp: nowIso, reading_id: 'r_2403_bad2', streetlight_id: 3,
    });
    const spoofMeta = {
      method: 'POST', path: protocol.PATH, audience: protocol.AUDIENCE,
      deviceId: 'lg22-node002', keyId: 'k_node002_v1', version: '1',
      timestamp: nowIso, nonce: crypto.randomBytes(16).toString('hex'), requestId: crypto.randomBytes(16).toString('hex'),
    };
    spoofMeta.signature = protocol.mac(node2Key, spoofMeta, protocol.sha(Buffer.from(spoofBody, 'utf8')));
    const rSpoof = await engine.submit(spoofMeta, Buffer.from(spoofBody, 'utf8'));
    assert.equal(rSpoof.status, 403);

    // Cross-node isolation at RTDB Security Rules: device-node002 writing directly to sensor_reading/3 MUST fail with PERMISSION_DENIED
    const n2Db = testEnv.authenticatedContext('device-node002').database();
    await assert.rejects(
      () => sdk.set(sdk.ref(n2Db, 'sensor_reading/3/r_2403_rule1'), {
        current: 1.6, voltage: 11.4, ambient_light: 1, power_consumption: 18.24,
        light_status: 'ON', timestamp: nowIso, reading_id: 'r_2403_rule1', streetlight_id: 3,
      }),
      /permission[_ -]?denied/i,
    );

    // Node 5 is demo-only and permanently rejected as physical ingestion hardware
    assert.throws(
      () => validateReadingAgainstProductionRules('5', {
        current: 1.0, voltage: 11.4, ambient_light: 1, power_consumption: 11.4,
        light_status: 'ON', timestamp: nowIso, reading_id: 'r_2405_0001', streetlight_id: 5,
      }),
      err => err && err.kind === 'conflict',
    );
    const node5Stored = await asAdmin(async db => (await sdk.get(sdk.ref(db, 'sensor_reading/5'))).val());
    assert.equal(node5Stored, null);
  } finally {
    await engine.waitIdle();
    for (const s of Object.values(tokenSessionsBySid)) s.revoke();
    ledger.close();
  }
});

test('3. Priority C: Static Firebase Hosting configuration publishes frontend only (zero backend, secrets, rules, tests, or update-coords.js)', () => {
  const firebaseJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'firebase.json'), 'utf8'));
  const firebaserc = JSON.parse(fs.readFileSync(path.join(repoRoot, '.firebaserc'), 'utf8'));

  assert.equal(firebaserc.projects.default, 'luminagrid-cf8c4');
  assert.equal(firebaseJson.database, undefined, 'firebase.json must NOT contain a database rules deploy section');
  assert.equal(firebaseJson.functions, undefined, 'firebase.json must NOT deploy Cloud Functions unexpectedly');
  assert.equal(firebaseJson.hosting.public, '.');

  const ignores = new Set(firebaseJson.hosting.ignore);
  for (const requiredIgnore of [
    'firebase.json', '.firebaserc', '**/.*', '**/node_modules/**',
    'backend/**', 'test/**', 'docs/**', 'data/**', 'README.md',
    'js/update-coords.js', '**/*.sqlite*', '**/*.pem', '**/*.key', '**/*.log',
  ]) {
    assert.ok(ignores.has(requiredIgnore), `firebase.json hosting.ignore missing ${requiredIgnore}`);
  }

  // Confirm all original UI pages exist in workspace root
  for (const page of [
    'index.html', 'dashboard.html', 'notifications.html',
    'energy-analytics.html', 'maintenance.html', 'fault-records.html',
    'node-management.html', 'system-logs.html', 'user-management.html',
  ]) {
    assert.ok(fs.existsSync(path.join(repoRoot, page)), `Missing expected frontend page ${page}`);
  }

  // Use firebase-tools' own listFiles() to audit the EXACT file manifest that `firebase hosting:channel:deploy` would upload!
  const { listFiles } = loadPhase7('firebase-tools/lib/listFiles');
  const uploadedFiles = listFiles(repoRoot, firebaseJson.hosting.ignore).map(f => f.replace(/\\/g, '/'));
  assert.ok(uploadedFiles.includes('dashboard.html'), 'Manifest must include dashboard.html');
  assert.ok(uploadedFiles.includes('index.html'), 'Manifest must include index.html');
  assert.ok(uploadedFiles.includes('js/dashboard.js'), 'Manifest must include js/dashboard.js');
  assert.ok(uploadedFiles.includes('js/engineering-preview.js'), 'Manifest must include js/engineering-preview.js');
  assert.ok(uploadedFiles.includes('css/style.css'), 'Manifest must include css/style.css');
  for (const f of uploadedFiles) {
    assert.equal(f.split('/').some(seg => seg.startsWith('.')), false, `Leaked dotfile or dotdir: ${f}`);
    assert.equal(f.startsWith('backend/'), false, `Leaked backend file: ${f}`);
    assert.equal(f.startsWith('test/'), false, `Leaked test file: ${f}`);
    assert.equal(f.startsWith('docs/'), false, `Leaked docs file: ${f}`);
    assert.equal(f.startsWith('data/'), false, `Leaked data file: ${f}`);
    assert.notEqual(f, 'js/update-coords.js', 'Leaked js/update-coords.js');
    assert.notEqual(f, 'firebase.json', 'Leaked firebase.json');
    assert.notEqual(f, '.firebaserc', 'Leaked .firebaserc');
    assert.equal(/\.(sqlite|pem|key|log)$/i.test(f), false, `Leaked secret/db/log file: ${f}`);
  }
  assert.equal(uploadedFiles.length, 33, `Expected exact 33 clean frontend files, got ${uploadedFiles.length}`);
  console.log(`HOSTING_UPLOAD_MANIFEST_COUNT=${uploadedFiles.length} FILES=${uploadedFiles.join(',')}`);
});
