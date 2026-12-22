// ============================================================================
// LuminaGrid — Isolated Demonstration Mode Browser Shim
// ----------------------------------------------------------------------------
// Injected ONLY by demo/demo-server.cjs on localhost. Replaces the Firebase
// Web SDK with a local in-memory/HTTP client targeting /api/demo/* so zero
// production Firebase traffic occurs while exercising the REAL LuminaGrid UI.
// ============================================================================
(function () {
  'use strict';

  window.LUMINAGRID_DEMO_MODE = true;
  window.LUMINAGRID_API_URL = '';

  const DEMO_ACCOUNTS = {
    super:       { uid: 'demo-uid-super',       user_id: 's001', email: 'super@demo.luminagrid.local',       label: 'Super Admin',   landing: 'dashboard.html' },
    admin:       { uid: 'demo-uid-admin',       user_id: 'u001', email: 'admin@demo.luminagrid.local',       label: 'LGU Admin',     landing: 'user-management.html' },
    electrician: { uid: 'demo-uid-electrician', user_id: 'u002', email: 'electrician@demo.luminagrid.local', label: 'Electrician',   landing: 'dashboard.html' },
    finance:     { uid: 'demo-uid-finance',     user_id: 'u003', email: 'finance@demo.luminagrid.local',     label: 'Finance',       landing: 'dashboard.html' },
  };

  // Support ?demoRole=super|admin|electrician|finance for reproducible testing & screenshots
  try {
    const qp = new URLSearchParams(window.location.search);
    const reqRole = qp.get('demoRole');
    if (reqRole && DEMO_ACCOUNTS[reqRole]) {
      localStorage.setItem('luminagrid_demo_role', reqRole);
      sessionStorage.setItem('luminagrid_role', reqRole);
    }
  } catch {}

  let currentRole = localStorage.getItem('luminagrid_demo_role') || 'super';
  if (!DEMO_ACCOUNTS[currentRole]) currentRole = 'super';
  const isLoginPage = /(^|\/)(index\.html|forgot-password\.html)?$/i.test(window.location.pathname);
  let signedIn = localStorage.getItem('luminagrid_demo_signed_in') !== 'false';
  if (!isLoginPage && !signedIn) {
    signedIn = true;
    localStorage.setItem('luminagrid_demo_signed_in', 'true');
  }

  let cacheRoot = null;
  let cacheVersion = -1;
  const listeners = new Set();
  const authListeners = new Set();

  function clone(v) {
    return v === undefined ? null : JSON.parse(JSON.stringify(v));
  }

  function getPath(root, relPath) {
    const clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
    if (!clean) return root;
    let cur = root;
    for (const part of clean.split('/')) {
      if (cur == null || typeof cur !== 'object') return null;
      cur = cur[part];
    }
    return cur === undefined ? null : cur;
  }

  function makeSnap(val, key) {
    return {
      key: key || null,
      val: () => clone(val),
      exists: () => val !== null && val !== undefined,
      forEach: (cb) => {
        if (val && typeof val === 'object') {
          for (const [k, v] of Object.entries(val)) {
            if (cb(makeSnap(v, k)) === true) break;
          }
        }
      },
    };
  }

  async function refreshState(force = false) {
    try {
      const res = await fetch('/api/demo/state', { cache: 'no-store' });
      const data = await res.json();
      if (force || data.version !== cacheVersion) {
        cacheRoot = data.value || {};
        cacheVersion = data.version;
        notifyListeners();
      }
    } catch (e) {
      console.warn('[DemoMode] state refresh error:', e);
    }
    return cacheRoot;
  }

  function applyQuery(val, q) {
    if (!val || typeof val !== 'object') return val;
    if (!q.limitToLast && !q.orderByChild) return val;
    let entries = Object.entries(val);
    if (q.orderByChild) {
      entries.sort((a, b) => {
        const av = a[1]?.[q.orderByChild] ?? '';
        const bv = b[1]?.[q.orderByChild] ?? '';
        return av < bv ? -1 : av > bv ? 1 : 0;
      });
    }
    if (q.limitToLast && entries.length > q.limitToLast) {
      entries = entries.slice(entries.length - q.limitToLast);
    }
    return Object.fromEntries(entries);
  }

  function notifyListeners() {
    for (const entry of [...listeners]) {
      const raw = getPath(cacheRoot, entry.path);
      const filtered = applyQuery(raw, entry.query);
      const key = entry.path ? entry.path.split('/').pop() : null;
      try { entry.cb(makeSnap(filtered, key)); } catch (e) { console.error(e); }
    }
  }

  async function mutate(op, relPath, value) {
    await fetch('/api/demo/mutate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, path: relPath, value }),
    });
    await refreshState(true);
  }

  function makeRef(relPath = '', query = {}) {
    const clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
    const key = clean ? clean.split('/').pop() : null;
    return {
      key,
      child: (sub) => makeRef(clean ? `${clean}/${sub}` : sub, {}),
      orderByChild: (field) => makeRef(clean, { ...query, orderByChild: field }),
      orderByKey: () => makeRef(clean, { ...query, orderByKey: true }),
      startAt: (v) => makeRef(clean, { ...query, startAt: v }),
      endAt: (v) => makeRef(clean, { ...query, endAt: v }),
      equalTo: (v) => makeRef(clean, { ...query, equalTo: v }),
      limitToLast: (n) => makeRef(clean, { ...query, limitToLast: n }),
      limitToFirst: (n) => makeRef(clean, { ...query, limitToFirst: n }),
      async once() {
        if (!cacheRoot) await refreshState(true);
        const val = applyQuery(getPath(cacheRoot, clean), query);
        return makeSnap(val, key);
      },
      on(event, cb) {
        const rec = { path: clean, query, cb };
        listeners.add(rec);
        Promise.resolve().then(async () => {
          if (!cacheRoot) await refreshState(true);
          if (listeners.has(rec)) {
            const val = applyQuery(getPath(cacheRoot, clean), query);
            cb(makeSnap(val, key));
          }
        });
        return cb;
      },
      off(event, cb) {
        for (const rec of [...listeners]) {
          if (rec.path === clean && (!cb || rec.cb === cb)) listeners.delete(rec);
        }
      },
      async set(val) { await mutate('set', clean, val); },
      async update(obj) { await mutate('update', clean, obj); },
      async remove() { await mutate('remove', clean, null); },
      push(val) {
        const newKey = `demo_${Date.now()}_${Math.random().toString(16).slice(2, 7)}`;
        const childRef = makeRef(clean ? `${clean}/${newKey}` : newKey);
        if (val !== undefined) childRef.set(val);
        return childRef;
      },
      async transaction(updater) {
        await refreshState(true);
        const cur = clone(getPath(cacheRoot, clean));
        const next = updater(cur);
        if (next === undefined) return { committed: false, snapshot: makeSnap(cur, key) };
        await mutate('set', clean, next);
        return { committed: true, snapshot: makeSnap(next, key) };
      },
    };
  }

  function makeUserObj() {
    if (!signedIn) return null;
    const acct = DEMO_ACCOUNTS[currentRole];
    return {
      uid: acct.uid,
      email: acct.email,
      displayName: acct.label,
      async getIdToken() { return 'demo-isolated-token'; },
    };
  }

  function emitAuth() {
    const u = makeUserObj();
    for (const cb of [...authListeners]) {
      try { cb(u); } catch (e) { console.error(e); }
    }
  }

  const demoAuth = {
    get currentUser() { return makeUserObj(); },
    onAuthStateChanged(cb) {
      authListeners.add(cb);
      Promise.resolve().then(async () => {
        if (!cacheRoot) await refreshState(true);
        cb(makeUserObj());
      });
      return () => authListeners.delete(cb);
    },
    async signInWithEmailAndPassword(email) {
      const normalized = String(email || '').trim().toLowerCase();
      let matched = Object.entries(DEMO_ACCOUNTS).find(([, a]) => a.email === normalized)?.[0];
      if (!matched) {
        if (normalized.includes('admin') && !normalized.includes('super')) matched = 'admin';
        else if (normalized.includes('elec')) matched = 'electrician';
        else if (normalized.includes('fin')) matched = 'finance';
        else matched = 'super';
      }
      currentRole = matched;
      signedIn = true;
      localStorage.setItem('luminagrid_demo_role', currentRole);
      localStorage.setItem('luminagrid_demo_signed_in', 'true');
      sessionStorage.setItem('luminagrid_role', currentRole);
      emitAuth();
      return { user: makeUserObj() };
    },
    async createUserWithEmailAndPassword(email) {
      return { user: { uid: `demo-uid-${Date.now()}`, email } };
    },
    async sendPasswordResetEmail() { return; },
    async signOut() {
      signedIn = false;
      localStorage.setItem('luminagrid_demo_signed_in', 'false');
      sessionStorage.clear();
      emitAuth();
    },
  };

  const demoDb = {
    ref: (p = '') => makeRef(p),
  };

  window.firebase = {
    apps: [{ name: '[DEFAULT]' }],
    initializeApp: () => ({
      name: '[DEFAULT]',
      auth: () => demoAuth,
      database: () => demoDb,
      delete: async () => {},
    }),
    auth: () => demoAuth,
    database: () => demoDb,
  };
  window.auth = demoAuth;
  window.db = demoDb;

  // Poll demo server every 2.5s for live synthetic pulse & scenario updates
  setInterval(() => { refreshState(false); }, 2500);

  // Inject clear SIMULATED DEMONSTRATION MODE banner & scenario controls
  function mountDemoBar() {
    if (document.getElementById('luminagrid-demo-banner')) return;
    const bar = document.createElement('div');
    bar.id = 'luminagrid-demo-banner';
    bar.style.cssText = [
      'position:fixed', 'top:0', 'left:0', 'right:0', 'z-index:99999',
      'background:#92400e', 'color:#fef3c7', 'font-family:system-ui,-apple-system,Segoe UI,sans-serif',
      'font-size:12px', 'padding:6px 14px', 'display:flex', 'flex-wrap:wrap',
      'align-items:center', 'justify-content:space-between', 'gap:8px',
      'box-shadow:0 2px 8px rgba(0,0,0,0.28)', 'border-bottom:2px solid #f59e0b'
    ].join(';');

    bar.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;font-weight:700;">
        <span style="background:#f59e0b;color:#1c1917;padding:2px 7px;border-radius:4px;font-size:11px;letter-spacing:.4px;">SIMULATED DEMO</span>
        <span>Isolated Synthetic Telemetry &amp; Fault Sandbox — Zero Production Firebase / SQLite Access</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <label style="font-weight:600;">Role:</label>
        <select id="demoRoleSelect" style="background:#fef3c7;color:#1c1917;border:1px solid #d97706;border-radius:4px;padding:2px 6px;font-size:12px;font-weight:600;">
          <option value="super">Super Administrator</option>
          <option value="admin">Barangay / LGU Administrator</option>
          <option value="electrician">Maintenance Electrician</option>
          <option value="finance">Budget / Finance Officer</option>
        </select>
        <button data-sc="normal_night" style="background:#166534;color:#fff;border:none;border-radius:4px;padding:3px 8px;cursor:pointer;font-size:11px;font-weight:600;">Normal Night</button>
        <button data-sc="power_fault_p3" style="background:#b91c1c;color:#fff;border:none;border-radius:4px;padding:3px 8px;cursor:pointer;font-size:11px;font-weight:600;">Power Fault (P-003)</button>
        <button data-sc="bulb_fault_p4" style="background:#c2410c;color:#fff;border:none;border-radius:4px;padding:3px 8px;cursor:pointer;font-size:11px;font-weight:600;">Bulb Fault (P-004)</button>
        <button data-sc="offline_p2" style="background:#374151;color:#fff;border:none;border-radius:4px;padding:3px 8px;cursor:pointer;font-size:11px;font-weight:600;">Offline (P-002)</button>
        <button data-sc="restore_all" style="background:#0369a1;color:#fff;border:none;border-radius:4px;padding:3px 8px;cursor:pointer;font-size:11px;font-weight:600;">Restore All</button>
      </div>
    `;
    document.body.prepend(bar);
    document.body.style.paddingTop = '38px';

    const sel = bar.querySelector('#demoRoleSelect');
    sel.value = currentRole;
    sel.addEventListener('change', () => {
      const next = sel.value;
      localStorage.setItem('luminagrid_demo_role', next);
      localStorage.setItem('luminagrid_demo_signed_in', 'true');
      sessionStorage.setItem('luminagrid_role', next);
      window.location.href = '/' + DEMO_ACCOUNTS[next].landing;
    });

    bar.querySelectorAll('button[data-sc]').forEach(btn => {
      btn.addEventListener('click', async () => {
        await fetch('/api/demo/scenario', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scenario: btn.getAttribute('data-sc') }),
        });
        await refreshState(true);
      });
    });

    // On login page, show quick demo credentials helper
    if (/(^|\/)(index\.html)?$/i.test(window.location.pathname)) {
      const form = document.querySelector('form');
      if (form && !document.getElementById('demoLoginHint')) {
        const box = document.createElement('div');
        box.id = 'demoLoginHint';
        box.style.cssText = 'margin-top:12px;padding:10px;border-radius:8px;background:#fffbeb;border:1px solid #f59e0b;color:#78350f;font-size:12px;';
        box.innerHTML = '<strong>Demo Mode Accounts (any password):</strong><br>' +
          '<code>super@demo.luminagrid.local</code> &bull; <code>admin@demo.luminagrid.local</code><br>' +
          '<code>electrician@demo.luminagrid.local</code> &bull; <code>finance@demo.luminagrid.local</code>';
        form.after(box);
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountDemoBar);
  } else {
    mountDemoBar();
  }
})();
