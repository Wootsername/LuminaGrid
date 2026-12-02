const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const readJs = (name) => fs.readFileSync(path.join(__dirname, "../js", name + ".js"), "utf8");
const readHtml = (name) => fs.readFileSync(path.join(__dirname, "..", name + ".html"), "utf8");

test("1. Super Admin portal has no hard-coded client passphrase", () => {
  const js = readJs("super-admin");
  const html = readHtml("super-admin");
  assert.doesNotMatch(js, /SUPER_ADMIN_PASSPHRASE|LuminaGridSuper2026|passphraseForm/i);
  assert.doesNotMatch(html, /id="passphraseForm"|id="superPassphrase"/i);
});

test("2. _enforceFirebaseSession reconciles tampered sessionStorage role with authoritative profile", async () => {
  const storage = new Map([
    ["luminagrid_role", "super"],
    ["luminagrid_user_id", "u002"]
  ]);
  const windowObj = { location: { href: "" } };
  let authCallback = null;
  const auth = {
    onAuthStateChanged: (cb) => { authCallback = cb; },
    signOut: async () => {}
  };
  const context = vm.createContext({
    auth,
    window: windowObj,
    document: { getElementById: () => null, querySelectorAll: () => [] },
    sessionStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      clear: () => storage.clear()
    },
    DataService: {
      getAuthz: async () => ({ user_id: "u002", role: "electrician", status: "Active" }),
      getUserById: async () => ({ user_id: "u002", role: "electrician", status: "Active" })
    },
    alert: () => {},
    console
  });

  vm.runInContext(readJs("utils"), context);
  vm.runInContext('requireRole(["super", "admin"])', context);
  assert.equal(typeof authCallback, "function");

  await authCallback({ uid: "fb-uid-2", email: "elec@luminagrid.example" });
  assert.equal(storage.get("luminagrid_role"), "electrician");
  assert.equal(windowObj.location.href, "dashboard.html");
});

test("3. Node editor preserves worker-owned operational status", async () => {
  const saved = [];
  const elements = {};
  const makeEl = (id) => (elements[id] ||= {
    id, value: "", textContent: "", innerHTML: "", hidden: false, disabled: false,
    classList: { add() {}, remove() {} },
    listeners: {},
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    reset() {}
  });
  const context = vm.createContext({
    window: {},
    document: {
      getElementById: makeEl,
      createElement: () => ({ className: "", setAttribute() {}, textContent: "", remove() {} }),
      body: { appendChild() {} }
    },
    setTimeout: () => {},
    requireRole: () => "admin",
    paintUserChip: () => {},
    wireLogout: () => {},
    gateNavByRole: () => {},
    escapeHtml: (s) => String(s ?? ""),
    htmlStringArgument: (s) => JSON.stringify(String(s)),
    streetlightCoordinates: () => [10.31, 123.89],
    NodeRegistration: { parseHeartbeatTimeout: () => 10 },
    DataService: {
      getStreetlights: async () => [{ streetlight_id: "1", node_id: "LG-01", pole_number: "P-001", location: "Main St", latitude: 10.31, longitude: 123.89, status: "Faulty" }],
      getStreetlight: async () => ({ streetlight_id: "1", node_id: "LG-01", pole_number: "P-001", location: "Main St", barangay: "Guadalupe", latitude: 10.31, longitude: 123.89, status: "Faulty" }),
      upsertStreetlight: async (rec) => { saved.push(rec); return rec; }
    },
    console
  });

  vm.runInContext(readJs("node-management"), context);
  await context.window.editNode("1");
  // Simulate a tampered DOM select trying to force "Active"
  elements.editStatus.value = "Active";
  elements.editLocation.value = "Updated St";
  await elements.editNodeForm.listeners.submit({ preventDefault() {} });

  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, "Faulty");
  assert.equal(saved[0].location, "Updated St");
});

test("4. Energy report timeframe filtering reconciles with Firebase aggregates and builds valid PDF/DOCX", async () => {
  const todayManila = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
  const monthKey = todayManila.slice(0, 7);
  const yearKey = todayManila.slice(0, 4);

  const elements = {};
  const makeEl = (id) => (elements[id] ||= {
    id, value: "", textContent: "", innerHTML: "", hidden: false,
    classList: { add() {}, remove() {}, toggle() {} },
    listeners: {},
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    querySelectorAll: () => []
  });
  const context = vm.createContext({
    window: {},
    document: {
      getElementById: (id) => {
        if (id === "energyChart") return { getContext: () => ({}) };
        return makeEl(id);
      },
      querySelectorAll: () => [],
      addEventListener: () => {}
    },
    Chart: function () { return { data: { labels: [], datasets: [{ data: [] }] }, update() {} }; },
    requireRole: () => "finance",
    paintUserChip: () => {},
    wireLogout: () => {},
    gateNavByRole: () => {},
    formatDateTime: (s) => String(s || "—"),
    escapeHtml: (s) => String(s ?? ""),
    matchesDateFilter: () => true,
    wireDateFilterControls: () => {},
    DataService: {
      getFaultReports: async () => [],
      getMonthlyEnergy: async () => ({
        [monthKey]: {
          month: monthKey,
          total_kwh: 12.5,
          cost: 170.0,
          nodes: { 1: 7.5, 2: 5.0 },
          today: { [todayManila]: 1.25 }
        }
      }),
      getSystemConfig: async () => ({ energy_rate_per_kwh: 13.6 }),
      getStreetlights: async () => [
        { streetlight_id: "1", node_id: "LG-01", pole_number: "P-001", location: "South" },
        { streetlight_id: "2", node_id: "LG-02", pole_number: "P-002", location: "North" }
      ],
      getManilaMonthKey: () => monthKey,
      getLatestReading: async () => null
    },
    Blob, TextEncoder, Uint8Array, Uint32Array, DataView, console
  });

  vm.runInContext(readJs("energy-analytics"), context);
  await vm.runInContext("loadReportData()", context);

  const dailyEnergy = vm.runInContext('filterReportRows("energy", "daily", "", "")', context);
  assert.equal(dailyEnergy.length, 1);
  assert.match(dailyEnergy[0].metric, /^1\.250 kWh/);

  const monthlyEnergy = vm.runInContext('filterReportRows("energy", "monthly", "", "")', context);
  assert.equal(monthlyEnergy.length, 3); // 1 monthly aggregate + 2 node rows
  assert.match(monthlyEnergy[0].metric, /^12\.50 kWh/);

  const yearlyEnergy = vm.runInContext('filterReportRows("energy", "yearly", "", "")', context);
  assert.equal(yearlyEnergy.length, 1);
  assert.equal(yearlyEnergy[0].periodKey, yearKey);
  assert.match(yearlyEnergy[0].metric, /^12\.50 kWh/);

  // Verify valid PDF binary with PHP currency (not stripped ₱) and line wrapping
  const pdfBlob = vm.runInContext('buildValidPdfBlob("LuminaGrid Report", "Test", [{ dateLabel: "2026-12-02", categoryLabel: "Energy", ref: "LG-01 (P-001)", details: "Very long description " + "x".repeat(90), metric: "12.50 kWh (₱ 170.00)" }])', context);
  const pdfText = await pdfBlob.text();
  assert.match(pdfText, /^%PDF-1\.4/);
  assert.match(pdfText, /PHP 170\.00/);
  assert.match(pdfText, /%%EOF$/);

  // Verify valid DOCX ZIP binary (PK header + word/document.xml)
  const docxBlob = context.buildValidDocxBlob("LuminaGrid Report", "Test", monthlyEnergy);
  const docxBuf = Buffer.from(await docxBlob.arrayBuffer());
  assert.equal(docxBuf[0], 0x50); // 'P'
  assert.equal(docxBuf[1], 0x4B); // 'K'
  assert.ok(docxBuf.includes(Buffer.from("word/document.xml")));
});

test("5. Cross-user notification isolation and mark-all-as-read scoping", async () => {
  const store = {
    notification: {
      n001: { notification_id: "n001", user_id: "u002", status: "Unread", sent_at: "2026-12-01T01:00:00Z", message: "Elec alert" },
      n002: { notification_id: "n002", user_id: "u003", status: "Unread", sent_at: "2026-12-01T02:00:00Z", message: "Other user alert" }
    }
  };
  const db = {
    ref(p) {
      const keys = p.split("/");
      const read = () => keys.reduce((v, k) => v?.[k], store) ?? null;
      return {
        orderByChild: () => ({
          equalTo: (val) => ({
            once: async () => {
              const all = read() || {};
              const filtered = Object.fromEntries(Object.entries(all).filter(([, v]) => String(v.user_id) === String(val)));
              return { val: () => filtered, exists: () => Object.keys(filtered).length > 0 };
            }
          })
        }),
        async once() { const v = read(); return { val: () => v, exists: () => v !== null }; },
        async update(patch) { Object.assign(read(), patch); }
      };
    }
  };
  const context = vm.createContext({
    db, console,
    sessionStorage: {
      getItem: (k) => (k === "luminagrid_role" ? "electrician" : k === "luminagrid_user_id" ? "u002" : null)
    }
  });
  vm.runInContext(readJs("telemetry-time"), context);
  vm.runInContext(readJs("data-service") + "\nglobalThis.DataService = DataService;", context);

  const visibleToU002 = await context.DataService.getNotifications();
  assert.equal(visibleToU002.length, 1);
  assert.equal(visibleToU002[0].notification_id, "n001");

  const updated = await context.DataService.markAllNotificationsRead();
  assert.equal(updated, 1);
  assert.equal(store.notification.n001.status, "Read");
  assert.equal(store.notification.n002.status, "Unread");
});
