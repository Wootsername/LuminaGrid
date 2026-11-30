// ============================================================
// LuminaGrid — Fault Records
// ============================================================

const currentRole = requireRole(["super", "electrician"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

async function renderFaultTable() {
  const tbody = document.getElementById("faultTableBody");
  try {
    if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
    const statusFilter = document.getElementById("statusFilter").value;
    const searchQuery = (document.getElementById("faultSearch").value || "").toLowerCase().trim();
    const dateMode = (document.getElementById("faultDateFilter") && document.getElementById("faultDateFilter").value) || "";
    const specificDate = (document.getElementById("faultSpecificDate") && document.getElementById("faultSpecificDate").value) || "";
    const reports = await DataService.getFaultReports({ status: statusFilter });
    const streetlights = await DataService.getStreetlights();
    const nodeById = Object.fromEntries(streetlights.map(s => [s.streetlight_id, s]));
    const filteredReports = reports.filter(report => {
      if (typeof matchesDateFilter === "function" && !matchesDateFilter(report.detected_at, dateMode, specificDate)) {
        return false;
      }
      if (!searchQuery) return true;
      const node = nodeById[report.streetlight_id] || {};
      return [report.fault_id, report.fault_type, report.severity, node.node_id, node.pole_number, node.location]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(searchQuery);
    });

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
    if (tbody) tbody.innerHTML = `<tr><td colspan="8" class="empty-state">Could not load fault records (${escapeHtml(err && err.message ? err.message : String(err))}).</td></tr>`;
  }
}

async function resolveFaultRecord(faultId) {
  await DataService.resolveFaultReport(faultId);
  renderFaultTable();
}
window.resolveFaultRecord = resolveFaultRecord;

document.getElementById("statusFilter").addEventListener("change", renderFaultTable);
document.getElementById("faultSearch").addEventListener("input", renderFaultTable);
if (typeof wireDateFilterControls === "function") {
  wireDateFilterControls(
    document.getElementById("faultDateFilter"),
    document.getElementById("faultSpecificDate"),
    renderFaultTable
  );
}

renderFaultTable();
