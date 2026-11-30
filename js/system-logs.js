// ============================================================
// LuminaGrid — System Logs
// ============================================================

const currentRole = requireRole(["super", "admin"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

function logEventClass(type) {
  if (type === "Fault Resolved") return "resolved";
  if (type === "GSM Alert Dispatch") return "dispatch";
  if (type === "Fault Detected") return "detected";
  if (type === "System Warning") return "warning";
  return "neutral";
}

function getLogFilterControls() {
  return {
    search: document.getElementById("logSearch"),
    eventType: document.getElementById("logEventType"),
    severity: document.getElementById("logSeverity"),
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
    dateFrom: controls.dateFrom ? controls.dateFrom.value : "",
    dateTo: controls.dateTo ? controls.dateTo.value : ""
  };
}

function applyLogFilters() {
  const tbody = document.getElementById("logTableBody");
  if (!tbody) return;

  const filters = getAppliedLogFilters();
  const search = filters.search.toLowerCase();
  const from = filters.dateFrom ? new Date(`${filters.dateFrom}T00:00:00`) : null;
  const to = filters.dateTo ? new Date(`${filters.dateTo}T23:59:59.999`) : null;
  const rows = Array.from(tbody.querySelectorAll("tr[data-event-type]"));
  let visibleCount = 0;
  rows.forEach((row) => {
    const type = row.dataset.eventType;
    const time = new Date(row.dataset.logTime);
    const logTimeIsValid = !Number.isNaN(time.getTime());
    const matchesEvent = filters.eventType === "all" || type === filters.eventType;
    const matchesSeverity = filters.severity === "all" ||
      row.dataset.severity.toLowerCase() === filters.severity;
    const matchesFrom = !from || (logTimeIsValid && time >= from);
    const matchesTo = !to || (logTimeIsValid && time <= to);
    const searchableText = `${row.dataset.searchText || ""} ${row.textContent}`.toLowerCase();
    const matchesSearch = !search || searchableText.includes(search);
    const matches = matchesEvent && matchesSeverity && matchesFrom && matchesTo && matchesSearch;
    row.hidden = !matches;
    if (matches) visibleCount++;
  });

  let emptyRow = tbody.querySelector(".log-filter-empty");
  if (rows.length > 0 && visibleCount === 0) {
    if (!emptyRow) {
      emptyRow = document.createElement("tr");
      emptyRow.className = "log-filter-empty";
      emptyRow.innerHTML = '<td colspan="3" class="empty-state">No events match this filter.</td>';
      tbody.appendChild(emptyRow);
    }
    emptyRow.hidden = false;
  } else if (emptyRow) {
    emptyRow.hidden = true;
  }

  renderActiveLogFilters(filters);
  const count = document.getElementById("activeLogFilterCount");
  if (count) {
    const activeCount = [
      filters.search,
      filters.eventType !== "all",
      filters.severity !== "all",
      Boolean(filters.dateFrom || filters.dateTo)
    ].filter(Boolean).length;
    count.textContent = `${activeCount} Active`;
  }
  const applyLabel = document.getElementById("applyLogFiltersLabel");
  if (applyLabel) applyLabel.textContent = "Applied";
  const applyButton = document.getElementById("applyLogFilters");
  if (applyButton) applyButton.classList.add("is-applied");
}

function renderActiveLogFilters(filters) {
  const strip = document.getElementById("activeLogFilters");
  if (!strip) return;

  const active = [];
  if (filters.search) active.push(["search", `Search: ${filters.search}`]);
  if (filters.eventType !== "all") active.push(["eventType", `Event Type: ${filters.eventType}`]);
  if (filters.severity !== "all") active.push(["severity", `Severity: ${filters.severity}`]);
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
      if (key === "search") controls.search.value = "";
      if (key === "eventType") controls.eventType.value = "all";
      if (key === "severity") controls.severity.value = "all";
      if (key === "date") {
        controls.dateFrom.value = "";
        controls.dateTo.value = "";
      }
      updateSearchClearButton();
      applyLogFilters();
    });
  });
}

function updateSearchClearButton() {
  const search = document.getElementById("logSearch");
  const clear = document.getElementById("clearLogSearch");
  if (search && clear) clear.hidden = !search.value;
}

function markLogFiltersPending() {
  const label = document.getElementById("applyLogFiltersLabel");
  const apply = document.getElementById("applyLogFilters");
  if (label) label.textContent = "Apply";
  if (apply) apply.classList.remove("is-applied");
}

function clearLogFilters() {
  const controls = getLogFilterControls();
  controls.search.value = "";
  controls.eventType.value = "all";
  controls.severity.value = "all";
  controls.dateFrom.value = "";
  controls.dateTo.value = "";
  updateSearchClearButton();
  applyLogFilters();
}

function wireLogFilters() {
  const controls = getLogFilterControls();
  const apply = document.getElementById("applyLogFilters");
  const clearAll = document.getElementById("clearLogFilters");
  const clearSearch = document.getElementById("clearLogSearch");
  const filterInputs = [controls.search, controls.eventType, controls.severity, controls.dateFrom, controls.dateTo];
  filterInputs.forEach((input) => {
    if (!input) return;
    input.addEventListener("input", updateSearchClearButton);
    input.addEventListener("change", updateSearchClearButton);
    input.addEventListener("input", markLogFiltersPending);
    input.addEventListener("change", markLogFiltersPending);
  });
  if (apply) apply.addEventListener("click", applyLogFilters);
  if (clearAll) clearAll.addEventListener("click", clearLogFilters);
  if (clearSearch) {
    clearSearch.addEventListener("click", () => {
      controls.search.value = "";
      updateSearchClearButton();
      applyLogFilters();
      controls.search.focus();
    });
  }
}

async function renderLogs() {
  const reports = await DataService.getFaultReports();
  const notifications = await DataService.getNotifications();
  const maintenance = await DataService.getMaintenanceRecords();
  const streetlights = await DataService.getStreetlights();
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
      severity: r.severity,
      searchText
    });
    if (r.resolved_at) {
      logs.push({
        time: r.resolved_at,
        type: "Fault Resolved",
        detail: `Fault ${r.fault_id} marked as resolved.`,
        severity: r.severity,
        searchText
      });
    }
  });

  notifications.forEach(n => {
    const fault = n.fault_id ? faultById[n.fault_id] : null;
    const node = fault ? nodeById[fault.streetlight_id] : null;
    // Derive from live fault + node data so the dispatch log always shows the
    // node's current identity. Resolution notices read "resolved / back online";
    // Fault Alerts read "Fault detected...". Fall back to the stored message
    // when the source record is missing.
    // Firebase streetlight records have no node_id — apply the established
    // fallback (node_id -> pole_number -> streetlight_id -> "—") and only
    // append "(P-00x)" when a real node_id exists, so the log never renders
    // "Node undefined" or a duplicated "P-003 (P-003)" label.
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
      type: "GSM Alert Dispatch",
      detail,
      severity: fault && fault.severity,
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

  // Sort descending by timestamp
  logs.sort((a, b) => new Date(b.time) - new Date(a.time));

  const tbody = document.getElementById("logTableBody");
  if (logs.length === 0) {
    tbody.innerHTML = `<tr><td colspan="3" class="empty-state">No system log entries found.</td></tr>`;
    return;
  }

  tbody.innerHTML = logs.map(l => `
    <tr data-event-type="${escapeHtml(l.type)}" data-log-time="${escapeHtml(l.time)}" data-severity="${escapeHtml(l.severity || "")}" data-search-text="${escapeHtml(l.searchText || l.detail)}">
      <td style="font-family:var(--font-mono); font-size:0.8rem; color:var(--gray-500);">${formatDateTime(l.time)}</td>
      <td><span class="system-log-event-badge ${logEventClass(l.type)}">${escapeHtml(l.type)}</span></td>
      <td>${escapeHtml(l.detail)}</td>
    </tr>
  `).join("");
  applyLogFilters();
}

wireLogFilters();
renderLogs();
