const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const readJs = (name) => fs.readFileSync(path.join(__dirname, "../js", name + ".js"), "utf8");
const readHtml = (name) => fs.readFileSync(path.join(__dirname, "..", name + ".html"), "utf8");
const readRoot = (name) => fs.readFileSync(path.join(__dirname, "..", name), "utf8");

test("1. Super Admin portal and docs have no hard-coded client passphrase gate", () => {
  const js = readJs("super-admin");
  const html = readHtml("super-admin");
  const readme = readRoot("README.md");
  assert.doesNotMatch(js, /SUPER_ADMIN_PASSPHRASE|passphraseForm|superPassphrase/i);
  assert.doesNotMatch(html, /id="passphraseForm"|id="superPassphrase"|Developer Passphrase/i);
  assert.doesNotMatch(readme, /SUPER_ADMIN_PASSPHRASE|Enter the developer passphrase/i);
  assert.match(js, /resolveSessionProfile/);
  assert.match(js, /profile\.role\s*!==\s*"super"/);
});

test("2. _enforceFirebaseSession reconciles tampered role and rejects deactivated authz", async () => {
  const storage = new Map([
    ["luminagrid_role", "super"],
    ["luminagrid_user_id", "u002"]
  ]);
  const windowObj = { location: { href: "" } };
  let authCallback = null;
  let signedOut = 0;
  let authzState = { user_id: "u002", role: "electrician", status: "Active" };
  const auth = {
    onAuthStateChanged: (cb) => { authCallback = cb; },
    signOut: async () => { signedOut++; }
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
      getAuthz: async () => authzState,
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

  // Deactivated authz must reject even if /user profile still reads Active
  authzState = { user_id: "u002", role: "electrician", status: "Deactivated" };
  await authCallback({ uid: "fb-uid-2", email: "elec@luminagrid.example" });
  assert.equal(signedOut, 1);
  assert.equal(windowObj.location.href, "index.html");
  assert.equal(storage.size, 0);
});

test("3. Node editor uses partial metadata update, preserves concurrent worker updates, and validates inputs", async () => {
  const dbStore = {
    streetlight: {
      "1": {
        streetlight_id: 1, node_id: "LG-01", pole_number: "P-001",
        location: "Main St", barangay: "Guadalupe", latitude: 10.31, longitude: 123.89,
        status: "Active", last_seen: "2026-12-02T01:00:00.000Z"
      },
      "2": {
        streetlight_id: 2, node_id: "LG-02", pole_number: "P-002",
        location: "Other St", latitude: 10.32, longitude: 123.90,
        status: "Active", last_seen: "2026-12-02T01:00:00.000Z"
      }
    },
    fault_report: {}, system_config: {}, notification: {}
  };
  const writeOps = [];
  const db = {
    ref(p) {
      const parts = p.split("/").filter(Boolean);
      const getVal = () => parts.reduce((acc, k) => acc?.[k], dbStore) ?? null;
      return {
        async once() {
          const v = getVal();
          return { val: () => (v ? JSON.parse(JSON.stringify(v)) : null), exists: () => v !== null };
        },
        async set(val) {
          writeOps.push({ op: "set", path: p });
          let cur = dbStore;
          for (let i = 0; i < parts.length - 1; i++) cur = (cur[parts[i]] ||= {});
          cur[parts[parts.length - 1]] = JSON.parse(JSON.stringify(val));
        },
        async update(patch) {
          writeOps.push({ op: "update", path: p, keys: Object.keys(patch) });
          Object.assign(getVal(), JSON.parse(JSON.stringify(patch)));
        }
      };
    }
  };

  const elements = {};
  const makeEl = (id) => (elements[id] ||= {
    id, value: "", textContent: "", innerHTML: "", hidden: false, disabled: false,
    classList: { add() {}, remove() {} },
    listeners: {},
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    reset() {}
  });
  const context = vm.createContext({
    db, console, window: {}, setTimeout: () => {},
    sessionStorage: { getItem: (k) => (k === "luminagrid_role" ? "admin" : "u001") },
    document: {
      getElementById: makeEl,
      querySelector: () => null,
      createElement: () => ({ className: "", setAttribute() {}, textContent: "", remove() {} }),
      body: { appendChild() {} }
    },
    requireRole: () => "admin",
    paintUserChip: () => {},
    wireLogout: () => {},
    gateNavByRole: () => {},
    escapeHtml: (s) => String(s ?? ""),
    htmlStringArgument: (s) => JSON.stringify(String(s)),
    streetlightCoordinates: () => [10.31, 123.89],
    NodeRegistration: { parseHeartbeatTimeout: () => 10 }
  });

  vm.runInContext(readJs("telemetry-time"), context);
  vm.runInContext(readJs("data-service") + "\nglobalThis.DataService = DataService;", context);
  vm.runInContext(readJs("node-management"), context);

  // Open editor while node is Active @ 01:00Z
  await context.window.editNode("1");
  // Simulate concurrent worker update while modal is open
  dbStore.streetlight["1"].status = "Faulty";
  dbStore.streetlight["1"].last_seen = "2026-12-02T01:05:00.000Z";
  dbStore.streetlight["1"].worker_marker = "preserve-me";

  // Also simulate tampered DOM status select
  elements.editStatus.value = "Active";
  elements.editLocation.value = "Updated St";
  await elements.editNodeForm.listeners.submit({ preventDefault() {} });

  assert.equal(writeOps.length, 1);
  assert.equal(writeOps[0].op, "update");
  assert.equal(writeOps[0].path, "streetlight/1");
  assert.ok(!writeOps[0].keys.includes("status"));
  assert.ok(!writeOps[0].keys.includes("last_seen"));
  assert.equal(dbStore.streetlight["1"].status, "Faulty");
  assert.equal(dbStore.streetlight["1"].last_seen, "2026-12-02T01:05:00.000Z");
  assert.equal(dbStore.streetlight["1"].worker_marker, "preserve-me");
  assert.equal(dbStore.streetlight["1"].location, "Updated St");

  // Reject duplicate node_id and invalid latitude with zero writes
  await context.window.editNode("1");
  elements.editNodeId.value = "LG-02";
  await elements.editNodeForm.listeners.submit({ preventDefault() {} });
  assert.equal(writeOps.length, 1);
  assert.match(elements.editNodeError.textContent, /already assigned/i);

  elements.editNodeId.value = "LG-01";
  elements.editLatitude.value = "999";
  await elements.editNodeForm.listeners.submit({ preventDefault() {} });
  assert.equal(writeOps.length, 1);
  assert.match(elements.editNodeError.textContent, /Latitude/i);
});

test("4. Energy reports read real worker total_kwh schema, support historical filters, avoid double-counting, and export valid CSV/PDF/DOCX", () => {
  const ctx = vm.createContext({
    window: {}, TextEncoder, Uint8Array, Uint32Array, DataView, console
  });
  vm.runInContext(readJs("report-exporter"), ctx);
  const exporter = ctx.window.LuminaGridReportExporter;
  assert.ok(exporter);

  const monthly = {
    "2026-11": {
      month: "2026-11",
      total_kwh: 5.0,
      cost: 68.0,
      nodes: { "1": { streetlight_id: 1, total_kwh: 5.0, cost: 68.0 } },
      today: { "2026-11-30": 1.5 }
    },
    "2026-12": {
      month: "2026-12",
      total_kwh: 12.5,
      cost: 170.0,
      nodes: {
        "1": { streetlight_id: 1, total_kwh: 7.5, cost: 102.0 },
        "2": { streetlight_id: 2, total_kwh: 5.0, cost: 68.0 }
      },
      today: { "2026-12-02": 1.25 }
    }
  };
  const streetlights = [
    { streetlight_id: "1", node_id: "LG-01", pole_number: "P-001", location: "South" },
    { streetlight_id: "2", node_id: "LG-02", pole_number: "P-002", location: "North" }
  ];

  // Historical November-only monthly report
  const histMonthly = exporter.buildAuthorizedEnergyReport({
    role: "finance", reportType: "energy_summary", timeframe: "monthly",
    startDate: "2026-11-01", endDate: "2026-11-30", monthly, streetlights, ratePerKwh: 13.6
  });
  assert.equal(histMonthly.rows.length, 1);
  assert.equal(histMonthly.rows[0].period, "2026-11");
  assert.equal(histMonthly.totals.totalKwh, 5.0);

  // Per-node breakdown reads real worker object total_kwh (never 0.000)
  const nodeDec = exporter.buildAuthorizedEnergyReport({
    role: "finance", reportType: "node_breakdown", timeframe: "monthly",
    startDate: "2026-12-01", endDate: "2026-12-31", monthly, streetlights, ratePerKwh: 13.6
  });
  assert.equal(nodeDec.rows.length, 2);
  assert.equal(nodeDec.rows[0].energy_kwh, "7.5000");
  assert.equal(nodeDec.rows[1].energy_kwh, "5.0000");
  assert.equal(nodeDec.totals.totalKwh, 12.5);

  // Yearly summary sums both months without double counting
  const yearly = exporter.buildAuthorizedEnergyReport({
    role: "finance", reportType: "energy_summary", timeframe: "yearly",
    monthly, streetlights, ratePerKwh: 13.6
  });
  assert.equal(yearly.rows.length, 1);
  assert.equal(yearly.rows[0].period, "2026");
  assert.equal(yearly.totals.totalKwh, 17.5);

  // Valid CSV, PDF 1.4, and DOCX ZIP binaries
  const csvText = Buffer.from(exporter.generateCsvBytes(nodeDec)).toString("utf8");
  assert.match(csvText, /LG-01/);
  assert.match(csvText, /7\.5000/);
  assert.match(csvText, /TOTAL/);

  const pdfBytes = Buffer.from(exporter.generatePdfBytes(nodeDec));
  const pdfText = pdfBytes.toString("latin1");
  assert.match(pdfText, /^%PDF-1\.4/);
  assert.match(pdfText, /170\.00/);
  assert.match(pdfText, /%%EOF\s*$/);

  const docxBytes = Buffer.from(exporter.generateDocxBytes(nodeDec));
  assert.equal(docxBytes[0], 0x50);
  assert.equal(docxBytes[1], 0x4B);
  assert.ok(docxBytes.includes(Buffer.from("word/document.xml")));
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
