const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = name => fs.readFileSync(path.join(__dirname, "../js", name + ".js"), "utf8");
const clone = v => v == null ? null : JSON.parse(JSON.stringify(v));
function setup(type = "Power Fault") {
  const store = {
    streetlight: { 1: { streetlight_id: 1, status: "Faulty", last_seen: new Date().toISOString() } },
    fault_report: { f501: { fault_id: "f501", streetlight_id: 1, fault_type: type, status: "Pending", severity: "High" } },
    maintenance_record: { m001: { maintenance_id: "m001", fault_id: "f501", repair_status: "In Progress" } },
    user: { u1: { user_id: "u1", status: "Active" } }
  };
  const writes = [];
  const db = { ref(p) {
    const keys = p.split("/");
    const read = () => keys.reduce((v, k) => v?.[k], store) ?? null;
    const write = v => { let cur = store; for (const k of keys.slice(0, -1)) cur = cur[k] ||= {}; cur[keys.at(-1)] = clone(v); writes.push(p); };
    return {
      async once() { const v = clone(read()); return { val: () => v, exists: () => v !== null }; },
      async set(v) { write(v); }, async update(v) { write({ ...read(), ...v }); },
      async transaction(fn) { const v = fn(clone(read())); write(v); return { committed: true, snapshot: { val: () => v } }; }
    };
  } };
  const elements = {};
  const document = { getElementById(id) { return elements[id] ||= {
    value: "", style: {}, classList: { add() {}, remove() {} }, listeners: {},
    addEventListener(event, handler) { this.listeners[event] = handler; }, innerHTML: ""
  }; } };
  const context = vm.createContext({ db, document, console, window: {},
    sessionStorage: { getItem: k => k === "luminagrid_role" ? "electrician" : "u1" },
    requireRole: () => "electrician", paintUserChip() {}, wireLogout() {}, gateNavByRole() {}, formatDateTime: () => "date"
  });
  vm.runInContext(source("utils"), context);
  vm.runInContext('requireRole = () => "electrician"; paintUserChip = wireLogout = gateNavByRole = () => {}; formatDateTime = () => "date"; pageSession = { profile: {user_id: "u1", role: "electrician"} };', context);
  vm.runInContext(source("telemetry-time"), context);
  vm.runInContext(source("data-service") + "\nglobalThis.DataService = DataService;", context);
  return { store, writes, context, elements, service: context.DataService };
}
for (const type of ["Power Fault", "Bulb Fault", "Node Offline"]) {
  test(`${type}: service rejects direct Resolve and maintenance completion preserves Pending`, async () => {
    const f = setup(type);
    await assert.rejects(f.service.resolveFaultReport("f501"), /Automatic fault/);
    assert.deepEqual(f.writes, []);
    await f.service.updateMaintenanceRecord("m001", { repair_status: "Completed" });
    assert.equal(f.store.maintenance_record.m001.repair_status, "Completed");
    assert.equal(f.store.fault_report.f501.status, "Pending");
    assert.deepEqual(f.writes, ["maintenance_record/m001"]);
  });
  test(`${type}: fault table removes Resolve; maintenance logs without resolving`, async () => {
    const f = setup(type);
    vm.runInContext(source("fault-records"), f.context);
    await vm.runInContext("renderFaultTable()", f.context);
    assert.match(f.elements.faultTableBody.innerHTML, /Automatic fault/);
    assert.doesNotMatch(f.elements.faultTableBody.innerHTML, /onclick="resolveFaultRecord/);
    const maintenance = setup(type);
    vm.runInContext(source("maintenance"), maintenance.context);
    await vm.runInContext("loadMaintenanceData()", maintenance.context);
    assert.match(maintenance.elements.pendingRepairsList.innerHTML, /Log Maintenance/);
    await maintenance.context.window.quickAcknowledge("f501", 1);
    assert.equal(maintenance.store.fault_report.f501.status, "Pending");
    assert.equal(Object.keys(maintenance.store.maintenance_record).length, 2);
  });
  test(`${type}: dashboard banner disables Resolve and node action skips automatic faults`, async () => {
    const f = setup(type); const dash = source("dashboard");
    const start = dash.indexOf("async function renderFaultBanner");
    const end = dash.indexOf("// ---------- Auto-refresh", start);
    vm.runInContext('const currentRole = "electrician"; const canMaintainDashboard = true; async function safeRefresh() {} function showNodeDetail() {}\n' + dash.slice(start, end), f.context);
    await f.context.renderFaultBanner(await f.service.getFaultReports({ status: "Pending" }), await f.service.getStreetlights());
    assert.equal(f.elements.bannerResolveBtn.disabled, true);
    assert.equal(f.elements.bannerResolveBtn.onclick, null);
    assert.match(f.elements.bannerResolveBtn.textContent, /telemetry confirms recovery/);
    await vm.runInContext("resolveNodeFault(1)", f.context);
    assert.deepEqual(f.writes, []);
  });
}
test("manual faults retain UI Resolve and maintenance resolution", async () => {
  const f = setup("Wiring Damage"); vm.runInContext(source("fault-records"), f.context);
  await vm.runInContext("renderFaultTable()", f.context);
  assert.match(f.elements.faultTableBody.innerHTML, /onclick="resolveFaultRecord/);
  await f.service.updateMaintenanceRecord("m001", { repair_status: "Completed" });
  assert.equal(f.store.fault_report.f501.status, "Resolved");
  assert.equal(Object.values(f.store.notification).length, 1);
  assert.equal(f.store.streetlight[1].status, "Faulty"); // worker owns status reconciliation
});
test("fault table renders a missing severity and displays plain text labels", async () => {
  const f = setup("Wiring Damage");
  delete f.store.fault_report.f501.severity;
  f.store.streetlight[1].pole_number = "Pole < East & West";
  vm.runInContext(source("fault-records"), f.context);
  await vm.runInContext("renderFaultTable()", f.context);
  assert.match(f.elements.faultTableBody.innerHTML, /Pole &lt; East &amp; West/);
  assert.match(f.elements.faultTableBody.innerHTML, /severity-">—<\/span>/);
  assert.match(f.elements.faultTableBody.innerHTML, /resolveFaultRecord\(&quot;f501&quot;\)/);
});

test("fault history filters from report data and Clear filters restores all records", async () => {
  const f = setup();
  f.store.streetlight[2] = {
    streetlight_id: 2, node_id: "P-002", pole_number: "Pole B", location: "North"
  };
  f.store.fault_report.f502 = {
    fault_id: "f502", streetlight_id: 2, fault_type: "Bulb Fault", severity: "Medium",
    status: "Resolved", description: "Lamp outage", detected_at: "2025-02-02T09:30:00Z",
    resolved_at: "2025-02-02T12:00:00Z"
  };
  f.store.fault_report.f503 = {
    fault_id: "f503", streetlight_id: 1, fault_type: "Loose Wiring", status: "Pending",
    detected_at: "2025-02-03T08:00:00Z"
  };

  vm.runInContext(source("fault-records"), f.context);
  await vm.runInContext("renderFaultTable()", f.context);
  assert.match(f.elements.faultTypeFilter.innerHTML, /Bulb Fault/);
  assert.match(f.elements.faultTypeFilter.innerHTML, /Loose Wiring/);
  assert.match(f.elements.severityFilter.innerHTML, /Unspecified/);
  assert.deepEqual(f.elements.faultTableBody.innerHTML.match(/<strong>f\d+<\/strong>/g), [
    "<strong>f503</strong>", "<strong>f502</strong>", "<strong>f501</strong>"
  ]);

  f.elements.statusFilter.value = "Resolved";
  f.elements.faultTypeFilter.value = "Bulb Fault";
  f.elements.severityFilter.value = "Medium";
  f.elements.faultDateFrom.value = "2025-02-02";
  f.elements.faultDateTo.value = "2025-02-02";
  f.elements.faultSearch.value = "Pole B";
  await vm.runInContext("renderFaultTable()", f.context);
  assert.match(f.elements.faultTableBody.innerHTML, /f502/);
  assert.doesNotMatch(f.elements.faultTableBody.innerHTML, /f501|f503/);
  assert.equal(f.elements.faultFilterCount.textContent, "Showing 1 of 3 records");

  f.elements.severityFilter.value = "High";
  await vm.runInContext("renderFaultTable()", f.context);
  assert.match(f.elements.faultTableBody.innerHTML, /No fault records found/);

  await f.elements.clearFaultFilters.listeners.click();
  assert.equal(f.elements.statusFilter.value, "");
  assert.equal(f.elements.faultTypeFilter.value, "");
  assert.equal(f.elements.severityFilter.value, "");
  assert.equal(f.elements.faultDateFrom.value, "");
  assert.equal(f.elements.faultDateTo.value, "");
  assert.equal(f.elements.faultSearch.value, "");
  assert.equal(f.elements.faultFilterCount.textContent, "Showing 3 of 3 records");
});

test("maintenance history is newest first by repair date with and without filters", async () => {
  const f = setup();
  f.store.maintenance_record = {
    m001: { maintenance_id: "m001", repair_status: "Completed", repair_date: "2025-02-02T10:00:00Z" },
    m002: { maintenance_id: "m002", repair_status: "Completed" },
    m003: { maintenance_id: "m003", repair_status: "Completed", repair_date: "2025-02-02T19:00:00+08:00" },
    m004: { maintenance_id: "m004", repair_status: "In Progress", repair_date: "2025-02-02T12:00:00Z" }
  };

  vm.runInContext(source("maintenance"), f.context);
  const renderedIds = () => [...f.elements.maintenanceTableBody.innerHTML.matchAll(/<strong>(m\d+)<\/strong>/g)]
    .map(match => match[1]);
  await vm.runInContext("loadMaintenanceData()", f.context);
  assert.deepEqual(renderedIds(), ["m004", "m003", "m001", "m002"]);

  f.elements.maintStatusFilter.value = "Completed";
  await vm.runInContext("loadMaintenanceData()", f.context);
  assert.deepEqual(renderedIds(), ["m003", "m001", "m002"]);
});

test("notifications show the newest sent time across pages and place invalid dates last", async () => {
  const f = setup();
  vm.runInContext('requireRole = () => "super"; pageSession.profile.role = "super";', f.context);
  const notification = (id, sent_at) => ({ notification_id: id, status: "Read", sent_at, user_id: "u1" });
  f.store.notification = { n020: notification("n020", "2025-02-02T16:00:00Z"), n002: notification("n002", "invalid") };
  for (let minute = 1; minute < 10; minute++) {
    const id = `n02${minute}`;
    f.store.notification[id] = notification(id, `2025-02-02T16:0${minute}:00Z`);
  }
  f.store.notification.n001 = notification("n001", "2025-02-02T23:10:05+07:00");

  vm.runInContext(source("notifications"), f.context);
  await vm.runInContext("loadNotifications()", f.context);
  const renderedIds = () => [...f.elements.notificationsList.innerHTML.matchAll(/id="notif-(n\d+)"/g)]
    .map(match => match[1]);
  assert.deepEqual(renderedIds(), ["n001", "n029", "n028", "n027", "n026", "n025", "n024", "n023", "n022", "n021"]);
  assert.match(f.elements.notificationsList.innerHTML, /02\/03\/2025,? 12:10:05\sAM/);

  vm.runInContext("goToNotificationPage(2)", f.context);
  assert.deepEqual(renderedIds(), ["n020", "n002"]);
  assert.match(f.elements.notificationsList.innerHTML, /data-label="Sent at">—<\/td>/);
});

test("dashboard refresh is display-only, no dormant evaluator or simulation writers", () => {
  const dash = source("dashboard");
  assert.doesNotMatch(dash, /evaluateHardwareFaults|evaluateNodeHardwareFaults|classifyHardwareState|isHardwareTelemetryFresh|hwMutationLock|reportFault/);
  assert.doesNotMatch(source("data-service"), /function (reportFault|tickHeartbeat|markNodeActive)/);
  assert.match(dash, /resolveBtn.disabled = manual.length === 0/);
  assert.doesNotMatch(dash + source("data-service"), /db\.ref\(["\'`]backend_state/);
});
test("browser displays stored backend status even when heartbeat returns before worker recovery", async () => {
  const f = setup("Node Offline"); f.store.streetlight[1].status = "Offline";
  assert.equal((await f.service.getStreetlight(1)).status, "Offline"); assert.deepEqual(f.writes, []);
});
