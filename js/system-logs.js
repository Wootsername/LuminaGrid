// ============================================================
// LuminaGrid — System Logs
// ============================================================

const currentRole = requireRole(["super", "admin"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

function logEventClass(type) {
  if (type === "Admin Audit") return "audit";
  if (type === "Maintenance Activity") return "maintenance";
  if (type === "Fault Resolved") return "resolved";
  if (type === "Fault Detected") return "detected";
  if (type === "Database Notification") return "notification";
  if (type === "GSM Alert Dispatch") return "dispatch";
  if (type === "System Warning") return "warning";
  return "neutral";
}

function getLogFilterControls() {
  return {
    search: document.getElementById("logSearch"),
    eventType: document.getElementById("logEventType"),
    severity: document.getElementById("logSeverity"),
    dateMode: document.getElementById("logDateFilter"),
    specificDate: document.getElementById("logSpecificDate"),
    dateFrom: document.getElementById("logDateFrom"),
    dateTo: document.getElementById("logDateTo")
  };
}

function getAppliedLogFilters() {
  const controls = getLogFilterControls();
  return {
    search: controls.search ? controls.search.value.trim() : "",
    eventType: controls.eventType ? controls.eventType.value : "all",
    severity: controls.severity ? controls.severity.value : "all",
    dateMode: controls.dateMode ? controls.dateMode.value : "",
    specificDate: controls.specificDate ? controls.specificDate.value : "",
    dateFrom: controls.dateFrom ? controls.dateFrom.value : "",
    dateTo: controls.dateTo ? controls.dateTo.value : ""
  };
}

function formatPeriodLabel(mode, specificDate) {
  if (mode === "week") return "This Week";
  if (mode === "month") return "This Month";
  if (mode === "year") return "This Year";
  if (mode === "date") return specificDate ? `Date: ${specificDate}` : "Specific Date";
  return mode;
}

function updateSearchClearButton() {
  const search = document.getElementById("logSearch");
  const clearSearch = document.getElementById("clearLogSearch");
  if (!search || !clearSearch) return;
  clearSearch.hidden = search.value.trim().length === 0;
}

function markLogFiltersPending() {
  const applyLabel = document.getElementById("applyLogFiltersLabel");
  if (applyLabel) applyLabel.textContent = "Apply";
  const applyButton = document.getElementById("applyLogFilters");
  if (applyButton) applyButton.classList.remove("is-applied");
}

function renderActiveLogFilters(filters) {
  const strip = document.getElementById("activeLogFilters");
  if (!strip) return;

  const active = [];
  if (filters.search) active.push(["search", `Search: ${filters.search}`]);
  if (filters.eventType !== "all") active.push(["eventType", `Event Type: ${filters.eventType}`]);
  if (filters.severity !== "all") {
    const label = filters.severity.charAt(0).toUpperCase() + filters.severity.slice(1);
    active.push(["severity", `Severity: ${label}`]);
  }
  if (filters.dateMode) {
    active.push(["period", `Period: ${formatPeriodLabel(filters.dateMode, filters.specificDate)}`]);
  }
  if (filters.dateFrom || filters.dateTo) {
    active.push(["date", `Date: ${filters.dateFrom || "Any"} to ${filters.dateTo || "Any"}`]);
  }

  if (active.length === 0) {
    strip.innerHTML = '<span class="system-log-no-filters">No active filters</span>';
    return;
  }

  strip.innerHTML = active.map(([key, label]) => `
    <button type="button" class="system-log-filter-chip" data-remove-filter="${key}">
      <span>${escapeHtml(label)}</span><span class="system-log-chip-remove" aria-hidden="true">×</span>
      <span class="sr-only">Remove ${escapeHtml(label)}</span>
    </button>
  `).join("");

  strip.querySelectorAll("[data-remove-filter]").forEach((chip) => {
    chip.addEventListener("click", () => {
      const controls = getLogFilterControls();
      const key = chip.dataset.removeFilter;
      if (key === "search" && controls.search) controls.search.value = "";
      if (key === "eventType" && controls.eventType) controls.eventType.value = "all";
      if (key === "severity" && controls.severity) controls.severity.value = "all";
      if (key === "period") {
        if (controls.dateMode) controls.dateMode.value = "";
        if (controls.specificDate) {
          controls.specificDate.value = "";
          controls.specificDate.hidden = true;
        }
      }
      if (key === "date") {
        if (controls.dateFrom) controls.dateFrom.value = "";
        if (controls.dateTo) controls.dateTo.value = "";
      }
      updateSearchClearButton();
      applyLogFilters();
    });
  });
}

let currentLogPage = 1;
let currentLogPageSize = 10;

function pageTokens(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, index) => index + 1);
  const pages = new Set([1, total, current, current - 1, current + 1]);
  if (current <= 3) [2, 3, 4].forEach((page) => pages.add(page));
  if (current >= total - 2) [total - 3, total - 2, total - 1].forEach((page) => pages.add(page));
  const sorted = Array.from(pages).filter((page) => page >= 1 && page <= total).sort((a, b) => a - b);
  const tokens = [];
  sorted.forEach((page, index) => {
    if (index && page - sorted[index - 1] > 1) tokens.push("ellipsis");
    tokens.push(page);
  });
  return tokens;
}

function renderLogPagination(matchCount) {
  const summary = document.getElementById("logPageSummary");
  const buttons = document.getElementById("logPageButtons");
  const jump = document.getElementById("logPageJump");
  const totalPages = Math.max(1, Math.ceil(matchCount / currentLogPageSize));
  currentLogPage = Math.min(Math.max(1, currentLogPage), totalPages);

  if (summary) {
    const first = matchCount ? (currentLogPage - 1) * currentLogPageSize + 1 : 0;
    const last = Math.min(currentLogPage * currentLogPageSize, matchCount);
    summary.textContent = `Showing ${first}–${last} of ${matchCount}`;
  }
  if (jump) {
    jump.max = String(totalPages);
    jump.placeholder = `1–${totalPages}`;
  }
  if (!buttons) return totalPages;

  const pageButton = (page, label, extra = "") =>
    `<button type="button" class="system-log-page-button" data-log-page="${page}" aria-label="${label}" ${page === currentLogPage ? 'aria-current="page"' : ""} ${extra}>${label}</button>`;
  const tokens = pageTokens(currentLogPage, totalPages).map((token) =>
    token === "ellipsis"
      ? '<span class="system-log-page-ellipsis" aria-hidden="true">…</span>'
      : pageButton(token, String(token), token === currentLogPage ? "disabled" : "")
  ).join("");

  buttons.innerHTML = [
    pageButton(Math.max(1, currentLogPage - 1), "‹", currentLogPage === 1 ? "disabled" : ""),
    tokens,
    pageButton(Math.min(totalPages, currentLogPage + 1), "›", currentLogPage === totalPages ? "disabled" : "")
  ].join("");
  return totalPages;
}

function applyLogFilters(showAppliedState = true, keepPage = false) {
  const tbody = document.getElementById("logTableBody");
  if (!tbody) return;
  if (!keepPage) currentLogPage = 1;

  const filters = getAppliedLogFilters();
  const search = filters.search.toLowerCase();
  const from = filters.dateFrom ? new Date(`${filters.dateFrom}T00:00:00`) : null;
  const to = filters.dateTo ? new Date(`${filters.dateTo}T23:59:59.999`) : null;
  const rows = Array.from(tbody.querySelectorAll("tr[data-event-type]"));
  const matchingRows = [];

  rows.forEach((row) => {
    const type = row.dataset.eventType;
    const rawTime = row.dataset.logTime;
    const time = new Date(rawTime);
    const logTimeIsValid = !Number.isNaN(time.getTime());
    const matchesEvent = filters.eventType === "all" || type === filters.eventType;
    const matchesSeverity = filters.severity === "all" ||
      (row.dataset.severity || "").toLowerCase() === filters.severity;
    const matchesPeriod = !filters.dateMode ||
      typeof matchesDateFilter !== "function" ||
      matchesDateFilter(rawTime, filters.dateMode, filters.specificDate);
    const matchesFrom = !from || (logTimeIsValid && time >= from);
    const matchesTo = !to || (logTimeIsValid && time <= to);
    const searchableText = `${row.dataset.searchText || ""} ${row.textContent}`.toLowerCase();
    const matchesSearch = !search || searchableText.includes(search);
    const matches = matchesEvent && matchesSeverity && matchesPeriod && matchesFrom && matchesTo && matchesSearch;
    row.dataset.filterMatch = matches ? "true" : "false";
    if (matches) matchingRows.push(row);
  });

  const visibleCount = matchingRows.length;
  renderLogPagination(visibleCount);
  const pageStart = (currentLogPage - 1) * currentLogPageSize;
  matchingRows.forEach((row, index) => {
    row.hidden = index < pageStart || index >= pageStart + currentLogPageSize;
  });

  let emptyRow = tbody.querySelector(".log-filter-empty");
  if (rows.length > 0 && visibleCount === 0) {
    if (!emptyRow) {
      emptyRow = document.createElement("tr");
      emptyRow.className = "log-filter-empty";
      emptyRow.innerHTML = '<td colspan="3" class="empty-state">No system log entries match the active filters.</td>';
      tbody.appendChild(emptyRow);
    }
    emptyRow.hidden = false;
  } else if (emptyRow) {
    emptyRow.hidden = true;
  }

  renderActiveLogFilters(filters);

  const count = document.getElementById("activeLogFilterCount");
  const activeCount = [
    filters.search,
    filters.eventType !== "all",
    filters.severity !== "all",
    Boolean(filters.dateMode),
    Boolean(filters.dateFrom || filters.dateTo)
  ].filter(Boolean).length;
  if (count) {
    count.textContent = `${activeCount} Active`;
    count.classList.toggle("has-active", activeCount > 0);
  }

  const shouldMarkApplied = Boolean(showAppliedState) && (activeCount > 0 || showAppliedState === "explicit");
  const applyLabel = document.getElementById("applyLogFiltersLabel");
  if (applyLabel) applyLabel.textContent = shouldMarkApplied ? "Applied" : "Apply";
  const applyButton = document.getElementById("applyLogFilters");
  if (applyButton) applyButton.classList.toggle("is-applied", shouldMarkApplied);
}

function clearLogFilters() {
  const controls = getLogFilterControls();
  if (controls.search) controls.search.value = "";
  if (controls.eventType) controls.eventType.value = "all";
  if (controls.severity) controls.severity.value = "all";
  if (controls.dateMode) controls.dateMode.value = "";
  if (controls.specificDate) {
    controls.specificDate.value = "";
    controls.specificDate.hidden = true;
  }
  if (controls.dateFrom) controls.dateFrom.value = "";
  if (controls.dateTo) controls.dateTo.value = "";
  updateSearchClearButton();
  applyLogFilters();
}

function wireLogFilters() {
  const controls = getLogFilterControls();
  const apply = document.getElementById("applyLogFilters");
  const clearAll = document.getElementById("clearLogFilters");
  const clearSearch = document.getElementById("clearLogSearch");
  const exportButton = document.getElementById("exportLogsCsv");

  const filterInputs = [
    controls.search,
    controls.eventType,
    controls.severity,
    controls.dateMode,
    controls.specificDate,
    controls.dateFrom,
    controls.dateTo
  ];

  filterInputs.forEach((input) => {
    if (!input) return;
    input.addEventListener("input", () => {
      updateSearchClearButton();
      markLogFiltersPending();
    });
    input.addEventListener("change", () => {
      updateSearchClearButton();
      markLogFiltersPending();
    });
  });

  if (controls.search) {
    controls.search.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        applyLogFilters();
      }
    });
  }

  if (apply) apply.addEventListener("click", () => applyLogFilters("explicit"));
  if (clearAll) clearAll.addEventListener("click", clearLogFilters);
  if (exportButton) exportButton.addEventListener("click", exportVisibleLogsCsv);
  const pagination = document.getElementById("logPagination");
  const pageSize = document.getElementById("logPageSize");
  const pageJump = document.getElementById("logPageJump");
  const goToPage = document.getElementById("goToLogPage");
  if (pagination) {
    pagination.addEventListener("click", (event) => {
      const pageButton = event.target.closest("[data-log-page]");
      if (pageButton && !pageButton.disabled) {
        currentLogPage = Number(pageButton.dataset.logPage) || 1;
        applyLogFilters(false, true);
        return;
      }
      if (event.target.closest("#goToLogPage")) {
        const requested = Number(document.getElementById("logPageJump").value);
        if (Number.isInteger(requested) && requested >= 1 && requested <= totalLogPages()) {
          currentLogPage = requested;
          applyLogFilters(false, true);
        }
      }
    });
  }
  if (pageJump && goToPage) {
    pageJump.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        goToPage.click();
      }
    });
  }
  if (pageSize) {
    pageSize.addEventListener("change", () => {
      currentLogPageSize = Number(pageSize.value) || 10;
      currentLogPage = 1;
      applyLogFilters(false, true);
    });
  }
  if (clearSearch && controls.search) {
    clearSearch.addEventListener("click", () => {
      controls.search.value = "";
      updateSearchClearButton();
      applyLogFilters();
      controls.search.focus();
    });
  }

  if (typeof wireDateFilterControls === "function") {
    wireDateFilterControls(
      controls.dateMode,
      controls.specificDate,
      applyLogFilters
    );
  }
  updateSearchClearButton();
}

function totalLogPages() {
  const matched = document.querySelectorAll('#logTableBody tr[data-event-type][data-filter-match="true"]').length;
  return Math.max(1, Math.ceil(matched / currentLogPageSize));
}

function csvCell(value) {
  let text = String(value == null ? "" : value).replace(/[\r\n]+/g, " ");
  // Prevent spreadsheet software from interpreting exported text as a formula.
  if (/^\s*[=+@-]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function exportVisibleLogsCsv() {
  const tbody = document.getElementById("logTableBody");
  if (!tbody) return;
  const visibleRows = Array.from(tbody.querySelectorAll('tr[data-event-type][data-filter-match="true"]'));
  const records = [["Timestamp", "Event Type", "Details & Message"]];
  visibleRows.forEach((row) => {
    records.push(Array.from(row.cells).slice(0, 3).map((cell) => cell.textContent.trim()));
  });
  const csv = "\uFEFF" + records.map((row) => row.map(csvCell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `luminagrid-system-logs-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function renderLogs() {
  const tbody = document.getElementById("logTableBody");
  try {
    if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
    const reports = await DataService.getFaultReports();
    const notifications = await DataService.getNotifications();
    const maintenance = await DataService.getMaintenanceRecords();
    const streetlights = await DataService.getStreetlights();
    let auditEntries = [];
    let auditReadFailed = false;
    try {
      auditEntries = await DataService.getAuditLogs();
    } catch (auditErr) {
      auditReadFailed = true;
      console.warn("Could not load admin audit entries:", auditErr);
    }
    const faultById = Object.fromEntries(reports.map(r => [r.fault_id, r]));
    const nodeById = Object.fromEntries(streetlights.map(s => [s.streetlight_id, s]));

    const logs = [];

    reports.forEach(r => {
      const node = nodeById[r.streetlight_id];
      const searchText = [
        r.fault_id, r.streetlight_id, r.severity, r.fault_type, r.description,
        node && node.node_id, node && node.pole_number, node && node.location
      ].filter(Boolean).join(" ");
      logs.push({
        time: r.detected_at,
        type: "Fault Detected",
        detail: `[${r.fault_type}] ${r.description} (Severity: ${r.severity})`,
        severity: r.severity || "",
        searchText
      });
      if (r.resolved_at) {
        logs.push({
          time: r.resolved_at,
          type: "Fault Resolved",
          detail: `Fault ${r.fault_id} marked as resolved.`,
          severity: r.severity || "",
          searchText
        });
      }
    });

    notifications.forEach(n => {
      const fault = n.fault_id ? faultById[n.fault_id] : null;
      const node = fault ? nodeById[fault.streetlight_id] : null;
      const nodeLabel = node
        ? (node.node_id ? `${node.node_id} (${node.pole_number || "—"})` : (node.pole_number || node.streetlight_id || "—"))
        : "—";
      const detail = n.notification_type === "Resolution"
        ? (fault && node
            ? `Fault ${fault.fault_id} at Node ${nodeLabel} has been resolved. The node is back online.`
            : (n.message || "Fault resolved. The node is back online."))
        : (fault && node
            ? `Fault detected at Node ${nodeLabel} — ${fault.fault_type}. ${fault.description || ''}`
            : (n.message || "Notification sent."));
      logs.push({
        time: n.sent_at,
        type: "Database Notification",
        detail,
        severity: (fault && fault.severity) || "",
        searchText: [
          n.fault_id, n.message, fault && fault.fault_id, fault && fault.streetlight_id,
          node && node.node_id, node && node.pole_number, node && node.location, detail
        ].filter(Boolean).join(" ")
      });
    });

    maintenance.forEach(m => {
      logs.push({
        time: m.repair_date,
        type: "Maintenance Activity",
        detail: `Repair status: ${m.repair_status}. Remarks: ${m.remarks}`,
        severity: "",
        searchText: [
          m.streetlight_id, m.node_id, m.pole_number, m.repair_status, m.remarks
        ].filter(Boolean).join(" ")
      });
    });

    auditEntries.forEach(entry => {
      const timestamp = Number(entry.timestamp);
      const time = Number.isFinite(timestamp)
        ? new Date(timestamp).toISOString()
        : entry.timestamp;
      const actorId = entry.actor_user_id ? `, ID ${entry.actor_user_id}` : "";
      const actor = `${entry.actor_name || "Unknown user"}${actorId} (${entry.actor_role || "unknown"})`;
      const detail = `${actor} ${entry.action || "updated"} ${String(entry.entity_type || "record").toLowerCase()} ${entry.entity_id || "—"}. ${entry.summary || ""}`.trim();
      logs.push({
        time,
        type: "Admin Audit",
        detail,
        severity: "",
        searchText: [
          entry.actor_name, entry.actor_user_id, entry.actor_role, entry.action,
          entry.entity_type, entry.entity_id, entry.summary, detail
        ].filter(Boolean).join(" ")
      });
    });

    if (auditReadFailed) {
      logs.push({
        time: new Date().toISOString(),
        type: "System Warning",
        detail: "Could not load admin audit entries. Check Firebase read rules for /audit_log.",
        severity: "medium",
        searchText: "audit_log permission read rules"
      });
    }

    // Sort descending by timestamp
    logs.sort((a, b) => new Date(b.time) - new Date(a.time));

    if (logs.length === 0) {
      tbody.innerHTML = `<tr><td colspan="3" class="empty-state">No system log entries found.</td></tr>`;
      applyLogFilters(false);
      return;
    }

    tbody.innerHTML = logs.map(l => `
      <tr data-event-type="${escapeHtml(l.type)}" data-log-time="${escapeHtml(l.time)}" data-severity="${escapeHtml(l.severity || "")}" data-search-text="${escapeHtml(l.searchText || l.detail)}">
        <td class="syslogs-time-cell">${formatDateTime(l.time)}</td>
        <td class="syslogs-type-cell"><span class="system-log-event-badge ${logEventClass(l.type)}">${escapeHtml(l.type)}</span></td>
        <td class="syslogs-detail-cell">${escapeHtml(l.detail)}</td>
      </tr>
    `).join("");

    applyLogFilters(false);
  } catch (err) {
    console.error("Failed to load system logs:", err);
    if (tbody) tbody.innerHTML = `<tr><td colspan="3" class="empty-state">Could not load system logs (${escapeHtml(err && err.message ? err.message : String(err))}).</td></tr>`;
    applyLogFilters(false);
  }
}

wireLogFilters();
renderLogs();
