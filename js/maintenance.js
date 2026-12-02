// ============================================================
// LuminaGrid — Maintenance Management
// Maintenance Electricians & Admins.
// ============================================================

const currentRole = requireRole(["super", "electrician"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

async function loadMaintenanceData() {
  const tbody = document.getElementById("maintenanceTableBody");
  const pendingList = document.getElementById("pendingRepairsList");
  try {
    if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
    const records = await DataService.getMaintenanceRecords();
    const streetlights = await DataService.getStreetlights();
    let users = [];
    try {
      users = await DataService.getUsers();
    } catch (_) {
      users = [];
    }

    const nodeById = Object.fromEntries(streetlights.map(s => [s.streetlight_id, s]));
    const userById = Object.fromEntries(users.map(u => [u.user_id, u.first_name + " " + u.last_name]));

    // Populate history table
    const dateMode = (document.getElementById("maintDateFilter") && document.getElementById("maintDateFilter").value) || "";
    const specificDate = (document.getElementById("maintSpecificDate") && document.getElementById("maintSpecificDate").value) || "";
    const statusFilter = (document.getElementById("maintStatusFilter") && document.getElementById("maintStatusFilter").value) || "all";
    const filteredRecords = records.filter(r => {
      if (statusFilter !== "all" && r.repair_status !== statusFilter) return false;
      return typeof matchesDateFilter !== "function" || matchesDateFilter(r.repair_date, dateMode, specificDate);
    });
    _maintenanceRecordsCache = records;
    if (filteredRecords.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">No maintenance records found.</td></tr>`;
    } else {
      tbody.innerHTML = filteredRecords.map(r => {
        const node = nodeById[r.streetlight_id] || {};
        const electricianName = userById[r.user_id] || "Electrician";
        return `
          <tr>
            <td><strong>${escapeHtml(r.maintenance_id)}</strong></td>
            <td>${escapeHtml(node.node_id ? `${node.node_id} (${node.pole_number || "—"})` : (node.pole_number || r.streetlight_id || "—"))}</td>
            <td>${escapeHtml(electricianName)}</td>
            <td><span class="status-pill ${r.repair_status === 'Completed' ? 'resolved' : 'pending'}">${escapeHtml(r.repair_status)}</span></td>
            <td>${formatDateTime(r.repair_date)}</td>
            <td>${escapeHtml(r.remarks || "—")}</td>
            <td><button type="button" class="link-btn" onclick="openEditMaintenance(${htmlStringArgument(r.maintenance_id)})">Edit</button></td>
          </tr>
        `;
      }).join("");
    }

    // Populate pending repairs / unacknowledged faults
    const pendingFaults = await DataService.getFaultReports({ status: "Pending" });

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

    // Populate dropdowns in modal
    const select = document.getElementById("mStreetlightSelect");
    select.innerHTML = streetlights.map(s => `<option value="${escapeHtml(s.streetlight_id)}">${escapeHtml(s.node_id ? `${s.node_id} (${s.pole_number || "—"})` : (s.pole_number || s.streetlight_id || "—"))} - ${escapeHtml(s.location || s.barangay || "—")}</option>`).join("");

    const faultSelect = document.getElementById("mFaultSelect");
    if (faultSelect) {
      faultSelect.innerHTML = `<option value="">General maintenance (no fault)</option>` + pendingFaults.map(f => {
        const node = nodeById[f.streetlight_id] || {};
        const label = node.node_id || node.pole_number || f.streetlight_id;
        return `<option value="${escapeHtml(f.fault_id)}" data-sid="${escapeHtml(f.streetlight_id)}">${escapeHtml(f.fault_id)} — ${escapeHtml(label)} (${escapeHtml(f.fault_type)})</option>`;
      }).join("");
    }
  } catch (err) {
    console.error("Failed to load maintenance data:", err);
    const msg = escapeHtml(err && err.message ? err.message : String(err));
    if (pendingList) pendingList.innerHTML = `<div class="empty-state">Could not load assigned repairs (${msg}).</div>`;
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="empty-state">Could not load maintenance records (${msg}).</td></tr>`;
  }
}

let _maintenanceRecordsCache = [];
let _editingMaintId = null;
let _savingMaint = false;
let _savingEditMaint = false;
let _quickAckBusy = false;

function showMaintToast(message, options = {}) {
  if (typeof showLuminaToast === "function") {
    const opts = typeof options === "string" ? { type: options } : { ...options };
    if (!opts.title) opts.title = "Maintenance";
    return showLuminaToast(message, opts);
  }
  if (typeof document.createElement !== "function" || !document.body) return;
  const toast = document.createElement("div");
  toast.className = "lumina-toast";
  toast.setAttribute("role", "status");
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 4800);
}

function setMaintError(elId, message) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.textContent = message || "";
  el.hidden = !message;
}

function openEditMaintenance(maintenanceId) {
  const rec = _maintenanceRecordsCache.find(r => r.maintenance_id === maintenanceId);
  if (!rec) return;
  _editingMaintId = maintenanceId;
  setMaintError("editMaintError", "");
  const subtitle = document.getElementById("editMaintSubtitle");
  if (subtitle) subtitle.textContent = `Editing record ${maintenanceId}`;
  const statusEl = document.getElementById("editMaintStatus");
  if (statusEl) statusEl.value = rec.repair_status || "In Progress";
  const remarksEl = document.getElementById("editMaintRemarks");
  if (remarksEl) remarksEl.value = rec.remarks || "";
  const editModal = document.getElementById("editMaintModal");
  if (editModal) editModal.classList.add("open");
}
window.openEditMaintenance = openEditMaintenance;

async function quickAcknowledge(faultId, streetlightId) {
  if (_quickAckBusy) return;
  _quickAckBusy = true;
  try {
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
    showMaintToast("Maintenance record logged.");
    await loadMaintenanceData();
  } catch (err) {
    console.error("Quick acknowledge failed:", err);
    if (typeof alert === "function") alert("Could not log maintenance: " + (err && err.message ? err.message : String(err)));
  } finally {
    _quickAckBusy = false;
  }
}
window.quickAcknowledge = quickAcknowledge;

// Modal logic
const modal = document.getElementById("maintenanceModal");
document.getElementById("newLogBtn").addEventListener("click", () => {
  setMaintError("maintFormError", "");
  modal.classList.add("open");
});
document.getElementById("cancelMaintBtn").addEventListener("click", () => modal.classList.remove("open"));

const faultSelectEl = document.getElementById("mFaultSelect");
if (faultSelectEl) {
  faultSelectEl.addEventListener("change", () => {
    const opt = faultSelectEl.selectedOptions && faultSelectEl.selectedOptions[0];
    if (opt && opt.dataset && opt.dataset.sid) {
      document.getElementById("mStreetlightSelect").value = opt.dataset.sid;
    }
  });
}

document.getElementById("maintenanceForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (_savingMaint) return;
  setMaintError("maintFormError", "");
  const saveBtn = document.getElementById("saveMaintBtn");
  _savingMaint = true;
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Saving..."; }
  try {
    const currentUserId = sessionStorage.getItem("luminagrid_user_id") || "u002";
    const faultId = (document.getElementById("mFaultSelect") && document.getElementById("mFaultSelect").value) || "";
    const payload = {
      streetlight_id: document.getElementById("mStreetlightSelect").value,
      user_id: currentUserId,
      repair_status: document.getElementById("mRepairStatus").value,
      repair_date: new Date().toISOString(),
      remarks: document.getElementById("mRemarks").value.trim()
    };
    if (faultId) payload.fault_id = faultId;
    await DataService.addMaintenanceRecord(payload);
    modal.classList.remove("open");
    e.target.reset();
    showMaintToast("Maintenance record saved.");
    await loadMaintenanceData();
  } catch (err) {
    console.error("Failed to save maintenance record:", err);
    setMaintError("maintFormError", "Could not save record: " + (err && err.message ? err.message : String(err)));
  } finally {
    _savingMaint = false;
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "Save Record"; }
  }
});

const editMaintModal = document.getElementById("editMaintModal");
const cancelEditMaintBtn = document.getElementById("cancelEditMaintBtn");
if (cancelEditMaintBtn && editMaintModal) {
  cancelEditMaintBtn.addEventListener("click", () => {
    editMaintModal.classList.remove("open");
    _editingMaintId = null;
  });
}
const editMaintForm = document.getElementById("editMaintForm");
if (editMaintForm) {
  editMaintForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (_savingEditMaint || !_editingMaintId) return;
    setMaintError("editMaintError", "");
    const saveBtn = document.getElementById("saveEditMaintBtn");
    _savingEditMaint = true;
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Saving..."; }
    try {
      await DataService.updateMaintenanceRecord(_editingMaintId, {
        repair_status: document.getElementById("editMaintStatus").value,
        remarks: document.getElementById("editMaintRemarks").value.trim()
      });
      if (editMaintModal) editMaintModal.classList.remove("open");
      _editingMaintId = null;
      showMaintToast("Maintenance record updated.");
      await loadMaintenanceData();
    } catch (err) {
      console.error("Failed to update maintenance record:", err);
      setMaintError("editMaintError", "Could not update record: " + (err && err.message ? err.message : String(err)));
    } finally {
      _savingEditMaint = false;
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "Save Changes"; }
    }
  });
}

const maintStatusFilter = document.getElementById("maintStatusFilter");
if (maintStatusFilter) {
  maintStatusFilter.addEventListener("change", loadMaintenanceData);
}

if (typeof wireDateFilterControls === "function") {
  wireDateFilterControls(
    document.getElementById("maintDateFilter"),
    document.getElementById("maintSpecificDate"),
    loadMaintenanceData
  );
}

loadMaintenanceData();
