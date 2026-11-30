// ============================================================
// LuminaGrid — Fault Records
// ============================================================

const currentRole = requireRole(["super", "electrician"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

let faultReportsPromise = null;
let streetlightsPromise = null;

function getFaultReports() {
  if (!faultReportsPromise) {
    faultReportsPromise = DataService.getFaultReports()
      .then(reports => {
        populateFaultFilterOptions(reports);
        return reports;
      })
      .catch(error => {
        faultReportsPromise = null;
        throw error;
      });
  }
  return faultReportsPromise;
}

function getHistoryStreetlights() {
  if (!streetlightsPromise) {
    streetlightsPromise = DataService.getStreetlights().catch(error => {
      streetlightsPromise = null;
      throw error;
    });
  }
  return streetlightsPromise;
}

function populateFaultFilterOptions(reports) {
  const typeFilter = document.getElementById("faultTypeFilter");
  const severityFilter = document.getElementById("severityFilter");
  const selectedType = typeFilter.value;
  const selectedSeverity = severityFilter.value;
  const faultTypes = [...new Set(reports.map(report => String(report.fault_type || "Unknown").trim()))]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  const severities = [...new Set(reports.map(report => String(report.severity || "").trim() || "__unspecified__"))]
    .sort((a, b) => {
      const priority = { Critical: 0, High: 1, Medium: 2, Low: 3, __unspecified__: 4 };
      return (priority[a] ?? 5) - (priority[b] ?? 5) || a.localeCompare(b);
    });

  typeFilter.innerHTML = `<option value="">All Fault Types</option>` +
    faultTypes.map(type => `<option value="${escapeHtml(type)}">${escapeHtml(type)}</option>`).join("");
  severityFilter.innerHTML = `<option value="">All Severities</option>` +
    severities.map(severity => {
      const label = severity === "__unspecified__" ? "Unspecified" : severity;
      return `<option value="${escapeHtml(severity)}">${escapeHtml(label)}</option>`;
    }).join("");

  typeFilter.value = faultTypes.includes(selectedType) ? selectedType : "";
  severityFilter.value = severities.includes(selectedSeverity) ? selectedSeverity : "";
}

async function renderFaultTable() {
  const statusFilter = document.getElementById("statusFilter").value;
  const searchQuery = (document.getElementById("faultSearch").value || "").toLowerCase().trim();
  const typeFilter = document.getElementById("faultTypeFilter").value;
  const severityFilter = document.getElementById("severityFilter").value;
  const dateFrom = document.getElementById("faultDateFrom").value;
  const dateTo = document.getElementById("faultDateTo").value;
  const [reports, streetlights] = await Promise.all([getFaultReports(), getHistoryStreetlights()]);
  const nodeById = Object.fromEntries(streetlights.map(s => [s.streetlight_id, s]));
  const filteredReports = reports.filter(report => {
    const node = nodeById[report.streetlight_id] || {};
    const reportType = String(report.fault_type || "Unknown").trim();
    const reportSeverity = String(report.severity || "").trim() || "__unspecified__";

    if (statusFilter && report.status !== statusFilter) return false;
    if (typeFilter && reportType !== typeFilter) return false;
    if (severityFilter && reportSeverity !== severityFilter) return false;

    const detectedAt = Date.parse(report.detected_at);
    if (dateFrom) {
      const start = new Date(dateFrom + "T00:00:00").getTime();
      if (!Number.isFinite(detectedAt) || detectedAt < start) return false;
    }
    if (dateTo) {
      const end = new Date(dateTo + "T00:00:00");
      if (!Number.isFinite(end.getTime())) return false;
      end.setDate(end.getDate() + 1);
      if (!Number.isFinite(detectedAt) || detectedAt >= end.getTime()) return false;
    }

    if (!searchQuery) return true;
    return [
      report.fault_id, report.fault_type, report.severity, report.status,
      report.description, report.detected_at, report.resolved_at,
      node.node_id, node.pole_number, node.location
    ].filter(Boolean).join(" ").toLowerCase().includes(searchQuery);
  });

  const tbody = document.getElementById("faultTableBody");
  document.getElementById("faultFilterCount").textContent =
    `Showing ${filteredReports.length} of ${reports.length} records`;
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
}

async function resolveFaultRecord(faultId) {
  await DataService.resolveFaultReport(faultId);
  faultReportsPromise = null;
  renderFaultTable();
}
window.resolveFaultRecord = resolveFaultRecord;

["statusFilter", "faultTypeFilter", "severityFilter", "faultDateFrom", "faultDateTo"]
  .forEach(id => document.getElementById(id).addEventListener("change", renderFaultTable));
document.getElementById("faultSearch").addEventListener("input", renderFaultTable);
document.getElementById("clearFaultFilters").addEventListener("click", () => {
  ["statusFilter", "faultTypeFilter", "severityFilter", "faultDateFrom", "faultDateTo", "faultSearch"]
    .forEach(id => { document.getElementById(id).value = ""; });
  return renderFaultTable();
});

renderFaultTable();
