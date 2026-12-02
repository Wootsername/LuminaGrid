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
let selectedExportFormat = "spreadsheet";
let selectedTimeframe = "monthly";
let _allReportRows = [];
let _reportPage = 1;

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

  await buildReportRows({ faults, monthly, ratePerKwh, streetlights });
  renderReportTable();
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
      metric: `${kwh.toFixed(2)} kWh (₱ ${estCost.toFixed(2)})`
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
        metric: `${nKwh.toFixed(3)} kWh (₱ ${(nKwh * ratePerKwh).toFixed(2)})`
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
          metric: `${dayKwh.toFixed(3)} kWh (₱ ${(dayKwh * ratePerKwh).toFixed(2)})`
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
      metric: `${yearKwh.toFixed(2)} kWh (₱ ${(yearKwh * ratePerKwh).toFixed(2)})`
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
      metric: f.status || "—"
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
        : (node.status || "Offline")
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

function csvCell(value) {
  const s = String(value ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function normalizePdfText(value) {
  return String(value ?? "")
    .replace(/₱\s*/g, "PHP ")
    .replace(/[—–]/g, "-")
    .replace(/·/g, "-")
    .replace(/[^\x20-\x7E]/g, " ");
}

function wrapPdfLine(text, maxChars = 95) {
  const clean = normalizePdfText(text);
  if (clean.length <= maxChars) return [clean];
  const out = [];
  let rest = clean;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(" ", maxChars);
    if (cut < Math.floor(maxChars * 0.4)) cut = maxChars;
    out.push(rest.slice(0, cut).trimEnd());
    rest = "  " + rest.slice(cut).trimStart();
  }
  if (rest.trim()) out.push(rest);
  return out;
}

function buildValidPdfBlob(title, subtitle, rows) {
  const escPdf = (s) => normalizePdfText(s).replace(/([()\\])/g, "\\$1");
  const lines = [
    ...wrapPdfLine(title),
    ...wrapPdfLine(subtitle),
    "",
    "Date / Period | Category | Node / Ref | Details | Metric / Status",
    "-".repeat(90)
  ];
  rows.forEach((r) => {
    const fullLine = `${r.dateLabel} | ${r.categoryLabel} | ${r.ref} | ${r.details} | ${r.metric}`;
    lines.push(...wrapPdfLine(fullLine, 95));
  });

  const linesPerPage = 44;
  const pageChunks = [];
  for (let i = 0; i < lines.length; i += linesPerPage) {
    pageChunks.push(lines.slice(i, i + linesPerPage));
  }
  if (pageChunks.length === 0) pageChunks.push([title, subtitle, "No records."]);

  const objects = [];
  const addObj = (body) => { objects.push(body); return objects.length; };
  const catalogId = addObj("");
  const pagesId = addObj("");
  const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds = [];

  pageChunks.forEach((chunk) => {
    const streamLines = ["BT", "/F1 9 Tf", "40 752 Td", "14 TL"];
    chunk.forEach((line, idx) => {
      streamLines.push(`${idx === 0 ? "" : "T* "}(${escPdf(line)}) Tj`);
    });
    streamLines.push("ET");
    const stream = streamLines.join("\n");
    const contentId = addObj(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    pageIds.push(pageId);
  });

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new Blob([pdf], { type: "application/pdf" });
}

function buildValidDocxBlob(title, subtitle, rows) {
  const enc = new TextEncoder();
  const escXml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const cell = (text, bold) => `<w:tc><w:p><w:r>${bold ? "<w:rPr><w:b/></w:rPr>" : ""}<w:t xml:space="preserve">${escXml(text)}</w:t></w:r></w:p></w:tc>`;
  const tableRows = [
    `<w:tr>${cell("Date / Period", true)}${cell("Category", true)}${cell("Node / Reference", true)}${cell("Details", true)}${cell("Metric / Status", true)}</w:tr>`,
    ...rows.map((r) => `<w:tr>${cell(r.dateLabel)}${cell(r.categoryLabel)}${cell(r.ref)}${cell(r.details)}${cell(r.metric)}</w:tr>`)
  ].join("");

  const files = {
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t>${escXml(title)}</w:t></w:r></w:p><w:p><w:r><w:t>${escXml(subtitle)}</w:t></w:r></w:p><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideV w:val="single" w:sz="4" w:color="CBD5E1"/></w:tblBorders></w:tblPr>${tableRows}</w:tbl><w:sectPr/></w:body></w:document>`
  };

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

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  Object.entries(files).forEach(([name, content]) => {
    const nameBytes = enc.encode(name);
    const data = enc.encode(content);
    const crc = crc32(data);
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034B50, true);
    lv.setUint16(4, 20, true);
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
  ev.setUint16(8, Object.keys(files).length, true);
  ev.setUint16(10, Object.keys(files).length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  return new Blob([...localParts, ...centralParts, eocd], {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  });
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
  const title = "LuminaGrid Operational & Energy Report";
  const subtitle = `Category: ${categoryText} | Timeframe: ${timeframeLabel} | Records: ${rows.length}`;

  let blob;
  if (selectedExportFormat === "spreadsheet") {
    const header = [
      csvCell(title),
      csvCell(subtitle),
      "",
      ["Date / Period", "Category", "Node / Reference", "Details", "Metric / Status"].map(csvCell).join(",")
    ].join("\n");
    const body = rows
      .map((r) => [r.dateLabel, r.categoryLabel, r.ref, r.details, r.metric].map(csvCell).join(","))
      .join("\n");
    blob = new Blob([header + "\n" + body], { type: "text/csv;charset=utf-8" });
  } else if (selectedExportFormat === "pdf") {
    blob = buildValidPdfBlob(title, subtitle, rows);
  } else {
    blob = buildValidDocxBlob(title, subtitle, rows);
  }

  const extensions = { spreadsheet: "csv", pdf: "pdf", docx: "docx" };
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${filePrefix}_${new Date().toISOString().slice(0, 10)}.${extensions[selectedExportFormat]}`;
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
