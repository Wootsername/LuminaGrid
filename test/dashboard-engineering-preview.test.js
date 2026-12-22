// Run: node --test test/dashboard-engineering-preview.test.js
// Verifies P-001 side-panel integration of the isolated Node 1 cellular engineering preview
// using real dashboard.html, js/dashboard.js, js/engineering-preview.js, and the real local
// Phase 22N /v1/preview/node001 API on a sandbox-local loopback port.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const readFile = rel => fs.readFileSync(path.join(root, rel), "utf8");

const phase7Dir = path.join(root, "backend/ingestion-phase7");
const phase22nIngressPath = path.join(root, "backend/ingestion-phase22n/src/phase22n-https-ingress.cjs");
const hasLocalIngressModules =
  fs.existsSync(path.join(phase7Dir, "src/protocol.cjs")) &&
  fs.existsSync(path.join(phase7Dir, "src/ledger.cjs")) &&
  fs.existsSync(phase22nIngressPath);

const protocol = hasLocalIngressModules ? require(path.join(phase7Dir, "src/protocol.cjs")) : null;
const Ledger = hasLocalIngressModules ? require(path.join(phase7Dir, "src/ledger.cjs")).Ledger : null;
const phase22nIngress = hasLocalIngressModules ? require(phase22nIngressPath) : {};
const {
  createPhase22nIngressServer,
  ENGINEERING_PREVIEW_PATH,
  LOCAL_PREVIEW_READ_PATH,
} = phase22nIngress;

function signPreviewPost(keyBuf, payloadObj, timestamp, nonce, requestId) {
  const bodyStr = JSON.stringify(payloadObj);
  const rawBody = Buffer.from(bodyStr, "utf8");
  const meta = {
    method: "POST",
    path: ENGINEERING_PREVIEW_PATH,
    audience: protocol.AUDIENCE,
    deviceId: "lg22-node001",
    keyId: "k_node001_v1",
    version: "1",
    timestamp,
    nonce,
    requestId,
  };
  const signature = protocol.mac(keyBuf, meta, protocol.sha(rawBody));
  return {
    bodyStr,
    headers: {
      "content-type": "application/json",
      "content-length": String(rawBody.length),
      "x-forwarded-proto": "https",
      "x-lg-device-id": meta.deviceId,
      "x-lg-key-id": meta.keyId,
      "x-lg-key-version": meta.version,
      "x-lg-timestamp": meta.timestamp,
      "x-lg-nonce": meta.nonce,
      "x-lg-request-id": meta.requestId,
      "x-lg-signature": signature,
    },
  };
}

function postLocal(port, reqPath, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "POST", headers }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(bodyStr);
  });
}

function createDashboardHarness(previewUrl) {
  const html = readFile("dashboard.html");
  const elements = {};
  for (const [, id] of html.matchAll(/id="([^"]+)"/g)) {
    let text = "";
    let markup = "";
    const classes = new Set();
    const handlers = {};
    elements[id] = {
      style: { display: id === "engineeringPreviewPanel" ? "none" : "" },
      className: "",
      disabled: false,
      classList: {
        add(...v) { v.forEach(x => classes.add(x)); },
        remove(...v) { v.forEach(x => classes.delete(x)); },
        contains(v) { return classes.has(v); },
      },
      addEventListener(ev, fn) { handlers[ev] = fn; },
      click() { if (handlers.click) handlers.click(); },
      set textContent(v) { text = String(v); markup = text; },
      get textContent() { return text; },
      set innerHTML(v) { markup = String(v); text = markup.replace(/<[^>]*>/g, ""); },
      get innerHTML() { return markup; },
    };
  }

  const nowIso = new Date().toISOString();
  const store = {
    streetlight: {
      1: { streetlight_id: 1, node_id: "NODE-001", pole_number: "P-001", location: "Pole 1", status: "Offline", last_seen: null, latitude: 10.32, longitude: 123.88 },
      2: { streetlight_id: 2, node_id: "NODE-002", pole_number: "P-002", location: "Pole 2", status: "Active", last_seen: nowIso, latitude: 10.321, longitude: 123.881 },
    },
    sensor_reading: {
      1: null,
      2: { r_2: { timestamp: nowIso, streetlight_id: 2, voltage: 12.1, current: 1.5, power_consumption: 18.15, ambient_light: 1, light_status: "ON" } },
    },
    system_config: { heartbeat_timeout_minutes: 10 },
    fault_report: {},
  };

  const firebaseWrites = [];
  const db = {
    ref(p) {
      const q = {
        orderByChild() { return q; },
        startAt() { return q; },
        endAt() { return q; },
        limitToLast() { return q; },
        async once() {
          const v = p.split("/").reduce((acc, k) => acc?.[k], store);
          return { val: () => (v == null ? null : JSON.parse(JSON.stringify(v))), exists: () => v != null };
        },
        set() { firebaseWrites.push(p); throw new Error("Unexpected Firebase write"); },
        update() { firebaseWrites.push(p); throw new Error("Unexpected Firebase write"); },
      };
      return q;
    },
  };

  const L = {
    map(id) {
      if (!elements[id]) throw new Error("Map container not found.");
      return { setView() { return this; }, fitBounds() {}, flyTo() {} };
    },
    tileLayer: () => ({ addTo() {} }),
    divIcon: v => v,
    latLngBounds: () => ({ pad() { return this; } }),
    marker: () => ({
      addTo() { return this; }, bindPopup() { return this; }, on() { return this; },
      setIcon() {}, setPopupContent() {}, openPopup() {}, remove() {},
    }),
  };

  const intervals = [];
  const ctx = vm.createContext({
    db, L, Date, console, fetch, AbortController, setTimeout, clearTimeout,
    LUMINAGRID_PREVIEW_URL: previewUrl,
    window: {},
    document: { getElementById: id => elements[id] || null },
    setInterval(fn, ms) { intervals.push({ fn, ms }); return intervals.length; },
  });
  ctx.window = ctx;
  vm.runInContext(readFile("js/utils.js"), ctx);
  vm.runInContext('requireRole = () => "electrician"; paintUserChip = wireLogout = gateNavByRole = () => {};', ctx);
  vm.runInContext(readFile("js/telemetry-time.js"), ctx);
  vm.runInContext(readFile("js/data-service.js") + "\nglobalThis.DataService = DataService;", ctx);
  vm.runInContext(readFile("js/dashboard.js"), ctx);
  vm.runInContext(readFile("js/engineering-preview.js"), ctx);
  return { html, elements, ctx, intervals, firebaseWrites };
}

test("P-001 side-panel renders live cellular preview from /v1/preview/node001, stays isolated from Firebase/OFFLINE, and hides for other poles", {
  skip: !hasLocalIngressModules && "Requires untracked local backend/ingestion-phase7 and backend/ingestion-phase22n modules"
}, async () => {
  const html = readFile("dashboard.html");
  const openDivs = (html.match(/<div\b/g) || []).length;
  const closeDivs = (html.match(/<\/div>/g) || []).length;
  assert.equal(openDivs, closeDivs, `Unbalanced <div> tags in dashboard.html (${openDivs} open vs ${closeDivs} close)`);
  const kpiIdx = html.indexOf('class="kpi-row"');
  const mainAreaIdx = html.indexOf('class="main-area"');
  const mapIdx = html.indexOf('id="map"');
  const sidePanelIdx = html.indexOf('id="sidePanel"');
  const detailIdx = html.indexOf('id="nodeDetailView"');
  const previewIdx = html.indexOf('id="engineeringPreviewPanel"');
  assert.ok(kpiIdx > 0 && mainAreaIdx > kpiIdx && mapIdx > mainAreaIdx && sidePanelIdx > mapIdx && detailIdx > sidePanelIdx && previewIdx > detailIdx,
    "dashboard.html must have .main-area wrapping #map and #sidePanel, with #engineeringPreviewPanel inside #nodeDetailView");
  assert.ok(html.includes("UNCALIBRATED"), "Must label values UNCALIBRATED");
  assert.ok(html.includes("LOCAL PREVIEW, NOT FIREBASE"), "Must label LOCAL PREVIEW, NOT FIREBASE");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumina-p001-panel-"));
  const ledger = new Ledger(path.join(tmpDir, "ledger.sqlite"));
  ledger.provision({ deviceId: "lg22-node001", logicalNode: "node001", sid: "1", keyId: "k_node001_v1", version: "1" });
  const keyBuf = Buffer.alloc(32, 0xA1);
  const ingress = createPhase22nIngressServer({
    engine: { async submit() { return { status: 403, body: { code: "staging_telemetry_disabled" } }; } },
    ledger,
    secrets: { get: (d, k, v) => (d === "lg22-node001" && k === "k_node001_v1" && v === "1" ? keyBuf : null) },
    trustLocalReverseProxy: true,
    clock: () => Date.now(),
  });

  try {
    const addr = await ingress.listenLoopback(0);
    const previewUrl = `http://127.0.0.1:${addr.port}${LOCAL_PREVIEW_READ_PATH}`;
    const h = createDashboardHarness(previewUrl);
    await h.ctx.refresh();
    await h.ctx.LuminaGridEngineeringPreview.pollOnce();

    // 1. Before any sample arrives: clicking P-001 opens preview in WAITING state; production stays OFFLINE.
    h.ctx.showNodeDetail("1");
    await h.ctx.LuminaGridEngineeringPreview.pollOnce();
    assert.equal(h.elements.nodeDetailView.style.display, "block");
    assert.equal(h.elements.engineeringPreviewPanel.style.display, "block");
    assert.equal(h.elements.engPreviewConnBadge.textContent, "WAITING");
    assert.equal(h.elements.detailConnection.textContent, "OFFLINE");
    assert.equal(h.elements.detailVoltage.textContent, "—");

    // 2. Post genuine unzeroed raw-ADC preview sample -> updates P-001 automatically without claiming amperes!
    const ts1 = new Date().toISOString();
    const signed1 = signPreviewPost(
      keyBuf,
      {
        preview: true,
        calibration_status: "UNCALIBRATED_ESTIMATE",
        bench_verified: false,
        streetlight_id: 1,
        ambient_light: 1,
        voltage_est_v: 12.0,
        current_est_a: null,
        power_est_w: null,
        v_adc_raw: 2978,
        v_adc_mv: 2400.0,
        i_adc_raw: 1172,
        i_adc_mv: 944.5,
        zero_mode: "UNZEROED_RAW_ONLY",
        settling: false,
        timestamp: ts1,
      },
      ts1,
      crypto.randomBytes(16).toString("hex"),
      crypto.randomBytes(16).toString("hex"),
    );
    const r1 = await postLocal(addr.port, ENGINEERING_PREVIEW_PATH, signed1.headers, signed1.bodyStr);
    assert.equal(r1.status, 200);
    await h.ctx.LuminaGridEngineeringPreview.pollOnce();

    assert.equal(h.elements.engineeringPreviewPanel.style.display, "block");
    assert.equal(h.elements.engPreviewConnBadge.textContent, "CONNECTED");
    assert.equal(h.elements.engPreviewLdr.textContent, "Night (1)");
    assert.equal(h.elements.engPreviewVoltage.textContent, "12.00 V");
    assert.equal(h.elements.engPreviewVoltageSub.textContent, "GPIO34 raw: 2978 · 2400.0 mV");
    assert.equal(h.elements.engPreviewCurrent.textContent, "944.5 mV (raw)");
    assert.equal(h.elements.engPreviewCurrentSub.textContent, "GPIO35 raw: 1172 · 944.5 mV · Unzeroed (A not claimed)");
    assert.equal(h.elements.engPreviewPower.textContent, "Unzeroed");
    assert.equal(h.elements.engPreviewLastUtc.textContent, ts1);
    assert.equal(h.elements.detailConnection.textContent, "OFFLINE", "Preview must never flip production OFFLINE status");
    assert.equal(h.elements.detailVoltage.textContent, "—", "Preview must never overwrite production sensor grid");

    // 3. Clicking P-002 hides preview and renders normal P-002 production details.
    h.ctx.showNodeDetail("2");
    assert.equal(h.elements.engineeringPreviewPanel.style.display, "none");
    assert.equal(h.elements.detailPoleNo.textContent, "P-002");
    assert.equal(h.elements.detailConnection.textContent, "ONLINE");
    assert.equal(h.elements.detailVoltage.textContent, "12");

    // 4. Closing side panel keeps preview hidden; reopening P-001 restores live preview immediately.
    h.elements.closeDetailBtn.click();
    assert.equal(h.elements.engineeringPreviewPanel.style.display, "none");
    h.ctx.showNodeDetail("1");
    assert.equal(h.elements.engineeringPreviewPanel.style.display, "block");
    assert.equal(h.elements.engPreviewConnBadge.textContent, "CONNECTED");
    assert.equal(h.elements.engPreviewVoltage.textContent, "12.00 V");

    // 5. Fresh session-zeroed sample arrives while P-001 is open + background dashboard refresh rerenders -> valid A & W shown and survive rerender!
    const ts2 = new Date().toISOString();
    const signed2 = signPreviewPost(
      keyBuf,
      {
        preview: true,
        calibration_status: "UNCALIBRATED_ESTIMATE",
        bench_verified: false,
        streetlight_id: 1,
        ambient_light: 1,
        voltage_est_v: 12.05,
        current_est_a: 1.752,
        power_est_w: 21.11,
        v_adc_raw: 2990,
        v_adc_mv: 2409.6,
        i_adc_raw: 1168,
        i_adc_mv: 941.3,
        zero_mode: "SESSION_BULB_OFF_CAL",
        settling: false,
        timestamp: ts2,
      },
      ts2,
      crypto.randomBytes(16).toString("hex"),
      crypto.randomBytes(16).toString("hex"),
    );
    const r2 = await postLocal(addr.port, ENGINEERING_PREVIEW_PATH, signed2.headers, signed2.bodyStr);
    assert.equal(r2.status, 200);
    await h.ctx.LuminaGridEngineeringPreview.pollOnce();
    await h.ctx.refresh(); // background dashboard rerender

    assert.equal(h.elements.engineeringPreviewPanel.style.display, "block");
    assert.equal(h.elements.engPreviewConnBadge.textContent, "CONNECTED");
    assert.equal(h.elements.engPreviewVoltage.textContent, "12.05 V");
    assert.equal(h.elements.engPreviewVoltageSub.textContent, "GPIO34 raw: 2990 · 2409.6 mV");
    assert.equal(h.elements.engPreviewCurrent.textContent, "1.752 A");
    assert.equal(h.elements.engPreviewCurrentSub.textContent, "GPIO35 raw: 1168 · 941.3 mV");
    assert.equal(h.elements.engPreviewPower.textContent, "21.11 W");
    assert.equal(h.elements.engPreviewPackets.textContent, "2");
    assert.equal(h.elements.detailConnection.textContent, "OFFLINE");
    assert.deepEqual(h.firebaseWrites, []);
  } finally {
    await ingress.close();
    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Unavailable local preview API does not break dashboard map, KPI counters, node list, or P-001/P-002 interactions", async () => {
  const h = createDashboardHarness("http://127.0.0.1:1/unreachable-preview");
  await h.ctx.refresh();
  await h.ctx.LuminaGridEngineeringPreview.pollOnce();

  assert.equal(h.elements.kpiTotal.textContent, "2");
  assert.equal(h.elements.kpiActive.textContent, "1");
  assert.equal(h.elements.kpiOffline.textContent, "1");
  assert.ok(!h.elements.nodeList.innerHTML.includes("Loading..."));
  assert.ok(h.elements.nodeList.innerHTML.includes("P-001"));
  assert.ok(h.elements.nodeList.innerHTML.includes("P-002"));

  h.ctx.showNodeDetail("1");
  await h.ctx.LuminaGridEngineeringPreview.pollOnce();
  assert.equal(h.elements.nodeDetailView.style.display, "block");
  assert.equal(h.elements.engineeringPreviewPanel.style.display, "block");
  assert.equal(h.elements.engPreviewConnBadge.textContent, "DISCONNECTED");
  assert.equal(h.elements.detailConnection.textContent, "OFFLINE");

  h.ctx.showNodeDetail("2");
  assert.equal(h.elements.engineeringPreviewPanel.style.display, "none");
  assert.equal(h.elements.detailPoleNo.textContent, "P-002");
  assert.equal(h.elements.detailConnection.textContent, "ONLINE");
});

test("Public Firebase Hosting origin disables local-only 127.0.0.1 preview polling and keeps Firebase RTDB authoritative", async () => {
  const html = readFile("dashboard.html");
  const elements = {};
  for (const [, id] of html.matchAll(/id="([^"]+)"/g)) {
    let text = "";
    let markup = "";
    const classes = new Set();
    elements[id] = {
      style: { display: id === "engineeringPreviewPanel" ? "none" : "" },
      className: "",
      disabled: false,
      classList: {
        add(...v) { v.forEach(x => classes.add(x)); },
        remove(...v) { v.forEach(x => classes.delete(x)); },
        contains(v) { return classes.has(v); },
      },
      addEventListener() {},
      set textContent(v) { text = String(v); markup = text; },
      get textContent() { return text; },
      set innerHTML(v) { markup = String(v); text = markup.replace(/<[^>]*>/g, ""); },
      get innerHTML() { return markup; },
    };
  }

  const nowIso = new Date().toISOString();
  const store = {
    streetlight: {
      1: { streetlight_id: 1, node_id: "NODE-001", pole_number: "P-001", location: "Pole 1", status: "Active", last_seen: nowIso, latitude: 10.32, longitude: 123.88 },
    },
    sensor_reading: {
      1: { r_1: { timestamp: nowIso, streetlight_id: 1, voltage: 11.78, current: 2.37, power_consumption: 27.95, ambient_light: 1, light_status: "ON" } },
    },
    system_config: { heartbeat_timeout_minutes: 10 },
    fault_report: {},
  };

  let fetchCalls = 0;
  const db = {
    ref(p) {
      const q = {
        orderByChild() { return q; },
        startAt() { return q; },
        endAt() { return q; },
        limitToLast() { return q; },
        async once() {
          const v = p.split("/").reduce((acc, k) => acc?.[k], store);
          return { val: () => (v == null ? null : JSON.parse(JSON.stringify(v))), exists: () => v != null };
        },
      };
      return q;
    },
  };
  const L = {
    map: () => ({ setView() { return this; }, fitBounds() {}, flyTo() {} }),
    tileLayer: () => ({ addTo() {} }),
    divIcon: v => v,
    latLngBounds: () => ({ pad() { return this; } }),
    marker: () => ({ addTo() { return this; }, bindPopup() { return this; }, on() { return this; }, setIcon() {}, setPopupContent() {}, openPopup() {}, remove() {} }),
  };

  const ctx = vm.createContext({
    db, L, Date, console, AbortController, setTimeout, clearTimeout,
    location: { protocol: "https:", hostname: "luminagrid-cf8c4.web.app" },
    fetch: () => { fetchCalls++; throw new Error("Local preview must not fetch on public Hosting origin"); },
    window: {},
    document: { getElementById: id => elements[id] || null },
    setInterval: () => 1,
  });
  ctx.window = ctx;
  vm.runInContext(readFile("js/utils.js"), ctx);
  vm.runInContext('requireRole = () => "electrician"; paintUserChip = wireLogout = gateNavByRole = () => {};', ctx);
  vm.runInContext(readFile("js/telemetry-time.js"), ctx);
  vm.runInContext(readFile("js/data-service.js") + "\nglobalThis.DataService = DataService;", ctx);
  vm.runInContext(readFile("js/dashboard.js"), ctx);
  vm.runInContext(readFile("js/engineering-preview.js"), ctx);

  await ctx.refresh();
  ctx.showNodeDetail("1");
  await ctx.LuminaGridEngineeringPreview.pollOnce();

  assert.equal(fetchCalls, 0, "Hosted origin must never call http://127.0.0.1:8443");
  assert.equal(elements.engineeringPreviewPanel.style.display, "none", "Local engineering preview stays hidden on public Hosting");
  assert.equal(elements.detailConnection.textContent, "ONLINE");
  assert.equal(elements.detailLightStatus.textContent, "ON");
  assert.equal(elements.detailStatus.textContent, "● Active");
  assert.equal(elements.detailVoltage.textContent, "12");
  assert.equal(elements.detailCurrent.textContent, "2.37");
  assert.equal(elements.detailEnergy.textContent, (27.95).toFixed(1));
  assert.equal(elements.detailAmbient.textContent, "Night");
});
