// Run: node --test test/phase61m-compliance.test.js
// Phase 61M targeted compliance & regression tests:
// 1. Finance restricted visibility + genuine CSV/PDF/DOCX exports validated by real parsers (pypdf + zipfile/XML)
// 2. Engineering preview authorization (blocks Finance & Admin even on localhost with tampered state)
// 3. Electrician/Super Admin maintenance acknowledgment (no premature Completed, no auto-resolve, no duplicates)
// 4. Repair status update workflow (In Progress -> Pending Parts -> Completed, immutable audit fields)
// 5. Unauthorized direct DataService action rejection & 4-role own-profile security
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));
const ReportExporter = require(path.join(root, "js/report-exporter.js"));

function createAppFixture({ role = "electrician", userId = "u002", extraStore = {} } = {}) {
  const nowIso = new Date().toISOString();
  const store = {
    streetlight: {
      1: { streetlight_id: 1, node_id: "NODE-001", pole_number: "P-001", location: "Guadalupe Pole 1", status: "Active", last_seen: nowIso, latitude: 10.32, longitude: 123.88 },
      2: { streetlight_id: 2, node_id: "NODE-002", pole_number: "P-002", location: "Guadalupe Pole 2", status: "Faulty", last_seen: nowIso, latitude: 10.321, longitude: 123.881 },
    },
    sensor_reading: {
      1: { r1: { reading_id: "r1", streetlight_id: 1, voltage: 11.95, current: 1.42, ambient_light: 1, power_consumption: 16.97, light_status: "ON", timestamp: nowIso } },
      2: { r2: { reading_id: "r2", streetlight_id: 2, voltage: 0.05, current: 0.0, ambient_light: 1, power_consumption: 0.0, light_status: "OFF", timestamp: nowIso } },
    },
    fault_report: {
      f101: { fault_id: "f101", streetlight_id: 2, fault_type: "Power Fault", severity: "High", status: "Pending", detected_at: "2026-11-25T10:00:00.000Z" },
      f102: { fault_id: "f102", streetlight_id: 1, fault_type: "Wiring Damage", severity: "Medium", status: "Pending", detected_at: "2026-11-25T11:00:00.000Z" },
    },
    maintenance_record: {
      m001: {
        maintenance_id: "m001",
        fault_id: "f099",
        streetlight_id: 1,
        user_id: "u002",
        repair_status: "In Progress",
        repair_date: "2026-11-24T09:00:00.000Z",
        acknowledged_at: "2026-11-24T08:30:00.000Z",
        remarks: "Initial inspection logged",
      },
    },
    energy_monthly: {
      "2026-08": { month: "August", total_kwh: 163.3, cost: 2219 }, // legacy seeded demo month (no nodes map -> excluded)
      "2026-10": {
        month: "2026-10",
        total_kwh: 12.5,
        cost: 170.0,
        nodes: { 1: { total_kwh: 7.5 }, 2: { total_kwh: 5.0 } },
        today: { "2026-10-15": 4.2, "2026-10-23": 8.3 },
      },
      "2026-11": {
        month: "2026-11",
        total_kwh: 20.0,
        cost: 272.0,
        nodes: { 1: { total_kwh: 14.0 }, 2: { total_kwh: 6.0 } },
        today: { "2026-11-10": 6.5, "2026-11-26": 13.5 },
      },
    },
    system_config: { heartbeat_timeout_minutes: 10, energy_rate_per_kwh: 13.60 },
    user: {
      u000: { user_id: "u000", first_name: "Super", last_name: "Admin", email: "super@luminagrid.test", role: "super", status: "Active", contact_number: "0917-000-0000", created_at: "2026-01-01T00:00:00.000Z" },
      u001: { user_id: "u001", first_name: "Lgu", last_name: "Admin", email: "admin@luminagrid.test", role: "admin", status: "Active", contact_number: "0917-111-1111", created_at: "2026-01-01T00:00:00.000Z" },
      u002: { user_id: "u002", first_name: "Juan", last_name: "Electrician", email: "elec@luminagrid.test", role: "electrician", status: "Active", contact_number: "0917-222-2222", created_at: "2026-01-01T00:00:00.000Z" },
      u003: { user_id: "u003", first_name: "Maria", last_name: "Finance", email: "fin@luminagrid.test", role: "finance", status: "Active", contact_number: "0917-333-3333", created_at: "2026-01-01T00:00:00.000Z" },
    },
    notification: {},
    ...extraStore,
  };

  const reads = [];
  const writes = [];
  const db = {
    ref(p) {
      const keys = p ? p.split("/") : [];
      const readPath = () => keys.reduce((acc, k) => acc?.[k], store) ?? null;
      const writePath = (val) => {
        if (!keys.length) return;
        let cur = store;
        for (const k of keys.slice(0, -1)) cur = cur[k] ||= {};
        cur[keys.at(-1)] = clone(val);
        writes.push(p);
      };
      const q = {
        orderByChild() { return q; },
        startAt() { return q; },
        endAt() { return q; },
        limitToLast() { return q; },
        equalTo() { return q; },
        async once() {
          reads.push(p);
          const v = clone(readPath());
          return { val: () => v, exists: () => v !== null };
        },
        async set(v) { writePath(v); },
        async update(v) { writePath({ ...(readPath() || {}), ...v }); },
        async transaction(fn) {
          const next = fn(clone(readPath()));
          writePath(next);
          return { committed: true, snapshot: { val: () => clone(next) } };
        },
      };
      return q;
    },
  };

  const sessionMap = new Map();
  const elements = {};
  const makeEl = (id) => {
    const classes = new Set();
    const handlers = {};
    let removed = false;
    return {
      id,
      value: "",
      textContent: "",
      innerHTML: "",
      disabled: false,
      style: {},
      dataset: {},
      className: "",
      classList: {
        add(...xs) { xs.forEach((x) => classes.add(x)); },
        remove(...xs) { xs.forEach((x) => classes.delete(x)); },
        contains(x) { return classes.has(x); },
        toggle(x, f) { if (f === undefined ? !classes.has(x) : f) classes.add(x); else classes.delete(x); },
      },
      addEventListener(ev, fn) { handlers[ev] = fn; },
      dispatch(ev, payload = {}) { return handlers[ev]?.(payload); },
      querySelectorAll() { return []; },
      getContext() { return {}; },
      focus() {},
      setAttribute() {},
      remove() { removed = true; delete elements[id]; },
      get _removed() { return removed; },
    };
  };

  const document = {
    readyState: "complete",
    body: { insertAdjacentHTML() {} },
    getElementById(id) {
      return elements[id] || (elements[id] = makeEl(id));
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement() {
      return { href: "", download: "", click() {} };
    },
  };

  const profile = clone(store.user[userId]);
  const ctx = vm.createContext({
    db,
    document,
    console,
    Date,
    Intl,
    Blob,
    Uint8Array,
    DataView,
    TextEncoder,
    URL: { createObjectURL: () => "blob:mock", revokeObjectURL() {} },
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
    alert() {},
    sessionStorage: {
      getItem: (k) => sessionMap.get(k) ?? null,
      setItem: (k, v) => sessionMap.set(k, String(v)),
      clear: () => sessionMap.clear(),
    },
    window: {},
  });
  ctx.window = ctx;

  vm.runInContext(read("js/utils.js"), ctx);
  vm.runInContext(
    `pageSession = { uid: "auth-${userId}", profile: Object.freeze(${JSON.stringify(profile)}) };
     paintUserChip = () => {}; wireLogout = () => {}; gateNavByRole = () => {}; formatDateTime = (s) => s ? "FMT(" + s + ")" : "—";`,
    ctx
  );
  vm.runInContext(read("js/telemetry-time.js"), ctx);
  vm.runInContext(read("js/data-service.js") + "\nglobalThis.DataService = DataService;", ctx);
  vm.runInContext(read("js/report-exporter.js"), ctx);

  return { store, reads, writes, elements, ctx, service: ctx.DataService, document };
}

test("1. Finance CSV, PDF, and DOCX exports respect filters, preserve energy math, exclude raw sensors/faults, and pass real document parsers", () => {
  const monthly = {
    "2026-08": { month: "August", total_kwh: 163.3, cost: 2219 }, // legacy demo month without nodes -> must stay excluded
    "2026-10": {
      month: "2026-10",
      total_kwh: 12.5,
      cost: 170.0,
      nodes: { 1: { total_kwh: 7.5 }, 2: { total_kwh: 5.0 } },
      today: { "2026-10-15": 4.2, "2026-10-23": 8.3 },
    },
    "2026-11": {
      month: "2026-11",
      total_kwh: 20.0,
      cost: 272.0,
      nodes: { 1: { total_kwh: 14.0 }, 2: { total_kwh: 6.0 } },
      today: { "2026-11-10": 6.5, "2026-11-26": 13.5 },
    },
  };
  const streetlights = [
    { streetlight_id: 1, node_id: "NODE-001", pole_number: "P-001", location: "Guadalupe Pole 1" },
    { streetlight_id: 2, node_id: "NODE-002", pole_number: "P-002", location: "Guadalupe Pole 2" },
  ];

  // Unauthorized roles must be rejected
  assert.throws(() => ReportExporter.buildAuthorizedEnergyReport({ role: "electrician", monthly, streetlights }), /not authorized/i);
  assert.throws(() => ReportExporter.buildAuthorizedEnergyReport({ role: "admin", monthly, streetlights }), /not authorized/i);
  assert.throws(() => ReportExporter.buildAuthorizedEnergyReport({
    role: "finance", monthly, streetlights, startDate: "2026-11-20", endDate: "2026-11-01"
  }), /Start date/);

  // Date-filtered monthly report (November only -> 20.0 kWh * 13.60 = PHP 272.00; excludes 2026-10 and legacy 2026-08)
  const novReport = ReportExporter.buildAuthorizedEnergyReport({
    role: "finance",
    reportType: "energy_summary",
    timeframe: "monthly",
    startDate: "2026-11-01",
    endDate: "2026-11-30",
    monthly,
    streetlights,
    ratePerKwh: 13.60,
    generatedAt: "2026-11-26T12:00:00.000Z",
  });
  assert.equal(novReport.rows.length, 1);
  assert.equal(novReport.rows[0].period, "2026-11");
  assert.equal(novReport.totals.totalKwh, 20);
  assert.equal(novReport.totals.totalCost, 272);

  // Daily filtered report (2026-10-20 to 2026-11-15 -> 2026-10-23 (8.3) + 2026-11-10 (6.5) = 14.8 kWh)
  const dailyReport = ReportExporter.buildAuthorizedEnergyReport({
    role: "finance",
    reportType: "energy_summary",
    timeframe: "daily",
    startDate: "2026-10-20",
    endDate: "2026-11-15",
    monthly,
    streetlights,
    ratePerKwh: 13.60,
    generatedAt: "2026-11-26T12:00:00.000Z",
  });
  assert.equal(dailyReport.rows.length, 2);
  assert.deepEqual(dailyReport.rows.map((r) => r.period), ["2026-10-23", "2026-11-10"]);
  assert.equal(dailyReport.totals.totalKwh, 14.8);
  assert.equal(dailyReport.totals.totalCost, Number((14.8 * 13.60).toFixed(2)));

  // Node breakdown report across full range (2026-10 + 2026-11 = 4 node rows, 32.5 kWh, PHP 442.00)
  const nodeReport = ReportExporter.buildAuthorizedEnergyReport({
    role: "finance",
    reportType: "node_breakdown",
    timeframe: "monthly",
    monthly,
    streetlights,
    ratePerKwh: 13.60,
    generatedAt: "2026-11-26T12:00:00.000Z",
  });
  assert.equal(nodeReport.rows.length, 4);
  assert.equal(nodeReport.totals.totalKwh, 32.5);
  assert.equal(nodeReport.totals.totalCost, 442);

  const csvDesc = ReportExporter.getExportDescriptor(nodeReport, "spreadsheet");
  const pdfDesc = ReportExporter.getExportDescriptor(nodeReport, "pdf");
  const docxDesc = ReportExporter.getExportDescriptor(nodeReport, "docx");

  assert.equal(csvDesc.extension, "csv");
  assert.equal(csvDesc.mimeType, "text/csv;charset=utf-8");
  assert.equal(pdfDesc.extension, "pdf");
  assert.equal(pdfDesc.mimeType, "application/pdf");
  assert.equal(docxDesc.extension, "docx");
  assert.equal(docxDesc.mimeType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");

  // Write generated files to temp directory and validate with REAL document parsers (Python csv, pypdf, zipfile + XML)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumina-61m-export-"));
  try {
    const csvPath = path.join(tmpDir, csvDesc.filename);
    const pdfPath = path.join(tmpDir, pdfDesc.filename);
    const docxPath = path.join(tmpDir, docxDesc.filename);
    fs.writeFileSync(csvPath, csvDesc.bytes);
    fs.writeFileSync(pdfPath, pdfDesc.bytes);
    fs.writeFileSync(docxPath, docxDesc.bytes);

    const pyCheck = `
import csv, json, sys, zipfile, xml.etree.ElementTree as ET
from pypdf import PdfReader

csv_path, pdf_path, docx_path = sys.argv[1:4]
forbidden = ["voltage", "current", "ambient_light", "fault_id", "fault_type", "<html>", "<pre>"]

# 1. Validate CSV
with open(csv_path, encoding="utf-8", newline="") as f:
    csv_rows = list(csv.reader(f))
csv_text = "\\n".join(",".join(r) for r in csv_rows)
assert len(csv_rows) == 7, f"Expected 7 CSV rows (meta+header+4 data+total), got {len(csv_rows)}"
assert "NODE-001" in csv_text and "32.5000" in csv_text and "442.00" in csv_text
for bad in forbidden:
    assert bad not in csv_text.lower(), f"Forbidden token {bad} found in CSV"

# 2. Validate genuine PDF with pypdf.PdfReader
raw_pdf = open(pdf_path, "rb").read()
assert raw_pdf.startswith(b"%PDF-1.4"), "Missing %PDF-1.4 signature"
reader = PdfReader(pdf_path)
assert len(reader.pages) >= 1
pdf_text = "\\n".join(page.extract_text() or "" for page in reader.pages)
assert "LuminaGrid Node Energy Breakdown" in pdf_text
assert "NODE-001" in pdf_text and "32.5000" in pdf_text and "442.00" in pdf_text
for bad in forbidden:
    assert bad not in pdf_text.lower(), f"Forbidden token {bad} found in PDF"

# 3. Validate genuine OOXML DOCX with zipfile + ElementTree
raw_docx = open(docx_path, "rb").read()
assert raw_docx.startswith(b"PK\\x03\\x04"), "Missing ZIP/DOCX PK signature"
with zipfile.ZipFile(docx_path, "r") as zf:
    assert zf.testzip() is None, "DOCX ZIP CRC integrity check failed"
    names = set(zf.namelist())
    required = {"[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml", "word/_rels/document.xml.rels"}
    assert required.issubset(names), f"Missing OPC parts: {required - names}"
    for name in names:
        ET.fromstring(zf.read(name))  # Every XML part must parse cleanly
    doc_root = ET.fromstring(zf.read("word/document.xml"))
    ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
    docx_text = " ".join(el.text or "" for el in doc_root.findall(".//w:t", ns))
assert "LuminaGrid Node Energy Breakdown" in docx_text
assert "NODE-001" in docx_text and "32.5000" in docx_text and "442.00" in docx_text
for bad in forbidden:
    assert bad not in docx_text.lower(), f"Forbidden token {bad} found in DOCX"

print(json.dumps({"csv_rows": len(csv_rows), "pdf_pages": len(reader.pages), "docx_parts": len(names)}))
`;
    const res = spawnSync("python", ["-c", pyCheck, csvPath, pdfPath, docxPath], { encoding: "utf8" });
    assert.equal(res.status, 0, `Parser validation failed:\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.csv_rows, 7);
    assert.ok(parsed.pdf_pages >= 1);
    assert.ok(parsed.docx_parts >= 7);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. Finance energy-analytics page NEVER queries fault_report or sensor_reading and shows authorized energy KPIs", async () => {
  const f = createAppFixture({ role: "finance", userId: "u003" });
  f.ctx.DataService.getManilaMonthKey = () => "2026-11";
  f.ctx.Chart = function MockChart() {
    this.data = { labels: [], datasets: [{ data: [] }] };
    this.update = () => {};
  };
  vm.runInContext(read("js/energy-analytics.js"), f.ctx);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(f.reads.some((p) => p.startsWith("fault_report")), false, "Finance reports must NEVER read fault_report");
  assert.equal(f.reads.some((p) => p.startsWith("sensor_reading")), false, "Finance reports must NEVER read sensor_reading");
  assert.equal(f.elements.sumTariffRate.textContent, "13.60");
  assert.equal(f.elements.sumReportingNodes.textContent, "2 / 2");
  assert.equal(f.elements.statTotalKwh.textContent, "20.0");
  assert.equal(f.elements.statMonthlyCost.textContent, "272.00");
  assert.equal(f.elements.statAvgNode.textContent, "10.0");
});

test("3. Engineering preview strictly blocks Finance and Admin even on localhost with injected URL and tampered sessionStorage", async () => {
  for (const deniedRole of ["finance", "admin"]) {
    let fetchCount = 0;
    const removedIds = [];
    const panel = {
      style: { display: "block" },
      remove() { removedIds.push("engineeringPreviewPanel"); },
    };
    const elements = { engineeringPreviewPanel: panel, engPreviewVoltage: { textContent: "—" } };
    const ctx = vm.createContext({
      console,
      Date,
      setTimeout,
      clearTimeout,
      setInterval: () => { throw new Error("Must not start preview polling interval for " + deniedRole); },
      location: { protocol: "http:", hostname: "127.0.0.1" },
      LUMINAGRID_PREVIEW_URL: "http://127.0.0.1:8443/v1/preview/node001",
      fetch: () => { fetchCount++; throw new Error("Must not fetch local preview for " + deniedRole); },
      sessionStorage: { getItem: () => "electrician" }, // simulated frontend tampering
      currentSessionProfile: () => ({ user_id: "u999", role: deniedRole }),
      requireRole: () => deniedRole,
      document: { getElementById: (id) => (removedIds.includes(id) ? null : elements[id] || null) },
      window: {},
    });
    ctx.window = ctx;
    vm.runInContext(read("js/engineering-preview.js"), ctx);

    const api = ctx.LuminaGridEngineeringPreview;
    assert.equal(api.isRoleAuthorized(), false, `${deniedRole} must not be authorized`);
    assert.equal(api.isLocalPreviewAllowed(), false, `${deniedRole} must not be allowed local preview`);
    assert.ok(removedIds.includes("engineeringPreviewPanel"), `${deniedRole} must have preview panel purged from DOM`);
    await api.pollOnce();
    api.syncNodeDetail("1", { streetlight_id: 1, pole_number: "P-001" });
    api.renderEngineeringPreview(ctx.document, { latest: { voltage_est_v: 12.1, timestamp: new Date().toISOString() } }, true, Date.now());
    assert.equal(fetchCount, 0);
    assert.equal(elements.engPreviewVoltage.textContent, "—");
  }

  // Authorized roles (electrician & super) remain permitted on localhost
  for (const allowedRole of ["electrician", "super"]) {
    const ctx = vm.createContext({
      console,
      Date,
      location: { protocol: "http:", hostname: "localhost" },
      currentSessionProfile: () => ({ user_id: "u002", role: allowedRole }),
      requireRole: () => allowedRole,
      window: {},
    });
    ctx.window = ctx;
    vm.runInContext(read("js/engineering-preview.js"), ctx);
    assert.equal(ctx.LuminaGridEngineeringPreview.isRoleAuthorized(), true);
    assert.equal(ctx.LuminaGridEngineeringPreview.isLocalPreviewAllowed(), true);
  }
});

test("4. Electrician maintenance acknowledgment records user_id + acknowledged_at + In Progress, never auto-resolves, and prevents duplicates", async () => {
  const f = createAppFixture({ role: "electrician", userId: "u002" });
  vm.runInContext(read("js/maintenance.js"), f.ctx);
  await vm.runInContext("loadMaintenanceData()", f.ctx);

  // Acknowledge automatic Power Fault f101
  const ackAuto1 = await f.ctx.window.quickAcknowledge("f101", 2);
  assert.equal(ackAuto1.duplicate, false);
  assert.equal(ackAuto1.record.fault_id, "f101");
  assert.equal(ackAuto1.record.user_id, "u002");
  assert.equal(ackAuto1.record.repair_status, "In Progress");
  assert.ok(typeof ackAuto1.record.acknowledged_at === "string" && ackAuto1.record.acknowledged_at.includes("T"));
  assert.equal(f.store.fault_report.f101.status, "Pending", "Acknowledging automatic fault must NEVER resolve it");

  // Duplicate acknowledgment on f101 must be blocked with zero extra writes
  const writesBeforeDup = f.writes.length;
  const ackAuto2 = await f.ctx.window.quickAcknowledge("f101", 2);
  assert.equal(ackAuto2.duplicate, true);
  assert.equal(ackAuto2.record.maintenance_id, ackAuto1.record.maintenance_id);
  assert.equal(f.writes.length, writesBeforeDup, "Duplicate acknowledgment must perform ZERO DB writes");

  // Acknowledge manual fault f102 — also stays Pending & In Progress until explicitly completed
  const ackMan = await f.ctx.window.quickAcknowledge("f102", 1);
  assert.equal(ackMan.duplicate, false);
  assert.equal(ackMan.record.repair_status, "In Progress");
  assert.equal(f.store.fault_report.f102.status, "Pending", "Acknowledging manual fault must NOT immediately resolve it");
  assert.match(f.elements.pendingRepairsList.innerHTML, /Acknowledged/);
  assert.match(f.elements.pendingRepairsList.innerHTML, /Update Repair Status/);
});

test("5. Repair status updates preserve audit fields, reject invalid statuses, and separate hardware fault recovery from manual completion", async () => {
  const f = createAppFixture({ role: "electrician", userId: "u002" });
  vm.runInContext(read("js/maintenance.js"), f.ctx);
  await vm.runInContext("loadMaintenanceData()", f.ctx);

  const ackAuto = await f.ctx.window.quickAcknowledge("f101", 2);
  const ackMan = await f.ctx.window.quickAcknowledge("f102", 1);

  // Reject unsupported status value
  await assert.rejects(
    f.service.updateMaintenanceRecord(ackAuto.record.maintenance_id, { repair_status: "ClosedArbitrary" }),
    /Unsupported repair status/
  );

  // Transition automatic-fault repair: In Progress -> Pending Parts -> Completed
  await f.ctx.window.updateRepairStatus(ackAuto.record.maintenance_id, "Pending Parts", "Ordered replacement driver");
  assert.equal(f.store.maintenance_record[ackAuto.record.maintenance_id].repair_status, "Pending Parts");
  assert.equal(f.store.maintenance_record[ackAuto.record.maintenance_id].acknowledged_at, ackAuto.record.acknowledged_at, "acknowledged_at must remain immutable");
  assert.equal(f.store.maintenance_record[ackAuto.record.maintenance_id].user_id, "u002", "user_id must remain immutable");

  await f.ctx.window.updateRepairStatus(ackAuto.record.maintenance_id, "Completed", "Installed replacement driver");
  assert.equal(f.store.maintenance_record[ackAuto.record.maintenance_id].repair_status, "Completed");
  assert.equal(f.store.fault_report.f101.status, "Pending", "Automatic hardware fault stays Pending until telemetry confirms recovery");

  // Transition manual-fault repair to Completed -> resolves manual fault f102
  await f.ctx.window.updateRepairStatus(ackMan.record.maintenance_id, "Completed", "Rewired loose junction");
  assert.equal(f.store.maintenance_record[ackMan.record.maintenance_id].repair_status, "Completed");
  assert.equal(f.store.fault_report.f102.status, "Resolved", "Completed manual repair resolves linked manual fault");
  // Existing historical record m001 stays completely intact
  assert.equal(f.store.maintenance_record.m001.remarks, "Initial inspection logged");
});

test("6. Unauthorized direct DataService action attempts fail closed with zero DB writes", async () => {
  for (const [role, uid] of [["finance", "u003"], ["admin", "u001"]]) {
    const f = createAppFixture({ role, userId: uid });
    await assert.rejects(f.service.getAllReadings(), /not authorized/i);
    await assert.rejects(f.service.acknowledgeFaultReport("f101", 2), /not authorized/i);
    await assert.rejects(f.service.addMaintenanceRecord({ streetlight_id: 1, repair_status: "In Progress", repair_date: new Date().toISOString() }), /not authorized/i);
    await assert.rejects(f.service.updateMaintenanceRecord("m001", { repair_status: "Completed" }), /not authorized/i);
    await assert.rejects(f.service.resolveFaultReport("f102"), /not authorized/i);
    assert.deepEqual(f.writes, [], `${role} unauthorized attempts must produce zero writes`);
  }
});

test("7. All four roles can view/update own profile, cannot escalate role/status, and non-admins cannot update other users", async () => {
  const roles = [
    ["super", "u000"],
    ["admin", "u001"],
    ["electrician", "u002"],
    ["finance", "u003"],
  ];

  // Confirm super-admin.html loads js/profile.js and renders user-profile chip
  const superHtml = read("super-admin.html");
  assert.match(superHtml, /js\/profile\.js/);
  assert.match(superHtml, /id="userName"/);
  assert.match(superHtml, /class="user-avatar"/);

  for (const [role, uid] of roles) {
    const f = createAppFixture({ role, userId: uid });
    const updated = await f.service.updateUser(uid, {
      first_name: "Updated" + role,
      last_name: "Tester",
      contact_number: "0917-999-8888",
      role: "super",
      status: "Deactivated",
      email: "hijack@evil.test",
      auth_uid: "spoofed-uid",
      password: "injected-password",
    });
    assert.equal(updated.first_name, "Updated" + role);
    assert.equal(updated.contact_number, "0917-999-8888");
    assert.equal(f.store.user[uid].role, role, `${role} must not escalate own role`);
    assert.equal(f.store.user[uid].status, "Active", `${role} must not alter own status`);
    assert.equal(f.store.user[uid].email, `${role === "electrician" ? "elec" : role === "finance" ? "fin" : role}@luminagrid.test`);
    assert.equal(f.store.user[uid].password, undefined);

    // Non-admin roles cannot update another user's profile
    if (role === "electrician" || role === "finance") {
      await assert.rejects(
        f.service.updateUser("u001", { first_name: "Tampered" }),
        /own account profile/i
      );
      assert.equal(f.store.user.u001.first_name, "Lgu");
    }
  }
});
