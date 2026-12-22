// ============================================================
// LuminaGrid — Fault Records
// ============================================================

const currentRole = requireRole(["super", "electrician"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

const UNSPECIFIED_SEVERITY = "Unspecified";

function getEl(id) {
  return document.getElementById(id);
}

function normalizeSeverity(value) {
  const text = String(value ?? "").trim();
  return text || UNSPECIFIED_SEVERITY;
}

function populateSelectOptions(selectEl, defaultLabel, values) {
  if (!selectEl) return;
  const previous = selectEl.value || "";
  const unique = [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  selectEl.innerHTML = `<option value="">${escapeHtml(defaultLabel)}</option>` +
    unique.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("");
  if (previous && unique.includes(previous)) {
    selectEl.value = previous;
  }
}

function reportDayKey(iso) {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (!Number.isFinite(parsed.getTime())) return "";
  return typeof _manilaDayString === "function"
    ? _manilaDayString(parsed)
    : parsed.toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
}

function updateClearButtonState(hasActiveFilters) {
  const clearBtn = getEl("clearFaultFilters");
  if (clearBtn && clearBtn.classList) {
    if (hasActiveFilters) clearBtn.classList.add("is-active");
    else clearBtn.classList.remove("is-active");
  }
}

async function renderFaultTable() {
  const tbody = getEl("faultTableBody");
  const countEl = getEl("faultFilterCount");
  try {
    if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
    const statusFilter = (getEl("statusFilter") && getEl("statusFilter").value) || "";
    const faultTypeFilter = (getEl("faultTypeFilter") && getEl("faultTypeFilter").value) || "";
    const severityFilter = (getEl("severityFilter") && getEl("severityFilter").value) || "";
    const dateFrom = (getEl("faultDateFrom") && getEl("faultDateFrom").value) || "";
    const dateTo = (getEl("faultDateTo") && getEl("faultDateTo").value) || "";
    const searchQuery = ((getEl("faultSearch") && getEl("faultSearch").value) || "").toLowerCase().trim();
    const dateMode = (getEl("faultDateFilter") && getEl("faultDateFilter").value) || "";
    const specificDate = (getEl("faultSpecificDate") && getEl("faultSpecificDate").value) || "";

    const allReports = await DataService.getFaultReports();
    const streetlights = await DataService.getStreetlights();
    const nodeById = Object.fromEntries(streetlights.map(s => [s.streetlight_id, s]));

    populateSelectOptions(
      getEl("faultTypeFilter"),
      "All Fault Types",
      allReports.map(r => String(r.fault_type ?? "").trim()).filter(Boolean)
    );
    populateSelectOptions(
      getEl("severityFilter"),
      "All Severities",
      allReports.map(r => normalizeSeverity(r.severity))
    );

    const activeFaultType = (getEl("faultTypeFilter") && getEl("faultTypeFilter").value) || faultTypeFilter;
    const activeSeverity = (getEl("severityFilter") && getEl("severityFilter").value) || severityFilter;

    const hasActiveFilters = Boolean(
      statusFilter || activeFaultType || activeSeverity || dateFrom || dateTo || searchQuery || dateMode
    );
    updateClearButtonState(hasActiveFilters);

    const filteredReports = allReports.filter(report => {
      if (statusFilter && report.status !== statusFilter) return false;
      if (activeFaultType && String(report.fault_type ?? "").trim() !== activeFaultType) return false;
      if (activeSeverity && normalizeSeverity(report.severity) !== activeSeverity) return false;
      if (dateMode && typeof matchesDateFilter === "function" && !matchesDateFilter(report.detected_at, dateMode, specificDate)) {
        return false;
      }
      if (dateFrom || dateTo) {
        const day = reportDayKey(report.detected_at);
        if (!day) return false;
        if (dateFrom && day < dateFrom) return false;
        if (dateTo && day > dateTo) return false;
      }
      if (!searchQuery) return true;
      const node = nodeById[report.streetlight_id] || {};
      return [report.fault_id, report.fault_type, report.severity, report.description, node.node_id, node.pole_number, node.location]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(searchQuery);
    });

    if (countEl) {
      countEl.textContent = `Showing ${filteredReports.length} of ${allReports.length} records`;
    }

    if (filteredReports.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-state">No fault records found.</td></tr>`;
      return;
    }

    tbody.innerHTML = filteredReports.map(r => {
      const node = nodeById[r.streetlight_id] || {};
      const nodeLabel = node.node_id ? `${node.node_id} (${node.pole_number})` : (node.pole_number || r.streetlight_id);

      return `
        <tr>
          <td><strong>${escapeHtml(r.fault_id)}</strong></td>
          <td>${escapeHtml(nodeLabel)}</td>
          <td>${escapeHtml(r.fault_type)}</td>
          <td><span class="severity-badge severity-${escapeHtml(String(r.severity ?? "").toLowerCase())}">${escapeHtml(r.severity || "—")}</span></td>
          <td><span class="status-pill ${r.status === 'Resolved' ? 'resolved' : 'pending'}">${escapeHtml(r.status)}</span></td>
          <td>${formatDateTime(r.detected_at)}</td>
          <td>${formatDateTime(r.resolved_at)}</td>
          <td>
            ${r.status === 'Pending' ? (DataService.isAutomaticFaultType(r.fault_type) ? 'Automatic fault — resolves when telemetry confirms recovery.' : `<button class="history-resolve-btn" onclick="resolveFaultRecord(${htmlStringArgument(r.fault_id)})">Resolve</button>`) : '—'}
          </td>
        </tr>
      `;
    }).join("");
  } catch (err) {
    console.error("Failed to load fault records:", err);
    if (countEl) countEl.textContent = "Unable to load records";
    if (tbody) tbody.innerHTML = `<tr><td colspan="8" class="empty-state">Could not load fault records (${escapeHtml(err && err.message ? err.message : String(err))}).</td></tr>`;
  }
}

async function resolveFaultRecord(faultId) {
  await DataService.resolveFaultReport(faultId);
  renderFaultTable();
}
window.resolveFaultRecord = resolveFaultRecord;

function clearFaultFilters() {
  ["statusFilter", "faultTypeFilter", "severityFilter", "faultDateFrom", "faultDateTo", "faultSearch", "faultDateFilter", "faultSpecificDate"].forEach(id => {
    const el = getEl(id);
    if (el) el.value = "";
  });
  const specificDateEl = getEl("faultSpecificDate");
  if (specificDateEl) specificDateEl.hidden = true;
  return renderFaultTable();
}

["statusFilter", "faultTypeFilter", "severityFilter", "faultDateFrom", "faultDateTo"].forEach(id => {
  const el = getEl(id);
  if (el) el.addEventListener("change", renderFaultTable);
});
const faultSearchEl = getEl("faultSearch");
if (faultSearchEl) faultSearchEl.addEventListener("input", renderFaultTable);
const clearFaultFiltersEl = getEl("clearFaultFilters");
if (clearFaultFiltersEl) clearFaultFiltersEl.addEventListener("click", clearFaultFilters);
if (typeof wireDateFilterControls === "function") {
  wireDateFilterControls(
    getEl("faultDateFilter"),
    getEl("faultSpecificDate"),
    renderFaultTable
  );
}

renderFaultTable();
