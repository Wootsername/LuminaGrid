// ============================================================
// LuminaGrid — Maintenance Management
// Maintenance Electricians and Super Administrators.
// ============================================================

const currentRole = requireRole();
const canManageMaintenance = currentRole === "super" || currentRole === "electrician";
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

let cachedRecords = [];
let cachedFaultById = Object.create(null);
let cachedNodeById = Object.create(null);
let cachedUserById = Object.create(null);
const acknowledgingFaultIds = new Set();

function repairStatusClass(status) {
  if (status === "Completed") return "resolved";
  if (status === "Pending Parts") return "offline";
  return "pending";
}

async function loadMaintenanceData() {
  const [records, streetlights, allFaults] = await Promise.all([
    DataService.getMaintenanceRecords(),
    DataService.getStreetlights(),
    DataService.getFaultReports(),
  ]);
  const users = currentRole === "super" ? await DataService.getUsers() : [currentSessionProfile()].filter(Boolean);

  cachedRecords = records;
  cachedNodeById = Object.fromEntries(streetlights.map(s => [String(s.streetlight_id), s]));
  cachedFaultById = Object.fromEntries(allFaults.map(f => [String(f.fault_id), f]));
  cachedUserById = Object.fromEntries(users.map(u => [
    String(u.user_id),
    [u.first_name, u.last_name].filter(Boolean).join(" ") || u.full_name || "Electrician"
  ]));

  // Map fault_id -> acknowledged maintenance record (records with acknowledged_at set)
  const ackByFaultId = Object.create(null);
  for (const r of records) {
    if (r && r.fault_id && r.acknowledged_at && !ackByFaultId[String(r.fault_id)]) {
      ackByFaultId[String(r.fault_id)] = r;
    }
  }

  // Populate history newest-first by repair date.
  const tbody = document.getElementById("maintenanceTableBody");
  const statusFilter = (document.getElementById("maintStatusFilter") && document.getElementById("maintStatusFilter").value) || "all";
  const dateMode = (document.getElementById("maintDateFilter") && document.getElementById("maintDateFilter").value) || "";
  const specificDate = (document.getElementById("maintSpecificDate") && document.getElementById("maintSpecificDate").value) || "";
  const filteredRecords = records.filter(r => {
    if (statusFilter !== "all" && r.repair_status !== statusFilter) return false;
    return !dateMode || typeof matchesDateFilter !== "function" || matchesDateFilter(r.repair_date, dateMode, specificDate);
  }).sort((a, b) => DataService.compareTimestampsNewestFirst(a.repair_date, b.repair_date));
  if (filteredRecords.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state">No maintenance records found.</td></tr>`;
  } else {
    tbody.innerHTML = filteredRecords.map(r => {
      const node = cachedNodeById[String(r.streetlight_id)] || {};
      const electricianName = cachedUserById[String(r.user_id)] || (r.user_id ? `Electrician (${r.user_id})` : "Electrician");
      const ackCell = r.acknowledged_at ? formatDateTime(r.acknowledged_at) : "—";
      const actionCell = canManageMaintenance
        ? `<button type="button" class="link-btn" onclick="openUpdateStatusModal(${htmlStringArgument(r.maintenance_id)})">Update Status</button>`
        : "—";
      return `
        <tr>
          <td><strong>${escapeHtml(r.maintenance_id)}</strong></td>
          <td>${escapeHtml(node.node_id ? `${node.node_id} (${node.pole_number || "—"})` : (node.pole_number || r.streetlight_id || "—"))}</td>
          <td>${escapeHtml(electricianName)}</td>
          <td><span class="status-pill ${repairStatusClass(r.repair_status)}">${escapeHtml(r.repair_status)}</span></td>
          <td>${ackCell}</td>
          <td>${formatDateTime(r.repair_date)}</td>
          <td>${escapeHtml(r.remarks || "—")}</td>
          <td>${actionCell}</td>
        </tr>
      `;
    }).join("");
  }

  // Populate pending repairs / assigned & unacknowledged faults
  const pendingFaults = allFaults.filter(f => f.status === "Pending");
  const pendingList = document.getElementById("pendingRepairsList");

  if (pendingFaults.length === 0) {
    pendingList.innerHTML = `<div class="empty-state">No pending fault alerts requiring maintenance.</div>`;
  } else {
    pendingList.innerHTML = pendingFaults.map(f => {
      const node = cachedNodeById[String(f.streetlight_id)] || {};
      const automatic = DataService.isAutomaticFaultType(f.fault_type);
      const ackRec = ackByFaultId[String(f.fault_id)] || null;
      const ackUser = ackRec ? (cachedUserById[String(ackRec.user_id)] || ackRec.user_id || "Electrician") : null;
      const ackSummary = ackRec
        ? `<p style="margin-top:4px; color:var(--navy-900); font-size:0.78rem;">Acknowledged by <strong>${escapeHtml(ackUser)}</strong> on ${formatDateTime(ackRec.acknowledged_at)} · Repair Status: <span class="status-pill ${repairStatusClass(ackRec.repair_status)}">${escapeHtml(ackRec.repair_status)}</span></p>`
        : "";
      const actionHtml = ackRec
        ? `<button type="button" class="btn btn-secondary" disabled style="padding:6px 12px; font-size:0.78rem;">Acknowledged</button>
           <button type="button" class="btn btn-amber" style="padding:6px 12px; font-size:0.78rem;" onclick="openUpdateStatusModal(${htmlStringArgument(ackRec.maintenance_id)})">Update Repair Status</button>`
        : `<button type="button" class="btn btn-amber" style="padding:6px 12px; font-size:0.78rem;" onclick="quickAcknowledge(${htmlStringArgument(f.fault_id)}, ${htmlStringArgument(f.streetlight_id)})">${automatic ? "Acknowledge & Log Maintenance" : "Acknowledge Fault"}</button>`;
      return `
        <div class="maintenance-card">
          <div class="mc-info">
            <h4>${escapeHtml(node.node_id || node.pole_number || f.streetlight_id)} — ${escapeHtml(f.fault_type)}</h4>
            <p>${escapeHtml(node.location || node.barangay || "—")} | Severity: <strong>${escapeHtml(f.severity || "—")}</strong> | Detected ${formatDateTime(f.detected_at)}</p>
            ${ackSummary}
            ${automatic ? '<p style="font-size:0.75rem; color:var(--gray-500);">Automatic fault — hardware status resolves when telemetry confirms recovery.</p>' : ""}
          </div>
          <div class="mc-actions">
            ${actionHtml}
          </div>
        </div>
      `;
    }).join("");
  }

  // Populate dropdown in modal
  const select = document.getElementById("mStreetlightSelect");
  select.innerHTML = streetlights.map(s => `<option value="${escapeHtml(s.streetlight_id)}">${escapeHtml(s.node_id ? `${s.node_id} (${s.pole_number || "—"})` : (s.pole_number || s.streetlight_id || "—"))} - ${escapeHtml(s.location || s.barangay || "—")}</option>`).join("");
}

async function quickAcknowledge(faultId, streetlightId) {
  if (!canManageMaintenance) {
    throw new Error("Your role is not authorized to acknowledge faults.");
  }
  const fid = String(faultId);
  if (acknowledgingFaultIds.has(fid)) return { duplicate: true, inFlight: true };
  acknowledgingFaultIds.add(fid);
  try {
    const result = await DataService.acknowledgeFaultReport(faultId, streetlightId);
    await loadMaintenanceData();
    return result;
  } finally {
    acknowledgingFaultIds.delete(fid);
  }
}
window.quickAcknowledge = quickAcknowledge;

function openUpdateStatusModal(maintenanceId) {
  if (!canManageMaintenance) return;
  const record = cachedRecords.find(r => String(r.maintenance_id) === String(maintenanceId));
  if (!record) return;

  const modalEl = document.getElementById("updateRepairModal");
  if (!modalEl) return;

  const node = cachedNodeById[String(record.streetlight_id)] || {};
  const nodeLabel = node.node_id || node.pole_number || record.streetlight_id || "—";
  const owner = cachedUserById[String(record.user_id)] || record.user_id || "Electrician";
  const linkedFault = record.fault_id ? cachedFaultById[String(record.fault_id)] : null;
  const isAutoFault = Boolean(linkedFault && DataService.isAutomaticFaultType(linkedFault.fault_type));

  document.getElementById("editMaintenanceId").value = record.maintenance_id;
  document.getElementById("editRepairStatus").value = record.repair_status || "In Progress";
  document.getElementById("editRepairRemarks").value = record.remarks || "";
  const metaEl = document.getElementById("editRepairMeta");
  if (metaEl) {
    const ackPart = record.acknowledged_at ? ` · Acknowledged ${formatDateTime(record.acknowledged_at)}` : "";
    metaEl.textContent = `Record ${record.maintenance_id} · ${nodeLabel} · Logged by ${owner}${ackPart}`;
  }
  const autoNote = document.getElementById("editRepairAutoNote");
  if (autoNote) autoNote.style.display = isAutoFault ? "block" : "none";

  modalEl.classList.add("open");
}
window.openUpdateStatusModal = openUpdateStatusModal;

async function updateRepairStatus(maintenanceId, repairStatus, remarks) {
  if (!canManageMaintenance) {
    throw new Error("Your role is not authorized to update repair status.");
  }
  const updated = await DataService.updateMaintenanceRecord(maintenanceId, {
    repair_status: repairStatus,
    repair_date: new Date().toISOString(),
    remarks: String(remarks || "").trim()
  });
  await loadMaintenanceData();
  return updated;
}
window.updateRepairStatus = updateRepairStatus;

// Log Maintenance Modal logic
const modal = document.getElementById("maintenanceModal");
document.getElementById("newLogBtn").addEventListener("click", () => {
  if (!canManageMaintenance) return;
  modal.classList.add("open");
});
document.getElementById("cancelMaintBtn").addEventListener("click", () => modal.classList.remove("open"));

let savingMaintenance = false;
document.getElementById("maintenanceForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!canManageMaintenance || savingMaintenance) return;
  savingMaintenance = true;
  const saveBtn = document.querySelector('#maintenanceForm button[type="submit"]');
  if (saveBtn) saveBtn.disabled = true;
  try {
    const currentUserId = currentSessionProfile()?.user_id;
    await DataService.addMaintenanceRecord({
      streetlight_id: document.getElementById("mStreetlightSelect").value,
      user_id: currentUserId,
      repair_status: document.getElementById("mRepairStatus").value,
      repair_date: new Date().toISOString(),
      remarks: document.getElementById("mRemarks").value.trim()
    });
    modal.classList.remove("open");
    e.target.reset();
    if (typeof showLuminaToast === "function") showLuminaToast("Maintenance record saved.", { title: "Maintenance" });
    await loadMaintenanceData();
  } catch (err) {
    const msg = err && err.message ? err.message : "Could not save maintenance record.";
    if (typeof showLuminaToast === "function") showLuminaToast(msg, { type: "error", title: "Save Failed" });
    else alert(msg);
  } finally {
    savingMaintenance = false;
    if (saveBtn) saveBtn.disabled = false;
  }
});

// Update Repair Status Modal logic
const updateModal = document.getElementById("updateRepairModal");
const cancelUpdateBtn = document.getElementById("cancelUpdateRepairBtn");
if (cancelUpdateBtn && updateModal) {
  cancelUpdateBtn.addEventListener("click", () => updateModal.classList.remove("open"));
}
const updateForm = document.getElementById("updateRepairForm");
if (updateForm && updateModal) {
  updateForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!canManageMaintenance) return;
    const maintenanceId = document.getElementById("editMaintenanceId").value;
    const status = document.getElementById("editRepairStatus").value;
    const remarks = document.getElementById("editRepairRemarks").value.trim();
    const saveBtn = document.getElementById("saveUpdateRepairBtn");
    if (saveBtn) saveBtn.disabled = true;
    try {
      await updateRepairStatus(maintenanceId, status, remarks);
      updateModal.classList.remove("open");
      if (typeof showLuminaToast === "function") showLuminaToast("Repair status updated.", { title: "Maintenance" });
    } catch (err) {
      const msg = err && err.message ? err.message : "Could not update repair status.";
      if (typeof showLuminaToast === "function") showLuminaToast(msg, { type: "error", title: "Update Failed" });
      else alert(msg);
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });
}

const maintStatusFilterEl = document.getElementById("maintStatusFilter");
if (maintStatusFilterEl) maintStatusFilterEl.addEventListener("change", loadMaintenanceData);
if (typeof wireDateFilterControls === "function") {
  wireDateFilterControls(
    document.getElementById("maintDateFilter"),
    document.getElementById("maintSpecificDate"),
    loadMaintenanceData
  );
}

loadMaintenanceData();
