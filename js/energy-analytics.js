// ============================================================
// LuminaGrid — Energy Analytics / Reports
// Admin and Budget/Finance Officer view.
// Matching Figure 28: Reports
// ============================================================

const currentRole = requireRole(["super", "finance"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

let energyChart;
let selectedExportFormat = "xlsx";
let selectedTimeframe = "monthly";
let _allReportRows = [];
let _reportPage = 1;
let _reportOrgName = "Authorized LGU / Barangay";
let _reportLogoPromise = null;

// Short month name for a "YYYY-MM" key.
function monthLabel(key) {
  const [y, m] = key.split("-");
  return new Date(Number(y), Number(m) - 1, 1).toLocaleString("en-US", { month: "short" });
}

// Populate the chart from the REAL monthly aggregate. Only months the backend
// has actually written (numeric total_kwh AND a nodes map) are shown; seeded
// demo months are excluded so no fabricated bars are rendered.
function updateChart(monthly) {
  if (!energyChart) return;
  const realMonths = Object.entries(monthly || {})
    .filter(([, rec]) => rec && typeof rec.total_kwh === "number" && rec.nodes)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  energyChart.data.labels = realMonths.map(([key]) => monthLabel(key));
  energyChart.data.datasets[0].data = realMonths.map(([, rec]) => Number(rec.total_kwh.toFixed(2)));
  energyChart.update();
}

function initChart() {
  const ctx = document.getElementById("energyChart").getContext("2d");

  energyChart = new Chart(ctx, {
    type: "bar",
    data: {
      labels: [],
      datasets: [{
        label: "Energy Consumption (kWh)",
        data: [],
        backgroundColor: "#1D4E89",
        borderRadius: 4,
        barThickness: 36
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (item) => ` ${item.raw} kWh`
          }
        }
      },
      scales: {
        x: {
          grid: { display: false },
          ticks: { color: "#64748B", font: { family: "Poppins", size: 11 } }
        },
        y: {
          min: 0,
          ticks: {
            color: "#64748B",
            font: { family: "Poppins", size: 11 }
          },
          grid: { color: "#F1F5F9" }
        }
      }
    }
  });
}

async function loadReportData() {
  if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
  // Fault summary from LIVE Firebase fault_report data (no hardcoded 25/20/20).
  const [faults, monthly, config, streetlights] = await Promise.all([
    DataService.getFaultReports(),
    DataService.getMonthlyEnergy(),
    DataService.getSystemConfig(),
    DataService.getStreetlights()
  ]);
  const totalFaults = faults.length;
  const resolvedFaults = faults.filter((f) => f.status === "Resolved").length;
  const pendingFaults = faults.filter((f) => f.status === "Pending").length;

  document.getElementById("sumTotalFaults").textContent = totalFaults;
  document.getElementById("sumResolvedFaults").textContent = resolvedFaults;
  document.getElementById("sumPendingFaults").textContent = pendingFaults;

  // Energy metrics come from the trusted backend aggregate for the CURRENT
  // Philippine (Asia/Manila) billing month — not a hardcoded demo month.
  // cost is recomputed from the configured tariff so the figure is trustworthy.
  const ratePerKwh =
    typeof config.energy_rate_per_kwh === "number"
      ? config.energy_rate_per_kwh
      : 13.60;

  const monthKey = DataService.getManilaMonthKey();
  updateChart(monthly);
  const latestMonth = monthly[monthKey] || { total_kwh: 0, cost: 0 };

  const totalKwh = latestMonth.total_kwh || 0;
  // Average over nodes that actually reported energy this month.
  const nodeMap = latestMonth.nodes || {};
  const reportingCount = Object.keys(nodeMap).length;
  const avgNode = reportingCount > 0 ? totalKwh / reportingCount : 0;

  document.getElementById("statTotalKwh").textContent = totalKwh.toFixed(1);
  document.getElementById("statMonthlyCost").textContent = (totalKwh * ratePerKwh).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  document.getElementById("statAvgNode").textContent = avgNode.toFixed(1);

  _reportOrgName = resolveReportOrganization(config, streetlights);
  await buildReportRows({ faults, monthly, ratePerKwh, streetlights });
  renderReportTable();
}

function resolveReportOrganization(config, streetlights) {
  const cfgName = String(
    (config && (config.lgu_name || config.barangay_name || config.barangay)) || ""
  ).trim();
  if (cfgName) return cfgName;

  const barangays = Array.from(new Set(
    (streetlights || [])
      .map((s) => String((s && s.barangay) || "").trim())
      .filter(Boolean)
  ));
  if (barangays.length === 0) return "Authorized LGU / Barangay";
  const formatName = (name) => (/^(barangay|brgy\.?|city|municipality|lgu)\b/i.test(name) ? name : `Barangay ${name}`);
  if (barangays.length <= 3) return barangays.map(formatName).join(", ");
  return `${barangays.slice(0, 3).map(formatName).join(", ")} (+${barangays.length - 3} more)`;
}

async function buildReportRows({ faults, monthly, ratePerKwh, streetlights }) {
  const nodeById = Object.fromEntries((streetlights || []).map((s) => [String(s.streetlight_id), s]));
  const rows = [];
  const yearlyTotals = {};

  Object.entries(monthly || {}).forEach(([key, rec]) => {
    if (!rec || typeof rec.total_kwh !== "number" || !rec.nodes) return;
    const monthIso = `${key}-01T00:00:00+08:00`;
    const kwh = Number(rec.total_kwh || 0);
    const estCost = kwh * ratePerKwh;
    const year = key.slice(0, 4);
    yearlyTotals[year] = (yearlyTotals[year] || 0) + kwh;

    rows.push({
      category: "energy",
      categoryLabel: "Energy",
      granularity: "monthly",
      periodKey: key,
      timestamp: monthIso,
      dateLabel: monthLabel(key) + " " + year,
      ref: `${Object.keys(rec.nodes).length} reporting nodes`,
      details: "Monthly aggregate consumption",
      metric: `${kwh.toFixed(2)} kWh (₱ ${estCost.toFixed(2)})`,
      recordScope: "Monthly Aggregate",
      isAggregate: true,
      kwhValue: kwh,
      costValue: estCost
    });
    Object.entries(rec.nodes).forEach(([sid, nodeRec]) => {
      const node = nodeById[String(sid)] || {};
      const nKwh = typeof nodeRec === "number" ? nodeRec : Number(nodeRec && nodeRec.kwh) || 0;
      const nodeLabel = node.node_id ? `${node.node_id} (${node.pole_number || "—"})` : (node.pole_number || `Node ${sid}`);
      rows.push({
        category: "energy",
        categoryLabel: "Energy",
        granularity: "monthly",
        periodKey: key,
        timestamp: monthIso,
        dateLabel: monthLabel(key) + " " + year,
        ref: nodeLabel,
        details: node.location || node.barangay || "Monthly node energy",
        metric: `${nKwh.toFixed(3)} kWh (₱ ${(nKwh * ratePerKwh).toFixed(2)})`,
        recordScope: "Node Energy",
        isAggregate: false,
        kwhValue: nKwh,
        costValue: nKwh * ratePerKwh
      });
    });

    if (rec.today && typeof rec.today === "object") {
      Object.entries(rec.today).forEach(([dayKey, dayKwh]) => {
        if (typeof dayKwh !== "number") return;
        const dayIso = `${dayKey}T00:00:00+08:00`;
        rows.push({
          category: "energy",
          categoryLabel: "Energy",
          granularity: "daily",
          periodKey: dayKey,
          timestamp: dayIso,
          dateLabel: dayKey,
          ref: "All reporting nodes",
          details: "Daily aggregate consumption",
          metric: `${dayKwh.toFixed(3)} kWh (₱ ${(dayKwh * ratePerKwh).toFixed(2)})`,
          recordScope: "Daily Aggregate",
          isAggregate: true,
          kwhValue: dayKwh,
          costValue: dayKwh * ratePerKwh
        });
      });
    }
  });

  Object.entries(yearlyTotals).forEach(([year, yearKwh]) => {
    rows.push({
      category: "energy",
      categoryLabel: "Energy",
      granularity: "yearly",
      periodKey: year,
      timestamp: `${year}-01-01T00:00:00+08:00`,
      dateLabel: year,
      ref: "Annual aggregate",
      details: "Yearly aggregate consumption",
      metric: `${yearKwh.toFixed(2)} kWh (₱ ${(yearKwh * ratePerKwh).toFixed(2)})`,
      recordScope: "Annual Aggregate",
      isAggregate: true,
      kwhValue: yearKwh,
      costValue: yearKwh * ratePerKwh
    });
  });

  (faults || []).forEach((f) => {
    const node = nodeById[String(f.streetlight_id)] || {};
    const nodeLabel = node.node_id ? `${node.node_id} (${node.pole_number || "—"})` : (node.pole_number || f.streetlight_id || "—");
    rows.push({
      category: "faults",
      categoryLabel: "Faults",
      timestamp: f.detected_at,
      dateLabel: formatDateTime(f.detected_at),
      ref: `${f.fault_id} · ${nodeLabel}`,
      details: `${f.fault_type}${f.severity ? " (" + f.severity + ")" : ""}`,
      metric: f.status || "—",
      recordScope: "Fault Record",
      faultId: f.fault_id || "",
      nodeLabel,
      faultType: f.fault_type || "",
      severity: f.severity || "",
      statusValue: f.status || ""
    });
  });

  const latestReadings = await Promise.all(
    (streetlights || []).map(async (node) => {
      try {
        const reading = await DataService.getLatestReading(node.streetlight_id);
        return { node, reading };
      } catch (_) {
        return { node, reading: null };
      }
    })
  );

  latestReadings.forEach(({ node, reading }) => {
    const nodeLabel = node.node_id ? `${node.node_id} (${node.pole_number || "—"})` : (node.pole_number || node.streetlight_id || "—");
    const ts = (reading && reading.timestamp) || node.last_seen || null;
    rows.push({
      category: "telemetry",
      categoryLabel: "Telemetry",
      timestamp: ts,
      dateLabel: ts ? formatDateTime(ts) : "—",
      ref: nodeLabel,
      details: node.location || node.barangay || "—",
      metric: reading
        ? `${Number(reading.voltage || 0).toFixed(1)}V · ${Number(reading.current || 0).toFixed(2)}A · ${reading.light_status || "—"}`
        : (node.status || "Offline"),
      recordScope: "Telemetry Reading",
      nodeLabel,
      voltageValue: reading ? Number(reading.voltage || 0) : null,
      currentValue: reading ? Number(reading.current || 0) : null,
      statusValue: reading ? (reading.light_status || "—") : (node.status || "Offline")
    });
  });

  rows.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
  _allReportRows = rows;
}

function reportCategoryClass(row) {
  const key = String((row && (row.category || row.categoryLabel)) || "").trim().toLowerCase();
  if (key === "energy") return "category-energy";
  if (key === "telemetry") return "category-telemetry";
  if (key === "faults" || key === "fault") return "category-faults";
  if (key === "maintenance") return "category-maintenance";
  if (key === "notification" || key === "notifications") return "category-notification";
  return "category-default";
}

function renderReportTable() {
  const tbody = document.getElementById("reportTableBody");
  const summaryEl = document.getElementById("reportPaginationSummary");
  const pagesEl = document.getElementById("reportPaginationPages");
  if (!tbody) return;

  const category = (document.getElementById("reportCategoryFilter") && document.getElementById("reportCategoryFilter").value) || "all";
  const dateMode = (document.getElementById("reportDateFilter") && document.getElementById("reportDateFilter").value) || "";
  const specificDate = (document.getElementById("reportSpecificDate") && document.getElementById("reportSpecificDate").value) || "";
  const rowsPerPage = Number(document.getElementById("rowsPerPage") && document.getElementById("rowsPerPage").value) || 10;

  const filtered = _allReportRows.filter((row) => {
    if (category !== "all" && row.category !== category) return false;
    if (dateMode && typeof matchesDateFilter === "function" && !matchesDateFilter(row.timestamp, dateMode, specificDate)) {
      return false;
    }
    return true;
  });

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / rowsPerPage));
  if (_reportPage > totalPages) _reportPage = totalPages;
  if (_reportPage < 1) _reportPage = 1;

  const startIdx = (total === 0) ? 0 : (_reportPage - 1) * rowsPerPage;
  const pageRows = filtered.slice(startIdx, startIdx + rowsPerPage);

  if (pageRows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-state">No report records found.</td></tr>`;
  } else {
    tbody.innerHTML = pageRows.map((row) => `
      <tr>
        <td style="font-family:var(--font-mono); font-size:0.82rem;">${escapeHtml(row.dateLabel)}</td>
        <td><span class="report-category-pill ${reportCategoryClass(row)}">${escapeHtml(row.categoryLabel)}</span></td>
        <td><strong>${escapeHtml(row.ref)}</strong></td>
        <td>${escapeHtml(row.details)}</td>
        <td style="font-family:var(--font-mono); font-size:0.84rem;">${escapeHtml(row.metric)}</td>
      </tr>
    `).join("");
  }

  if (summaryEl) {
    const startDisplay = total === 0 ? 0 : startIdx + 1;
    const endDisplay = Math.min(startIdx + rowsPerPage, total);
    summaryEl.textContent = `${startDisplay} - ${endDisplay} of ${total} items`;
  }

  if (pagesEl) {
    const buttons = [];
    buttons.push(`<button class="pagination-arrow" type="button" data-page="${_reportPage - 1}" aria-label="Previous page" ${_reportPage <= 1 ? "disabled" : ""}>&lsaquo;</button>`);
    for (let p = 1; p <= totalPages; p++) {
      buttons.push(`<button type="button" data-page="${p}" class="${p === _reportPage ? "active" : ""}">${p}</button>`);
    }
    buttons.push(`<button class="pagination-arrow" type="button" data-page="${_reportPage + 1}" aria-label="Next page" ${_reportPage >= totalPages ? "disabled" : ""}>&rsaquo;</button>`);
    pagesEl.innerHTML = buttons.join("");
    pagesEl.querySelectorAll("button[data-page]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = Number(btn.dataset.page);
        if (next >= 1 && next <= totalPages && next !== _reportPage) {
          _reportPage = next;
          renderReportTable();
        }
      });
    });
  }
}

const exportModal = document.getElementById("exportModal");
const modalReportType = document.getElementById("modalReportType");
const timeframeButtons = document.querySelectorAll(".segmented-option");

function closeExportModal() {
  exportModal.classList.remove("open");
}

document.getElementById("exportBtn").addEventListener("click", () => exportModal.classList.add("open"));
document.getElementById("closeExportModal").addEventListener("click", closeExportModal);
const cancelExportBtn = document.getElementById("cancelExport");
if (cancelExportBtn) {
  cancelExportBtn.addEventListener("click", closeExportModal);
}
exportModal.addEventListener("click", (event) => {
  if (event.target === exportModal) closeExportModal();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeExportModal();
});

timeframeButtons.forEach((button) => {
  button.addEventListener("click", () => {
    selectedTimeframe = button.dataset.view;
    timeframeButtons.forEach((item) => item.classList.toggle("selected", item === button));
  });
});

document.querySelectorAll(".export-format-card").forEach((card) => {
  card.addEventListener("click", () => {
    selectedExportFormat = card.dataset.format;
    document.querySelectorAll(".export-format-card").forEach((item) => item.classList.toggle("selected", item === card));
  });
});

function filterReportRows(category, timeframe, dateMode, specificDate) {
  const todayManila = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
  const monthManila = todayManila.slice(0, 7);
  const yearManila = todayManila.slice(0, 4);

  return _allReportRows.filter((row) => {
    if (category && category !== "all" && row.category !== category) return false;

    if (row.category === "energy" && row.granularity) {
      if (timeframe) {
        if (row.granularity !== timeframe) return false;
        if (timeframe === "daily" && row.periodKey !== todayManila) return false;
        if (timeframe === "monthly" && row.periodKey !== monthManila) return false;
        if (timeframe === "yearly" && row.periodKey !== yearManila) return false;
      } else if (row.granularity === "yearly") {
        // Avoid mixing annual rollups into the un-scoped monthly/daily table view.
        return false;
      }
    } else if (timeframe) {
      const tfMode = timeframe === "daily" ? "date" : timeframe === "monthly" ? "month" : timeframe === "yearly" ? "year" : "";
      if (tfMode && typeof matchesDateFilter === "function" && !matchesDateFilter(row.timestamp, tfMode, todayManila)) {
        return false;
      }
    }

    if (dateMode && typeof matchesDateFilter === "function" && !matchesDateFilter(row.timestamp, dateMode, specificDate)) {
      return false;
    }
    return true;
  });
}

// ============================================================
// Report Formatting, Branding & Serialization (PDF / DOCX / XLSX / CSV)
// ============================================================

const REPORT_BRAND_TITLE = "LuminaGrid Operational & Energy Report";
const REPORT_BRAND_SUBTITLE = "Smart Streetlight Monitoring & Fault Detection System";

const REPORT_CATEGORY_ORDER = ["energy", "faults", "telemetry", "maintenance", "notification"];
const REPORT_SECTION_TITLES = {
  energy: "Energy Consumption",
  faults: "Fault Records",
  telemetry: "Telemetry Records",
  maintenance: "Maintenance Records",
  notification: "Notification Records"
};

function cleanUnicodeText(value) {
  return String(value ?? "")
    .replace(/â‚±/g, "₱")
    .replace(/Â·/g, "·")
    .replace(/â€”/g, "—")
    .replace(/â€“/g, "–")
    .replace(/\u00A0/g, " ")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
}

function sanitizeSpreadsheetText(value) {
  const s = cleanUnicodeText(value);
  if (!s) return "";
  if (/^[\t\r]*[=+\-@]/.test(s) || /^[\t\r]/.test(s)) {
    return "'" + s;
  }
  return s;
}

function csvCell(value) {
  const s = sanitizeSpreadsheetText(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function escXml(value) {
  return cleanUnicodeText(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatManilaDateTime(dateInput, includeSeconds) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return String(dateInput || "—");
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: includeSeconds ? "2-digit" : undefined,
    hour12: false
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === "24" ? "00" : map.hour;
  return includeSeconds
    ? `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}:${map.second}`
    : `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`;
}

function formatDisplayDateTime(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return String(dateInput || "—");
  const formatted = d.toLocaleString("en-US", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  });
  return `${formatted} PHT`;
}

function formatShortManilaDate(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "short",
    day: "numeric"
  });
}

function toExcelSerialDate(dateInput, dateOnly) {
  if (!dateInput) return null;
  if (dateOnly && /^\d{4}-\d{2}-\d{2}$/.test(String(dateInput))) {
    const [y, m, day] = String(dateInput).split("-").map(Number);
    const utcMs = Date.UTC(y, m - 1, day);
    return utcMs / 86400000 + 25569;
  }
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
  const hr = map.hour === 24 ? 0 : map.hour;
  const utcMs = Date.UTC(map.year, map.month - 1, map.day, dateOnly ? 0 : hr, dateOnly ? 0 : map.minute, dateOnly ? 0 : map.second);
  return utcMs / 86400000 + 25569;
}

function formatCsvDateField(row) {
  if (!row) return "";
  if (row.category === "energy" && row.granularity === "daily" && row.periodKey) {
    return String(row.periodKey);
  }
  if (row.category === "energy" && (row.granularity === "monthly" || row.granularity === "yearly")) {
    return cleanUnicodeText(row.dateLabel || row.periodKey || "");
  }
  if (row.timestamp) {
    const parsed = new Date(row.timestamp);
    if (!Number.isNaN(parsed.getTime())) {
      return formatManilaDateTime(parsed, false);
    }
  }
  return cleanUnicodeText(row.dateLabel || "");
}

function computeDateRangeLabel(rows, timeframe) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length > 0) {
    const allMonthlyEnergy = list.every((r) => r.category === "energy" && r.granularity === "monthly" && r.periodKey);
    if (allMonthlyEnergy) {
      const keys = Array.from(new Set(list.map((r) => r.periodKey))).sort();
      const fmtMonth = (k) => `${monthLabel(k)} ${k.slice(0, 4)}`;
      return keys.length === 1 ? fmtMonth(keys[0]) : `${fmtMonth(keys[0])} – ${fmtMonth(keys[keys.length - 1])}`;
    }
    const allYearlyEnergy = list.every((r) => r.category === "energy" && r.granularity === "yearly" && r.periodKey);
    if (allYearlyEnergy) {
      const keys = Array.from(new Set(list.map((r) => r.periodKey))).sort();
      return keys.length === 1 ? `Year ${keys[0]}` : `${keys[0]} – ${keys[keys.length - 1]}`;
    }
    const validDates = list
      .map((r) => (r.timestamp ? new Date(r.timestamp) : null))
      .filter((d) => d && !Number.isNaN(d.getTime()))
      .sort((a, b) => a.getTime() - b.getTime());
    if (validDates.length > 0) {
      const first = formatShortManilaDate(validDates[0]);
      const last = formatShortManilaDate(validDates[validDates.length - 1]);
      return first === last ? first : `${first} – ${last}`;
    }
    const labels = Array.from(new Set(list.map((r) => cleanUnicodeText(r.dateLabel)).filter((v) => v && v !== "—")));
    if (labels.length === 1) return labels[0];
    if (labels.length > 1) return `${labels[labels.length - 1]} – ${labels[0]}`;
  }

  const now = new Date();
  const todayManila = now.toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
  if (timeframe === "daily") return formatShortManilaDate(new Date(`${todayManila}T00:00:00+08:00`));
  if (timeframe === "monthly") return `${monthLabel(todayManila.slice(0, 7))} ${todayManila.slice(0, 4)}`;
  if (timeframe === "yearly") return `Year ${todayManila.slice(0, 4)}`;
  return formatShortManilaDate(now);
}

function getRowCategoryKey(row) {
  const raw = String((row && (row.category || row.categoryLabel)) || "other").trim().toLowerCase();
  if (raw === "fault" || raw === "faults") return "faults";
  if (raw === "energy") return "energy";
  if (raw === "telemetry") return "telemetry";
  if (raw === "maintenance") return "maintenance";
  if (raw === "notification" || raw === "notifications") return "notification";
  return raw || "other";
}

function getCategorySemantic(row) {
  const key = getRowCategoryKey(row);
  if (key === "telemetry") return { key, label: "Telemetry", fillHex: "EFF6FF", textHex: "1D4ED8", borderHex: "BFDBFE", fillRgb: [0.937, 0.965, 1.0], textRgb: [0.114, 0.306, 0.847], borderRgb: [0.749, 0.859, 0.996] };
  if (key === "faults") return { key, label: "Faults", fillHex: "FEF2F2", textHex: "B91C1C", borderHex: "FECACA", fillRgb: [0.996, 0.949, 0.949], textRgb: [0.725, 0.110, 0.110], borderRgb: [0.996, 0.792, 0.792] };
  if (key === "energy") return { key, label: "Energy", fillHex: "FEF9C3", textHex: "92400E", borderHex: "FDE68A", fillRgb: [0.996, 0.976, 0.765], textRgb: [0.573, 0.251, 0.055], borderRgb: [0.992, 0.902, 0.541] };
  if (key === "maintenance") return { key, label: "Maintenance", fillHex: "FFF7ED", textHex: "C2410C", borderHex: "FED7AA", fillRgb: [1.0, 0.969, 0.929], textRgb: [0.761, 0.255, 0.047], borderRgb: [0.996, 0.843, 0.667] };
  return { key, label: cleanUnicodeText((row && row.categoryLabel) || "Record"), fillHex: "F1F5F9", textHex: "334155", borderHex: "CBD5E1", fillRgb: [0.945, 0.961, 0.976], textRgb: [0.200, 0.255, 0.333], borderRgb: [0.796, 0.835, 0.882] };
}

function getStatusSemantic(row) {
  const cat = getRowCategoryKey(row);
  if (cat === "energy") return null;
  const raw = String((row && (row.statusValue || row.metric)) || "").trim().toLowerCase();
  if (!raw || raw === "—") return null;
  if (/\b(resolved|active|working|normal|operational|completed|on)\b/.test(raw) && !/\b(off|offline|inactive|faulty|pending)\b/.test(raw)) {
    return { tone: "good", fillHex: "ECFDF5", textHex: "047857", borderHex: "A7F3D0", fillRgb: [0.925, 0.992, 0.961], textRgb: [0.016, 0.471, 0.341], borderRgb: [0.655, 0.953, 0.816] };
  }
  if (/\b(pending|in progress|warning|open|investigating|scheduled)\b/.test(raw)) {
    return { tone: "warn", fillHex: "FEF3C7", textHex: "92400E", borderHex: "FDE68A", fillRgb: [0.996, 0.953, 0.780], textRgb: [0.573, 0.251, 0.055], borderRgb: [0.992, 0.902, 0.541] };
  }
  if (/\b(offline|inactive|faulty|off|failed|critical|down)\b/.test(raw)) {
    return { tone: "muted", fillHex: "F1F5F9", textHex: "475569", borderHex: "CBD5E1", fillRgb: [0.945, 0.961, 0.976], textRgb: [0.278, 0.333, 0.412], borderRgb: [0.796, 0.835, 0.882] };
  }
  return null;
}

function isAggregateEnergyRow(row) {
  if (!row || getRowCategoryKey(row) !== "energy") return false;
  if (typeof row.isAggregate === "boolean") return row.isAggregate;
  return /aggregate/i.test(String(row.details || "")) || /aggregate/i.test(String(row.ref || ""));
}

function groupRowsByCategory(rows) {
  const buckets = new Map();
  (rows || []).forEach((row) => {
    const key = getRowCategoryKey(row);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  });
  const orderedKeys = [
    ...REPORT_CATEGORY_ORDER.filter((k) => buckets.has(k)),
    ...Array.from(buckets.keys()).filter((k) => !REPORT_CATEGORY_ORDER.includes(k))
  ];
  return orderedKeys.map((key) => {
    const groupRows = buckets.get(key);
    const fallbackTitle = cleanUnicodeText((groupRows[0] && groupRows[0].categoryLabel) || key);
    return {
      key,
      title: REPORT_SECTION_TITLES[key] || `${fallbackTitle} Records`,
      rows: groupRows
    };
  });
}

function normalizeReportMeta(title, subtitle, rows, meta) {
  const list = Array.isArray(rows) ? rows : [];
  const provided = meta && typeof meta === "object" ? meta : {};
  const generatedDate = provided.generatedDate instanceof Date ? provided.generatedDate : new Date();
  const timeframeKey = provided.timeframeKey || selectedTimeframe || "monthly";
  const timeframeMap = { daily: "Daily View", monthly: "Monthly View", yearly: "Yearly View" };
  return {
    title: cleanUnicodeText(title || provided.title || REPORT_BRAND_TITLE),
    subtitle: cleanUnicodeText(provided.systemSubtitle || REPORT_BRAND_SUBTITLE),
    legacySubtitle: cleanUnicodeText(subtitle || ""),
    organization: cleanUnicodeText(provided.organization || _reportOrgName || "Authorized LGU / Barangay"),
    categoryKey: provided.categoryKey || "all",
    categoryLabel: cleanUnicodeText(provided.categoryLabel || "All Metrics"),
    timeframeKey,
    timeframeLabel: cleanUnicodeText(provided.timeframeLabel || timeframeMap[timeframeKey] || "Monthly View"),
    dateRange: cleanUnicodeText(provided.dateRange || computeDateRangeLabel(list, timeframeKey)),
    generatedAt: cleanUnicodeText(provided.generatedAt || formatDisplayDateTime(generatedDate)),
    recordCount: list.length,
    logo: provided.logo || null
  };
}

function buildReportMeta(category, categoryText, timeframe, rows, logo) {
  const timeframeMap = { daily: "Daily View", monthly: "Monthly View", yearly: "Yearly View" };
  const now = new Date();
  return {
    title: REPORT_BRAND_TITLE,
    systemSubtitle: REPORT_BRAND_SUBTITLE,
    organization: _reportOrgName || "Authorized LGU / Barangay",
    categoryKey: category || "all",
    categoryLabel: categoryText || "All Metrics",
    timeframeKey: timeframe || "monthly",
    timeframeLabel: timeframeMap[timeframe] || (timeframe ? timeframe.charAt(0).toUpperCase() + timeframe.slice(1) + " View" : "Monthly View"),
    dateRange: computeDateRangeLabel(rows, timeframe),
    generatedAt: formatDisplayDateTime(now),
    generatedDate: now,
    recordCount: Array.isArray(rows) ? rows.length : 0,
    logo: logo || null
  };
}

async function loadReportLogoAssets() {
  if (_reportLogoPromise) return _reportLogoPromise;
  _reportLogoPromise = (async () => {
    try {
      if (typeof fetch !== "function" || typeof Image !== "function" || typeof document === "undefined" || typeof document.createElement !== "function") {
        return null;
      }
      const res = await fetch("assets/logo1.png");
      if (!res.ok) return null;
      const pngBuffer = await res.arrayBuffer();
      const pngBytes = new Uint8Array(pngBuffer);

      let jpegBytes = null;
      let width = 540;
      let height = 143;
      try {
        const blobUrl = URL.createObjectURL(new Blob([pngBytes], { type: "image/png" }));
        try {
          const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = reject;
            el.src = blobUrl;
          });
          const aspect = (img.naturalHeight || 286) / (img.naturalWidth || 1080);
          width = 540;
          height = Math.max(40, Math.round(width * aspect));
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "#FFFFFF";
            ctx.fillRect(0, 0, width, height);
            ctx.drawImage(img, 0, 0, width, height);
            const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
            const base64 = dataUrl.split(",")[1] || "";
            if (base64 && typeof atob === "function") {
              const bin = atob(base64);
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
              jpegBytes = bytes;
            }
          }
        } finally {
          URL.revokeObjectURL(blobUrl);
        }
      } catch (_) {
        jpegBytes = null;
      }

      return { pngBytes, jpegBytes, width, height };
    } catch (_) {
      return null;
    }
  })();
  return _reportLogoPromise;
}

// ---------- Pure-JS ZIP Archive Builder (Shared by DOCX & XLSX) ----------

function buildZipUint8Array(entries) {
  const enc = new TextEncoder();
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (bytes) => {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  };

  const now = new Date();
  const dosTime = ((now.getHours() & 0x1F) << 11) | ((now.getMinutes() & 0x3F) << 5) | ((now.getSeconds() >> 1) & 0x1F);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7F) << 9) | (((now.getMonth() + 1) & 0x0F) << 5) | (now.getDate() & 0x1F);

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  entries.forEach(([name, content]) => {
    const nameBytes = enc.encode(name);
    const data = content instanceof Uint8Array ? content : enc.encode(String(content));
    const crc = crc32(data);

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034B50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename encoding
    lv.setUint16(8, 0, true);      // Store
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014B50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, data);
    centralParts.push(cdh);
    offset += lfh.length + data.length;
  });

  const cdSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054B50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const totalLen = offset + cdSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of localParts) { out.set(part, pos); pos += part.length; }
  for (const part of centralParts) { out.set(part, pos); pos += part.length; }
  out.set(eocd, pos);
  return out;
}

// ---------- 1. Formal A4 Landscape PDF Report Builder (.PDF) ----------

function normalizePdfText(value) {
  return cleanUnicodeText(value)
    .replace(/₱\s*/g, "PHP ")
    .replace(/[—–]/g, "-")
    .replace(/·/g, " - ")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function estimatePdfCharWidth(ch, bold) {
  const scale = bold ? 1.05 : 1.0;
  if ("ilI1.,;:|!'`".includes(ch)) return 0.28 * scale;
  if ("fjrt()[]{}/\\- ".includes(ch)) return 0.34 * scale;
  if ("mwMW@%#&".includes(ch)) return 0.84 * scale;
  if (ch >= "A" && ch <= "Z") return 0.68 * scale;
  if (ch >= "0" && ch <= "9") return 0.56 * scale;
  return 0.54 * scale;
}

function measurePdfText(text, fontSize, bold) {
  let w = 0;
  const s = normalizePdfText(text);
  for (let i = 0; i < s.length; i++) w += estimatePdfCharWidth(s[i], bold);
  return w * fontSize;
}

function wrapPdfTextToWidth(text, maxWidthPt, fontSize, bold) {
  const clean = normalizePdfText(text);
  if (!clean) return ["-"];
  const limit = Math.max(24, maxWidthPt);
  const words = clean.split(" ");
  const lines = [];
  let current = "";

  const pushHardWrapped = (token) => {
    let chunk = "";
    for (let i = 0; i < token.length; i++) {
      const next = chunk + token[i];
      if (chunk && measurePdfText(next, fontSize, bold) > limit) {
        lines.push(chunk);
        chunk = token[i];
      } else {
        chunk = next;
      }
    }
    return chunk;
  };

  for (const word of words) {
    if (!current) {
      if (measurePdfText(word, fontSize, bold) > limit) {
        current = pushHardWrapped(word);
      } else {
        current = word;
      }
      continue;
    }
    const candidate = current + " " + word;
    if (measurePdfText(candidate, fontSize, bold) <= limit) {
      current = candidate;
    } else {
      lines.push(current);
      if (measurePdfText(word, fontSize, bold) > limit) {
        current = pushHardWrapped(word);
      } else {
        current = word;
      }
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : ["-"];
}

function buildValidPdfBlob(title, subtitle, rows, metaInput) {
  const list = Array.isArray(rows) ? rows : [];
  const meta = normalizeReportMeta(title, subtitle, list, metaInput);
  const escPdf = (s) => normalizePdfText(s).replace(/([()\\])/g, "\\$1");
  const fmt = (n) => Number(n).toFixed(2);
  const rgbFill = (rgb) => `${rgb[0].toFixed(3)} ${rgb[1].toFixed(3)} ${rgb[2].toFixed(3)} rg`;
  const rgbStroke = (rgb) => `${rgb[0].toFixed(3)} ${rgb[1].toFixed(3)} ${rgb[2].toFixed(3)} RG`;

  // Brand Palette (Print & Grayscale Friendly)
  const C_NAVY = [0.106, 0.165, 0.290];      // #1B2A4A
  const C_GOLD = [0.851, 0.608, 0.000];      // #D99B00
  const C_TEXT = [0.118, 0.161, 0.231];      // #1E293B
  const C_MUTED = [0.392, 0.455, 0.545];     // #64748B
  const C_HDR_BG = [1.000, 0.953, 0.839];    // #FFF3D6
  const C_HDR_BDR = [0.831, 0.725, 0.459];   // #D4B975
  const C_STRIPE = [0.973, 0.980, 0.988];    // #F8FAFC
  const C_AGG_BG = [1.000, 0.988, 0.945];    // #FFFDF1
  const C_META_BG = [0.973, 0.980, 0.988];   // #F8FAFC
  const C_BORDER = [0.847, 0.875, 0.910];    // #D8DFE8
  const C_WHITE = [1.0, 1.0, 1.0];

  // A4 Landscape Geometry (points)
  const PAGE_W = 841.89;
  const PAGE_H = 595.28;
  const MARGIN_X = 36;
  const TOP_Y = PAGE_H - 32;
  const BOTTOM_LIMIT = 54;
  const CONTENT_W = PAGE_W - MARGIN_X * 2; // 769.89 pt

  const COLUMNS = [
    { key: "dateLabel", label: "Date / Period", width: 116, align: "left" },
    { key: "categoryLabel", label: "Category", width: 84, align: "center" },
    { key: "ref", label: "Node / Reference", width: 152, align: "left" },
    { key: "details", label: "Details", width: 242, align: "left" },
    { key: "metric", label: "Metric / Status", width: CONTENT_W - (116 + 84 + 152 + 242), align: "left" }
  ];

  const hasLogoImage = Boolean(meta.logo && meta.logo.jpegBytes && meta.logo.jpegBytes.length > 0);
  const pageStreams = [];
  let cmds = [];
  let cursorY = TOP_Y;

  const drawRect = (x, topY, w, h, fillColor, strokeColor, lineWidth) => {
    const bottomY = topY - h;
    if (fillColor) cmds.push(rgbFill(fillColor));
    if (strokeColor) {
      cmds.push(`${fmt(lineWidth || 0.6)} w`);
      cmds.push(rgbStroke(strokeColor));
    }
    const op = fillColor && strokeColor ? "B" : fillColor ? "f" : "S";
    cmds.push(`${fmt(x)} ${fmt(bottomY)} ${fmt(w)} ${fmt(h)} re ${op}`);
  };

  const drawLine = (x1, y1, x2, y2, strokeColor, lineWidth) => {
    cmds.push(`${fmt(lineWidth || 0.7)} w`);
    cmds.push(rgbStroke(strokeColor));
    cmds.push(`${fmt(x1)} ${fmt(y1)} m ${fmt(x2)} ${fmt(y2)} l S`);
  };

  const drawText = (text, x, baselineY, fontSize, bold, colorRgb) => {
    cmds.push("BT");
    cmds.push(`${bold ? "/F2" : "/F1"} ${fmt(fontSize)} Tf`);
    cmds.push(rgbFill(colorRgb || C_TEXT));
    cmds.push(`1 0 0 1 ${fmt(x)} ${fmt(baselineY)} Tm`);
    cmds.push(`(${escPdf(text)}) Tj`);
    cmds.push("ET");
  };

  const startNewPage = (isFirstPage) => {
    if (cmds.length > 0) pageStreams.push(cmds);
    cmds = [];
    cursorY = TOP_Y;

    if (isFirstPage) {
      // Top Logo & LGU Tag
      const logoH = 30;
      const logoW = hasLogoImage ? logoH * ((meta.logo.width || 540) / (meta.logo.height || 143)) : 120;
      if (hasLogoImage) {
        cmds.push("q");
        cmds.push(`${fmt(logoW)} 0 0 ${fmt(logoH)} ${fmt(MARGIN_X)} ${fmt(cursorY - logoH + 2)} cm`);
        cmds.push("/Im1 Do");
        cmds.push("Q");
      } else {
        drawText("Lumina", MARGIN_X, cursorY - 20, 17, true, C_GOLD);
        drawText("Grid", MARGIN_X + measurePdfText("Lumina", 17, true) + 1, cursorY - 20, 17, true, C_NAVY);
      }

      // Right-aligned LGU badge
      const orgText = normalizePdfText(meta.organization);
      const orgW = Math.min(260, Math.max(120, measurePdfText(orgText, 9.5, true) + 20));
      const orgX = PAGE_W - MARGIN_X - orgW;
      drawRect(orgX, cursorY - 2, orgW, 22, C_HDR_BG, C_HDR_BDR, 0.7);
      const clippedOrg = wrapPdfTextToWidth(orgText, orgW - 14, 9.5, true)[0];
      const clippedOrgW = measurePdfText(clippedOrg, 9.5, true);
      drawText(clippedOrg, orgX + (orgW - clippedOrgW) / 2, cursorY - 16, 9.5, true, C_NAVY);

      cursorY -= 38;
      drawText(meta.title, MARGIN_X, cursorY - 16, 18.5, true, C_NAVY);
      cursorY -= 22;
      drawText(meta.subtitle, MARGIN_X, cursorY - 10, 10, false, C_MUTED);
      cursorY -= 18;

      // Navy & Gold Divider
      drawLine(MARGIN_X, cursorY, PAGE_W - MARGIN_X, cursorY, C_NAVY, 1.4);
      drawLine(MARGIN_X, cursorY, MARGIN_X + 110, cursorY, C_GOLD, 2.8);
      cursorY -= 12;

      // Metadata Summary Box (2 rows x 3 columns)
      const metaEntries = [
        [
          { label: "BARANGAY / LGU", value: meta.organization },
          { label: "DATA CATEGORY", value: meta.categoryLabel },
          { label: "REPORTING PERIOD", value: meta.timeframeLabel }
        ],
        [
          { label: "DATE RANGE COVERED", value: meta.dateRange },
          { label: "GENERATED ON", value: meta.generatedAt },
          { label: "TOTAL EXPORTED RECORDS", value: `${meta.recordCount} ${meta.recordCount === 1 ? "record" : "records"}` }
        ]
      ];
      const boxH = 62;
      drawRect(MARGIN_X, cursorY, CONTENT_W, boxH, C_META_BG, C_BORDER, 0.7);
      const colW = CONTENT_W / 3;
      drawLine(MARGIN_X + colW, cursorY, MARGIN_X + colW, cursorY - boxH, C_BORDER, 0.5);
      drawLine(MARGIN_X + colW * 2, cursorY, MARGIN_X + colW * 2, cursorY - boxH, C_BORDER, 0.5);
      drawLine(MARGIN_X, cursorY - boxH / 2, PAGE_W - MARGIN_X, cursorY - boxH / 2, C_BORDER, 0.5);

      metaEntries.forEach((rowItems, rIdx) => {
        const rowTop = cursorY - rIdx * (boxH / 2);
        rowItems.forEach((item, cIdx) => {
          const x = MARGIN_X + cIdx * colW + 10;
          drawText(item.label, x, rowTop - 10.5, 7.2, true, C_MUTED);
          const valLine = wrapPdfTextToWidth(item.value, colW - 20, 9.2, true)[0];
          drawText(valLine, x, rowTop - 23.5, 9.2, true, C_NAVY);
        });
      });

      cursorY -= (boxH + 14);
    } else {
      // Compact continuation header on pages 2+
      drawText(meta.title, MARGIN_X, cursorY - 10, 10.5, true, C_NAVY);
      const rightSummary = `${meta.categoryLabel}  |  ${meta.timeframeLabel}  |  ${meta.organization}`;
      const rW = measurePdfText(rightSummary, 8.5, false);
      drawText(rightSummary, Math.max(MARGIN_X + 260, PAGE_W - MARGIN_X - rW), cursorY - 10, 8.5, false, C_MUTED);
      cursorY -= 16;
      drawLine(MARGIN_X, cursorY, PAGE_W - MARGIN_X, cursorY, C_BORDER, 0.7);
      cursorY -= 10;
    }
  };

  const drawTableHeader = () => {
    const headerH = 24;
    drawRect(MARGIN_X, cursorY, CONTENT_W, headerH, C_HDR_BG, C_BORDER, 0.6);
    drawLine(MARGIN_X, cursorY - headerH, PAGE_W - MARGIN_X, cursorY - headerH, C_HDR_BDR, 1.1);
    let colX = MARGIN_X;
    COLUMNS.forEach((col, idx) => {
      if (idx > 0) drawLine(colX, cursorY, colX, cursorY - headerH, C_BORDER, 0.5);
      const textW = measurePdfText(col.label, 9.2, true);
      const textX = col.align === "center"
        ? colX + (col.width - textW) / 2
        : colX + 7;
      drawText(col.label, textX, cursorY - 15.2, 9.2, true, C_NAVY);
      colX += col.width;
    });
    cursorY -= headerH;
  };

  const drawSectionBanner = (sectionTitle, count) => {
    const bannerH = 22;
    if (cursorY - (bannerH + 46) < BOTTOM_LIMIT) {
      startNewPage(false);
    }
    const label = typeof count === "number"
      ? `${sectionTitle} (${count} ${count === 1 ? "record" : "records"})`
      : sectionTitle;
    drawText(label, MARGIN_X, cursorY - 14, 11, true, C_NAVY);
    drawLine(MARGIN_X, cursorY - 18, MARGIN_X + 180, cursorY - 18, C_GOLD, 1.5);
    cursorY -= (bannerH + 2);
  };

  startNewPage(true);

  if (list.length === 0) {
    drawTableHeader();
    const emptyH = 38;
    drawRect(MARGIN_X, cursorY, CONTENT_W, emptyH, C_WHITE, C_BORDER, 0.6);
    const msg = "No report records match the selected category and reporting period.";
    const msgW = measurePdfText(msg, 9.5, false);
    drawText(msg, MARGIN_X + (CONTENT_W - msgW) / 2, cursorY - 22, 9.5, false, C_MUTED);
  } else {
    const grouped = groupRowsByCategory(list);
    const useSections = grouped.length > 1;

    grouped.forEach((section, sIdx) => {
      if (useSections) {
        if (sIdx > 0) cursorY -= 12;
        drawSectionBanner(section.title, section.rows.length);
      }
      drawTableHeader();

      section.rows.forEach((row, rIdx) => {
        const fontSize = 8.7;
        const lineHeight = 11.4;
        const padX = 7;
        const padY = 5.5;

        const isAgg = isAggregateEnergyRow(row);
        const catSem = getCategorySemantic(row);
        const statSem = getStatusSemantic(row);
        const isEnergy = getRowCategoryKey(row) === "energy";

        const detailsText = isAgg && !/aggregate/i.test(String(row.details || ""))
          ? `${row.details || ""} (${row.recordScope || "Aggregate"})`
          : (row.details || "-");

        const cellLines = [
          wrapPdfTextToWidth(row.dateLabel || "-", COLUMNS[0].width - padX * 2, fontSize, isAgg),
          wrapPdfTextToWidth(catSem.label, COLUMNS[1].width - 14, 8.2, true),
          wrapPdfTextToWidth(row.ref || "-", COLUMNS[2].width - padX * 2, fontSize, true),
          wrapPdfTextToWidth(detailsText, COLUMNS[3].width - padX * 2, fontSize, isAgg),
          wrapPdfTextToWidth(row.metric || "-", COLUMNS[4].width - padX * 2, fontSize, isAgg || Boolean(statSem))
        ];

        const maxLines = Math.max(...cellLines.map((arr) => arr.length), 1);
        const rowH = Math.max(22, maxLines * lineHeight + padY * 2);

        if (cursorY - rowH < BOTTOM_LIMIT) {
          startNewPage(false);
          if (useSections) {
            drawSectionBanner(`${section.title} (continued)`);
          }
          drawTableHeader();
        }

        const rowBg = isAgg ? C_AGG_BG : (rIdx % 2 === 1 ? C_STRIPE : C_WHITE);
        drawRect(MARGIN_X, cursorY, CONTENT_W, rowH, rowBg, C_BORDER, 0.5);

        let colX = MARGIN_X;
        COLUMNS.forEach((col, cIdx) => {
          if (cIdx > 0) drawLine(colX, cursorY, colX, cursorY - rowH, C_BORDER, 0.45);
          const lines = cellLines[cIdx];

          if (cIdx === 1) {
            // Semantic Category Pill
            const pillText = lines[0];
            const pillW = Math.min(col.width - 10, Math.max(46, measurePdfText(pillText, 8.0, true) + 12));
            const pillH = 14.5;
            const pillX = colX + (col.width - pillW) / 2;
            const pillTop = cursorY - (rowH - pillH) / 2;
            drawRect(pillX, pillTop, pillW, pillH, catSem.fillRgb, catSem.borderRgb, 0.5);
            const tW = measurePdfText(pillText, 8.0, true);
            drawText(pillText, pillX + (pillW - tW) / 2, pillTop - 10.2, 8.0, true, catSem.textRgb);
          } else if (cIdx === 4 && statSem && lines.length === 1 && !/\d/.test(lines[0]) && measurePdfText(lines[0], 8.2, true) <= col.width - 20) {
            // Semantic Status Pill (pure status labels like Resolved, Pending, Offline, Working)
            const pillText = lines[0];
            const pillW = Math.min(col.width - 12, Math.max(52, measurePdfText(pillText, 8.2, true) + 14));
            const pillH = 14.5;
            const pillX = colX + padX;
            const pillTop = cursorY - (rowH - pillH) / 2;
            drawRect(pillX, pillTop, pillW, pillH, statSem.fillRgb, statSem.borderRgb, 0.5);
            const tW = measurePdfText(pillText, 8.2, true);
            drawText(pillText, pillX + (pillW - tW) / 2, pillTop - 10.2, 8.2, true, statSem.textRgb);
          } else {
            const boldCell = cIdx === 2 || isAgg || (cIdx === 4 && Boolean(statSem));
            const textColor = cIdx === 4 && statSem ? statSem.textRgb : (isAgg ? C_NAVY : C_TEXT);
            const rightAlign = cIdx === 4 && isEnergy;
            lines.forEach((line, lIdx) => {
              const baselineY = cursorY - padY - fontSize * 0.85 - lIdx * lineHeight;
              const textX = rightAlign
                ? Math.max(colX + padX, colX + col.width - padX - measurePdfText(line, fontSize, boldCell))
                : colX + padX;
              drawText(line, textX, baselineY, fontSize, boldCell, textColor);
            });
          }

          colX += col.width;
        });

        cursorY -= rowH;
      });
    });
  }

  if (cmds.length > 0) pageStreams.push(cmds);
  const totalPages = pageStreams.length;

  // Append formal footer with exact Page X of Y to every page
  pageStreams.forEach((streamCmds, idx) => {
    const footerY = 36;
    streamCmds.push("0.60 w");
    streamCmds.push(rgbStroke(C_BORDER));
    streamCmds.push(`${fmt(MARGIN_X)} ${fmt(footerY)} m ${fmt(PAGE_W - MARGIN_X)} ${fmt(footerY)} l S`);

    const addFooterText = (txt, x, bold) => {
      streamCmds.push("BT");
      streamCmds.push(`${bold ? "/F2" : "/F1"} 8.20 Tf`);
      streamCmds.push(rgbFill(C_MUTED));
      streamCmds.push(`1 0 0 1 ${fmt(x)} 23.00 Tm`);
      streamCmds.push(`(${escPdf(txt)}) Tj`);
      streamCmds.push("ET");
    };

    const leftTxt = "Generated by LuminaGrid";
    const centerTxt = `Generated: ${meta.generatedAt}`;
    const rightTxt = `Page ${idx + 1} of ${totalPages}`;

    addFooterText(leftTxt, MARGIN_X, true);
    const centerW = measurePdfText(centerTxt, 8.2, false);
    addFooterText(centerTxt, (PAGE_W - centerW) / 2, false);
    const rightW = measurePdfText(rightTxt, 8.2, true);
    addFooterText(rightTxt, PAGE_W - MARGIN_X - rightW, true);
  });

  // Assemble PDF binary with exact byte offsets
  const enc = new TextEncoder();
  const objects = [];
  const addObj = (parts) => { objects.push(parts); return objects.length; };
  const textParts = (str) => [enc.encode(str)];

  const catalogId = addObj([]);
  const pagesId = addObj([]);
  const fontRegularId = addObj(textParts("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"));
  const fontBoldId = addObj(textParts("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"));

  let logoObjId = null;
  if (hasLogoImage) {
    const imgBytes = meta.logo.jpegBytes;
    logoObjId = addObj([
      enc.encode(`<< /Type /XObject /Subtype /Image /Width ${meta.logo.width} /Height ${meta.logo.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${imgBytes.length} >>\nstream\n`),
      imgBytes,
      enc.encode("\nendstream")
    ]);
  }

  const xObjDict = logoObjId ? ` /XObject << /Im1 ${logoObjId} 0 R >>` : "";
  const pageIds = pageStreams.map((streamCmds) => {
    const streamStr = streamCmds.join("\n");
    const streamBytes = enc.encode(streamStr);
    const contentId = addObj([
      enc.encode(`<< /Length ${streamBytes.length} >>\nstream\n`),
      streamBytes,
      enc.encode("\nendstream")
    ]);
    return addObj(textParts(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${fmt(PAGE_W)} ${fmt(PAGE_H)}] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >>${xObjDict} >> /Contents ${contentId} 0 R >>`
    ));
  });

  objects[catalogId - 1] = textParts(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  objects[pagesId - 1] = textParts(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`);

  const chunks = [];
  let byteOffset = 0;
  const pushBytes = (bytes) => { chunks.push(bytes); byteOffset += bytes.length; };
  const pushStr = (s) => pushBytes(enc.encode(s));

  pushStr("%PDF-1.4\n");
  const offsets = [0];
  objects.forEach((parts, idx) => {
    offsets.push(byteOffset);
    pushStr(`${idx + 1} 0 obj\n`);
    parts.forEach(pushBytes);
    pushStr("\nendobj\n");
  });

  const xrefOffset = byteOffset;
  pushStr(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) {
    pushStr(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`);

  return new Blob(chunks, { type: "application/pdf" });
}

// ---------- 2. Formal Editable Word Document Builder (.DOCX) ----------

function buildValidDocxBlob(title, subtitle, rows, metaInput) {
  const list = Array.isArray(rows) ? rows : [];
  const meta = normalizeReportMeta(title, subtitle, list, metaInput);
  const hasLogoPng = Boolean(meta.logo && meta.logo.pngBytes && meta.logo.pngBytes.length > 0);

  // A4 Landscape: 16838 x 11906 twips; 720 twips (0.5 in) margins => 15398 twips usable width
  const TOTAL_W = 15398;
  const COL_WIDTHS = [2300, 1650, 2950, 4900, 3598]; // sum = 15398

  const makeRun = (text, opts) => {
    const o = opts || {};
    const sz = Math.round((o.sizePt || 9.5) * 2);
    const rPr = [
      `<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>`,
      o.bold ? "<w:b/>" : "",
      o.italic ? "<w:i/>" : "",
      o.color ? `<w:color w:val="${o.color}"/>` : `<w:color w:val="1E293B"/>`,
      `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`
    ].join("");
    return `<w:r><w:rPr>${rPr}</w:rPr><w:t xml:space="preserve">${escXml(text)}</w:t></w:r>`;
  };

  const makeCell = (text, widthTwips, opts) => {
    const o = opts || {};
    const shd = o.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${o.fill}"/>` : "";
    const align = o.align ? `<w:jc w:val="${o.align}"/>` : "";
    const borders = o.bottomBorder
      ? `<w:tcBorders><w:bottom w:val="single" w:sz="12" w:space="0" w:color="${o.bottomBorder}"/></w:tcBorders>`
      : "";
    return `<w:tc><w:tcPr><w:tcW w:w="${widthTwips}" w:type="dxa"/>${shd}${borders}<w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:before="20" w:after="20" w:line="240" w:lineRule="auto"/>${align}</w:pPr>${makeRun(text, o)}</w:p></w:tc>`;
  };

  const logoDrawingXml = hasLogoPng
    ? `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="1480000" cy="391900"/><wp:docPr id="1" name="LuminaGrid Logo"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="0" name="logo.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdLogo" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1480000" cy="391900"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
    : `${makeRun("Lumina", { sizePt: 18, bold: true, color: "D99B00" })}${makeRun("Grid", { sizePt: 18, bold: true, color: "1B2A4A" })}`;

  // Letterhead bar (borderless 2-col table: logo left, LGU right)
  const letterheadXml = `
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="${TOTAL_W}" w:type="dxa"/>
        <w:tblLayout w:type="fixed"/>
        <w:tblBorders>
          <w:top w:val="none"/><w:left w:val="none"/><w:bottom w:val="none"/>
          <w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid><w:gridCol w:w="9600"/><w:gridCol w:w="5798"/></w:tblGrid>
      <w:tr>
        <w:tc>
          <w:tcPr><w:tcW w:w="9600" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
          <w:p><w:pPr><w:spacing w:before="0" w:after="40"/></w:pPr>${logoDrawingXml}</w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="5798" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
          <w:p><w:pPr><w:jc w:val="right"/><w:spacing w:before="0" w:after="20"/></w:pPr>${makeRun("OFFICIAL OPERATIONAL DOCUMENT", { sizePt: 8, bold: true, color: "64748B" })}</w:p>
          <w:p><w:pPr><w:jc w:val="right"/><w:spacing w:before="0" w:after="0"/></w:pPr>${makeRun(meta.organization, { sizePt: 10.5, bold: true, color: "1B2A4A" })}</w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:pPr><w:spacing w:before="80" w:after="30"/></w:pPr>${makeRun(meta.title, { sizePt: 19, bold: true, color: "1B2A4A" })}</w:p>
    <w:p><w:pPr><w:spacing w:before="0" w:after="120"/><w:pBdr><w:bottom w:val="single" w:sz="12" w:space="6" w:color="D99B00"/></w:pBdr></w:pPr>${makeRun(meta.subtitle, { sizePt: 10, color: "475569" })}</w:p>`;

  // Metadata Summary Table (3 rows x 4 cells = full width)
  const metaRows = [
    ["Barangay / LGU", meta.organization, "Data Category", meta.categoryLabel],
    ["Reporting Period", meta.timeframeLabel, "Date Range Covered", meta.dateRange],
    ["Generated On", meta.generatedAt, "Total Exported Records", `${meta.recordCount} ${meta.recordCount === 1 ? "record" : "records"}`]
  ];
  const metaTableXml = `
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="${TOTAL_W}" w:type="dxa"/>
        <w:tblLayout w:type="fixed"/>
        <w:tblCellMar><w:top w:w="70" w:type="dxa"/><w:left w:w="110" w:type="dxa"/><w:bottom w:w="70" w:type="dxa"/><w:right w:w="110" w:type="dxa"/></w:tblCellMar>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid><w:gridCol w:w="2300"/><w:gridCol w:w="5399"/><w:gridCol w:w="2400"/><w:gridCol w:w="5299"/></w:tblGrid>
      ${metaRows.map(([l1, v1, l2, v2]) => `
        <w:tr><w:trPr><w:cantSplit/></w:trPr>
          ${makeCell(l1, 2300, { bold: true, sizePt: 8.5, color: "1B2A4A", fill: "F1F5F9" })}
          ${makeCell(v1, 5399, { bold: false, sizePt: 9.2, color: "1E293B", fill: "FFFFFF" })}
          ${makeCell(l2, 2400, { bold: true, sizePt: 8.5, color: "1B2A4A", fill: "F1F5F9" })}
          ${makeCell(v2, 5299, { bold: true, sizePt: 9.2, color: "1B2A4A", fill: "FFFFFF" })}
        </w:tr>`).join("")}
    </w:tbl>
    <w:p><w:pPr><w:spacing w:before="60" w:after="60"/></w:pPr></w:p>`;

  const buildDataTableXml = (sectionRows) => {
    const headers = ["Date / Period", "Category", "Node / Reference", "Details", "Metric / Status"];
    const headerRowXml = `<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${headers.map((h, i) =>
      makeCell(h, COL_WIDTHS[i], {
        bold: true,
        sizePt: 9.8,
        color: "1B2A4A",
        fill: "FFF3D6",
        align: i === 1 ? "center" : "left",
        bottomBorder: "D4B975"
      })
    ).join("")}</w:tr>`;

    const bodyRowsXml = sectionRows.length === 0
      ? `<w:tr><w:trPr><w:cantSplit/></w:trPr><w:tc><w:tcPr><w:gridSpan w:val="5"/><w:tcW w:w="${TOTAL_W}" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="120" w:after="120"/></w:pPr>${makeRun("No report records match the selected category and reporting period.", { sizePt: 9.5, italic: true, color: "64748B" })}</w:p></w:tc></w:tr>`
      : sectionRows.map((row, idx) => {
          const isAgg = isAggregateEnergyRow(row);
          const isEnergy = getRowCategoryKey(row) === "energy";
          const catSem = getCategorySemantic(row);
          const statSem = getStatusSemantic(row);
          const baseFill = isAgg ? "FFFDF1" : (idx % 2 === 1 ? "F8FAFC" : "FFFFFF");
          const detailsText = isAgg && !/aggregate/i.test(String(row.details || ""))
            ? `${row.details || ""} (${row.recordScope || "Aggregate"})`
            : (row.details || "—");

          const isPureStatus = Boolean(statSem) && !/\d/.test(String(row.metric || ""));
          return `<w:tr><w:trPr><w:cantSplit/></w:trPr>
            ${makeCell(row.dateLabel || "—", COL_WIDTHS[0], { sizePt: 9.2, bold: isAgg, color: isAgg ? "1B2A4A" : "1E293B", fill: baseFill })}
            ${makeCell(catSem.label, COL_WIDTHS[1], { sizePt: 8.8, bold: true, color: catSem.textHex, fill: catSem.fillHex, align: "center" })}
            ${makeCell(row.ref || "—", COL_WIDTHS[2], { sizePt: 9.2, bold: true, color: "1B2A4A", fill: baseFill })}
            ${makeCell(detailsText, COL_WIDTHS[3], { sizePt: 9.2, bold: isAgg, color: isAgg ? "1B2A4A" : "1E293B", fill: baseFill })}
            ${makeCell(row.metric || "—", COL_WIDTHS[4], {
              sizePt: 9.2,
              bold: isAgg || isPureStatus,
              color: isPureStatus ? statSem.textHex : (isAgg ? "1B2A4A" : "1E293B"),
              fill: isPureStatus ? statSem.fillHex : baseFill,
              align: isEnergy ? "right" : "left"
            })}
          </w:tr>`;
        }).join("");

    return `<w:tbl>
      <w:tblPr>
        <w:tblW w:w="${TOTAL_W}" w:type="dxa"/>
        <w:tblLayout w:type="fixed"/>
        <w:tblCellMar><w:top w:w="85" w:type="dxa"/><w:left w:w="115" w:type="dxa"/><w:bottom w:w="85" w:type="dxa"/><w:right w:w="115" w:type="dxa"/></w:tblCellMar>
        <w:tblBorders>
          <w:top w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:bottom w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid>${COL_WIDTHS.map((w) => `<w:gridCol w:w="${w}"/>`).join("")}</w:tblGrid>
      ${headerRowXml}
      ${bodyRowsXml}
    </w:tbl>`;
  };

  let tablesBodyXml = "";
  if (list.length === 0) {
    tablesBodyXml = buildDataTableXml([]);
  } else {
    const grouped = groupRowsByCategory(list);
    const useSections = grouped.length > 1;
    tablesBodyXml = grouped.map((section, idx) => {
      const heading = useSections
        ? `<w:p><w:pPr><w:keepNext/><w:spacing w:before="${idx === 0 ? 80 : 200}" w:after="80"/><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="D99B00"/></w:pBdr></w:pPr>${makeRun(`${section.title} (${section.rows.length} ${section.rows.length === 1 ? "record" : "records"})`, { sizePt: 11.5, bold: true, color: "1B2A4A" })}</w:p>`
        : "";
      return heading + buildDataTableXml(section.rows);
    }).join("");
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${letterheadXml}
    ${metaTableXml}
    ${tablesBodyXml}
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rIdHeader"/>
      <w:footerReference w:type="default" r:id="rIdFooter"/>
      <w:footerReference w:type="first" r:id="rIdFooter"/>
      <w:titlePg/>
      <w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>
      <w:pgMar w:top="720" w:right="720" w:bottom="840" w:left="720" w:header="400" w:footer="400" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:color w:val="1E293B"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:rPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
</w:styles>`;

  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="CBD5E1"/></w:pBdr><w:spacing w:after="60"/></w:pPr>
    ${makeRun(`${meta.title}  —  ${meta.categoryLabel} (${meta.timeframeLabel})  |  ${meta.organization}`, { sizePt: 8.5, color: "64748B" })}
  </w:p>
</w:hdr>`;

  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:tbl>
    <w:tblPr>
      <w:tblW w:w="${TOTAL_W}" w:type="dxa"/>
      <w:tblLayout w:type="fixed"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        <w:left w:val="none"/><w:bottom w:val="none"/><w:right w:val="none"/>
        <w:insideH w:val="none"/><w:insideV w:val="none"/>
      </w:tblBorders>
    </w:tblPr>
    <w:tblGrid><w:gridCol w:w="5132"/><w:gridCol w:w="5134"/><w:gridCol w:w="5132"/></w:tblGrid>
    <w:tr>
      <w:tc><w:tcPr><w:tcW w:w="5132" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:spacing w:before="60" w:after="0"/></w:pPr>${makeRun("Generated by LuminaGrid", { sizePt: 8.2, bold: true, color: "64748B" })}</w:p></w:tc>
      <w:tc><w:tcPr><w:tcW w:w="5134" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="60" w:after="0"/></w:pPr>${makeRun(`Generated: ${meta.generatedAt}`, { sizePt: 8.2, color: "64748B" })}</w:p></w:tc>
      <w:tc><w:tcPr><w:tcW w:w="5132" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:jc w:val="right"/><w:spacing w:before="60" w:after="0"/></w:pPr>${makeRun("Page ", { sizePt: 8.2, bold: true, color: "64748B" })}<w:fldSimple w:instr=" PAGE "><w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:b/><w:color w:val="64748B"/><w:sz w:val="16"/></w:rPr><w:t>1</w:t></w:r></w:fldSimple>${makeRun(" of ", { sizePt: 8.2, bold: true, color: "64748B" })}<w:fldSimple w:instr=" NUMPAGES "><w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:b/><w:color w:val="64748B"/><w:sz w:val="16"/></w:rPr><w:t>1</w:t></w:r></w:fldSimple></w:p></w:tc>
    </w:tr>
  </w:tbl>
</w:ftr>`;

  const docRels = [
    `<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
    `<Relationship Id="rIdHeader" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>`,
    `<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>`
  ];
  if (hasLogoPng) {
    docRels.push(`<Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>`);
  }

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${hasLogoPng ? '<Default Extension="png" ContentType="image/png"/>' : ""}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
</Types>`;

  const entries = [
    ["[Content_Types].xml", contentTypesXml],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ["word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${docRels.join("")}</Relationships>`],
    ["word/document.xml", documentXml],
    ["word/styles.xml", stylesXml],
    ["word/header1.xml", headerXml],
    ["word/footer1.xml", footerXml]
  ];
  if (hasLogoPng) {
    entries.push(["word/media/logo.png", meta.logo.pngBytes]);
  }

  return new Blob([buildZipUint8Array(entries)], {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  });
}

// ---------- 3. Genuine Formatted Excel Workbook Builder (.XLSX) ----------

function xlsxColLetter(indexZeroBased) {
  let n = indexZeroBased + 1;
  let col = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    col = String.fromCharCode(65 + rem) + col;
    n = Math.floor((n - 1) / 26);
  }
  return col;
}

function sanitizeSheetName(name) {
  return cleanUnicodeText(name).replace(/[:\\/?*\[\]]/g, " ").trim().slice(0, 31) || "Report";
}

function buildXlsxStylesXml() {
  // Style index map (cellXfs):
  // 0: Default
  // 1: Report Title (18pt Bold Navy)
  // 2: Report Subtitle (10pt Slate)
  // 3: Meta Label (9.5pt Bold Navy, #F1F5F9 fill, border)
  // 4: Meta Value (9.5pt Charcoal, #FFFFFF fill, border)
  // 5: Section Heading (11pt Bold Navy, gold bottom border)
  // 6: Table Header (10pt Bold Navy, #FFF3D6 fill, #D4B975 border, wrap)
  // 7: Data Text White (9.5pt Charcoal, wrap)
  // 8: Data Text Striped (9.5pt Charcoal, #F8FAFC fill, wrap)
  // 9: Data DateTime White (yyyy-mm-dd hh:mm)
  // 10: Data DateTime Striped
  // 11: Data DateOnly White (yyyy-mm-dd)
  // 12: Data DateOnly Striped
  // 13: Numeric kWh White (#,##0.000)
  // 14: Numeric kWh Striped
  // 15: Currency PHP White ("₱"#,##0.00)
  // 16: Currency PHP Striped
  // 17: Numeric Decimal2 White (#,##0.00)
  // 18: Numeric Decimal2 Striped
  // 19: Numeric Integer White (#,##0)
  // 20: Numeric Integer Striped
  // 21: Semantic Telemetry (#EFF6FF / #1D4ED8)
  // 22: Semantic Faults (#FEF2F2 / #B91C1C)
  // 23: Semantic Energy (#FEF9C3 / #92400E)
  // 24: Semantic Maintenance (#FFF7ED / #C2410C)
  // 25: Semantic Good (#ECFDF5 / #047857)
  // 26: Semantic Warn (#FEF3C7 / #92400E)
  // 27: Semantic Muted (#F1F5F9 / #475569)
  // 28: Aggregate Row Text Bold Navy (#FFFDF1)
  // 29: Aggregate Row kWh Bold Navy (#FFFDF1)
  // 30: Aggregate Row Currency Bold Navy (#FFFDF1)
  // 31: Footer / Note (8.5pt Italic Slate)
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="5">
    <numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/>
    <numFmt numFmtId="165" formatCode="yyyy-mm-dd"/>
    <numFmt numFmtId="166" formatCode="#,##0.000"/>
    <numFmt numFmtId="167" formatCode="&quot;₱&quot;#,##0.00"/>
    <numFmt numFmtId="168" formatCode="#,##0.00"/>
  </numFmts>
  <fonts count="13">
    <font><sz val="10"/><color rgb="FF1E293B"/><name val="Calibri"/></font>
    <font><b/><sz val="18"/><color rgb="FF1B2A4A"/><name val="Calibri"/></font>
    <font><sz val="10"/><color rgb="FF475569"/><name val="Calibri"/></font>
    <font><b/><sz val="9.5"/><color rgb="FF1B2A4A"/><name val="Calibri"/></font>
    <font><sz val="9.5"/><color rgb="FF1E293B"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FF1B2A4A"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF1B2A4A"/><name val="Calibri"/></font>
    <font><b/><sz val="9.5"/><color rgb="FF1D4ED8"/><name val="Calibri"/></font>
    <font><b/><sz val="9.5"/><color rgb="FFB91C1C"/><name val="Calibri"/></font>
    <font><b/><sz val="9.5"/><color rgb="FF92400E"/><name val="Calibri"/></font>
    <font><b/><sz val="9.5"/><color rgb="FFC2410C"/><name val="Calibri"/></font>
    <font><b/><sz val="9.5"/><color rgb="FF047857"/><name val="Calibri"/></font>
    <font><i/><sz val="8.5"/><color rgb="FF64748B"/><name val="Calibri"/></font>
  </fonts>
  <fills count="14">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFF3D6"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEFF6FF"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF2F2"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF9C3"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFF7ED"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFECFDF5"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFFDF1"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/></patternFill></fill>
  </fills>
  <borders count="5">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
    </border>
    <border>
      <left/><right/><top/>
      <bottom style="medium"><color rgb="FFD99B00"/></bottom>
    </border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="medium"><color rgb="FFD4B975"/></bottom>
    </border>
    <border>
      <left style="thin"><color rgb="FFE2E8F0"/></left>
      <right style="thin"><color rgb="FFE2E8F0"/></right>
      <top style="thin"><color rgb="FFE2E8F0"/></top>
      <bottom style="thin"><color rgb="FFE2E8F0"/></bottom>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="32">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="4" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="5" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>
    <xf numFmtId="0" fontId="6" fillId="4" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="4" fillId="3" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="4" fillId="5" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="164" fontId="4" fillId="3" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf>
    <xf numFmtId="164" fontId="4" fillId="5" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf>
    <xf numFmtId="165" fontId="4" fillId="3" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf>
    <xf numFmtId="165" fontId="4" fillId="5" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf>
    <xf numFmtId="166" fontId="4" fillId="3" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="166" fontId="4" fillId="5" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="167" fontId="4" fillId="3" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="167" fontId="4" fillId="5" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="168" fontId="4" fillId="3" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="168" fontId="4" fillId="5" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="3" fontId="4" fillId="3" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="3" fontId="4" fillId="5" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="0" fontId="7" fillId="6" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="8" fillId="7" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="9" fillId="8" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="10" fillId="9" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="11" fillId="10" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="9" fillId="11" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="2" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="12" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="166" fontId="3" fillId="12" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="167" fontId="3" fillId="12" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="0" fontId="12" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;
}

function xlsxCategoryStyleId(catKey) {
  if (catKey === "telemetry") return 21;
  if (catKey === "faults") return 22;
  if (catKey === "energy") return 23;
  if (catKey === "maintenance") return 24;
  return 27;
}

function xlsxStatusStyleId(row, defaultStyle) {
  const sem = getStatusSemantic(row);
  if (!sem) return defaultStyle;
  if (sem.tone === "good") return 25;
  if (sem.tone === "warn") return 26;
  return 27;
}

function buildXlsxWorksheetXml(spec) {
  // spec: { meta, sectionLabel, columns: [{ header, minW, maxW }], dataRows: [ [{ type:'str'|'num'|'date', value, style, displayLen }] ], freezeRow, enableAutoFilter, extraTopRows }
  const cols = spec.columns;
  const colCount = cols.length;
  const lastCol = xlsxColLetter(colCount - 1);
  const merges = [];
  const rowsXml = [];
  const colWidths = cols.map((c) => Math.max(c.minW || 12, String(c.header || "").length + 4));

  const trackWidth = (cIdx, textLen) => {
    const cap = cols[cIdx].maxW || 44;
    colWidths[cIdx] = Math.min(cap, Math.max(colWidths[cIdx], textLen + 3));
  };

  const strCell = (r, cIdx, val, style) => {
    const safe = sanitizeSpreadsheetText(val);
    return `<c r="${xlsxColLetter(cIdx)}${r}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escXml(safe)}</t></is></c>`;
  };
  const numCell = (r, cIdx, num, style) => {
    if (typeof num !== "number" || !Number.isFinite(num)) return strCell(r, cIdx, "—", style);
    return `<c r="${xlsxColLetter(cIdx)}${r}" s="${style}"><v>${num}</v></c>`;
  };

  // Row 1: Title
  rowsXml.push(`<row r="1" ht="28" customHeight="1">${strCell(1, 0, spec.meta.title, 1)}</row>`);
  if (colCount > 1) merges.push(`A1:${lastCol}1`);

  // Row 2: Subtitle
  const subText = spec.sectionLabel
    ? `${spec.meta.subtitle}  —  ${spec.sectionLabel}`
    : spec.meta.subtitle;
  rowsXml.push(`<row r="2" ht="19" customHeight="1">${strCell(2, 0, subText, 2)}</row>`);
  if (colCount > 1) merges.push(`A2:${lastCol}2`);

  // Row 3: Spacer
  rowsXml.push(`<row r="3" ht="8" customHeight="1"/>`);

  // Rows 4-6: Metadata Block
  const metaPairs = [
    ["Barangay / LGU", spec.meta.organization, "Data Category", spec.meta.categoryLabel],
    ["Reporting Period", spec.meta.timeframeLabel, "Date Range Covered", spec.meta.dateRange],
    ["Generated On", spec.meta.generatedAt, "Total Exported Records", spec.sheetRecordCount != null ? `${spec.sheetRecordCount} (${spec.meta.recordCount} total)` : `${spec.meta.recordCount}`]
  ];
  const rightLabelCol = Math.min(colCount - 2, Math.max(2, Math.floor(colCount / 2)));
  metaPairs.forEach(([l1, v1, l2, v2], i) => {
    const r = 4 + i;
    const cells = [];
    cells.push(strCell(r, 0, l1, 3));
    cells.push(strCell(r, 1, v1, 4));
    for (let c = 2; c < rightLabelCol; c++) cells.push(strCell(r, c, "", 4));
    if (rightLabelCol - 1 > 1) merges.push(`B${r}:${xlsxColLetter(rightLabelCol - 1)}${r}`);

    if (colCount >= 4) {
      cells.push(strCell(r, rightLabelCol, l2, 3));
      cells.push(strCell(r, rightLabelCol + 1, v2, 4));
      for (let c = rightLabelCol + 2; c < colCount; c++) cells.push(strCell(r, c, "", 4));
      if (colCount - 1 > rightLabelCol + 1) {
        merges.push(`${xlsxColLetter(rightLabelCol + 1)}${r}:${lastCol}${r}`);
      }
    }
    rowsXml.push(`<row r="${r}" ht="20" customHeight="1">${cells.join("")}</row>`);
  });

  // Row 7: Spacer
  rowsXml.push(`<row r="7" ht="10" customHeight="1"/>`);

  // Row 8: Table Header Row
  const headerRowIdx = 8;
  rowsXml.push(`<row r="${headerRowIdx}" ht="26" customHeight="1">${cols.map((c, idx) => strCell(headerRowIdx, idx, c.header, 6)).join("")}</row>`);

  // Data Rows (Row 9+)
  let rowIdx = headerRowIdx + 1;
  if (spec.dataRows.length === 0) {
    rowsXml.push(`<row r="${rowIdx}" ht="26" customHeight="1">${strCell(rowIdx, 0, "No report records match the selected filters.", 31)}</row>`);
    if (colCount > 1) merges.push(`A${rowIdx}:${lastCol}${rowIdx}`);
    rowIdx++;
  } else {
    spec.dataRows.forEach((cellsSpec) => {
      let maxWrappedLines = 1;
      const renderedCells = cellsSpec.map((cell, cIdx) => {
        if (cell.type === "num" || cell.type === "date") {
          const dispLen = cell.displayLen || (cell.type === "date" ? 17 : 13);
          trackWidth(cIdx, dispLen);
          return numCell(rowIdx, cIdx, cell.value, cell.style);
        }
        const text = sanitizeSpreadsheetText(cell.value);
        const capW = cols[cIdx].maxW || 44;
        trackWidth(cIdx, Math.min(capW, text.length));
        const effectiveW = Math.max(12, Math.min(capW, colWidths[cIdx]) - 2);
        const explicitLines = text.split(/\r?\n/);
        let lineCount = 0;
        explicitLines.forEach((seg) => {
          lineCount += Math.max(1, Math.ceil(seg.length / effectiveW));
        });
        if (lineCount > maxWrappedLines) maxWrappedLines = lineCount;
        return strCell(rowIdx, cIdx, text, cell.style);
      });
      const rowHeight = Math.min(140, Math.max(20, maxWrappedLines * 15 + 6));
      rowsXml.push(`<row r="${rowIdx}" ht="${rowHeight}" customHeight="1">${renderedCells.join("")}</row>`);
      rowIdx++;
    });
  }

  const lastDataRow = Math.max(headerRowIdx, rowIdx - 1);

  // Optional note & footer rows below table
  rowIdx++;
  if (spec.footerNote) {
    rowsXml.push(`<row r="${rowIdx}" ht="18" customHeight="1">${strCell(rowIdx, 0, spec.footerNote, 31)}</row>`);
    if (colCount > 1) merges.push(`A${rowIdx}:${lastCol}${rowIdx}`);
    rowIdx++;
  }
  rowsXml.push(`<row r="${rowIdx}" ht="18" customHeight="1">${strCell(rowIdx, 0, `Generated by LuminaGrid  |  ${spec.meta.generatedAt}`, 31)}</row>`);
  if (colCount > 1) merges.push(`A${rowIdx}:${lastCol}${rowIdx}`);

  const colsXml = `<cols>${colWidths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w.toFixed(1)}" customWidth="1"/>`).join("")}</cols>`;
  const mergeXml = merges.length ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>` : "";
  const autoFilterXml = spec.enableAutoFilter !== false && spec.dataRows.length > 0
    ? `<autoFilter ref="A${headerRowIdx}:${lastCol}${lastDataRow}"/>`
    : "";
  const freezeXml = spec.freezeRow !== false
    ? `<pane ySplit="${headerRowIdx}" topLeftCell="A${headerRowIdx + 1}" activePane="bottomLeft" state="frozen"/>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:${lastCol}${rowIdx}"/>
  <sheetViews><sheetView workbookViewId="0">${freezeXml}</sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="20"/>
  ${colsXml}
  <sheetData>${rowsXml.join("")}</sheetData>
  ${autoFilterXml}
  ${mergeXml}
  <pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.25" footer="0.25"/>
  <pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/>
</worksheet>`;
}

function buildEnergyXlsxRows(energyRows) {
  return energyRows.map((row, idx) => {
    const isAgg = isAggregateEnergyRow(row);
    const striped = idx % 2 === 1;
    const txtStyle = isAgg ? 28 : (striped ? 8 : 7);
    const kwhStyle = isAgg ? 29 : (striped ? 14 : 13);
    const phpStyle = isAgg ? 30 : (striped ? 16 : 15);
    const dateStyle = isAgg ? 28 : (striped ? 12 : 11);

    const isDaily = row.granularity === "daily" && row.periodKey;
    const dateSerial = isDaily ? toExcelSerialDate(row.periodKey, true) : null;
    const scopeLabel = row.recordScope || (isAgg ? "Aggregate Summary" : "Node Energy");

    const hasKwh = typeof row.kwhValue === "number" && Number.isFinite(row.kwhValue);
    const hasCost = typeof row.costValue === "number" && Number.isFinite(row.costValue);

    return [
      dateSerial != null
        ? { type: "date", value: dateSerial, style: dateStyle, displayLen: 13 }
        : { type: "str", value: row.dateLabel || "—", style: txtStyle },
      { type: "str", value: scopeLabel, style: isAgg ? 23 : txtStyle },
      { type: "str", value: row.ref || "—", style: txtStyle },
      { type: "str", value: row.details || "—", style: txtStyle },
      hasKwh
        ? { type: "num", value: Number(row.kwhValue.toFixed(3)), style: kwhStyle, displayLen: 14 }
        : { type: "str", value: "—", style: txtStyle },
      hasCost
        ? { type: "num", value: Number(row.costValue.toFixed(2)), style: phpStyle, displayLen: 16 }
        : { type: "str", value: "—", style: txtStyle },
      { type: "str", value: row.metric || "—", style: txtStyle }
    ];
  });
}

function buildFaultXlsxRows(faultRows) {
  return faultRows.map((row, idx) => {
    const striped = idx % 2 === 1;
    const txtStyle = striped ? 8 : 7;
    const dtStyle = striped ? 10 : 9;
    const serial = row.timestamp ? toExcelSerialDate(row.timestamp, false) : null;

    const faultId = row.faultId || (String(row.ref || "").includes("·") ? String(row.ref).split("·")[0].trim() : "—");
    const nodeRef = row.nodeLabel || (String(row.ref || "").includes("·") ? String(row.ref).split("·").slice(1).join("·").trim() : (row.ref || "—"));
    const faultType = row.faultType || row.details || "—";
    const severity = row.severity || "—";
    const status = row.statusValue || row.metric || "—";

    return [
      serial != null
        ? { type: "date", value: serial, style: dtStyle, displayLen: 18 }
        : { type: "str", value: row.dateLabel || "—", style: txtStyle },
      { type: "str", value: faultId, style: txtStyle },
      { type: "str", value: nodeRef, style: txtStyle },
      { type: "str", value: faultType, style: txtStyle },
      { type: "str", value: severity, style: txtStyle },
      { type: "str", value: status, style: xlsxStatusStyleId(row, txtStyle) }
    ];
  });
}

function buildTelemetryXlsxRows(telRows) {
  return telRows.map((row, idx) => {
    const striped = idx % 2 === 1;
    const txtStyle = striped ? 8 : 7;
    const dtStyle = striped ? 10 : 9;
    const decStyle = striped ? 18 : 17;
    const serial = row.timestamp ? toExcelSerialDate(row.timestamp, false) : null;

    const hasV = typeof row.voltageValue === "number" && Number.isFinite(row.voltageValue);
    const hasA = typeof row.currentValue === "number" && Number.isFinite(row.currentValue);
    const status = row.statusValue || row.metric || "—";

    return [
      serial != null
        ? { type: "date", value: serial, style: dtStyle, displayLen: 18 }
        : { type: "str", value: row.dateLabel || "—", style: txtStyle },
      { type: "str", value: row.ref || "—", style: txtStyle },
      { type: "str", value: row.details || "—", style: txtStyle },
      hasV
        ? { type: "num", value: Number(row.voltageValue.toFixed(1)), style: decStyle, displayLen: 12 }
        : { type: "str", value: "—", style: txtStyle },
      hasA
        ? { type: "num", value: Number(row.currentValue.toFixed(2)), style: decStyle, displayLen: 12 }
        : { type: "str", value: "—", style: txtStyle },
      { type: "str", value: status, style: xlsxStatusStyleId(row, txtStyle) }
    ];
  });
}

function buildGenericXlsxRows(genericRows) {
  return genericRows.map((row, idx) => {
    const striped = idx % 2 === 1;
    const txtStyle = striped ? 8 : 7;
    const dtStyle = striped ? 10 : 9;
    const serial = row.timestamp && getRowCategoryKey(row) !== "energy" ? toExcelSerialDate(row.timestamp, false) : null;
    return [
      serial != null
        ? { type: "date", value: serial, style: dtStyle, displayLen: 18 }
        : { type: "str", value: row.dateLabel || "—", style: txtStyle },
      { type: "str", value: getCategorySemantic(row).label, style: xlsxCategoryStyleId(getRowCategoryKey(row)) },
      { type: "str", value: row.ref || "—", style: txtStyle },
      { type: "str", value: row.details || "—", style: txtStyle },
      { type: "str", value: row.metric || "—", style: xlsxStatusStyleId(row, txtStyle) }
    ];
  });
}

function buildValidXlsxBlob(title, subtitle, rows, metaInput) {
  const list = Array.isArray(rows) ? rows : [];
  const meta = normalizeReportMeta(title, subtitle, list, metaInput);
  const grouped = groupRowsByCategory(list);
  const sheets = [];

  const makeCategorySheet = (catKey, catRows) => {
    if (catKey === "energy") {
      return {
        name: "Energy Consumption",
        xml: buildXlsxWorksheetXml({
          meta,
          sectionLabel: "Energy Consumption",
          sheetRecordCount: catRows.length,
          columns: [
            { header: "Date / Period", minW: 15, maxW: 20 },
            { header: "Record Type", minW: 18, maxW: 22 },
            { header: "Node / Reference", minW: 22, maxW: 32 },
            { header: "Details / Location", minW: 26, maxW: 44 },
            { header: "Consumption (kWh)", minW: 18, maxW: 22 },
            { header: "Estimated Cost (PHP)", minW: 20, maxW: 24 },
            { header: "Metric Summary", minW: 24, maxW: 34 }
          ],
          dataRows: buildEnergyXlsxRows(catRows),
          footerNote: "Note: Aggregate summary rows are highlighted and labeled separately from per-node records to prevent double-counting."
        })
      };
    }
    if (catKey === "faults") {
      return {
        name: "Fault Records",
        xml: buildXlsxWorksheetXml({
          meta,
          sectionLabel: "Fault Records",
          sheetRecordCount: catRows.length,
          columns: [
            { header: "Detected At", minW: 19, maxW: 22 },
            { header: "Fault ID", minW: 14, maxW: 22 },
            { header: "Node / Reference", minW: 22, maxW: 32 },
            { header: "Fault Type", minW: 24, maxW: 42 },
            { header: "Severity", minW: 14, maxW: 18 },
            { header: "Status", minW: 15, maxW: 20 }
          ],
          dataRows: buildFaultXlsxRows(catRows)
        })
      };
    }
    if (catKey === "telemetry") {
      return {
        name: "Telemetry Records",
        xml: buildXlsxWorksheetXml({
          meta,
          sectionLabel: "Telemetry Records",
          sheetRecordCount: catRows.length,
          columns: [
            { header: "Timestamp", minW: 19, maxW: 22 },
            { header: "Node / Reference", minW: 22, maxW: 32 },
            { header: "Location / Details", minW: 28, maxW: 46 },
            { header: "Voltage (V)", minW: 14, maxW: 18 },
            { header: "Current (A)", minW: 14, maxW: 18 },
            { header: "Light / Node Status", minW: 18, maxW: 24 }
          ],
          dataRows: buildTelemetryXlsxRows(catRows)
        })
      };
    }
    const label = REPORT_SECTION_TITLES[catKey] || `${cleanUnicodeText((catRows[0] && catRows[0].categoryLabel) || catKey)} Records`;
    return {
      name: sanitizeSheetName(label),
      xml: buildXlsxWorksheetXml({
        meta,
        sectionLabel: label,
        sheetRecordCount: catRows.length,
        columns: [
          { header: "Date / Period", minW: 19, maxW: 24 },
          { header: "Category", minW: 14, maxW: 18 },
          { header: "Node / Reference", minW: 22, maxW: 34 },
          { header: "Details", minW: 28, maxW: 46 },
          { header: "Metric / Status", minW: 22, maxW: 34 }
        ],
        dataRows: buildGenericXlsxRows(catRows)
      })
    };
  };

  if (meta.categoryKey === "all") {
    // Sheet 1: Report Summary with category counts & traceability notes (zero double-counting)
    const summaryRows = grouped.map((g, idx) => {
      const striped = idx % 2 === 1;
      const txtStyle = striped ? 8 : 7;
      const intStyle = striped ? 20 : 19;
      let note = "Individual operational records";
      if (g.key === "energy") {
        const aggCount = g.rows.filter(isAggregateEnergyRow).length;
        const nodeCount = g.rows.length - aggCount;
        note = `${aggCount} aggregate summary ${aggCount === 1 ? "row" : "rows"}, ${nodeCount} individual node ${nodeCount === 1 ? "row" : "rows"} (do not sum together)`;
      } else if (g.key === "faults") {
        const resolved = g.rows.filter((r) => /resolved/i.test(String(r.statusValue || r.metric || ""))).length;
        const pending = g.rows.filter((r) => /pending/i.test(String(r.statusValue || r.metric || ""))).length;
        note = `${resolved} resolved, ${pending} pending`;
      } else if (g.key === "telemetry") {
        note = "Latest node voltage, current, and operational status snapshots";
      }
      return [
        { type: "str", value: g.title, style: xlsxCategoryStyleId(g.key) },
        { type: "num", value: g.rows.length, style: intStyle, displayLen: 14 },
        { type: "str", value: sanitizeSheetName(g.title), style: txtStyle },
        { type: "str", value: note, style: txtStyle }
      ];
    });

    sheets.push({
      name: "Report Summary",
      xml: buildXlsxWorksheetXml({
        meta,
        sectionLabel: "Report Summary",
        columns: [
          { header: "Category", minW: 22, maxW: 26 },
          { header: "Exported Records", minW: 18, maxW: 20 },
          { header: "Worksheet Tab", minW: 22, maxW: 26 },
          { header: "Scope & Notes", minW: 40, maxW: 54 }
        ],
        dataRows: summaryRows,
        enableAutoFilter: false,
        footerNote: `Total Exported Records across all category worksheets: ${list.length}`
      })
    });

    // Only include category sheets that actually have records in the filtered dataset
    grouped.forEach((g) => {
      if (g.rows.length > 0) sheets.push(makeCategorySheet(g.key, g.rows));
    });
  } else {
    // Single-category export: include only the relevant worksheet
    sheets.push(makeCategorySheet(meta.categoryKey, list));
  }

  // Ensure unique sanitized Excel sheet names
  const usedNames = new Set();
  sheets.forEach((s) => {
    let base = sanitizeSheetName(s.name);
    let candidate = base;
    let n = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      candidate = `${base.slice(0, 28)} ${n++}`;
    }
    usedNames.add(candidate.toLowerCase());
    s.name = candidate;
  });

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheets.map((s, i) => `<sheet name="${escXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}
  </sheets>
</workbook>`;

  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}
</Types>`;

  const entries = [
    ["[Content_Types].xml", contentTypesXml],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", workbookXml],
    ["xl/_rels/workbook.xml.rels", wbRelsXml],
    ["xl/styles.xml", buildXlsxStylesXml()],
    ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, s.xml])
  ];

  return new Blob([buildZipUint8Array(entries)], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  });
}

// ---------- 4. Clean Raw-Data CSV Builder (.CSV) ----------

function buildValidCsvBlob(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const headerLine = ["Date / Period", "Category", "Node / Reference", "Details", "Metric / Status"]
    .map(csvCell)
    .join(",");
  const dataLines = list.map((r) => [
    formatCsvDateField(r),
    cleanUnicodeText(r.categoryLabel || getCategorySemantic(r).label),
    cleanUnicodeText(r.ref || ""),
    cleanUnicodeText(r.details || ""),
    cleanUnicodeText(r.metric || "")
  ].map(csvCell).join(","));

  const csvContent = "\uFEFF" + [headerLine, ...dataLines].join("\r\n") + "\r\n";
  return new Blob([csvContent], { type: "text/csv;charset=utf-8" });
}

document.getElementById("downloadReport").addEventListener("click", async () => {
  const category = (modalReportType && modalReportType.value) || "all";
  const rows = filterReportRows(category, selectedTimeframe, "", "");
  if (rows.length === 0) {
    alert("No report records match the selected category and timeframe.");
    return;
  }

  const categoryText = modalReportType?.selectedOptions?.[0]?.text || "All Metrics";
  const timeframeLabel = selectedTimeframe.charAt(0).toUpperCase() + selectedTimeframe.slice(1);
  const filePrefix = `${categoryText.replace(/\s+/g, "-").toLowerCase()}-${selectedTimeframe}`;
  const title = REPORT_BRAND_TITLE;
  const subtitle = `Category: ${categoryText} | Timeframe: ${timeframeLabel} | Records: ${rows.length}`;
  const format = selectedExportFormat === "spreadsheet" ? "xlsx" : selectedExportFormat;

  const logoAssets = (format === "pdf" || format === "docx") ? await loadReportLogoAssets() : null;
  const meta = buildReportMeta(category, categoryText, selectedTimeframe, rows, logoAssets);

  let blob;
  if (format === "xlsx") {
    blob = buildValidXlsxBlob(title, subtitle, rows, meta);
  } else if (format === "csv") {
    blob = buildValidCsvBlob(rows);
  } else if (format === "pdf") {
    blob = buildValidPdfBlob(title, subtitle, rows, meta);
  } else {
    blob = buildValidDocxBlob(title, subtitle, rows, meta);
  }

  const extensions = { xlsx: "xlsx", csv: "csv", pdf: "pdf", docx: "docx" };
  const ext = extensions[format] || "xlsx";
  const dateStamp = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${filePrefix}_${dateStamp}.${ext}`;
  a.click();
  URL.revokeObjectURL(url);
  closeExportModal();
});

const rowsPerPageEl = document.getElementById("rowsPerPage");
if (rowsPerPageEl) {
  rowsPerPageEl.addEventListener("change", () => {
    _reportPage = 1;
    renderReportTable();
  });
}

const reportCategoryFilterEl = document.getElementById("reportCategoryFilter");
if (reportCategoryFilterEl) {
  reportCategoryFilterEl.addEventListener("change", () => {
    _reportPage = 1;
    renderReportTable();
  });
}

if (typeof wireDateFilterControls === "function") {
  wireDateFilterControls(
    document.getElementById("reportDateFilter"),
    document.getElementById("reportSpecificDate"),
    () => {
      _reportPage = 1;
      renderReportTable();
    }
  );
}

initChart();
loadReportData();
