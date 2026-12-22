// Run separately: node --test test/system-logs-filter-browser.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");
const browser = [
  process.env.LUMINAGRID_TEST_BROWSER,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
].find(file => file && fs.existsSync(file));
const inline = source =>
  "<script>" + source.replace(/<\/script/gi, "<\\/script") + "</script>";

test("System log filters apply and clear selected criteria", {
  skip: !browser && "Set LUMINAGRID_TEST_BROWSER to a Chromium executable",
  timeout: 45000
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumina-log-filter-"));
  try {
    const css = read("css/style.css").replace(/@import[^;]*;/g, "");
    let html = read("system-logs.html")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
      .replace(/<link\b[^>]*>/gi, "");
    html = html.replace("<head>", "<head><style>" + css + "</style>");

    const stubs = `
      function requireRole() { return "admin"; }
      function paintUserChip() {}
      function wireLogout() {}
      function gateNavByRole() { document.body.classList.add("role-admin"); }
      function escapeHtml(value) { return String(value); }
      function formatDateTime(value) { return value; }
      const DataService = {
        getFaultReports: async () => [
          { fault_id: "F-1", streetlight_id: "1", detected_at: "2026-11-01", resolved_at: "2026-11-02", fault_type: "Power Fault", description: "Voltage alert", severity: "High" },
          { fault_id: "F-2", streetlight_id: "1", detected_at: "2026-11-03", resolved_at: "", fault_type: "Bulb Fault", description: "Lamp alert", severity: "Medium" }
        ],
        getNotifications: async () => [
          { fault_id: "F-2", sent_at: "2026-11-04", notification_type: "Alert", message: "Fault alert sent" }
        ],
        getMaintenanceRecords: async () => [
          { repair_date: "2026-11-05", repair_status: "Completed", remarks: "Repaired" }
        ],
        getStreetlights: async () => [
          { streetlight_id: "1", node_id: "LG-01", pole_number: "P-001", location: "Main Road" }
        ]
      };
    `;
    const probe = `
      setTimeout(() => {
        const tbody = document.getElementById("logTableBody");
        const eventType = document.getElementById("logEventType");
        const severity = document.getElementById("logSeverity");
        const search = document.getElementById("logSearch");
        const dateFrom = document.getElementById("logDateFrom");
        const dateTo = document.getElementById("logDateTo");
        const apply = document.getElementById("applyLogFilters");
        const visibleTypes = () => [...tbody.querySelectorAll("tr[data-event-type]")]
          .filter(row => !row.hidden).map(row => row.dataset.eventType);
        const counts = {};
        eventType.value = "Fault Resolved";
        apply.click();
        counts.resolved = visibleTypes().length;
        eventType.value = "Database Notification";
        apply.click();
        counts.notification = visibleTypes().length;
        eventType.value = "Fault Detected";
        apply.click();
        counts.detected = visibleTypes().length;
        eventType.value = "Maintenance Activity";
        apply.click();
        counts.maintenance = visibleTypes().length;

        eventType.value = "all";
        severity.value = "high";
        apply.click();
        counts.highSeverity = visibleTypes().length;
        severity.value = "all";

        search.value = "F-1";
        apply.click();
        counts.faultSearch = visibleTypes().length;
        const searchChip = document.querySelector('[data-remove-filter="search"]');
        if (!searchChip) throw new Error("Missing removable search chip");
        searchChip.click();
        counts.searchChipRemoval = visibleTypes().length;

        search.value = "P-001";
        apply.click();
        counts.nodeSearch = visibleTypes().length;
        const nodeSearchChip = document.querySelector('[data-remove-filter="search"]');
        if (!nodeSearchChip) throw new Error("Missing removable node search chip");
        nodeSearchChip.click();
        counts.nodeChipRemoval = visibleTypes().length;

        dateFrom.value = "2026-11-02";
        dateTo.value = "2026-11-04";
        apply.click();
        counts.dateRange = visibleTypes().length;
        const appliedLabelAfterApply = document.getElementById("applyLogFiltersLabel").textContent;
        const appliedStateAfterApply = document.getElementById("applyLogFilters").classList.contains("is-applied");

        document.getElementById("clearLogFilters").click();
        counts.clearAll = visibleTypes().length;
        const filterValues = [...document.querySelectorAll("#logEventType option[data-log-filter]")]
          .map(option => option.dataset.logFilter);
        const badges = [...tbody.querySelectorAll("tr[data-event-type]")].map(row =>
          row.querySelector(".system-log-event-badge").classList[1]
        );
        const badgeColors = {};
        [...tbody.querySelectorAll("tr[data-event-type]")].forEach(row => {
          const type = row.dataset.eventType;
          if (!badgeColors[type]) {
            badgeColors[type] = getComputedStyle(row.querySelector(".system-log-event-badge")).backgroundColor;
          }
        });
        document.body.dataset.logFilterResult = btoa(JSON.stringify({
          counts,
          badges,
          badgeColors,
          filterValues,
          systemWarningClass: logEventClass("System Warning"),
          activeFilterCount: document.getElementById("activeLogFilterCount").textContent,
          appliedLabelAfterApply,
          appliedStateAfterApply,
          applyLabel: document.getElementById("applyLogFiltersLabel").textContent,
          appliedState: document.getElementById("applyLogFilters").classList.contains("is-applied")
        }));
      }, 0);
    `;
    html = html.replace("</body>", inline(stubs) + inline(read("js/system-logs.js")) +
      inline(probe) + "</body>");

    const fixture = path.join(directory, "fixture.html");
    fs.writeFileSync(fixture, html);
    const run = spawnSync(browser, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      "--disable-extensions", "--no-default-browser-check",
      "--user-data-dir=" + path.join(directory, "profile"),
      "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(fixture).href
    ], { encoding: "utf8", windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const encoded = run.stdout.match(/data-log-filter-result="([A-Za-z0-9+/=]+)"/);
    assert.ok(encoded, "Browser did not return filter results: " + run.stderr);
    const result = JSON.parse(Buffer.from(encoded[1], "base64").toString());
    assert.deepEqual(result.counts, {
      resolved: 1,
      notification: 1,
      detected: 2,
      maintenance: 1,
      highSeverity: 2,
      faultSearch: 2,
      searchChipRemoval: 5,
      nodeSearch: 4,
      nodeChipRemoval: 5,
      dateRange: 3,
      clearAll: 5
    });
    assert.deepEqual(result.filterValues, ["all", "detected", "resolved", "notification", "maintenance", "audit"]);
    assert.equal(result.systemWarningClass, "warning");
    assert.equal(result.activeFilterCount, "0 Active");
    assert.equal(result.appliedLabelAfterApply, "Applied");
    assert.equal(result.appliedStateAfterApply, true);
    assert.equal(result.applyLabel, "Apply");
    assert.equal(result.appliedState, false);
    assert.deepEqual(result.badges.sort(), ["detected", "detected", "maintenance", "notification", "resolved"]);
    assert.ok(result.badgeColors["Database Notification"]);
    assert.ok(!("GSM Alert Dispatch" in result.badgeColors));
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("lumina-log-filter-"));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
