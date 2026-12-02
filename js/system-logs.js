// ============================================================
// LuminaGrid — System Logs
// ============================================================

const currentRole = requireRole(["super", "admin"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

function logEventClass(type) {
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

function applyLogFilters(showAppliedState = true) {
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
    row.hidden = !matches;
    if (matches) visibleCount++;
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

async function renderLogs() {
  const tbody = document.getElementById("logTableBody");
  try {
    if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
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

    // Sort descending by timestamp
    logs.sort((a, b) => new Date(b.time) - new Date(a.time));

    if (logs.length === 0) {
      tbody.innerHTML = `<tr><td colspan="3" class="empty-state">No system log entries found.</td></tr>`;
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
  }
}

wireLogFilters();
renderLogs();
