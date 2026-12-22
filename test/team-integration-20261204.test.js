'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const ReportExporter = require(path.join(ROOT, 'js', 'report-exporter.js'));
const { createApiServer } = require(path.join(ROOT, 'backend', 'api-server.js'));

// ---------- Minimal in-memory Firebase RTDB + Auth harness ----------
function clone(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

function createFakeDb(initial = {}) {
  const store = clone(initial);
  let failNextRootUpdate = false;

  function getPath(p) {
    if (!p) return store;
    const parts = String(p).split('/').filter(Boolean);
    let cur = store;
    for (const part of parts) {
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = cur[part];
    }
    return cur;
  }

  function setPath(p, val) {
    const parts = String(p).split('/').filter(Boolean);
    if (!parts.length) return;
    let cur = store;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    if (val === null || val === undefined) {
      delete cur[parts[parts.length - 1]];
    } else {
      cur[parts[parts.length - 1]] = clone(val);
    }
  }

  function makeRef(p = '') {
    const clean = String(p || '').replace(/^\/+|\/+$/g, '');
    return {
      async once() {
        const val = getPath(clean);
        return {
          exists: () => val !== undefined && val !== null,
          val: () => (val === undefined ? null : clone(val)),
        };
      },
      async set(val) {
        setPath(clean, val);
      },
      async update(patch) {
        if (!clean && failNextRootUpdate) {
          failNextRootUpdate = false;
          throw new Error('Simulated RTDB multi-path update failure');
        }
        for (const [k, v] of Object.entries(patch || {})) {
          const full = clean ? `${clean}/${k}` : k;
          setPath(full, v);
        }
      },
      async remove() {
        setPath(clean, null);
      },
    };
  }

  return {
    ref: makeRef,
    _store: store,
    failNextRootUpdate() { failNextRootUpdate = true; },
  };
}

function createFakeAuth(users = {}) {
  const records = clone(users);
  const revoked = [];
  const updateHistory = [];
  return {
    _records: records,
    _revoked: revoked,
    _updateHistory: updateHistory,
    async verifyIdToken(token) {
      const u = Object.values(records).find((r) => r.token === token);
      if (!u || u.disabled) throw new Error('Invalid or disabled token');
      return { uid: u.uid, email: u.email, name: u.displayName || null };
    },
    async createUser({ email, password, displayName, disabled }) {
      const uid = 'uid_' + (Object.keys(records).length + 1);
      records[uid] = { uid, email, password, displayName, disabled: Boolean(disabled) };
      return { uid, email };
    },
    async updateUser(uid, patch) {
      if (!records[uid]) throw new Error('auth/user-not-found');
      Object.assign(records[uid], patch);
      updateHistory.push({ uid, patch: clone(patch) });
      return clone(records[uid]);
    },
    async revokeRefreshTokens(uid) {
      revoked.push(uid);
    },
    async deleteUser(uid) {
      delete records[uid];
    },
  };
}

function requestJson(baseUrl, method, pathname, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// ============================================================
// 1. Password Recovery & Account Enumeration Protection
// ============================================================
test('forgot-password flow: enumeration-safe confirmation, duplicate guard, retry, and error handling', async () => {
  const listeners = new Map();
  const makeEl = (id, props = {}) => ({
    id,
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    style: { display: '' },
    focused: false,
    focus() { this.focused = true; },
    addEventListener(type, fn) {
      const list = listeners.get(id + ':' + type) || [];
      list.push(fn);
      listeners.set(id + ':' + type, list);
    },
    dispatch(type, evt = {}) {
      const list = listeners.get(id + ':' + type) || [];
      return Promise.all(list.map((fn) => fn(evt)));
    },
    ...props,
  });

  const els = {
    forgotPasswordForm: makeEl('forgotPasswordForm'),
    forgotEmail: makeEl('forgotEmail'),
    forgotError: makeEl('forgotError'),
    sendResetBtn: makeEl('sendResetBtn', { textContent: 'Send Reset Link' }),
    forgotFormView: makeEl('forgotFormView', { hidden: false }),
    forgotConfirmationView: makeEl('forgotConfirmationView', { hidden: true }),
    forgotRetryBtn: makeEl('forgotRetryBtn'),
  };

  let resetCalls = [];
  let nextResetBehavior = async () => {};
  const toasts = [];

  const sandbox = {
    document: { getElementById: (id) => els[id] || null },
    window: { location: { href: '' } },
    sessionStorage: { clear() {}, getItem() { return null; }, setItem() {} },
    auth: {
      async sendPasswordResetEmail(email) {
        resetCalls.push(email);
        return nextResetBehavior(email);
      },
    },
    showLuminaToast: (msg, opts) => toasts.push({ msg, opts }),
    wirePasswordToggle: () => null,
    console,
  };

  const authJs = fs.readFileSync(path.join(ROOT, 'js', 'auth.js'), 'utf8');
  vm.runInNewContext(authJs, sandbox, { filename: 'js/auth.js' });

  // 1) Invalid email rejected client-side
  els.forgotEmail.value = 'not-an-email';
  await els.forgotPasswordForm.dispatch('submit', { preventDefault() {} });
  assert.equal(resetCalls.length, 0);
  assert.equal(els.forgotError.style.display, 'block');
  assert.equal(els.forgotConfirmationView.hidden, true);

  // 2) Registered email -> confirmation state + duplicate in-flight blocked
  let releasePending;
  nextResetBehavior = () => new Promise((r) => { releasePending = r; });
  els.forgotEmail.value = 'registered@barangay.gov.ph';
  const p1 = els.forgotPasswordForm.dispatch('submit', { preventDefault() {} });
  const p2 = els.forgotPasswordForm.dispatch('submit', { preventDefault() {} });
  assert.equal(resetCalls.length, 1, 'duplicate in-flight submission must be blocked');
  assert.equal(els.sendResetBtn.disabled, true);
  releasePending();
  await Promise.all([p1, p2]);
  assert.equal(els.forgotFormView.hidden, true);
  assert.equal(els.forgotConfirmationView.hidden, false);
  const registeredToast = toasts[toasts.length - 1];

  // 3) Retry button restores form view cleanly
  await els.forgotRetryBtn.dispatch('click', {});
  assert.equal(els.forgotFormView.hidden, false);
  assert.equal(els.forgotConfirmationView.hidden, true);

  // 4) Unregistered email (auth/user-not-found) -> IDENTICAL confirmation state (no account enumeration!)
  nextResetBehavior = async () => {
    const err = new Error('There is no user record');
    err.code = 'auth/user-not-found';
    throw err;
  };
  els.forgotEmail.value = 'unknown-person@example.com';
  await els.forgotPasswordForm.dispatch('submit', { preventDefault() {} });
  assert.equal(els.forgotFormView.hidden, true, 'user-not-found must not reveal unregistered account');
  assert.equal(els.forgotConfirmationView.hidden, false);
  assert.equal(els.forgotError.textContent, '');
  assert.deepEqual(toasts[toasts.length - 1], registeredToast, 'toast must be identical for registered vs unregistered');

  // 5) Rate limit error shows real error and stays on form
  await els.forgotRetryBtn.dispatch('click', {});
  nextResetBehavior = async () => {
    const err = new Error('Too many requests');
    err.code = 'auth/too-many-requests';
    throw err;
  };
  await els.forgotPasswordForm.dispatch('submit', { preventDefault() {} });
  assert.equal(els.forgotFormView.hidden, false);
  assert.equal(els.forgotConfirmationView.hidden, true);
  assert.match(els.forgotError.textContent, /Too many reset requests/i);
});

// ============================================================
// 2. Trusted Backend User Lifecycle, Node Deletion & Audit Security
// ============================================================
test('backend security: missing auth_uid rejected, Auth rollback on RTDB fail, PH contact validation, active node delete blocked, XLSX export verified', async () => {
  const db = createFakeDb({
    authz: {
      uid_super: { user_id: 'u001', role: 'super', status: 'Active' },
      uid_admin: { user_id: 'u002', role: 'admin', status: 'Active' },
      uid_elec: { user_id: 'u003', role: 'electrician', status: 'Active' },
      uid_fin: { user_id: 'u004', role: 'finance', status: 'Active' },
    },
    user: {
      u001: { user_id: 'u001', auth_uid: 'uid_super', first_name: 'Super', last_name: 'Admin', email: 'super@test.ph', role: 'super', status: 'Active', contact_number: '09170000001' },
      u002: { user_id: 'u002', auth_uid: 'uid_admin', first_name: 'Brgy', last_name: 'Admin', email: 'admin@test.ph', role: 'admin', status: 'Active', contact_number: '09170000002' },
      u003: { user_id: 'u003', auth_uid: 'uid_elec', first_name: 'Juan', last_name: 'DelaCruz', email: 'elec@test.ph', role: 'electrician', status: 'Active', contact_number: '0917-123-4567' },
      u004: { user_id: 'u004', auth_uid: 'uid_fin', first_name: 'Maria', last_name: 'Santos', email: 'fin@test.ph', role: 'finance', status: 'Active', contact_number: '+639171234567' },
      u005: { user_id: 'u005', auth_uid: '', first_name: 'Legacy', last_name: 'NoUid', email: 'legacy@test.ph', role: 'electrician', status: 'Deactivated', contact_number: '09170000005' },
    },
    streetlight: {
      '1': { streetlight_id: 1, node_id: 'LG-01', pole_number: 'P-001', barangay: 'Guadalupe', location: 'Main St', latitude: 10.31, longitude: 123.88, status: 'Active', last_seen: new Date().toISOString() },
      '2': { streetlight_id: 2, node_id: 'LG-02', pole_number: 'P-002', barangay: 'Guadalupe', location: '2nd St', latitude: 10.32, longitude: 123.89, status: 'Offline' },
      '9': { streetlight_id: 9, node_id: 'LG-09', pole_number: 'P-009', barangay: 'Guadalupe', location: 'Retired Corner', latitude: 10.33, longitude: 123.90, status: 'Offline' },
    },
    device_authz: {
      dev_uid_2: { streetlight_id: 2, status: 'Active' },
    },
    fault_report: {
      f_hist_9: { fault_id: 'f_hist_9', streetlight_id: '9', fault_type: 'Bulb Fault', status: 'Resolved' },
    },
    energy_monthly: {
      '2026-11': {
        total_kwh: 12.5,
        nodes: {
          '1': { total_kwh: 7.5 },
          '9': { total_kwh: 5.0 },
        },
        daily: {
          '2026-11-15': 6.0,
          '2026-11-16': 6.5,
        },
      },
      '2026-12': {
        total_kwh: 8.0,
        nodes: {
          '1': { total_kwh: 8.0 },
        },
        daily: {
          '2026-12-01': 8.0,
        },
      },
    },
    system_config: { energy_rate_per_kwh: 13.6, heartbeat_timeout_minutes: 10 },
  });

  const auth = createFakeAuth({
    uid_super: { uid: 'uid_super', email: 'super@test.ph', token: 'tok_super', disabled: false },
    uid_admin: { uid: 'uid_admin', email: 'admin@test.ph', token: 'tok_admin', disabled: false },
    uid_elec: { uid: 'uid_elec', email: 'elec@test.ph', token: 'tok_elec', disabled: false },
    uid_fin: { uid: 'uid_fin', email: 'fin@test.ph', token: 'tok_fin', disabled: false },
  });

  const { server } = createApiServer({ auth, db, logDir: null, dataDir: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1) Missing auth_uid MUST be rejected (409) and status unchanged
    const missingUidRes = await requestJson(baseUrl, 'POST', '/api/v1/users/u005/reactivate', { token: 'tok_super' });
    assert.equal(missingUidRes.status, 409);
    assert.equal(missingUidRes.json.error.code, 'missing_auth_uid');
    assert.equal(db._store.user.u005.status, 'Deactivated');

    // 2) Unauthorized roles cannot reactivate/deactivate
    const unauthReact = await requestJson(baseUrl, 'POST', '/api/v1/users/u003/deactivate', { token: 'tok_elec' });
    assert.equal(unauthReact.status, 403);
    const adminOnSuper = await requestJson(baseUrl, 'POST', '/api/v1/users/u001/deactivate', { token: 'tok_admin' });
    assert.equal(adminOnSuper.status, 403);

    // 3) Partial failure rollback: if RTDB update throws after auth.updateUser, Auth disabled reverts!
    db.failNextRootUpdate();
    const failDeact = await requestJson(baseUrl, 'POST', '/api/v1/users/u003/deactivate', { token: 'tok_admin' });
    assert.equal(failDeact.status, 500);
    assert.equal(auth._records.uid_elec.disabled, false, 'Auth disabled must roll back on RTDB failure');
    assert.equal(db._store.user.u003.status, 'Active');

    // 4) Authorized deactivate + reactivate syncs Auth, /user, /authz, revokes tokens, and writes server audit
    const okDeact = await requestJson(baseUrl, 'POST', '/api/v1/users/u003/deactivate', { token: 'tok_admin' });
    assert.equal(okDeact.status, 200);
    assert.equal(auth._records.uid_elec.disabled, true);
    assert.ok(auth._revoked.includes('uid_elec'));
    assert.equal(db._store.user.u003.status, 'Deactivated');
    assert.equal(db._store.authz.uid_elec.status, 'Deactivated');

    const okReact = await requestJson(baseUrl, 'POST', '/api/v1/users/u003/reactivate', { token: 'tok_admin' });
    assert.equal(okReact.status, 200);
    assert.equal(auth._records.uid_elec.disabled, false);
    assert.equal(db._store.user.u003.status, 'Active');
    assert.equal(db._store.authz.uid_elec.status, 'Active');

    // 5) Server-side PH contact validation (rejects invalid, normalizes historical dashes)
    const badContact = await requestJson(baseUrl, 'PATCH', '/api/v1/users/u003', {
      token: 'tok_admin',
      body: { contact_number: '12345' },
    });
    assert.equal(badContact.status, 400);
    const goodContact = await requestJson(baseUrl, 'PATCH', '/api/v1/users/u003', {
      token: 'tok_admin',
      body: { contact_number: '0917-123-4567' },
    });
    assert.equal(goodContact.status, 200);
    assert.equal(goodContact.json.user.contact_number, '09171234567');

    // 6) Active physical node deletion BLOCKED (409)
    const delActive = await requestJson(baseUrl, 'DELETE', '/api/v1/streetlights/1', { token: 'tok_super' });
    assert.equal(delActive.status, 409);
    assert.equal(delActive.json.error.code, 'active_node_protected');
    assert.ok(db._store.streetlight['1']);

    // 7) Node with active device_authz deletion BLOCKED (409)
    const delBound = await requestJson(baseUrl, 'DELETE', '/api/v1/streetlights/2', { token: 'tok_super' });
    assert.equal(delBound.status, 409);
    assert.equal(delBound.json.error.code, 'active_device_authz');
    assert.ok(db._store.streetlight['2']);

    // 8) Offline/retired node without active device_authz succeeds AND preserves historical fault/energy data
    const delRetired = await requestJson(baseUrl, 'DELETE', '/api/v1/streetlights/9', { token: 'tok_admin' });
    assert.equal(delRetired.status, 200);
    assert.equal(delRetired.json.deleted, true);
    assert.equal(db._store.streetlight['9'], undefined);
    assert.ok(db._store.fault_report.f_hist_9, 'historical fault must be preserved');
    assert.equal(db._store.energy_monthly['2026-11'].nodes['9'].total_kwh, 5.0, 'historical energy must be preserved');

    // 9) Trusted server-side audit logs recorded with server-verified actor_name
    const logsRes = await requestJson(baseUrl, 'GET', '/api/v1/audit-logs?limit=50', { token: 'tok_super' });
    assert.equal(logsRes.status, 200);
    const actions = logsRes.json.items.map((x) => `${x.action}:${x.outcome}`);
    assert.ok(actions.includes('USER_DEACTIVATE:success'));
    assert.ok(actions.includes('USER_REACTIVATE:success'));
    assert.ok(actions.includes('STREETLIGHT_DELETE:rejected'));
    assert.ok(actions.includes('STREETLIGHT_DELETE:success'));
    const delAudit = logsRes.json.items.find((x) => x.action === 'STREETLIGHT_DELETE' && x.outcome === 'success');
    assert.equal(delAudit.actor_name, 'Brgy Admin');
    assert.equal(delAudit.actor_role, 'admin');

    // 10) Genuine XLSX export via API (finance authorized, admin forbidden)
    const finXlsx = await requestJson(baseUrl, 'GET', '/api/v1/reports/export?format=xlsx&reportType=node_breakdown&timeframe=monthly', { token: 'tok_fin' });
    assert.equal(finXlsx.status, 200);
    assert.match(finXlsx.headers['content-type'], /spreadsheetml\.sheet/);
    assert.equal(finXlsx.body[0], 0x50); // 'P'
    assert.equal(finXlsx.body[1], 0x4b); // 'K'
    const xlsxStr = finXlsx.body.toString('latin1');
    assert.ok(xlsxStr.includes('xl/workbook.xml'));
    assert.ok(xlsxStr.includes('xl/worksheets/sheet1.xml'));
    assert.ok(xlsxStr.includes('xl/styles.xml'));

    const adminExport = await requestJson(baseUrl, 'GET', '/api/v1/reports/export?format=xlsx', { token: 'tok_admin' });
    assert.equal(adminExport.status, 403);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ============================================================
// 3. Report Exporter: Worker Schema total_kwh, No Double Counting, Historical Filters, XLSX/CSV/PDF/DOCX
// ============================================================
test('report exporter produces valid XLSX/CSV/PDF/DOCX with worker total_kwh schema, historical filtering, and formula-injection protection', () => {
  const monthly = {
    '2025-10': {
      total_kwh: 10.0,
      nodes: { '1': { total_kwh: 6.0 }, '2': { total_kwh: 4.0 } },
      daily: { '2025-10-05': 4.0, '2025-10-06': 6.0 },
    },
    '2026-11': {
      total_kwh: 20.0,
      nodes: { '1': { total_kwh: 12.0 }, '2': { total_kwh: 8.0 } },
      daily: { '2026-11-20': 20.0 },
    },
  };
  const streetlights = [
    { streetlight_id: 1, node_id: 'LG-01', pole_number: 'P-001', barangay: 'Guadalupe', location: '=HYPERLINK("http://evil","Click")' },
    { streetlight_id: 2, node_id: 'LG-02', pole_number: 'P-002', barangay: 'Guadalupe', location: 'V. Rama Ave' },
  ];

  // Historical date filter (2025-10 only — must NOT pre-restrict to current year/month!)
  const histNodeReport = ReportExporter.buildAuthorizedEnergyReport({
    role: 'finance',
    reportType: 'node_breakdown',
    timeframe: 'monthly',
    startDate: '2025-10-01',
    endDate: '2025-10-31',
    monthly,
    streetlights,
    ratePerKwh: 13.6,
  });
  assert.equal(histNodeReport.rows.length, 2);
  assert.equal(histNodeReport.totals.totalKwh, 10.0, 'must sum node total_kwh without double counting');
  assert.equal(histNodeReport.totals.totalCost, 136.0);
  assert.equal(histNodeReport.organizationName, 'Barangay Guadalupe');

  // Verify all 4 formats
  const xlsx = ReportExporter.getExportDescriptor(histNodeReport, 'xlsx');
  assert.equal(xlsx.extension, 'xlsx');
  assert.equal(xlsx.bytes[0], 0x50);
  assert.equal(xlsx.bytes[1], 0x4b);
  const xlsxAscii = Buffer.from(xlsx.bytes).toString('utf8');
  assert.ok(xlsxAscii.includes('&apos;=HYPERLINK') || xlsxAscii.includes("'=HYPERLINK"), 'XLSX must neutralize leading formula character');
  assert.ok(xlsxAscii.includes('Barangay Guadalupe'));

  const csv = ReportExporter.getExportDescriptor(histNodeReport, 'csv');
  assert.equal(csv.extension, 'csv');
  const csvText = Buffer.from(csv.bytes).toString('utf8');
  assert.ok(csvText.includes("'=HYPERLINK"), 'CSV must neutralize leading formula character');

  const pdf = ReportExporter.getExportDescriptor(histNodeReport, 'pdf');
  assert.equal(pdf.extension, 'pdf');
  const pdfText = Buffer.from(pdf.bytes).toString('latin1');
  assert.ok(pdfText.startsWith('%PDF-1.4'));
  assert.ok(pdfText.includes('%%EOF'));

  const docx = ReportExporter.getExportDescriptor(histNodeReport, 'docx');
  assert.equal(docx.extension, 'docx');
  assert.equal(docx.bytes[0], 0x50);
  assert.equal(docx.bytes[1], 0x4b);
  assert.ok(Buffer.from(docx.bytes).toString('latin1').includes('word/document.xml'));
});

// ============================================================
// 4. Static Security, Favicon, Auth Guard & DataService Contract Audit
// ============================================================
test('all 12 HTML pages carry favicons, protected pages keep openProtectedPage, and client-side addAuditLog is absent', () => {
  const allHtml = [
    'index.html', 'forgot-password.html', 'super-admin.html',
    'dashboard.html', 'energy_data.html', 'energy-analytics.html',
    'fault-records.html', 'maintenance.html', 'node-management.html',
    'notifications.html', 'system-logs.html', 'user-management.html',
  ];
  const protectedHtml = allHtml.slice(3);

  for (const file of allHtml) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(html.includes('assets/favicon.ico'), `${file} missing favicon.ico`);
    assert.ok(html.includes('assets/favicon-32x32.png'), `${file} missing favicon-32x32.png`);
    assert.ok(html.includes('assets/apple-touch-icon.png'), `${file} missing apple-touch-icon.png`);
  }
  for (const file of protectedHtml) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(html.includes('data-auth-pending'), `${file} missing data-auth-pending`);
    assert.ok(html.includes('openProtectedPage('), `${file} missing openProtectedPage guard`);
  }

  const dsSrc = fs.readFileSync(path.join(ROOT, 'js', 'data-service.js'), 'utf8');
  assert.ok(!/function\s+addAuditLog\b/.test(dsSrc), 'client-side addAuditLog must NOT exist in js/data-service.js');
  assert.ok(/async\s+function\s+reactivateUser\b/.test(dsSrc), 'reactivateUser must exist in js/data-service.js');
  assert.ok(dsSrc.includes('/reactivate'), 'reactivateUser must call trusted backend /reactivate route');

  const superJs = fs.readFileSync(path.join(ROOT, 'js', 'super-admin.js'), 'utf8');
  assert.ok(!/passphrase/i.test(superJs), 'hardcoded passphrase must never be restored in super-admin.js');
});
