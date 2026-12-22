'use strict';

// ============================================================================
// LuminaGrid — Isolated Demonstration Mode Server
// ----------------------------------------------------------------------------
// Runs a local HTTP server (127.0.0.1:8090 by default) serving the LuminaGrid
// web application backed by an IN-MEMORY synthetic dataset.
//
// SAFETY GUARANTEES:
//   - Zero connections to production Firebase Realtime Database or Auth.
//   - Zero access to production SQLite receipt ledger or calibration registry.
//   - Zero modifications to HTML/JS source files on disk (shim injected in RAM).
//   - Every page displays a prominent SIMULATED DEMONSTRATION MODE banner.
// ============================================================================

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..');

function parsePort() {
  const idx = process.argv.indexOf('--port');
  if (idx !== -1 && process.argv[idx + 1]) {
    const p = Number(process.argv[idx + 1]);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) return p;
  }
  const envPort = Number(process.env.LUMINAGRID_DEMO_PORT || 8090);
  return Number.isInteger(envPort) && envPort >= 1024 && envPort <= 65535 ? envPort : 8090;
}

const PORT = parsePort();
const HOST = process.env.LUMINAGRID_DEMO_HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function isoMinutesAgo(mins) {
  return new Date(Date.now() - mins * 60_000).toISOString();
}

function monthKeyManila(date = new Date()) {
  const d = new Date(date.getTime() + 8 * 3600_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function dayKeyManila(offsetDays = 0) {
  const d = new Date(Date.now() + 8 * 3600_000 - offsetDays * 86400_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function buildInitialDemoState() {
  const nowIso = new Date().toISOString();
  const curMonth = monthKeyManila();
  const today = {};
  for (let i = 6; i >= 0; i--) {
    today[dayKeyManila(i)] = Number((0.68 + ((6 - i) % 3) * 0.14).toFixed(4));
  }
  const monthTotalKwh = Number(Object.values(today).reduce((a, b) => a + b, 0).toFixed(4));
  const rate = 13.6;

  return {
    _meta: {
      mode: 'SIMULATED_DEMO',
      version: 1,
      scenario: 'normal_night',
      updatedAt: nowIso,
    },
    system_config: {
      energy_rate_per_kwh: rate,
      power_fault_voltage_v: 3.0,
      bulb_fault_current_a: 0.5,
      heartbeat_timeout_minutes: 10,
      ldr_dusk_threshold: 1,
      ldr_dawn_threshold: 0,
    },
    counter: {
      fault: 510,
      notification: 610,
      maintenance: 210,
      user: 10,
      streetlight: 4,
    },
    user: {
      s001: {
        user_id: 's001',
        auth_uid: 'demo-uid-super',
        first_name: 'Demo',
        last_name: 'Super Admin',
        email: 'super@demo.luminagrid.local',
        role: 'super',
        contact_number: '09000000001',
        status: 'Active',
        created_at: '2026-08-01T00:00:00.000Z',
      },
      u001: {
        user_id: 'u001',
        auth_uid: 'demo-uid-admin',
        first_name: 'Elena',
        last_name: 'Reyes (Demo Admin)',
        email: 'admin@demo.luminagrid.local',
        role: 'admin',
        contact_number: '09000000002',
        status: 'Active',
        created_at: '2026-08-02T00:00:00.000Z',
      },
      u002: {
        user_id: 'u002',
        auth_uid: 'demo-uid-electrician',
        first_name: 'Marco',
        last_name: 'Santos (Demo Electrician)',
        email: 'electrician@demo.luminagrid.local',
        role: 'electrician',
        contact_number: '09000000003',
        status: 'Active',
        created_at: '2026-08-03T00:00:00.000Z',
      },
      u003: {
        user_id: 'u003',
        auth_uid: 'demo-uid-finance',
        first_name: 'Clara',
        last_name: 'Lim (Demo Finance)',
        email: 'finance@demo.luminagrid.local',
        role: 'finance',
        contact_number: '09000000004',
        status: 'Active',
        created_at: '2026-08-04T00:00:00.000Z',
      },
    },
    authz: {
      'demo-uid-super': { user_id: 's001', role: 'super', status: 'Active' },
      'demo-uid-admin': { user_id: 'u001', role: 'admin', status: 'Active' },
      'demo-uid-electrician': { user_id: 'u002', role: 'electrician', status: 'Active' },
      'demo-uid-finance': { user_id: 'u003', role: 'finance', status: 'Active' },
    },
    streetlight: {
      '1': {
        streetlight_id: 1,
        node_id: 'NODE-001',
        pole_number: 'P-001',
        barangay: 'Guadalupe',
        location: 'V. Rama Ave (Simulated)',
        latitude: 10.3238,
        longitude: 123.8835,
        installation_date: '2026-09-01',
        status: 'Active',
        last_seen: nowIso,
      },
      '2': {
        streetlight_id: 2,
        node_id: 'NODE-002',
        pole_number: 'P-002',
        barangay: 'Guadalupe',
        location: 'M. Velez St (Simulated)',
        latitude: 10.3229,
        longitude: 123.8838,
        installation_date: '2026-09-01',
        status: 'Active',
        last_seen: nowIso,
      },
      '3': {
        streetlight_id: 3,
        node_id: 'NODE-003',
        pole_number: 'P-003',
        barangay: 'Guadalupe',
        location: 'Guadalupe Elem. Rd (Simulated)',
        latitude: 10.32214,
        longitude: 123.88402,
        installation_date: '2026-09-01',
        status: 'Active',
        last_seen: nowIso,
      },
      '4': {
        streetlight_id: 4,
        node_id: 'NODE-004',
        pole_number: 'P-004',
        barangay: 'Guadalupe',
        location: 'Andres Abellana Ext (Simulated)',
        latitude: 10.3212,
        longitude: 123.8844,
        installation_date: '2026-09-01',
        status: 'Active',
        last_seen: nowIso,
      },
    },
    sensor_reading: {
      '1': {
        r_demo_101: { streetlight_id: 1, reading_id: 'r_demo_101', voltage: 11.96, current: 1.18, power_consumption: 14.11, ambient_light: 1, light_status: 'ON', timestamp: nowIso },
      },
      '2': {
        r_demo_201: { streetlight_id: 2, reading_id: 'r_demo_201', voltage: 11.91, current: 1.52, power_consumption: 18.10, ambient_light: 1, light_status: 'ON', timestamp: nowIso },
      },
      '3': {
        r_demo_301: { streetlight_id: 3, reading_id: 'r_demo_301', voltage: 11.94, current: 1.65, power_consumption: 19.70, ambient_light: 1, light_status: 'ON', timestamp: nowIso },
      },
      '4': {
        r_demo_401: { streetlight_id: 4, reading_id: 'r_demo_401', voltage: 11.97, current: 1.28, power_consumption: 15.32, ambient_light: 1, light_status: 'ON', timestamp: nowIso },
      },
    },
    fault_report: {
      f501: {
        fault_id: 'f501',
        streetlight_id: 3,
        reading_id: 'r_demo_hist_1',
        fault_type: 'Power Fault',
        description: '[SIMULATED] Voltage dropped below 3.0 V during nighttime operation.',
        severity: 'Critical',
        status: 'Resolved',
        detected_at: isoMinutesAgo(180),
        resolved_at: isoMinutesAgo(155),
      },
      f502: {
        fault_id: 'f502',
        streetlight_id: 4,
        reading_id: 'r_demo_hist_2',
        fault_type: 'Bulb Fault',
        description: '[SIMULATED] Supply voltage present (11.9 V) with current below 0.50 A threshold.',
        severity: 'High',
        status: 'Resolved',
        detected_at: isoMinutesAgo(95),
        resolved_at: isoMinutesAgo(70),
      },
    },
    maintenance_record: {
      m201: {
        maintenance_id: 'm201',
        fault_id: 'f501',
        streetlight_id: 3,
        user_id: 'u002',
        repair_date: isoMinutesAgo(155),
        repair_status: 'Completed',
        remarks: '[SIMULATED] Restored 12 V supply breaker and verified 11.94 V load.',
      },
      m202: {
        maintenance_id: 'm202',
        fault_id: 'f502',
        streetlight_id: 4,
        user_id: 'u002',
        repair_date: isoMinutesAgo(70),
        repair_status: 'Completed',
        remarks: '[SIMULATED] Replaced LED luminaire module and verified 1.28 A load.',
      },
    },
    notification: {
      n601: {
        notification_id: 'n601',
        fault_id: 'f501',
        user_id: 's001',
        notification_type: 'Resolution',
        message: '[SIMULATED] Node P-003 Power Fault resolved automatically upon telemetry restoration.',
        status: 'Read',
        sent_at: isoMinutesAgo(155),
      },
      n602: {
        notification_id: 'n602',
        fault_id: 'f502',
        user_id: 'u002',
        notification_type: 'Resolution',
        message: '[SIMULATED] Node P-004 Bulb Fault resolved automatically upon telemetry restoration.',
        status: 'Unread',
        sent_at: isoMinutesAgo(70),
      },
    },
    energy_monthly: {
      [curMonth]: {
        month: curMonth,
        total_kwh: monthTotalKwh,
        cost: Number((monthTotalKwh * rate).toFixed(2)),
        updated_at: nowIso,
        today,
        nodes: {
          '1': { streetlight_id: 1, total_kwh: Number((monthTotalKwh * 0.22).toFixed(4)), cost: Number((monthTotalKwh * 0.22 * rate).toFixed(2)), updated_at: nowIso },
          '2': { streetlight_id: 2, total_kwh: Number((monthTotalKwh * 0.26).toFixed(4)), cost: Number((monthTotalKwh * 0.26 * rate).toFixed(2)), updated_at: nowIso },
          '3': { streetlight_id: 3, total_kwh: Number((monthTotalKwh * 0.29).toFixed(4)), cost: Number((monthTotalKwh * 0.29 * rate).toFixed(2)), updated_at: nowIso },
          '4': { streetlight_id: 4, total_kwh: Number((monthTotalKwh * 0.23).toFixed(4)), cost: Number((monthTotalKwh * 0.23 * rate).toFixed(2)), updated_at: nowIso },
        },
      },
    },
    audit_log: {
      a001: {
        log_id: 'a001',
        actor_uid: 'demo-uid-super',
        actor_role: 'super',
        action: 'DEMO_SESSION_INITIALIZED',
        target: 'system',
        details: 'Isolated synthetic Demonstration Mode started (zero production Firebase/SQLite access).',
        timestamp: nowIso,
      },
    },
  };
}

let state = buildInitialDemoState();
let seq = 1000;

function bumpVersion() {
  state._meta.version += 1;
  state._meta.updatedAt = new Date().toISOString();
}

function getByPath(root, relPath) {
  const clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
  if (!clean) return root;
  const parts = clean.split('/');
  let cur = root;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return null;
    cur = cur[p];
  }
  return cur === undefined ? null : cur;
}

function setByPath(root, relPath, val) {
  const clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
  if (!clean) {
    if (val && typeof val === 'object') state = val;
    return;
  }
  const parts = clean.split('/');
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  const last = parts[parts.length - 1];
  if (val === null || val === undefined) delete cur[last];
  else cur[last] = val;
  bumpVersion();
}

function updateByPath(root, relPath, updates) {
  if (!updates || typeof updates !== 'object') return;
  const base = String(relPath || '').replace(/^\/+|\/+$/g, '');
  for (const [k, v] of Object.entries(updates)) {
    const full = base ? `${base}/${k}` : k;
    setByPath(root, full, v);
  }
}

function addDemoReading(sid, { voltage, current, ambient_light, light_status, timestamp }) {
  seq += 1;
  const rid = `r_demo_${seq}`;
  const ts = timestamp || new Date().toISOString();
  const power = Number((voltage * current).toFixed(2));
  if (!state.sensor_reading[sid]) state.sensor_reading[sid] = {};
  state.sensor_reading[sid][rid] = {
    streetlight_id: Number(sid),
    reading_id: rid,
    voltage: Number(voltage.toFixed(2)),
    current: Number(current.toFixed(3)),
    power_consumption: power,
    ambient_light,
    light_status,
    timestamp: ts,
  };
  // Keep latest 15 readings per node in memory
  const keys = Object.keys(state.sensor_reading[sid]);
  if (keys.length > 15) {
    for (const old of keys.slice(0, keys.length - 15)) delete state.sensor_reading[sid][old];
  }
  if (state.streetlight[sid]) state.streetlight[sid].last_seen = ts;
  return rid;
}

function resolvePendingForSid(sid, nowIso) {
  const resolvedIds = [];
  for (const [fid, f] of Object.entries(state.fault_report || {})) {
    if (String(f.streetlight_id) === String(sid) && f.status === 'Pending') {
      f.status = 'Resolved';
      f.resolved_at = nowIso;
      resolvedIds.push(fid);
    }
  }
  return resolvedIds;
}

function notifyUsers(faultId, type, message, nowIso) {
  for (const uid of ['s001', 'u002']) {
    state.counter.notification += 1;
    const nid = `n${state.counter.notification}`;
    state.notification[nid] = {
      notification_id: nid,
      fault_id: faultId,
      user_id: uid,
      notification_type: type,
      message,
      status: 'Unread',
      sent_at: nowIso,
    };
  }
}

function applyScenario(scenario) {
  const nowIso = new Date().toISOString();
  state._meta.scenario = scenario;

  if (scenario === 'restore_all' || scenario === 'normal_night') {
    const nom = { '1': [11.96, 1.18], '2': [11.91, 1.52], '3': [11.94, 1.65], '4': [11.97, 1.28] };
    for (const sid of ['1', '2', '3', '4']) {
      const [v, i] = nom[sid];
      addDemoReading(sid, { voltage: v, current: i, ambient_light: 1, light_status: 'ON', timestamp: nowIso });
      const resolved = resolvePendingForSid(sid, nowIso);
      state.streetlight[sid].status = 'Active';
      for (const fid of resolved) {
        notifyUsers(fid, 'Resolution', `[SIMULATED] Node P-00${sid} restored to normal nighttime operation (${v.toFixed(2)} V, ${i.toFixed(2)} A).`, nowIso);
      }
    }
  } else if (scenario === 'daytime') {
    for (const sid of ['1', '2', '3', '4']) {
      addDemoReading(sid, { voltage: 0.0, current: 0.0, ambient_light: 0, light_status: 'OFF', timestamp: nowIso });
      resolvePendingForSid(sid, nowIso);
      state.streetlight[sid].status = 'Active';
    }
  } else if (scenario === 'power_fault_p3') {
    const rid = addDemoReading('3', { voltage: 0.0, current: 0.0, ambient_light: 1, light_status: 'OFF', timestamp: nowIso });
    resolvePendingForSid('3', nowIso);
    state.counter.fault += 1;
    const fid = `f${state.counter.fault}`;
    state.fault_report[fid] = {
      fault_id: fid,
      streetlight_id: 3,
      reading_id: rid,
      fault_type: 'Power Fault',
      description: '[SIMULATED] Power fault detected at P-003: Voltage 0.00 V (< 3.0 V threshold) during nighttime.',
      severity: 'Critical',
      status: 'Pending',
      detected_at: nowIso,
      resolved_at: null,
    };
    state.streetlight['3'].status = 'Faulty';
    notifyUsers(fid, 'Fault Alert', '[SIMULATED] Power Fault detected at Node P-003 (0.00 V, 0.00 A).', nowIso);
  } else if (scenario === 'bulb_fault_p4') {
    const rid = addDemoReading('4', { voltage: 11.95, current: 0.01, ambient_light: 1, light_status: 'OFF', timestamp: nowIso });
    resolvePendingForSid('4', nowIso);
    state.counter.fault += 1;
    const fid = `f${state.counter.fault}`;
    state.fault_report[fid] = {
      fault_id: fid,
      streetlight_id: 4,
      reading_id: rid,
      fault_type: 'Bulb Fault',
      description: '[SIMULATED] Bulb fault detected at P-004: 11.95 V present with 0.01 A (< 0.50 A threshold) at night.',
      severity: 'High',
      status: 'Pending',
      detected_at: nowIso,
      resolved_at: null,
    };
    state.streetlight['4'].status = 'Faulty';
    notifyUsers(fid, 'Fault Alert', '[SIMULATED] Bulb Fault detected at Node P-004 (11.95 V, 0.01 A).', nowIso);
  } else if (scenario === 'offline_p2') {
    const staleIso = isoMinutesAgo(18);
    state.streetlight['2'].last_seen = staleIso;
    state.streetlight['2'].status = 'Offline';
    resolvePendingForSid('2', nowIso);
    state.counter.fault += 1;
    const fid = `f${state.counter.fault}`;
    state.fault_report[fid] = {
      fault_id: fid,
      streetlight_id: 2,
      reading_id: null,
      fault_type: 'Node Offline',
      description: '[SIMULATED] Node offline. No heartbeat received within the configured 10-minute heartbeat timeout.',
      severity: 'Medium',
      status: 'Pending',
      detected_at: nowIso,
      resolved_at: null,
    };
    notifyUsers(fid, 'Fault Alert', '[SIMULATED] Node P-002 marked Offline (heartbeat age 18 min).', nowIso);
  }
  bumpVersion();
}

// Gentle synthetic telemetry pulse every 8 seconds for online Active nodes
const pulseTimer = setInterval(() => {
  if (state._meta.scenario === 'daytime') return;
  const nowIso = new Date().toISOString();
  const base = { '1': [11.95, 1.18], '2': [11.91, 1.52], '3': [11.93, 1.65], '4': [11.96, 1.28] };
  for (const sid of ['1', '2', '3', '4']) {
    if (state.streetlight[sid]?.status !== 'Active') continue;
    const [bv, bi] = base[sid];
    const jitterV = ((Math.sin(Date.now() / 4000 + Number(sid)) * 0.04));
    const jitterI = ((Math.cos(Date.now() / 5000 + Number(sid)) * 0.02));
    addDemoReading(sid, {
      voltage: bv + jitterV,
      current: Math.max(0.55, bi + jitterI),
      ambient_light: 1,
      light_status: 'ON',
      timestamp: nowIso,
    });
  }
  bumpVersion();
}, 8000);
pulseTimer.unref();

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function rewriteHtmlForDemo(html) {
  let out = html
    .replace(/<script[^>]*gstatic\.com\/firebasejs\/[^>]*><\/script>\s*/gi, '')
    .replace(/<script[^>]*src=["']js\/firebase-config\.js["'][^>]*><\/script>/gi,
      '<script src="/demo/demo-bootstrap.js"></script>');
  if (!out.includes('/demo/demo-bootstrap.js')) {
    out = out.replace(/<\/head>/i, '  <script src="/demo/demo-bootstrap.js"></script>\n</head>');
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Health endpoint
    if (method === 'GET' && pathname === '/api/demo/health') {
      return sendJson(res, 200, {
        ok: true,
        mode: 'SIMULATED_DEMO',
        isolated: true,
        productionFirebaseTouched: false,
        productionSqliteTouched: false,
        scenario: state._meta.scenario,
        version: state._meta.version,
        timestamp: new Date().toISOString(),
      });
    }

    // Read full demo state or path
    if (method === 'GET' && pathname === '/api/demo/state') {
      const p = reqUrl.searchParams.get('path') || '';
      return sendJson(res, 200, { version: state._meta.version, scenario: state._meta.scenario, value: getByPath(state, p) });
    }

    // Mutate demo state (set / update / remove)
    if (method === 'POST' && pathname === '/api/demo/mutate') {
      const body = await readBody(req);
      if (body.op === 'set') setByPath(state, body.path || '', body.value);
      else if (body.op === 'update') updateByPath(state, body.path || '', body.value);
      else if (body.op === 'remove') setByPath(state, body.path || '', null);
      else return sendJson(res, 400, { ok: false, error: 'Unsupported op' });
      return sendJson(res, 200, { ok: true, version: state._meta.version });
    }

    // Trigger fault/recovery scenario
    if (method === 'POST' && pathname === '/api/demo/scenario') {
      const body = await readBody(req);
      applyScenario(String(body.scenario || 'normal_night'));
      return sendJson(res, 200, { ok: true, scenario: state._meta.scenario, version: state._meta.version });
    }

    // Reset synthetic state
    if (method === 'POST' && pathname === '/api/demo/reset') {
      state = buildInitialDemoState();
      return sendJson(res, 200, { ok: true, version: state._meta.version });
    }

    // Serve static files from repo root (with safe path containment)
    let relPath = pathname === '/' ? '/index.html' : pathname;
    relPath = decodeURIComponent(relPath).replace(/^\/+/, '');
    const fullPath = path.resolve(REPO_ROOT, relPath);
    if (!fullPath.startsWith(REPO_ROOT + path.sep) && fullPath !== REPO_ROOT) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      res.writeHead(404);
      return res.end('Not found');
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';
    if (ext === '.html') {
      const rawHtml = fs.readFileSync(fullPath, 'utf8');
      const demoHtml = rewriteHtmlForDemo(rawHtml);
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
      return res.end(demoHtml);
    }

    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
    fs.createReadStream(fullPath).pipe(res);
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`LuminaGrid Isolated Demonstration Mode running at http://${HOST}:${PORT}`);
  console.log('SIMULATED DATA ONLY — Zero production Firebase or SQLite connections.');
});
