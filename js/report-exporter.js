// ============================================================
// LuminaGrid — Authorized Energy & Financial Report Exporter
// ------------------------------------------------------------
// Pure, zero-dependency generator for genuine CSV (RFC 4180),
// PDF (PDF 1.4 binary), and DOCX (ECMA-376 Office Open XML ZIP)
// energy summary reports.
//
// AUTHORIZATION GUARANTEE:
// - Accepts ONLY energy_monthly aggregates, streetlight metadata,
//   and system_config tariff rate.
// - NEVER accepts or emits raw sensor telemetry (voltage, current,
//   ambient_light) or fault_report details.
// ============================================================

(function initReportExporter(globalScope) {
  "use strict";

  const AUTHORIZED_REPORT_ROLES = new Set(["super", "finance"]);
  const ALLOWED_REPORT_TYPES = Object.freeze({
    energy_summary: "Energy & Cost Summary",
    node_breakdown: "Node Energy Breakdown",
  });
  const ALLOWED_TIMEFRAMES = new Set(["daily", "monthly", "yearly"]);

  const textEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  function utf8Bytes(str) {
    const s = String(str ?? "");
    if (textEncoder) return textEncoder.encode(s);
    if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(s, "utf8"));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }

  function asciiSanitize(str) {
    return String(str ?? "")
      .replace(/₱/g, "PHP ")
      .replace(/[—–]/g, "-")
      .replace(/[^\x20-\x7E]/g, "?");
  }

  function escapeXml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function escapeCsvCell(value) {
    let s = String(value ?? "");
    // Guard spreadsheet formula injection on string cells starting with =, +, -, @
    if (/^[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s)) {
      s = "'" + s;
    }
    if (/[",\r\n]/.test(s)) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }

  function normalizeDateBound(value) {
    const s = String(value || "").trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
  }

  function isRealMonthlyRecord(rec) {
    return Boolean(rec && typeof rec === "object" && typeof rec.total_kwh === "number" && rec.nodes && typeof rec.nodes === "object");
  }

  function formatMoney(n) {
    return Number(n || 0).toFixed(2);
  }

  function formatKwh(n, dp = 4) {
    return Number(n || 0).toFixed(dp);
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
    if (barangays.length === 0) return "Barangay Guadalupe, Cebu City";
    const fmt = (name) => (/^(barangay|brgy\.?|city|municipality|lgu)\b/i.test(name) ? name : `Barangay ${name}`);
    if (barangays.length <= 3) return barangays.map(fmt).join(", ");
    return `${barangays.slice(0, 3).map(fmt).join(", ")} (+${barangays.length - 3} more)`;
  }

  function formatManilaGeneratedAt(isoOrDate) {
    const d = new Date(isoOrDate || Date.now());
    if (!Number.isFinite(d.getTime())) return String(isoOrDate || "");
    try {
      return d.toLocaleString("en-PH", {
        timeZone: "Asia/Manila",
        year: "numeric",
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: true,
      }) + " PHT";
    } catch (_) {
      return d.toISOString();
    }
  }

  function buildAuthorizedEnergyReport(options) {
    const opts = options || {};
    const role = opts.role;
    if (!AUTHORIZED_REPORT_ROLES.has(role)) {
      throw new Error("Your role is not authorized to generate financial energy reports.");
    }

    const reportType = Object.prototype.hasOwnProperty.call(ALLOWED_REPORT_TYPES, opts.reportType)
      ? opts.reportType
      : "energy_summary";
    const timeframe = ALLOWED_TIMEFRAMES.has(opts.timeframe) ? opts.timeframe : "monthly";
    const startDate = normalizeDateBound(opts.startDate);
    const endDate = normalizeDateBound(opts.endDate);
    if (startDate && endDate && startDate > endDate) {
      throw new Error("Start date must be on or before end date.");
    }

    const ratePerKwh = typeof opts.ratePerKwh === "number" && Number.isFinite(opts.ratePerKwh) && opts.ratePerKwh >= 0
      ? opts.ratePerKwh
      : 13.60;
    const generatedAt = opts.generatedAt || new Date().toISOString();
    const monthly = opts.monthly && typeof opts.monthly === "object" ? opts.monthly : {};
    const streetlights = Array.isArray(opts.streetlights) ? opts.streetlights : [];
    const nodeBySid = Object.create(null);
    streetlights.forEach((s) => {
      if (s && s.streetlight_id != null) nodeBySid[String(s.streetlight_id)] = s;
    });

    const realMonths = Object.entries(monthly)
      .filter(([key, rec]) => /^\d{4}-\d{2}$/.test(key) && isRealMonthlyRecord(rec))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const startMonth = startDate ? startDate.slice(0, 7) : null;
    const endMonth = endDate ? endDate.slice(0, 7) : null;
    const startYear = startDate ? startDate.slice(0, 4) : null;
    const endYear = endDate ? endDate.slice(0, 4) : null;

    let columns = [];
    let rows = [];
    const reportingNodesSet = new Set();

    if (reportType === "node_breakdown") {
      columns = [
        { key: "period", label: "Period" },
        { key: "node_id", label: "Node ID" },
        { key: "pole_number", label: "Pole No." },
        { key: "location", label: "Location" },
        { key: "energy_kwh", label: "Energy (kWh)" },
        { key: "rate_php", label: "Rate (PHP/kWh)" },
        { key: "cost_php", label: "Est. Cost (PHP)" },
      ];

      const readNodeKwh = (nodeRec) => {
        if (typeof nodeRec === "number" && Number.isFinite(nodeRec)) return nodeRec;
        if (nodeRec && typeof nodeRec.total_kwh === "number" && Number.isFinite(nodeRec.total_kwh)) return nodeRec.total_kwh;
        if (nodeRec && typeof nodeRec.kwh === "number" && Number.isFinite(nodeRec.kwh)) return nodeRec.kwh;
        return null;
      };

      if (timeframe === "yearly") {
        const yearNodeTotals = new Map();
        for (const [ym, rec] of realMonths) {
          const yr = ym.slice(0, 4);
          if (startYear && yr < startYear) continue;
          if (endYear && yr > endYear) continue;
          for (const [sid, nodeRec] of Object.entries(rec.nodes || {})) {
            const nodeKwh = readNodeKwh(nodeRec);
            if (nodeKwh == null) continue;
            const mapKey = `${yr}::${sid}`;
            yearNodeTotals.set(mapKey, (yearNodeTotals.get(mapKey) || 0) + nodeKwh);
            reportingNodesSet.add(sid);
          }
        }
        for (const [mapKey, kwh] of [...yearNodeTotals.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
          const [yr, sid] = mapKey.split("::");
          const meta = nodeBySid[sid] || {};
          rows.push({
            period: yr,
            node_id: meta.node_id || `NODE-${String(sid).padStart(3, "0")}`,
            pole_number: meta.pole_number || `P-${String(sid).padStart(3, "0")}`,
            location: meta.location || meta.barangay || "Unspecified",
            energy_kwh: formatKwh(kwh, 4),
            rate_php: formatMoney(ratePerKwh),
            cost_php: formatMoney(kwh * ratePerKwh),
            _kwh: kwh,
            _cost: kwh * ratePerKwh,
          });
        }
      } else {
        for (const [ym, rec] of realMonths) {
          if (startMonth && ym < startMonth) continue;
          if (endMonth && ym > endMonth) continue;
          const sortedNodes = Object.entries(rec.nodes || {})
            .map(([sid, nodeRec]) => [sid, readNodeKwh(nodeRec)])
            .filter(([, kwh]) => kwh != null)
            .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
          for (const [sid, kwh] of sortedNodes) {
            const meta = nodeBySid[sid] || {};
            reportingNodesSet.add(sid);
            rows.push({
              period: ym,
              node_id: meta.node_id || `NODE-${String(sid).padStart(3, "0")}`,
              pole_number: meta.pole_number || `P-${String(sid).padStart(3, "0")}`,
              location: meta.location || meta.barangay || "Unspecified",
              energy_kwh: formatKwh(kwh, 4),
              rate_php: formatMoney(ratePerKwh),
              cost_php: formatMoney(kwh * ratePerKwh),
              _kwh: kwh,
              _cost: kwh * ratePerKwh,
            });
          }
        }
      }
    } else if (timeframe === "daily") {
      columns = [
        { key: "period", label: "Date (Asia/Manila)" },
        { key: "billing_month", label: "Billing Month" },
        { key: "energy_kwh", label: "Energy (kWh)" },
        { key: "rate_php", label: "Rate (PHP/kWh)" },
        { key: "cost_php", label: "Est. Cost (PHP)" },
      ];
      const dayRows = [];
      for (const [ym, rec] of realMonths) {
        const todayMap = rec.today && typeof rec.today === "object" ? rec.today : {};
        for (const [dayKey, dayKwh] of Object.entries(todayMap)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey) || typeof dayKwh !== "number") continue;
          if (startDate && dayKey < startDate) continue;
          if (endDate && dayKey > endDate) continue;
          Object.keys(rec.nodes || {}).forEach((sid) => reportingNodesSet.add(sid));
          dayRows.push({
            period: dayKey,
            billing_month: ym,
            energy_kwh: formatKwh(dayKwh, 4),
            rate_php: formatMoney(ratePerKwh),
            cost_php: formatMoney(dayKwh * ratePerKwh),
            _kwh: dayKwh,
            _cost: dayKwh * ratePerKwh,
          });
        }
      }
      dayRows.sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0));
      rows = dayRows;
    } else if (timeframe === "yearly") {
      columns = [
        { key: "period", label: "Year" },
        { key: "months_included", label: "Months Included" },
        { key: "reporting_nodes", label: "Reporting Nodes" },
        { key: "energy_kwh", label: "Total Energy (kWh)" },
        { key: "rate_php", label: "Rate (PHP/kWh)" },
        { key: "cost_php", label: "Est. Cost (PHP)" },
      ];
      const byYear = new Map();
      for (const [ym, rec] of realMonths) {
        const yr = ym.slice(0, 4);
        if (startYear && yr < startYear) continue;
        if (endYear && yr > endYear) continue;
        if (!byYear.has(yr)) byYear.set(yr, { months: 0, kwh: 0, nodes: new Set() });
        const acc = byYear.get(yr);
        acc.months += 1;
        acc.kwh += rec.total_kwh;
        Object.keys(rec.nodes || {}).forEach((sid) => {
          acc.nodes.add(sid);
          reportingNodesSet.add(sid);
        });
      }
      for (const [yr, acc] of [...byYear.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        rows.push({
          period: yr,
          months_included: String(acc.months),
          reporting_nodes: String(acc.nodes.size),
          energy_kwh: formatKwh(acc.kwh, 4),
          rate_php: formatMoney(ratePerKwh),
          cost_php: formatMoney(acc.kwh * ratePerKwh),
          _kwh: acc.kwh,
          _cost: acc.kwh * ratePerKwh,
        });
      }
    } else {
      // Monthly summary (default)
      columns = [
        { key: "period", label: "Billing Month" },
        { key: "reporting_nodes", label: "Reporting Nodes" },
        { key: "energy_kwh", label: "Total Energy (kWh)" },
        { key: "avg_per_node_kwh", label: "Avg / Node (kWh)" },
        { key: "rate_php", label: "Rate (PHP/kWh)" },
        { key: "cost_php", label: "Est. Cost (PHP)" },
      ];
      for (const [ym, rec] of realMonths) {
        if (startMonth && ym < startMonth) continue;
        if (endMonth && ym > endMonth) continue;
        const nodeKeys = Object.keys(rec.nodes || {});
        nodeKeys.forEach((sid) => reportingNodesSet.add(sid));
        const nodeCount = nodeKeys.length;
        const kwh = rec.total_kwh;
        const avgKwh = nodeCount > 0 ? kwh / nodeCount : 0;
        rows.push({
          period: ym,
          reporting_nodes: String(nodeCount),
          energy_kwh: formatKwh(kwh, 4),
          avg_per_node_kwh: formatKwh(avgKwh, 4),
          rate_php: formatMoney(ratePerKwh),
          cost_php: formatMoney(kwh * ratePerKwh),
          _kwh: kwh,
          _cost: kwh * ratePerKwh,
        });
      }
    }

    const totalKwh = rows.reduce((sum, r) => sum + (Number(r._kwh) || 0), 0);
    const totalCost = totalKwh * ratePerKwh;
    const avgPerReportingNode = reportingNodesSet.size > 0 ? totalKwh / reportingNodesSet.size : 0;
    const organizationName = String(opts.organizationName || "").trim() ||
      resolveReportOrganization(opts.config || null, streetlights);

    return {
      title: `LuminaGrid ${ALLOWED_REPORT_TYPES[reportType]}`,
      organizationName,
      reportType,
      reportTypeLabel: ALLOWED_REPORT_TYPES[reportType],
      timeframe,
      timeframeLabel: timeframe.charAt(0).toUpperCase() + timeframe.slice(1),
      dateRangeLabel: startDate || endDate
        ? `${startDate || "Start"} to ${endDate || "Latest"}`
        : "All Available Dates",
      startDate,
      endDate,
      generatedAt,
      generatedAtManila: formatManilaGeneratedAt(generatedAt),
      role,
      ratePerKwh,
      columns,
      rows: rows.map((r) => {
        const clean = {};
        columns.forEach((c) => { clean[c.key] = r[c.key]; });
        return clean;
      }),
      totals: {
        rowCount: rows.length,
        reportingNodeCount: reportingNodesSet.size,
        totalKwh: Number(totalKwh.toFixed(6)),
        totalCost: Number(totalCost.toFixed(2)),
        avgPerReportingNode: Number(avgPerReportingNode.toFixed(6)),
      },
    };
  }

  // ---------- 1. RFC 4180 CSV ----------
  function generateCsvBytes(report) {
    const lines = [];
    lines.push([
      "Report",
      report.title,
      "Timeframe",
      report.timeframeLabel,
      "Date Range",
      report.dateRangeLabel,
      "Tariff (PHP/kWh)",
      formatMoney(report.ratePerKwh),
      "Generated UTC",
      report.generatedAt,
    ].map(escapeCsvCell).join(","));
    lines.push(report.columns.map((c) => escapeCsvCell(c.label)).join(","));
    for (const row of report.rows) {
      lines.push(report.columns.map((c) => escapeCsvCell(row[c.key])).join(","));
    }
    const totalRow = report.columns.map((c, idx) => {
      if (idx === 0) return "TOTAL";
      if (c.key === "energy_kwh") return formatKwh(report.totals.totalKwh, 4);
      if (c.key === "cost_php") return formatMoney(report.totals.totalCost);
      if (c.key === "rate_php") return formatMoney(report.ratePerKwh);
      return "";
    });
    lines.push(totalRow.map(escapeCsvCell).join(","));
    return utf8Bytes(lines.join("\r\n") + "\r\n");
  }

  // ---------- 2. Genuine PDF 1.4 Writer ----------
  function pdfEscape(str) {
    return asciiSanitize(str)
      .replace(/\\/g, "\\\\")
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)");
  }

  function truncateChars(str, maxLen) {
    const s = asciiSanitize(str);
    if (s.length <= maxLen) return s;
    return s.slice(0, Math.max(1, maxLen - 3)) + "...";
  }

  function generatePdfBytes(report) {
    // Letter portrait: 612 x 792 pt, margins 42 pt
    const pageW = 612;
    const pageH = 792;
    const marginX = 42;
    const contentW = pageW - marginX * 2;
    const colCount = report.columns.length;
    const colW = contentW / Math.max(1, colCount);
    const maxCharsPerCol = Math.max(8, Math.floor((colW - 6) / 4.8));

    const rowsPerFirstPage = 24;
    const rowsPerNextPage = 32;
    const chunks = [];
    if (report.rows.length === 0) {
      chunks.push([]);
    } else {
      chunks.push(report.rows.slice(0, rowsPerFirstPage));
      for (let i = rowsPerFirstPage; i < report.rows.length; i += rowsPerNextPage) {
        chunks.push(report.rows.slice(i, i + rowsPerNextPage));
      }
    }

    const totalPages = chunks.length;
    const pageStreams = chunks.map((chunk, pageIdx) => {
      const cmds = [];
      let y = pageH - 42;

      if (pageIdx === 0) {
        // Header banner
        cmds.push("0.07 0.16 0.30 rg");
        cmds.push(`${marginX} ${y - 44} ${contentW} 44 re f`);
        cmds.push("1 1 1 rg");
        cmds.push(`BT /F2 14 Tf ${marginX + 12} ${y - 20} Td (${pdfEscape(report.title)}) Tj ET`);
        cmds.push(`BT /F1 8.5 Tf ${marginX + 12} ${y - 34} Td (${pdfEscape(`Timeframe: ${report.timeframeLabel}  |  Date Range: ${report.dateRangeLabel}  |  Generated: ${report.generatedAt}`)}) Tj ET`);
        y -= 60;

        // Summary box
        cmds.push("0.95 0.96 0.98 rg");
        cmds.push(`${marginX} ${y - 38} ${contentW} 38 re f`);
        cmds.push("0.82 0.85 0.90 RG 0.5 w");
        cmds.push(`${marginX} ${y - 38} ${contentW} 38 re S`);
        cmds.push("0.10 0.14 0.22 rg");
        const kpiLine1 = `Total Energy: ${formatKwh(report.totals.totalKwh, 4)} kWh    |    Estimated Cost: PHP ${formatMoney(report.totals.totalCost)}    |    Tariff: PHP ${formatMoney(report.ratePerKwh)}/kWh`;
        const kpiLine2 = `Reporting Nodes: ${report.totals.reportingNodeCount}    |    Avg / Reporting Node: ${formatKwh(report.totals.avgPerReportingNode, 4)} kWh    |    Rows: ${report.totals.rowCount}`;
        cmds.push(`BT /F2 9 Tf ${marginX + 10} ${y - 15} Td (${pdfEscape(kpiLine1)}) Tj ET`);
        cmds.push(`BT /F1 8.5 Tf ${marginX + 10} ${y - 29} Td (${pdfEscape(kpiLine2)}) Tj ET`);
        y -= 54;
      } else {
        cmds.push("0.10 0.14 0.22 rg");
        cmds.push(`BT /F2 11 Tf ${marginX} ${y - 12} Td (${pdfEscape(report.title)} (Continued)) Tj ET`);
        y -= 28;
      }

      // Table header row
      const rowH = 18;
      cmds.push("0.11 0.31 0.54 rg");
      cmds.push(`${marginX} ${y - rowH} ${contentW} ${rowH} re f`);
      cmds.push("1 1 1 rg");
      report.columns.forEach((col, idx) => {
        const x = marginX + idx * colW + 4;
        cmds.push(`BT /F2 8 Tf ${x.toFixed(1)} ${(y - 12).toFixed(1)} Td (${pdfEscape(truncateChars(col.label, maxCharsPerCol))}) Tj ET`);
      });
      y -= rowH;

      // Table body rows
      if (chunk.length === 0) {
        cmds.push("0.35 0.40 0.48 rg");
        cmds.push(`BT /F1 9 Tf ${marginX + 8} ${(y - 16).toFixed(1)} Td (No energy records matched the selected date range and filters.) Tj ET`);
        y -= rowH;
      } else {
        chunk.forEach((row, rIdx) => {
          if (rIdx % 2 === 1) {
            cmds.push("0.97 0.98 0.99 rg");
            cmds.push(`${marginX} ${y - rowH} ${contentW} ${rowH} re f`);
          }
          cmds.push("0.88 0.90 0.93 RG 0.4 w");
          cmds.push(`${marginX} ${y - rowH} m ${marginX + contentW} ${y - rowH} l S`);
          cmds.push("0.12 0.16 0.23 rg");
          report.columns.forEach((col, idx) => {
            const x = marginX + idx * colW + 4;
            cmds.push(`BT /F1 8 Tf ${x.toFixed(1)} ${(y - 12).toFixed(1)} Td (${pdfEscape(truncateChars(row[col.key], maxCharsPerCol))}) Tj ET`);
          });
          y -= rowH;
        });
      }

      // Totals row on final page
      if (pageIdx === totalPages - 1) {
        cmds.push("0.92 0.95 0.99 rg");
        cmds.push(`${marginX} ${y - rowH} ${contentW} ${rowH} re f`);
        cmds.push("0.07 0.16 0.30 rg");
        report.columns.forEach((col, idx) => {
          let val = "";
          if (idx === 0) val = "TOTAL";
          else if (col.key === "energy_kwh") val = formatKwh(report.totals.totalKwh, 4);
          else if (col.key === "cost_php") val = formatMoney(report.totals.totalCost);
          else if (col.key === "rate_php") val = formatMoney(report.ratePerKwh);
          if (val) {
            const x = marginX + idx * colW + 4;
            cmds.push(`BT /F2 8 Tf ${x.toFixed(1)} ${(y - 12).toFixed(1)} Td (${pdfEscape(truncateChars(val, maxCharsPerCol))}) Tj ET`);
          }
        });
      }

      // Footer
      cmds.push("0.45 0.50 0.58 rg");
      cmds.push(`BT /F1 7.5 Tf ${marginX} 26 Td (${pdfEscape(`LuminaGrid Authorized Energy Report  |  Page ${pageIdx + 1} of ${totalPages}`)}) Tj ET`);
      return cmds.join("\n") + "\n";
    });

    // Assemble PDF objects:
    // 1 = Catalog, 2 = Pages, 3 = Font F1 (Helvetica), 4 = Font F2 (Helvetica-Bold)
    // 5.. = pairs of [PageObj, ContentStreamObj]
    const objects = [];
    const pageObjIds = [];
    const firstPageObjId = 5;
    for (let i = 0; i < totalPages; i++) {
      pageObjIds.push(firstPageObjId + i * 2);
    }

    objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
    objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${totalPages} >>\nendobj\n`);
    objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
    objects.push("4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n");

    for (let i = 0; i < totalPages; i++) {
      const pageId = firstPageObjId + i * 2;
      const streamId = pageId + 1;
      const streamData = pageStreams[i];
      const streamByteLen = utf8Bytes(streamData).length;
      objects.push(
        `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${streamId} 0 R >>\nendobj\n`
      );
      objects.push(
        `${streamId} 0 obj\n<< /Length ${streamByteLen} >>\nstream\n${streamData}endstream\nendobj\n`
      );
    }

    const parts = [];
    let offset = 0;
    const pushPart = (str) => {
      const b = utf8Bytes(str);
      parts.push(b);
      offset += b.length;
    };

    pushPart("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    const offsets = [0];
    for (const obj of objects) {
      offsets.push(offset);
      pushPart(obj);
    }
    const xrefOffset = offset;
    pushPart(`xref\n0 ${objects.length + 1}\n`);
    pushPart("0000000000 65535 f \n");
    for (let i = 1; i <= objects.length; i++) {
      pushPart(String(offsets[i]).padStart(10, "0") + " 00000 n \n");
    }
    pushPart(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

    const totalLen = parts.reduce((sum, b) => sum + b.length, 0);
    const merged = new Uint8Array(totalLen);
    let pos = 0;
    for (const b of parts) {
      merged.set(b, pos);
      pos += b.length;
    }
    return merged;
  }

  // ---------- 3. Genuine Office Open XML (.DOCX) ZIP Writer ----------
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function buildZipStore(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBytes = utf8Bytes(entry.name);
      const dataBytes = entry.data instanceof Uint8Array ? entry.data : utf8Bytes(entry.data);
      const crc = crc32(dataBytes);
      const size = dataBytes.length;

      // Local file header (30 bytes + name)
      const localHdr = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHdr.buffer);
      lv.setUint32(0, 0x04034b50, true); // signature
      lv.setUint16(4, 20, true);         // version needed 2.0
      lv.setUint16(6, 0x0800, true);     // UTF-8 flag
      lv.setUint16(8, 0, true);          // method 0 (STORE)
      lv.setUint16(10, 0, true);         // mod time
      lv.setUint16(12, 0x5621, true);    // mod date
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      localHdr.set(nameBytes, 30);

      localParts.push(localHdr, dataBytes);

      // Central directory header (46 bytes + name)
      const centralHdr = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(centralHdr.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x5621, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      centralHdr.set(nameBytes, 46);

      centralParts.push(centralHdr);
      offset += localHdr.length + dataBytes.length;
    }

    const centralStart = offset;
    let centralSize = 0;
    for (const c of centralParts) centralSize += c.length;

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, centralStart, true);
    ev.setUint16(20, 0, true);

    const allParts = [...localParts, ...centralParts, eocd];
    const totalLen = allParts.reduce((sum, b) => sum + b.length, 0);
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const b of allParts) {
      out.set(b, pos);
      pos += b.length;
    }
    return out;
  }

  function wCell(text, { bold = false, fill = null, color = null } = {}) {
    const shd = fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : "";
    const rPr = [
      bold ? "<w:b/>" : "",
      color ? `<w:color w:val="${color}"/>` : "",
      '<w:sz w:val="18"/>',
    ].join("");
    return `<w:tc><w:tcPr>${shd}<w:tcMar><w:top w:w="80" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:left w:w="110" w:type="dxa"/><w:right w:w="110" w:type="dxa"/></w:tcMar></w:tcPr><w:p><w:r><w:rPr>${rPr}</w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p></w:tc>`;
  }

  function generateDocxBytes(report) {
    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;

    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

    const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>
        <w:sz w:val="20"/>
      </w:rPr>
    </w:rPrDefault>
  </w:docDefaults>
</w:styles>`;

    const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(report.title)}</dc:title>
  <dc:creator>LuminaGrid Dashboard</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${escapeXml(report.generatedAt)}</dcterms:created>
</cp:coreProperties>`;

    const appXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>LuminaGrid Report Exporter</Application>
</Properties>`;

    const headerCells = report.columns.map((c) => wCell(c.label, { bold: true, fill: "1D4E89", color: "FFFFFF" })).join("");
    const bodyRows = report.rows.length > 0
      ? report.rows.map((row, idx) => {
          const fill = idx % 2 === 1 ? "F8FAFC" : null;
          return `<w:tr>${report.columns.map((c) => wCell(row[c.key], { fill })).join("")}</w:tr>`;
        }).join("")
      : `<w:tr>${wCell("No energy records matched the selected date range and filters.")}</w:tr>`;

    const totalCells = report.columns.map((c, idx) => {
      let val = "";
      if (idx === 0) val = "TOTAL";
      else if (c.key === "energy_kwh") val = formatKwh(report.totals.totalKwh, 4);
      else if (c.key === "cost_php") val = formatMoney(report.totals.totalCost);
      else if (c.key === "rate_php") val = formatMoney(report.ratePerKwh);
      return wCell(val, { bold: true, fill: "EBF2FA" });
    }).join("");

    const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r>
        <w:rPr><w:b/><w:color w:val="12294D"/><w:sz w:val="32"/></w:rPr>
        <w:t>${escapeXml(report.title)}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:rPr><w:color w:val="475569"/><w:sz w:val="18"/></w:rPr>
        <w:t xml:space="preserve">${escapeXml(`Timeframe: ${report.timeframeLabel}  |  Date Range: ${report.dateRangeLabel}  |  Tariff: PHP ${formatMoney(report.ratePerKwh)}/kWh  |  Generated UTC: ${report.generatedAt}`)}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:rPr><w:b/><w:sz w:val="20"/></w:rPr>
        <w:t xml:space="preserve">${escapeXml(`Summary: Total Energy ${formatKwh(report.totals.totalKwh, 4)} kWh  |  Estimated Cost PHP ${formatMoney(report.totals.totalCost)}  |  Reporting Nodes: ${report.totals.reportingNodeCount}  |  Average/Node: ${formatKwh(report.totals.avgPerReportingNode, 4)} kWh`)}</w:t>
      </w:r>
    </w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="9360" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tr>${headerCells}</w:tr>
      ${bodyRows}
      <w:tr>${totalCells}</w:tr>
    </w:tbl>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080"/>
    </w:sectPr>
  </w:body>
</w:document>`;

    return buildZipStore([
      { name: "[Content_Types].xml", data: contentTypes },
      { name: "_rels/.rels", data: rootRels },
      { name: "docProps/core.xml", data: coreXml },
      { name: "docProps/app.xml", data: appXml },
      { name: "word/_rels/document.xml.rels", data: docRels },
      { name: "word/styles.xml", data: stylesXml },
      { name: "word/document.xml", data: documentXml },
    ]);
  }

  // ---------- 4. OOXML Spreadsheet (.XLSX — valid ZIP with xl/workbook.xml & xl/worksheets/sheet1.xml) ----------
  function xlsxColName(idx) {
    let n = idx + 1;
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  function sanitizeXlsxText(value) {
    const s = String(value == null ? "" : value).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
    return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
  }

  function xlsxStringCell(ref, value, styleIdx) {
    const safe = escapeXml(sanitizeXlsxText(value));
    return `<c r="${ref}" t="inlineStr" s="${styleIdx}"><is><t xml:space="preserve">${safe}</t></is></c>`;
  }

  function xlsxNumberCell(ref, numValue, styleIdx) {
    const n = Number(numValue);
    if (!Number.isFinite(n)) return xlsxStringCell(ref, "", styleIdx);
    return `<c r="${ref}" t="n" s="${styleIdx}"><v>${n}</v></c>`;
  }

  function generateXlsxBytes(report) {
    const colCount = Math.max(4, report.columns.length);
    const lastCol = xlsxColName(colCount - 1);
    const orgName = report.organizationName || "Barangay Guadalupe, Cebu City";
    const generatedLabel = report.generatedAtManila || formatManilaGeneratedAt(report.generatedAt);

    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;

    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

    const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Energy Report" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

    const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

    const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(report.title)}</dc:title>
  <dc:creator>LuminaGrid Reporting Engine</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${escapeXml(report.generatedAt)}</dcterms:created>
</cp:coreProperties>`;

    const appXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>LuminaGrid</Application>
</Properties>`;

    // Styles:
    // 0: default text, 1: navy title banner, 2: subtitle banner, 3: metadata label,
    // 4: metadata value, 5: table header, 6: data text, 7: data zebra text,
    // 8: data kWh (0.0000), 9: data zebra kWh, 10: data currency (#,##0.00), 11: data zebra currency,
    // 12: totals label, 13: totals kWh, 14: totals currency
    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="0.0000"/>
    <numFmt numFmtId="165" formatCode="#,##0.00"/>
  </numFmts>
  <fonts count="6">
    <font><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><sz val="10"/><color rgb="FFE2E8F0"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF1E3A5F"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
  </fonts>
  <fills count="6">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F2B46"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1D4E89"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEFF6FF"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
    </border>
    <border>
      <left style="thin"><color rgb="FF94A3B8"/></left>
      <right style="thin"><color rgb="FF94A3B8"/></right>
      <top style="medium"><color rgb="FF1D4E89"/></top>
      <bottom style="double"><color rgb="FF0F2B46"/></bottom>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="15">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="0" fontId="2" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>
    <xf numFmtId="0" fontId="4" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="165" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="5" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="5" fillId="5" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="165" fontId="5" fillId="5" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;

    const colWidths = report.columns.map((c) => Math.max(14, String(c.label).length + 4));
    report.rows.forEach((r) => {
      report.columns.forEach((c, idx) => {
        const len = String(r[c.key] ?? "").length + 3;
        if (len > colWidths[idx]) colWidths[idx] = Math.min(42, len);
      });
    });

    const colsXml = colWidths.map((w, idx) =>
      `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`
    ).join("");

    const xmlRows = [];
    let rowIdx = 1;
    // Title banner (rows 1-2)
    xmlRows.push(`<row r="${rowIdx}" ht="26" customHeight="1">${xlsxStringCell(`A${rowIdx}`, report.title, 1)}</row>`);
    rowIdx++;
    xmlRows.push(`<row r="${rowIdx}" ht="20" customHeight="1">${xlsxStringCell(`A${rowIdx}`, `${orgName}  |  Smart Streetlight Monitoring & Energy Analytics`, 2)}</row>`);
    rowIdx++;

    // Metadata block (rows 3-5)
    xmlRows.push(
      `<row r="${rowIdx}">` +
      xlsxStringCell(`A${rowIdx}`, "Timeframe", 3) +
      xlsxStringCell(`B${rowIdx}`, report.timeframeLabel, 4) +
      xlsxStringCell(`C${rowIdx}`, "Date Range", 3) +
      xlsxStringCell(`D${rowIdx}`, report.dateRangeLabel, 4) +
      `</row>`
    );
    rowIdx++;
    xmlRows.push(
      `<row r="${rowIdx}">` +
      xlsxStringCell(`A${rowIdx}`, "Tariff (PHP/kWh)", 3) +
      xlsxNumberCell(`B${rowIdx}`, Number(report.ratePerKwh || 0), 10) +
      xlsxStringCell(`C${rowIdx}`, "Generated (Asia/Manila)", 3) +
      xlsxStringCell(`D${rowIdx}`, generatedLabel, 4) +
      `</row>`
    );
    rowIdx++;
    xmlRows.push(
      `<row r="${rowIdx}">` +
      xlsxStringCell(`A${rowIdx}`, "Total Energy (kWh)", 3) +
      xlsxNumberCell(`B${rowIdx}`, report.totals.totalKwh, 8) +
      xlsxStringCell(`C${rowIdx}`, "Estimated Cost (PHP)", 3) +
      xlsxNumberCell(`D${rowIdx}`, report.totals.totalCost, 10) +
      `</row>`
    );
    rowIdx += 2; // blank spacer row before table

    // Table header
    const headerRowNum = rowIdx;
    const headerCells = report.columns
      .map((c, idx) => xlsxStringCell(`${xlsxColName(idx)}${headerRowNum}`, c.label, 5))
      .join("");
    xmlRows.push(`<row r="${headerRowNum}" ht="22" customHeight="1">${headerCells}</row>`);
    rowIdx++;

    // Table data rows
    report.rows.forEach((r, rPos) => {
      const zebra = rPos % 2 === 1;
      const cells = report.columns.map((c, cIdx) => {
        const ref = `${xlsxColName(cIdx)}${rowIdx}`;
        const raw = r[c.key];
        if (c.key === "energy_kwh") return xlsxNumberCell(ref, Number(raw), zebra ? 9 : 8);
        if (c.key === "rate_php" || c.key === "cost_php") return xlsxNumberCell(ref, Number(raw), zebra ? 11 : 10);
        if (c.key === "reporting_nodes") return xlsxNumberCell(ref, Number(raw), zebra ? 7 : 6);
        return xlsxStringCell(ref, raw, zebra ? 7 : 6);
      }).join("");
      xmlRows.push(`<row r="${rowIdx}">${cells}</row>`);
      rowIdx++;
    });

    // Totals row
    const totalCells = report.columns.map((c, cIdx) => {
      const ref = `${xlsxColName(cIdx)}${rowIdx}`;
      if (cIdx === 0) return xlsxStringCell(ref, `TOTAL (${report.totals.rowCount} rows)`, 12);
      if (c.key === "energy_kwh") return xlsxNumberCell(ref, report.totals.totalKwh, 13);
      if (c.key === "cost_php") return xlsxNumberCell(ref, report.totals.totalCost, 14);
      if (c.key === "reporting_nodes") return xlsxNumberCell(ref, report.totals.reportingNodeCount, 12);
      return xlsxStringCell(ref, "", 12);
    }).join("");
    xmlRows.push(`<row r="${rowIdx}" ht="21" customHeight="1">${totalCells}</row>`);

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerRowNum}" topLeftCell="A${headerRowNum + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
  <cols>${colsXml}</cols>
  <sheetData>${xmlRows.join("")}</sheetData>
  <mergeCells count="2">
    <mergeCell ref="A1:${lastCol}1"/>
    <mergeCell ref="A2:${lastCol}2"/>
  </mergeCells>
</worksheet>`;

    return buildZipStore([
      { name: "[Content_Types].xml", data: contentTypes },
      { name: "_rels/.rels", data: rootRels },
      { name: "docProps/core.xml", data: coreXml },
      { name: "docProps/app.xml", data: appXml },
      { name: "xl/workbook.xml", data: workbookXml },
      { name: "xl/_rels/workbook.xml.rels", data: workbookRels },
      { name: "xl/styles.xml", data: stylesXml },
      { name: "xl/worksheets/sheet1.xml", data: sheetXml },
    ]);
  }

  function getExportDescriptor(report, format) {
    const norm = format === "spreadsheet" ? "csv" : String(format || "csv").toLowerCase();
    const dateStamp = String(report.generatedAt || new Date().toISOString()).slice(0, 10);
    const slug = `${report.reportType}-${report.timeframe}`
      .replace(/[^a-z0-9_-]+/gi, "-")
      .toLowerCase();

    if (norm === "xlsx") {
      return {
        format: "xlsx",
        extension: "xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        filename: `luminagrid-${slug}_${dateStamp}.xlsx`,
        bytes: generateXlsxBytes(report),
      };
    }
    if (norm === "pdf") {
      return {
        format: "pdf",
        extension: "pdf",
        mimeType: "application/pdf",
        filename: `luminagrid-${slug}_${dateStamp}.pdf`,
        bytes: generatePdfBytes(report),
      };
    }
    if (norm === "docx") {
      return {
        format: "docx",
        extension: "docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        filename: `luminagrid-${slug}_${dateStamp}.docx`,
        bytes: generateDocxBytes(report),
      };
    }
    return {
      format: "csv",
      extension: "csv",
      mimeType: "text/csv;charset=utf-8",
      filename: `luminagrid-${slug}_${dateStamp}.csv`,
      bytes: generateCsvBytes(report),
    };
  }

  const api = Object.freeze({
    AUTHORIZED_REPORT_ROLES,
    ALLOWED_REPORT_TYPES,
    resolveReportOrganization,
    buildAuthorizedEnergyReport,
    generateCsvBytes,
    generateXlsxBytes,
    generatePdfBytes,
    generateDocxBytes,
    getExportDescriptor,
  });

  if (globalScope) globalScope.LuminaGridReportExporter = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
