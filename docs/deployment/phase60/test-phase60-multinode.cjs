'use strict';

// LuminaGrid Phase 60 / 60A - Isolated Offline Multi-Node Security, Functional & Firmware Candidate Suite.
// Exact 9/9 individually numbered tests (60-1 through 60-9).
// ZERO production writes, ZERO COM port writes, ZERO firmware flashing, ZERO credential changes.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const test = require('node:test');

const protocol = require('../../../backend/ingestion-phase7/src/protocol.cjs');
const { createNodeRegistry } = require('./multi-node-registry.cjs');
const {
  prepareNodeUpdate,
  assertRootDiffStrictlyForSid,
  assertEnergyMonthlyDiffStrictlyForSid,
} = require('./multi-node-write-guard.cjs');
const { MultiNodeStore } = require('./multi-node-store.cjs');
const { startMultiNodeGateway } = require('./multi-node-gateway.cjs');
const {
  processNodeReceipt,
  checkOfflineForAuthorizedNodes,
} = require('./multi-node-worker.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');

function createRulesEnforcedMockRtdb(initialRoot) {
  let root = structuredClone(initialRoot);

  function getPath(obj, p) {
    if (!p) return obj;
    let cur = obj;
    for (const seg of p.split('/').filter(Boolean)) {
      if (cur == null || typeof cur !== 'object') return null;
      cur = cur[seg];
    }
    return cur === undefined ? null : cur;
  }

  function setPath(obj, p, value) {
    if (!p) { root = structuredClone(value); return; }
    const segs = p.split('/').filter(Boolean);
    let cur = obj;
    for (let i = 0; i < segs.length - 1; i++) {
      if (!cur[segs[i]] || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {};
      cur = cur[segs[i]];
    }
    cur[segs[segs.length - 1]] = structuredClone(value);
  }

  function applyDeviceAuthzUpdate(authUid, updates) {
    const authz = root.device_authz?.[authUid];
    if (!authz || authz.status !== 'Active') {
      const err = new Error('PERMISSION_DENIED: device_authz inactive or missing');
      err.code = 'PERMISSION_DENIED';
      throw err;
    }
    const allowedSid = String(authz.streetlight_key);
    for (const [leafPath, value] of Object.entries(updates)) {
      const mRead = /^sensor_reading\/(\d+)\/(r_\d+_[a-f0-9]+)$/.exec(leafPath);
      const mBeat = /^streetlight\/(\d+)\/last_seen$/.exec(leafPath);
      if (mRead) {
        const [, sid] = mRead;
        if (sid !== allowedSid || !root.streetlight?.[sid] || getPath(root, leafPath) !== null) {
          const err = new Error(`PERMISSION_DENIED: uid ${authUid} cannot write ${leafPath}`);
          err.code = 'PERMISSION_DENIED';
          throw err;
        }
        if (value == null || typeof value !== 'object') throw new Error('Invalid reading value');
      } else if (mBeat) {
        const [, sid] = mBeat;
        if (sid !== allowedSid || !root.streetlight?.[sid] || typeof value !== 'string') {
          const err = new Error(`PERMISSION_DENIED: uid ${authUid} cannot write ${leafPath}`);
          err.code = 'PERMISSION_DENIED';
          throw err;
        }
      } else {
        const err = new Error(`PERMISSION_DENIED: path not writable by device_authz: ${leafPath}`);
        err.code = 'PERMISSION_DENIED';
        throw err;
      }
    }
    for (const [leafPath, value] of Object.entries(updates)) {
      setPath(root, leafPath, value);
    }
  }

  function makeRef(normPath) {
    return {
      key: normPath ? normPath.split('/').pop() : null,
      async once() {
        const val = structuredClone(getPath(root, normPath));
        return { key: normPath ? normPath.split('/').pop() : null, val: () => val };
      },
      orderByChild(field) {
        let start = null;
        let end = null;
        let limit = null;
        const chain = {
          startAt(v) { start = v; return chain; },
          endAt(v) { end = v; return chain; },
          limitToLast(n) { limit = n; return chain; },
          async once() {
            const val = getPath(root, normPath) || {};
            let entries = Object.entries(val).filter(([, item]) => {
              const fv = item?.[field];
              if (typeof fv !== 'string') return false;
              if (start !== null && fv < start) return false;
              if (end !== null && fv > end) return false;
              return true;
            });
            entries.sort((a, b) => String(a[1][field]).localeCompare(String(b[1][field])) || a[0].localeCompare(b[0]));
            if (limit !== null && entries.length > limit) entries = entries.slice(-limit);
            const out = Object.fromEntries(entries.map(([k, v]) => [k, structuredClone(v)]));
            return { key: normPath ? normPath.split('/').pop() : null, val: () => out };
          },
        };
        return chain;
      },
      async set(val) {
        setPath(root, normPath, val);
      },
      async transaction(updater) {
        const cur = structuredClone(getPath(root, normPath));
        const next = updater(cur);
        if (next === undefined) {
          return { committed: false, snapshot: { val: () => structuredClone(getPath(root, normPath)) } };
        }
        setPath(root, normPath, next);
        return { committed: true, snapshot: { val: () => structuredClone(getPath(root, normPath)) } };
      },
    };
  }

  return {
    getRoot: () => structuredClone(root),
    applyDeviceAuthzUpdate,
    adminDb: {
      ref(p = '') {
        return makeRef(String(p || '').replace(/^\/+|\/+$/g, ''));
      },
    },
  };
}

function makeSignedPost(port, { node, hmacKey, row, requestId, nonce }) {
  const raw = protocol.canonicalPayload(row);
  const meta = {
    method: 'POST',
    path: protocol.PATH,
    audience: protocol.AUDIENCE,
    deviceId: node.deviceId,
    keyId: node.keyId,
    version: node.version,
    timestamp: row.timestamp,
    nonce: nonce || crypto.randomBytes(16).toString('hex'),
    requestId: requestId || crypto.randomBytes(16).toString('hex'),
  };
  const sig = protocol.mac(hmacKey, meta, protocol.sha(raw));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/v1/device/telemetry',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(raw),
        'x-forwarded-proto': 'https',
        'x-lg-device-id': meta.deviceId,
        'x-lg-key-id': meta.keyId,
        'x-lg-key-version': meta.version,
        'x-lg-timestamp': meta.timestamp,
        'x-lg-nonce': meta.nonce,
        'x-lg-request-id': meta.requestId,
        'x-lg-signature': sig,
      },
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data), requestId: meta.requestId }));
    });
    req.on('error', reject);
    req.end(raw);
  });
}

function makeSeedRoot() {
  return {
    system_config: { energy_rate_per_kwh: 13.6, heartbeat_timeout_minutes: 10 },
    counter: { fault: 577, notification: 399 },
    user: {
      u001: { user_id: 'u001', role: 'admin', status: 'Active' },
      u002: { user_id: 'u002', role: 'electrician', status: 'Active' },
    },
    device_authz: {
      '4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2': { node_id: 'node001', status: 'Active', streetlight_key: '1' },
      'AUTxrmpmUka9R9w0SX42AlMdAc42': { node_id: 'node002', status: 'Active', streetlight_key: '2' },
      'DMSNaGGlVlXi9YEfSQ6LuSIIqBv1': { node_id: '', status: '', streetlight_key: '' },
      'zT8cq05weaPxqYiXUla4QxhVwRZ2': { node_id: '', status: '', streetlight_key: '' },
    },
    streetlight: {
      '1': { streetlight_id: 1, pole_number: 'P-001', barangay: 'Guadalupe', status: 'Active', last_seen: '2026-11-25T09:16:59.000Z' },
      '2': { streetlight_id: 2, pole_number: 'P-002', barangay: 'Guadalupe', status: 'Offline', last_seen: '2026-10-23T09:18:30.000Z' },
      '3': { streetlight_id: 3, pole_number: 'P-003', barangay: 'Guadalupe', status: 'Offline' },
      '4': { streetlight_id: 4, pole_number: 'P-004', barangay: 'Guadalupe', status: 'Offline' },
    },
    sensor_reading: {
      '1': {
        r_1481539_c8282c31: {
          reading_id: 'r_1481539_c8282c31', streetlight_id: 1, timestamp: '2026-11-25T09:16:59.000Z',
          voltage: 11.4, current: 1.48, power_consumption: 16.87, ambient_light: 1, light_status: 'ON',
        },
      },
      '2': {
        r_598684_b417d42a: {
          reading_id: 'r_598684_b417d42a', streetlight_id: 2, timestamp: '2026-10-23T09:18:43.000Z',
          voltage: 11.8, current: 0.02, power_consumption: 0.21, ambient_light: 1, light_status: 'OFF',
        },
      },
    },
    fault_report: {
      f569: {
        fault_id: 'f569', streetlight_id: 2, reading_id: 'r_598684_b417d42a',
        fault_type: 'Bulb Fault', severity: 'High', status: 'Pending', detected_at: '2026-10-23T09:18:44.620Z',
      },
      f570: {
        fault_id: 'f570', streetlight_id: 2, reading_id: null,
        fault_type: 'Node Offline', severity: 'High', status: 'Pending', detected_at: '2026-10-23T14:33:54.978Z',
      },
    },
    notification: {},
    energy_monthly: {
      '2026-10': {
        month: '2026-10',
        total_kwh: 0.011075,
        cost: 0.15062,
        nodes: {
          '1': { streetlight_id: 1, total_kwh: 0.008437, cost: 0.114743 },
          '2': { streetlight_id: 2, total_kwh: 0.002638, cost: 0.035877 },
        },
        _applied: { '1:100:200': true, '2:100:200': true },
      },
    },
    backend_state: {
      fault: {
        nodes: {
          '1': { event_key: '1|188', phase: 'applied', sequence: 188 },
          '2': { event_key: '2|38', phase: 'applied', sequence: 38 },
        },
        events: {},
      },
      energy: {
        '1': { last_power_w: 16.87, last_reading_id: 'r_1481539_c8282c31', last_timestamp: '2026-11-25T09:16:59.000Z' },
        '2': { last_power_w: 0.21, last_reading_id: 'r_598684_b417d42a', last_timestamp: '2026-10-23T09:18:43.000Z' },
      },
    },
  };
}

function makeSimpleCutoff() {
  let closedReason = null;
  return {
    reserve() {
      let open = true;
      return {
        isOpen: () => open && !closedReason,
        startOperation() { if (!open || closedReason) throw new Error('closed'); },
        finish() { open = false; },
      };
    },
    close(r) { closedReason ??= r; },
    state() { return { closedReason }; },
  };
}

test('60-1. Registry enforces unique HMAC secrets, verified existing UIDs, and rejects Node 5 or unverified Nodes 3/4', () => {
  const k1 = crypto.randomBytes(32);
  const k2 = crypto.randomBytes(32);

  assert.throws(() => createNodeRegistry([
    { sid: '1', hmacKey: k1 },
    { sid: '2', hmacKey: Buffer.from(k1) },
  ]), /reuses another node's HMAC secret/i);

  assert.throws(() => createNodeRegistry([{ sid: '5', hmacKey: k1 }]), /Invalid or non-physical/i);
  assert.throws(() => createNodeRegistry([{ sid: '3', hmacKey: k1 }]), /lacks verified existing Firebase Auth UID/i);

  const reg = createNodeRegistry([{ sid: '1', hmacKey: k1 }, { sid: '2', hmacKey: k2 }]);
  assert.deepEqual(reg.sids(), ['1', '2']);
  assert.equal(reg.bySid('1').expectedUid, '4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2');
  assert.equal(reg.bySid('2').expectedUid, 'AUTxrmpmUka9R9w0SX42AlMdAc42');
  reg.zeroSecrets();
});

test('60-2. Simultaneous independent Node 1 and Node 2 delivery succeeds through one gateway with separate HMAC & UID writers', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p60-sim-'));
  const k1 = crypto.randomBytes(32);
  const k2 = crypto.randomBytes(32);
  const reg = createNodeRegistry([{ sid: '1', hmacKey: k1 }, { sid: '2', hmacKey: k2 }]);
  const store = new MultiNodeStore(path.join(tmp, 'multi-sim.sqlite'));
  store.provisionNodes(reg);

  const mock = createRulesEnforcedMockRtdb(makeSeedRoot());
  const nowMs = Date.parse('2026-11-25T10:15:00.000Z');
  const writersBySid = new Map([
    ['1', { dispatch: async updates => mock.applyDeviceAuthzUpdate('4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2', updates) }],
    ['2', { dispatch: async updates => mock.applyDeviceAuthzUpdate('AUTxrmpmUka9R9w0SX42AlMdAc42', updates) }],
  ]);
  const reader = {
    heartbeat: async sid => (await mock.adminDb.ref(`streetlight/${sid}/last_seen`).once('value')).val(),
  };

  const gw = await startMultiNodeGateway({
    registry: reg, store, writersBySid, reader,
    cutoff: makeSimpleCutoff(), clock: () => nowMs, runId: 'p60-test-sim', port: 0,
  });

  try {
    const port = gw.address.port;
    const [r1, r2] = await Promise.all([
      makeSignedPost(port, {
        node: reg.bySid('1'), hmacKey: k1,
        row: {
          reading_id: 'r_600001_aaaaaaaa', streetlight_id: 1, timestamp: '2026-11-25T10:15:00.000Z',
          voltage: 11.4, current: 1.48, power_consumption: 16.87, ambient_light: 1, light_status: 'ON',
        },
      }),
      makeSignedPost(port, {
        node: reg.bySid('2'), hmacKey: k2,
        row: {
          reading_id: 'r_600002_bbbbbbbb', streetlight_id: 2, timestamp: '2026-11-25T10:15:00.000Z',
          voltage: 11.5, current: 1.30, power_consumption: 14.95, ambient_light: 1, light_status: 'ON',
        },
      }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const finalRoot = mock.getRoot();
    assert.ok(finalRoot.sensor_reading['1'].r_600001_aaaaaaaa);
    assert.ok(finalRoot.sensor_reading['2'].r_600002_bbbbbbbb);
    assert.equal(finalRoot.streetlight['1'].last_seen, '2026-11-25T10:15:00.000Z');
    assert.equal(finalRoot.streetlight['2'].last_seen, '2026-11-25T10:15:00.000Z');
  } finally {
    await gw.close();
    store.close();
    reg.zeroSecrets();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('60-3. Cross-node spoofing, wrong HMAC, unauthorized Nodes 3/4, and Rules-layer cross-SID writes are strictly denied', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p60-xnode-'));
  const k1 = crypto.randomBytes(32);
  const k2 = crypto.randomBytes(32);
  const reg = createNodeRegistry([{ sid: '1', hmacKey: k1 }, { sid: '2', hmacKey: k2 }]);
  const store = new MultiNodeStore(path.join(tmp, 'multi-xnode.sqlite'));
  store.provisionNodes(reg);

  const mock = createRulesEnforcedMockRtdb(makeSeedRoot());
  const nowMs = Date.parse('2026-11-25T10:15:00.000Z');
  const writersBySid = new Map([
    ['1', { dispatch: async updates => mock.applyDeviceAuthzUpdate('4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2', updates) }],
    ['2', { dispatch: async updates => mock.applyDeviceAuthzUpdate('AUTxrmpmUka9R9w0SX42AlMdAc42', updates) }],
  ]);
  const reader = {
    heartbeat: async sid => (await mock.adminDb.ref(`streetlight/${sid}/last_seen`).once('value')).val(),
  };

  const gw = await startMultiNodeGateway({
    registry: reg, store, writersBySid, reader,
    cutoff: makeSimpleCutoff(), clock: () => nowMs, runId: 'p60-test-xnode', port: 0,
  });

  try {
    const port = gw.address.port;

    // Node 2 using Node 1 HMAC -> 401
    const badHmac = await makeSignedPost(port, {
      node: reg.bySid('2'), hmacKey: k1,
      row: {
        reading_id: 'r_600003_cccccccc', streetlight_id: 2, timestamp: '2026-11-25T10:15:45.000Z',
        voltage: 11.5, current: 1.30, power_consumption: 14.95, ambient_light: 1, light_status: 'ON',
      },
    });
    assert.equal(badHmac.status, 401);

    // Node 2 spoofing SID 1, 3, 4 -> 403 cross_node_denied
    for (const badSid of [1, 3, 4]) {
      const spoof = await makeSignedPost(port, {
        node: reg.bySid('2'), hmacKey: k2,
        row: {
          reading_id: `r_60001${badSid}_dddddddd`, streetlight_id: badSid, timestamp: '2026-11-25T10:15:45.000Z',
          voltage: 11.5, current: 1.30, power_consumption: 14.95, ambient_light: 1, light_status: 'ON',
        },
      });
      assert.equal(spoof.status, 403);
      assert.equal(spoof.body.code, 'cross_node_denied');
    }

    // Node 1 spoofing SID 2 -> 403 cross_node_denied
    const spoof1to2 = await makeSignedPost(port, {
      node: reg.bySid('1'), hmacKey: k1,
      row: {
        reading_id: 'r_600019_eeeeeeee', streetlight_id: 2, timestamp: '2026-11-25T10:15:45.000Z',
        voltage: 11.4, current: 1.48, power_consumption: 16.87, ambient_light: 1, light_status: 'ON',
      },
    });
    assert.equal(spoof1to2.status, 403);
    assert.equal(spoof1to2.body.code, 'cross_node_denied');

    // Unauthorized Node 3 -> 403 node_not_authorized
    const unauth3 = await makeSignedPost(port, {
      node: { deviceId: 'lg22-node003', keyId: 'k_node003_v1', version: '1' },
      hmacKey: crypto.randomBytes(32),
      row: {
        reading_id: 'r_600020_ffffffff', streetlight_id: 3, timestamp: '2026-11-25T10:15:00.000Z',
        voltage: 11.5, current: 1.0, power_consumption: 11.5, ambient_light: 1, light_status: 'ON',
      },
    });
    assert.equal(unauth3.status, 403);
    assert.equal(unauth3.body.code, 'node_not_authorized');

    // Rules layer: Node 2 UID blocked from SID 1/3/4 and blank Node 3/4 UIDs blocked everywhere
    for (const targetSid of ['1', '3', '4']) {
      assert.throws(() => mock.applyDeviceAuthzUpdate('AUTxrmpmUka9R9w0SX42AlMdAc42', {
        [`sensor_reading/${targetSid}/r_999999_abcdef01`]: { streetlight_id: Number(targetSid) },
      }), /PERMISSION_DENIED/);
      assert.throws(() => mock.applyDeviceAuthzUpdate('AUTxrmpmUka9R9w0SX42AlMdAc42', {
        [`streetlight/${targetSid}/last_seen`]: '2026-11-25T10:16:00.000Z',
      }), /PERMISSION_DENIED/);
    }
    assert.throws(() => mock.applyDeviceAuthzUpdate('DMSNaGGlVlXi9YEfSQ6LuSIIqBv1', {
      'streetlight/3/last_seen': '2026-11-25T10:16:00.000Z',
    }), /PERMISSION_DENIED/);
  } finally {
    await gw.close();
    store.close();
    reg.zeroSecrets();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('60-4. Per-node fault lifecycle resolves Node 2 pending f569/f570, creates f578 on fault, and keeps Node 1 byte-identical', async () => {
  const mock = createRulesEnforcedMockRtdb(makeSeedRoot());
  const t1 = Date.parse('2026-11-25T10:15:00.000Z');
  const t2 = Date.parse('2026-11-25T10:15:45.000Z');

  const n2Normal = {
    reading_id: 'r_700001_22222221', streetlight_id: 2, timestamp: new Date(t1).toISOString(),
    voltage: 11.5, current: 1.30, power_consumption: 14.95, ambient_light: 1, light_status: 'ON',
  };
  mock.applyDeviceAuthzUpdate('AUTxrmpmUka9R9w0SX42AlMdAc42', prepareNodeUpdate('2', n2Normal, '2026-10-23T09:18:30.000Z'));

  const before = mock.getRoot();
  const resResolve = await processNodeReceipt({ db: mock.adminDb, sid: '2', row: n2Normal, nowMs: t1 + 1000 });
  assert.equal(resResolve.fault.action, 'RESOLVE');
  const afterResolve = mock.getRoot();
  assert.equal(afterResolve.streetlight['2'].status, 'Active');
  assert.equal(afterResolve.fault_report.f569.status, 'Resolved');
  assert.equal(afterResolve.fault_report.f570.status, 'Resolved');
  assert.deepEqual(afterResolve.streetlight['1'], before.streetlight['1']);
  assert.deepEqual(Object.values(afterResolve.notification).map(n => [n.user_id, n.notification_type]),
    [['u002', 'Resolution']]);

  const n2Fault = {
    reading_id: 'r_700002_22222222', streetlight_id: 2, timestamp: new Date(t2).toISOString(),
    voltage: 11.5, current: 0.02, power_consumption: 0.23, ambient_light: 1, light_status: 'OFF',
  };
  mock.applyDeviceAuthzUpdate('AUTxrmpmUka9R9w0SX42AlMdAc42', prepareNodeUpdate('2', n2Fault, n2Normal.timestamp));
  const resFault = await processNodeReceipt({ db: mock.adminDb, sid: '2', row: n2Fault, nowMs: t2 + 1000 });
  assert.equal(resFault.fault.action, 'CREATE');
  assert.deepEqual(resFault.fault.fault_ids, ['f578']);
  const afterFault = mock.getRoot();
  assert.equal(afterFault.streetlight['2'].status, 'Faulty');
  assert.equal(afterFault.streetlight['1'].status, 'Active');
  assert.equal(afterFault.counter.fault, 578);
  assert.deepEqual(Object.values(afterFault.notification).map(n => [n.user_id, n.notification_type]),
    [['u002', 'Resolution'], ['u002', 'Fault Alert']]);

  const badMut = structuredClone(afterFault);
  badMut.streetlight['1'].status = 'Faulty';
  assert.throws(() => assertRootDiffStrictlyForSid('2', afterFault, badMut), /NODE2_WRITE_SCOPE_VIOLATION/);
});

test('60-5. Per-node energy integration sums Node 1 + Node 2 accurately, prevents duplicate replay, and preserves Oct 2026 history', async () => {
  const mock = createRulesEnforcedMockRtdb(makeSeedRoot());
  const t1 = Date.parse('2026-11-25T10:15:00.000Z');
  const t2 = Date.parse('2026-11-25T10:15:45.000Z');
  const beforeHist = mock.getRoot().energy_monthly['2026-10'];

  const n1Row1 = {
    reading_id: 'r_710001_11111111', streetlight_id: 1, timestamp: new Date(t1).toISOString(),
    voltage: 11.4, current: 1.50, power_consumption: 17.10, ambient_light: 1, light_status: 'ON',
  };
  const n1Row2 = {
    reading_id: 'r_710002_11111112', streetlight_id: 1, timestamp: new Date(t2).toISOString(),
    voltage: 11.4, current: 1.50, power_consumption: 17.10, ambient_light: 1, light_status: 'ON',
  };
  const n2Row1 = {
    reading_id: 'r_710001_22222221', streetlight_id: 2, timestamp: new Date(t1).toISOString(),
    voltage: 11.5, current: 1.30, power_consumption: 14.95, ambient_light: 1, light_status: 'ON',
  };
  const n2Row2 = {
    reading_id: 'r_710002_22222222', streetlight_id: 2, timestamp: new Date(t2).toISOString(),
    voltage: 11.5, current: 1.30, power_consumption: 14.95, ambient_light: 1, light_status: 'ON',
  };

  mock.applyDeviceAuthzUpdate('4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2', prepareNodeUpdate('1', n1Row1, '2026-11-25T09:16:59.000Z'));
  mock.applyDeviceAuthzUpdate('AUTxrmpmUka9R9w0SX42AlMdAc42', prepareNodeUpdate('2', n2Row1, '2026-10-23T09:18:30.000Z'));
  await processNodeReceipt({ db: mock.adminDb, sid: '1', row: n1Row1, nowMs: t1 + 1000 });
  await processNodeReceipt({ db: mock.adminDb, sid: '2', row: n2Row1, nowMs: t1 + 1500 });

  mock.applyDeviceAuthzUpdate('4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2', prepareNodeUpdate('1', n1Row2, n1Row1.timestamp));
  mock.applyDeviceAuthzUpdate('AUTxrmpmUka9R9w0SX42AlMdAc42', prepareNodeUpdate('2', n2Row2, n2Row1.timestamp));
  await processNodeReceipt({ db: mock.adminDb, sid: '1', row: n1Row2, nowMs: t2 + 1000 });
  await processNodeReceipt({ db: mock.adminDb, sid: '2', row: n2Row2, nowMs: t2 + 1500 });

  const monthNov = mock.getRoot().energy_monthly['2026-11'];
  assert.ok(monthNov.nodes['1'].total_kwh > 0);
  assert.ok(monthNov.nodes['2'].total_kwh > 0);
  const sumNodes = Math.round((monthNov.nodes['1'].total_kwh + monthNov.nodes['2'].total_kwh) * 1e6) / 1e6;
  assert.equal(monthNov.total_kwh, sumNodes);
  assert.deepEqual(mock.getRoot().energy_monthly['2026-10'], beforeHist);

  // Duplicate replay adds 0 kWh
  await processNodeReceipt({ db: mock.adminDb, sid: '2', row: n2Row2, nowMs: t2 + 2000 });
  assert.equal(mock.getRoot().energy_monthly['2026-11'].total_kwh, sumNodes);

  // Guard rejects cross-node energy_monthly mutation
  const badEnergy = structuredClone(monthNov);
  badEnergy.nodes['1'].total_kwh = 99;
  assert.throws(() => assertEnergyMonthlyDiffStrictlyForSid('2', monthNov, badEnergy), /NODE2_WRITE_SCOPE_VIOLATION/);
});

test('60-6. Node-specific offline detection marks silent Node 2 Offline while fresh Node 1 stays Active', async () => {
  const seed = makeSeedRoot();
  seed.streetlight['1'].status = 'Active';
  seed.streetlight['1'].last_seen = '2026-11-25T10:25:30.000Z';
  seed.streetlight['2'].status = 'Active';
  seed.streetlight['2'].last_seen = '2026-11-25T10:10:00.000Z';
  seed.fault_report = {};
  const mock = createRulesEnforcedMockRtdb(seed);

  const nowMs = Date.parse('2026-11-25T10:26:00.000Z');
  const results = await checkOfflineForAuthorizedNodes({ db: mock.adminDb, sids: ['1', '2'], nowMs });
  assert.equal(results.find(r => r.sid === '1').action, 'STEADY');
  assert.equal(results.find(r => r.sid === '2').action, 'OFFLINE');

  const root = mock.getRoot();
  assert.equal(root.streetlight['1'].status, 'Active');
  assert.equal(root.streetlight['2'].status, 'Offline');
  const offlineFaults = Object.values(root.fault_report).filter(f => f.fault_type === 'Node Offline');
  assert.equal(offlineFaults.length, 1);
  assert.equal(offlineFaults[0].streetlight_id, 2);
});

test('60-7. Failure isolation: Node 2 unconfirmed write halts Node 2 only while Node 1 keeps committing cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p60-iso-'));
  const k1 = crypto.randomBytes(32);
  const k2 = crypto.randomBytes(32);
  const reg = createNodeRegistry([{ sid: '1', hmacKey: k1 }, { sid: '2', hmacKey: k2 }]);
  const store = new MultiNodeStore(path.join(tmp, 'multi-iso.sqlite'));
  store.provisionNodes(reg);

  const mock = createRulesEnforcedMockRtdb(makeSeedRoot());
  const nowMs = Date.parse('2026-11-25T10:30:00.000Z');
  const nodeFailures = [];
  const writersBySid = new Map([
    ['1', { dispatch: async updates => mock.applyDeviceAuthzUpdate('4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2', updates) }],
    ['2', { dispatch: async () => { throw new Error('Simulated Node 2 RTDB dispatch timeout'); } }],
  ]);
  const reader = {
    heartbeat: async sid => (await mock.adminDb.ref(`streetlight/${sid}/last_seen`).once('value')).val(),
  };

  const gw = await startMultiNodeGateway({
    registry: reg, store, writersBySid, reader,
    cutoff: makeSimpleCutoff(), clock: () => nowMs, runId: 'p60-test-iso', port: 0,
    onNodeFailure: (node, reason) => nodeFailures.push({ sid: node.sid, reason }),
  });

  try {
    const port = gw.address.port;
    const fail2 = await makeSignedPost(port, {
      node: reg.bySid('2'), hmacKey: k2,
      row: {
        reading_id: 'r_800001_22222221', streetlight_id: 2, timestamp: '2026-11-25T10:30:00.000Z',
        voltage: 11.5, current: 1.25, power_consumption: 14.38, ambient_light: 1, light_status: 'ON',
      },
    });
    assert.equal(fail2.status, 503);
    assert.equal(nodeFailures.length, 1);
    assert.equal(nodeFailures[0].sid, '2');

    const ok1 = await makeSignedPost(port, {
      node: reg.bySid('1'), hmacKey: k1,
      row: {
        reading_id: 'r_800001_11111111', streetlight_id: 1, timestamp: '2026-11-25T10:30:00.000Z',
        voltage: 11.4, current: 1.48, power_consumption: 16.87, ambient_light: 1, light_status: 'ON',
      },
    });
    assert.equal(ok1.status, 200);

    const blocked2 = await makeSignedPost(port, {
      node: reg.bySid('2'), hmacKey: k2,
      row: {
        reading_id: 'r_800002_22222222', streetlight_id: 2, timestamp: '2026-11-25T10:30:45.000Z',
        voltage: 11.5, current: 1.25, power_consumption: 14.38, ambient_light: 1, light_status: 'ON',
      },
    });
    assert.equal(blocked2.status, 503);
    assert.equal(blocked2.body.code, 'node_halted_for_reconciliation');

    const unsettledAfter = await store.reconcileDevice(reg.bySid('2'), async (sid, rid) => ({
      row: (await mock.adminDb.ref(`sensor_reading/${sid}/${rid}`).once('value')).val(),
      heartbeat: (await mock.adminDb.ref(`streetlight/${sid}/last_seen`).once('value')).val(),
    }));
    assert.equal(unsettledAfter.length, 0);
    assert.equal(store.getReceipt('lg22-node002', fail2.requestId).outcome, 'ABSENT');
    assert.equal(store.getReceipt('lg22-node001', ok1.requestId).outcome, 'CONFIRMED');
  } finally {
    await gw.close();
    store.close();
    reg.zeroSecrets();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('60-8. Current and archived Node 1 artifacts match their pinned digests and Phase 60 PowerShell parses', () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, 'node1-freeze-baseline.json'), 'utf8'));
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const read = rel => fs.readFileSync(path.join(REPO_ROOT, rel));
  const archived = (commit, rel) => execFileSync('git', ['show', `${commit}:${rel}`], { cwd: REPO_ROOT });

  assert.equal(sha(read(baseline.firmware.phase49App.path)), baseline.firmware.phase49App.sha256);
  for (const item of baseline.phase59Files) {
    assert.equal(sha(read(item.path)), item.sha256, `Unexpected modification to frozen Node 1 file: ${item.path}`);
  }
  const standaloneCheckpoint = 'a65104078e103cbdd788e9bfdcbd60bd62c1956c';
  const integratedCheckpoint = '598ada17d50ae86ffcef45664fd8adf57acdfc07';
  for (const item of baseline.rootLaunchers) {
    const unchanged = item.path === 'CHECK_LUMINAGRID.cmd';
    const rollback = unchanged ? read(item.path) : archived(standaloneCheckpoint, item.path);
    assert.equal(sha(rollback), item.sha256, `Frozen launcher digest mismatch: ${item.path}`);
    assert.equal(sha(read(item.path)), sha(archived(integratedCheckpoint, item.path)), `Unexpected current launcher: ${item.path}`);
  }
  const m58b = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'docs/deployment/phase58b/release-manifest.json'), 'utf8'));
  // These files have newer production revisions. Verify the release bytes in Git.
  const archivedWorkers = {
    'backend/energy-diagnostics.js': { commit: '621bf5a6d9b2ed3213eb5d176579deb857fe89fa' },
    'backend/fault-worker.js': { commit: 'c333c8569889e9be6f6feec1a76c00b718bfa318', windowsCheckout: true },
  };
  for (const item of m58b.files) {
    const source = archivedWorkers[item.path];
    let bytes = source ? archived(source.commit, item.path) : read(item.path);
    if (source?.windowsCheckout) bytes = Buffer.from(bytes.toString('utf8').replace(/\r?\n/g, '\r\n'));
    assert.equal(sha(bytes), item.sha256, `Phase 58B release digest mismatch: ${item.path}`);
  }

  const psPath = path.join(__dirname, 'inspect-node2-readonly.ps1');
  const bytes = fs.readFileSync(psPath);
  for (let i = 0; i < bytes.length; i++) {
    assert.ok(bytes[i] <= 127, `inspect-node2-readonly.ps1 has non-ASCII byte at ${i}`);
  }
  const parsed = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${psPath}',[ref]$t,[ref]$e); if($e.Count -ne 0){exit 1}`,
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(parsed.status, 0, parsed.stderr);
});

test('60-9. Independent Node 2 firmware candidate manifest, SHA-256, partition fit, fail-closed slots, and uncalibrated default verified', () => {
  const manifestPath = path.join(__dirname, 'node2-release-manifest.json');
  assert.ok(fs.existsSync(manifestPath), 'node2-release-manifest.json must exist');
  const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(m.builtSlot, 2);
  assert.equal(m.flashed, false);
  assert.equal(m.uploadPerformed, false);
  assert.equal(m.comPortAccessed, false);
  assert.equal(m.esptoolVerified, true);
  assert.equal(m.expectedBootIdentity.logicalNode, 'node002');
  assert.equal(m.expectedBootIdentity.deviceId, 'lg22-node002');
  assert.equal(m.expectedBootIdentity.sid, '2');
  assert.equal(m.expectedBootIdentity.existingFirebaseAuthUid, 'AUTxrmpmUka9R9w0SX42AlMdAc42');
  assert.equal(m.hardwareProfile.sim800Baud, 115200);
  assert.equal(m.hardwareProfile.cellularApn, 'internet');
  assert.equal(m.hardwareProfile.benchVerified, false);
  assert.equal(m.hardwareProfile.gprsDefaultArmed, false);
  assert.equal(m.hardwareProfile.smsDefaultArmed, false);
  assert.equal(m.application.fitsApp0Partition, true);
  assert.equal(m.compileTimeFailClosed.slot3, true);
  assert.equal(m.compileTimeFailClosed.slot4, true);
  assert.equal(m.compileTimeFailClosed.slot5, true);
  assert.equal(m.frozenNode1Reference.matchesPhase49FrozenHash, true);

  const binPath = path.join(__dirname, m.application.file);
  const actualSha = crypto.createHash('sha256').update(fs.readFileSync(binPath)).digest('hex');
  assert.equal(actualSha, m.application.sha256);

  // Ensure Node 2 is not blocked by any leftover gProfile.slot == 1 lock in .ino
  const inoSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'backend/ingestion-phase22n/firmware/LuminaGrid_Phase22N_Standalone_Node/LuminaGrid_Phase22N_Standalone_Node.ino'),
    'utf8'
  );
  assert.ok(!/gProfile\.slot\s*==\s*1/.test(inoSrc), 'Leftover gProfile.slot == 1 lock found in firmware sketch');
});
