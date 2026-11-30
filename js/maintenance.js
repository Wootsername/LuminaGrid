// ============================================================
// LuminaGrid — Maintenance Management
// Maintenance Electricians & Admins.
// ============================================================

const currentRole = requireRole(["super", "electrician"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

let maintenanceHistoryState = {
  records: [],
  nodeById: {},
  userById: {}
};

function getMaintenanceHistoryFilter() {
  return typeof document.querySelector === "function"
    ? document.querySelector(".maintenance-history-filter-select")
    : null;
}

function getMaintenanceDateKey(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")
  ].join("-");
}

function getMaintenanceElectricianName(record, userById) {
  return userById[record.user_id] || "Electrician";
}

function populateMaintenanceHistoryFilter(records, userById) {
  const filter = getMaintenanceHistoryFilter();
  if (!filter) return;

  const selectedValue = filter.value;
  const dateKeys = new Set();
  const electricianNames = new Set();
  records.forEach(record => {
    const dateKey = getMaintenanceDateKey(record.repair_date);
    if (dateKey) dateKeys.add(dateKey);
    electricianNames.add(getMaintenanceElectricianName(record, userById));
  });

  while (filter.firstChild) filter.removeChild(filter.firstChild);
  const allOption = document.createElement("option");
  allOption.value = "all";
  allOption.textContent = "All records";
  filter.appendChild(allOption);

  if (dateKeys.size) {
    const dateGroup = document.createElement("optgroup");
    dateGroup.label = "Repair date";
    Array.from(dateKeys).sort((a, b) => b.localeCompare(a)).forEach(dateKey => {
      const [year, month, day] = dateKey.split("-").map(Number);
      const dateLabel = new Date(year, month - 1, day).toLocaleDateString("en-PH", {
        year: "numeric",
        month: "short",
        day: "numeric"
      });
      const option = document.createElement("option");
      option.value = `date:${dateKey}`;
      option.textContent = dateLabel;
      dateGroup.appendChild(option);
    });
    filter.appendChild(dateGroup);
  }

  if (electricianNames.size) {
    const electricianGroup = document.createElement("optgroup");
    electricianGroup.label = "Electrician";
    Array.from(electricianNames).sort((a, b) => a.localeCompare(b)).forEach(name => {
      const option = document.createElement("option");
      option.value = `electrician:${name}`;
      option.textContent = name;
      electricianGroup.appendChild(option);
    });
    filter.appendChild(electricianGroup);
  }

  const selectedOptionExists = Array.from(filter.options).some(option => option.value === selectedValue);
  filter.value = selectedOptionExists ? selectedValue : "all";
}

function renderMaintenanceHistory() {
  const { records, nodeById, userById } = maintenanceHistoryState;
  const tbody = document.getElementById("maintenanceTableBody");
  if (records.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">No maintenance records logged yet.</td></tr>`;
    return;
  }

  const filter = getMaintenanceHistoryFilter();
  const filterValue = filter ? filter.value : "all";
  let visibleRecords = records;
  if (filterValue.indexOf("date:") === 0) {
    const dateKey = filterValue.slice("date:".length);
    visibleRecords = records.filter(record => getMaintenanceDateKey(record.repair_date) === dateKey);
  } else if (filterValue.indexOf("electrician:") === 0) {
    const electricianName = filterValue.slice("electrician:".length);
    visibleRecords = records.filter(record => getMaintenanceElectricianName(record, userById) === electricianName);
  }

  if (visibleRecords.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">No maintenance records match this filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = visibleRecords.map(record => {
    const node = nodeById[record.streetlight_id] || {};
    const electricianName = getMaintenanceElectricianName(record, userById);
    return `
      <tr>
        <td><strong>${escapeHtml(record.maintenance_id)}</strong></td>
        <td>${escapeHtml(node.node_id ? `${node.node_id} (${node.pole_number || "—"})` : (node.pole_number || record.streetlight_id || "—"))}</td>
        <td>${escapeHtml(electricianName)}</td>
        <td><span class="status-pill ${record.repair_status === 'Completed' ? 'resolved' : 'pending'}">${escapeHtml(record.repair_status)}</span></td>
        <td>${formatDateTime(record.repair_date)}</td>
        <td>${escapeHtml(record.remarks || "—")}</td>
      </tr>
    `;
  }).join("");
}

const maintenanceHistoryFilter = getMaintenanceHistoryFilter();
if (maintenanceHistoryFilter) {
  maintenanceHistoryFilter.addEventListener("change", renderMaintenanceHistory);
}

async function loadMaintenanceData() {
  const records = await DataService.getMaintenanceRecords();
  const streetlights = await DataService.getStreetlights();
  const users = await DataService.getUsers();

  const nodeById = Object.fromEntries(streetlights.map(s => [s.streetlight_id, s]));
  const userById = Object.fromEntries(users.map(u => [u.user_id, u.first_name + " " + u.last_name]));

  maintenanceHistoryState = { records, nodeById, userById };
  populateMaintenanceHistoryFilter(records, userById);
  renderMaintenanceHistory();

  // Populate pending repairs / unacknowledged faults
  const pendingFaults = await DataService.getFaultReports({ status: "Pending" });
  const pendingList = document.getElementById("pendingRepairsList");

  if (pendingFaults.length === 0) {
    pendingList.innerHTML = `<div class="empty-state">No pending fault alerts requiring maintenance.</div>`;
  } else {
    pendingList.innerHTML = pendingFaults.map(f => {
      const node = nodeById[f.streetlight_id] || {};
      return `
        <div class="maintenance-card">
          <div class="mc-info">
            <h4>${escapeHtml(node.node_id || node.pole_number || f.streetlight_id)} — ${escapeHtml(f.fault_type)}</h4>
            <p>${escapeHtml(node.location || node.barangay || "—")} | Severity: <strong>${escapeHtml(f.severity)}</strong> | Detected ${formatDateTime(f.detected_at)}</p>
          </div>
          <div class="mc-actions">
            <button class="btn btn-amber" style="padding:6px 12px; font-size:0.78rem;" onclick="quickAcknowledge(${htmlStringArgument(f.fault_id)}, ${htmlStringArgument(f.streetlight_id)})">${DataService.isAutomaticFaultType(f.fault_type) ? 'Log Maintenance' : 'Acknowledge & Resolve'}</button>
            ${DataService.isAutomaticFaultType(f.fault_type) ? '<p>Automatic fault — resolves when telemetry confirms recovery.</p>' : ''}
          </div>
        </div>
      `;
    }).join("");
  }

  // Populate dropdown in modal
  const select = document.getElementById("mStreetlightSelect");
  // Firebase streetlight records may not carry node_id / location — fall back
  // the same way the rest of the app does (node_id -> pole_number ->
  // streetlight_id, location -> barangay) so no "undefined" is rendered.
  select.innerHTML = streetlights.map(s => `<option value="${escapeHtml(s.streetlight_id)}">${escapeHtml(s.node_id ? `${s.node_id} (${s.pole_number || "—"})` : (s.pole_number || s.streetlight_id || "—"))} - ${escapeHtml(s.location || s.barangay || "—")}</option>`).join("");
}

async function quickAcknowledge(faultId, streetlightId) {
  const currentUserId = sessionStorage.getItem("luminagrid_user_id") || "u002";
  const fault = (await DataService.getFaultReports()).find(f => f.fault_id === faultId);
  if (!fault) return;
  const automatic = DataService.isAutomaticFaultType(fault.fault_type);
  if (!automatic) await DataService.resolveFaultReport(faultId);
  await DataService.addMaintenanceRecord({
    fault_id: faultId,
    streetlight_id: streetlightId,
    user_id: currentUserId,
    repair_status: "Completed",
    repair_date: new Date().toISOString(),
    remarks: automatic ? "Maintenance logged; awaiting automatic telemetry recovery." : "Quick repair resolution logged from dashboard."
  });
  loadMaintenanceData();
}
window.quickAcknowledge = quickAcknowledge;

// Modal logic
const modal = document.getElementById("maintenanceModal");
document.getElementById("newLogBtn").addEventListener("click", () => modal.classList.add("open"));
document.getElementById("cancelMaintBtn").addEventListener("click", () => modal.classList.remove("open"));

document.getElementById("maintenanceForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const currentUserId = sessionStorage.getItem("luminagrid_user_id") || "u002";
  await DataService.addMaintenanceRecord({
    streetlight_id: document.getElementById("mStreetlightSelect").value,
    user_id: currentUserId,
    repair_status: document.getElementById("mRepairStatus").value,
    repair_date: new Date().toISOString(),
    remarks: document.getElementById("mRemarks").value
  });
  modal.classList.remove("open");
  e.target.reset();
  loadMaintenanceData();
});

loadMaintenanceData();
