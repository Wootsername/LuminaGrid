// ============================================================
// LuminaGrid — Energy Analytics / Reports
// Authorized roles: Budget/Finance Officer & Super Admin.
// Never queries fault_report or raw sensor_reading telemetry.
// ============================================================

const currentRole = requireRole();
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

let energyChart;
let selectedExportFormat = "xlsx";
let selectedTimeframe = "monthly";
let selectedReportType = "energy_summary";
let selectedStartDate = "";
let selectedEndDate = "";
let currentPage = 1;
let rowsPerPage = 10;

let cachedMonthly = {};
let cachedStreetlights = [];
let cachedConfig = {};
let cachedRatePerKwh = 13.60;
let currentReport = null;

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
  const canvas = document.getElementById("energyChart");
  if (!canvas || typeof Chart === "undefined") return;
  const ctx = canvas.getContext("2d");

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

function renderSummaryTable() {
  const exporter = window.LuminaGridReportExporter;
  if (!exporter) return;

  try {
    currentReport = exporter.buildAuthorizedEnergyReport({
      role: currentRole,
      reportType: selectedReportType,
      timeframe: selectedTimeframe,
      startDate: selectedStartDate,
      endDate: selectedEndDate,
      monthly: cachedMonthly,
      streetlights: cachedStreetlights,
      config: cachedConfig,
      ratePerKwh: cachedRatePerKwh,
    });
  } catch (err) {
    console.warn("Unable to build report preview:", err.message);
    return;
  }

  const filterLabel = document.getElementById("reportActiveFilterLabel");
  if (filterLabel) {
    filterLabel.textContent = `${currentReport.reportTypeLabel} · ${currentReport.timeframeLabel} View · ${currentReport.dateRangeLabel}`;
  }

  const thead = document.getElementById("reportTableHead");
  const tbody = document.getElementById("reportTableBody");
  if (thead) {
    thead.innerHTML = `<tr>${currentReport.columns.map((c) => `<th>${escapeHtml(c.label)}</th>`).join("")}</tr>`;
  }

  const totalItems = currentReport.rows.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / rowsPerPage));
  if (currentPage > totalPages) currentPage = totalPages;
  const startIdx = (currentPage - 1) * rowsPerPage;
  const pageRows = currentReport.rows.slice(startIdx, startIdx + rowsPerPage);

  if (tbody) {
    if (pageRows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="${currentReport.columns.length}" class="empty-state">No energy records match the selected date range and timeframe.</td></tr>`;
    } else {
      tbody.innerHTML = pageRows.map((row) =>
        `<tr>${currentReport.columns.map((c) => `<td>${escapeHtml(row[c.key])}</td>`).join("")}</tr>`
      ).join("");
    }
  }

  const summaryEl = document.getElementById("reportsPaginationSummary");
  if (summaryEl) {
    summaryEl.textContent = totalItems === 0
      ? "0 items"
      : `${startIdx + 1} - ${Math.min(startIdx + pageRows.length, totalItems)} of ${totalItems} items`;
  }

  const pagesEl = document.getElementById("reportsPaginationPages");
  if (pagesEl) {
    const btns = [];
    for (let p = 1; p <= totalPages; p++) {
      btns.push(`<button type="button" class="${p === currentPage ? "active" : ""}" data-page="${p}">${p}</button>`);
    }
    pagesEl.innerHTML = btns.join("");
    pagesEl.querySelectorAll("button[data-page]").forEach((btn) => {
      btn.addEventListener("click", () => {
        currentPage = Number(btn.dataset.page) || 1;
        renderSummaryTable();
      });
    });
  }
}

async function loadReportData() {
  // Authorized data sources ONLY: energy_monthly, system_config, streetlight metadata.
  // Never fetches fault_report or raw sensor_reading telemetry.
  const [monthly, config, streetlights, todayKwh] = await Promise.all([
    DataService.getMonthlyEnergy(),
    DataService.getSystemConfig(),
    DataService.getStreetlights(),
    DataService.getTotalKwhToday(),
  ]);

  cachedMonthly = monthly || {};
  cachedStreetlights = Array.isArray(streetlights) ? streetlights : [];
  cachedConfig = config && typeof config === "object" ? config : {};
  cachedRatePerKwh =
    typeof config.energy_rate_per_kwh === "number"
      ? config.energy_rate_per_kwh
      : 13.60;

  const monthKey = DataService.getManilaMonthKey();
  updateChart(cachedMonthly);
  const latestMonth = cachedMonthly[monthKey] || { total_kwh: 0, cost: 0 };

  const totalKwh = latestMonth.total_kwh || 0;
  // Average over nodes that actually reported energy this month.
  const nodeMap = latestMonth.nodes || {};
  const reportingCount = Object.keys(nodeMap).length;
  const avgNode = reportingCount > 0 ? totalKwh / reportingCount : 0;

  const tariffEl = document.getElementById("sumTariffRate");
  if (tariffEl) tariffEl.textContent = cachedRatePerKwh.toFixed(2);
  const repNodesEl = document.getElementById("sumReportingNodes");
  if (repNodesEl) repNodesEl.textContent = `${reportingCount} / ${cachedStreetlights.length}`;
  const todayEl = document.getElementById("sumTodayKwh");
  if (todayEl) todayEl.textContent = Number(todayKwh || 0).toFixed(3);

  document.getElementById("statTotalKwh").textContent = totalKwh.toFixed(1);
  document.getElementById("statMonthlyCost").textContent = (totalKwh * cachedRatePerKwh).toLocaleString("en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  document.getElementById("statAvgNode").textContent = avgNode.toFixed(1);

  renderSummaryTable();
}

const exportModal = document.getElementById("exportModal");
const modalReportType = document.getElementById("modalReportType");
const exportStartDate = document.getElementById("exportStartDate");
const exportEndDate = document.getElementById("exportEndDate");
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

if (modalReportType) {
  modalReportType.addEventListener("change", () => {
    selectedReportType = modalReportType.value || "energy_summary";
    currentPage = 1;
    renderSummaryTable();
  });
}

if (exportStartDate) {
  exportStartDate.addEventListener("change", () => {
    selectedStartDate = exportStartDate.value || "";
    currentPage = 1;
    renderSummaryTable();
  });
}

if (exportEndDate) {
  exportEndDate.addEventListener("change", () => {
    selectedEndDate = exportEndDate.value || "";
    currentPage = 1;
    renderSummaryTable();
  });
}

timeframeButtons.forEach((button) => {
  button.addEventListener("click", () => {
    selectedTimeframe = button.dataset.view;
    timeframeButtons.forEach((item) => item.classList.toggle("selected", item === button));
    currentPage = 1;
    renderSummaryTable();
  });
});

document.querySelectorAll(".export-format-card").forEach((card) => {
  card.addEventListener("click", () => {
    selectedExportFormat = card.dataset.format;
    document.querySelectorAll(".export-format-card").forEach((item) => item.classList.toggle("selected", item === card));
  });
});

const rowsPerPageEl = document.getElementById("rowsPerPage");
if (rowsPerPageEl) {
  rowsPerPageEl.addEventListener("change", () => {
    rowsPerPage = Number(rowsPerPageEl.value) || 10;
    currentPage = 1;
    renderSummaryTable();
  });
}

document.getElementById("downloadReport").addEventListener("click", async () => {
  const exporter = window.LuminaGridReportExporter;
  if (!exporter) {
    alert("Report exporter module is unavailable. Please refresh the page.");
    return;
  }

  selectedReportType = modalReportType?.value || "energy_summary";
  selectedStartDate = exportStartDate?.value || "";
  selectedEndDate = exportEndDate?.value || "";

  let report;
  try {
    report = exporter.buildAuthorizedEnergyReport({
      role: currentRole,
      reportType: selectedReportType,
      timeframe: selectedTimeframe,
      startDate: selectedStartDate,
      endDate: selectedEndDate,
      monthly: cachedMonthly,
      streetlights: cachedStreetlights,
      config: cachedConfig,
      ratePerKwh: cachedRatePerKwh,
    });
  } catch (err) {
    alert(err && err.message ? err.message : "Invalid report filter parameters.");
    return;
  }

  if (report.rows.length === 0) {
    alert("No energy report data matches the selected date range and filters.");
    return;
  }

  currentReport = report;
  renderSummaryTable();

  const descriptor = exporter.getExportDescriptor(report, selectedExportFormat);
  const blob = new Blob([descriptor.bytes], { type: descriptor.mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = descriptor.filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  closeExportModal();
});

initChart();
loadReportData();
