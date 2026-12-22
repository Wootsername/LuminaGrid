// ============================================================
// LuminaGrid — Node Management
// ============================================================

const currentRole = requireRole(["super", "admin"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

async function renderNodeTable() {
  const tbody = document.getElementById("nodeTableBody");
  try {
    if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
    const nodes = await DataService.getStreetlights();

    if (nodes.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">No monitoring nodes registered.</td></tr>`;
      return;
    }

    tbody.innerHTML = nodes.map(n => {
      const coordinates = streetlightCoordinates(n);
      const coords = coordinates ? coordinates.map(value => value.toFixed(5)).join(", ") : "—";
      return `
      <tr>
        <td><strong>${escapeHtml(n.node_id || "LG-0" + n.streetlight_id)}</strong></td>
        <td>${escapeHtml(n.pole_number)}</td>
        <td>${escapeHtml(n.location || n.barangay)}</td>
        <td>${coords}</td>
        <td>${escapeHtml(n.installation_date || "—")}</td>
        <td><span class="status-pill ${n.status === 'Active' ? 'ok' : n.status === 'Faulty' ? 'fault' : 'offline'}">${escapeHtml(n.status === 'Active' ? 'OK' : n.status)}</span></td>
        <td class="node-actions">
          <button type="button" class="link-btn" data-node-action="edit" data-streetlight-id="${escapeHtml(String(n.streetlight_id))}">Edit</button>
          <button type="button" class="link-btn danger" data-node-action="delete" data-streetlight-id="${escapeHtml(String(n.streetlight_id))}">Delete</button>
        </td>
      </tr>
    `;
    }).join("");

    tbody.querySelectorAll("[data-node-action='edit']").forEach((button) => {
      button.addEventListener("click", () => editNode(button.dataset.streetlightId));
    });
  } catch (err) {
    console.error("Failed to load monitoring nodes:", err);
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="empty-state">Could not load nodes (${escapeHtml(err && err.message ? err.message : String(err))}).</td></tr>`;
  }
}

// ---------- Register Node form feedback ----------
function setNodeFormError(message) {
  const el = document.getElementById("nodeFormError");
  if (!el) return;
  el.textContent = message || "";
  el.hidden = !message;
}

// Top-right toast notification via shared LuminaGrid toast system.
function showNodeToast(message, options = {}) {
  if (typeof showLuminaToast === "function") {
    const opts = typeof options === "string" ? { type: options } : { ...options };
    if (!opts.title) {
      const lower = String(message || "").toLowerCase();
      if (lower.includes("registered")) opts.title = "Node Registered";
      else if (lower.includes("setting") || lower.includes("threshold")) opts.title = "Settings Saved";
      else if (lower.includes("details") || lower.includes("saved") || lower.includes("updated")) opts.title = "Node Updated";
    }
    return showLuminaToast(message, opts);
  }
  const toast = document.createElement("div");
  toast.className = "lumina-toast";
  toast.setAttribute("role", "status");
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 4800);
  return toast;
}

// Modal handling: Register Node
const nodeModal = document.getElementById("nodeModal");
document.getElementById("addNodeBtn").addEventListener("click", () => {
  setNodeFormError("");
  nodeModal.classList.add("open");
});
document.getElementById("cancelNodeBtn").addEventListener("click", () => nodeModal.classList.remove("open"));

// Re-entrancy guard: while a Firebase write is in flight, further Save clicks
// are ignored AND the button is disabled, so one form can never register the
// same node twice.
let savingNode = false;

document.getElementById("nodeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (savingNode) return;
  setNodeFormError("");

  const input = {
    node_id: document.getElementById("nodeId").value,
    pole_number: document.getElementById("poleNumber").value,
    location: document.getElementById("locationDesc").value,
    latitude: document.getElementById("latitude").value,
    longitude: document.getElementById("longitude").value
  };

  const saveBtn = document.getElementById("saveNodeBtn");
  savingNode = true;
  if (saveBtn) saveBtn.disabled = true;

  try {
    const existing = await DataService.getStreetlights();

    // Validate BEFORE any Firebase write: required fields, uniqueness among
    // existing nodes, and numeric lat/lng ranges.
    const check = NodeRegistration.validateRegistration(input, existing);
    if (!check.ok) {
      setNodeFormError(check.errors.join(" "));
      return;
    }

    // Next sid = max existing numeric id + 1 (never array length + 1), so the
    // Firebase key stays numeric-string style: streetlight/5, /6, ...
    const sid = NodeRegistration.nextStreetlightId(existing);

    const record = NodeRegistration.buildStreetlightRecord(
      check.values,
      sid,
      NodeRegistration.manilaDateKey()
    );

    // ONE record via the existing DataService path -> Firebase
    // streetlight/{sid} (set()). No mock data, no whole-collection write, no
    // sensor_reading / energy / fault / device_authz side effects. Initial
    // status is "Offline" and last_seen is intentionally absent until a real
    // device heartbeat exists.
    await DataService.upsertStreetlight(record);

    nodeModal.classList.remove("open");
    e.target.reset();
    showNodeToast(`Node ${record.node_id} registered successfully.`);
    await renderNodeTable();
  } catch (err) {
    console.error("[node-management] registration failed:", err);
    setNodeFormError(
      "Could not register the node: " + (err && err.message ? err.message : String(err))
    );
  } finally {
    savingNode = false;
    if (saveBtn) saveBtn.disabled = false;
  }
});

// ---------- Prototype Operating Settings modal ----------
//
// LEGACY system_config COMPATIBILITY NOTES (fields are kept in Firebase —
// do NOT delete or silently rewrite them):
//   * voltage_threshold_low = 200 is legacy MAINS-era configuration. The
//     current 12 V prototype (and the ESP32 firmware) uses a fixed 3.0 V
//     power-fault cutoff; the dashboard evaluator (dashboard.js
//     HARDWARE_VOLTAGE_FAULT_THRESHOLD) intentionally never reads this field.
//   * dusk_lux_threshold / dawn_lux_threshold are lux values from the old
//     analog LDR era and are INCOMPATIBLE with the current DIGITAL LDR
//     (0 = Daylight, 1 = Night — the ESP32 never sends lux). Stored only for
//     backwards compatibility; the hardware evaluator never reads them.
//   * current_threshold_high / current_threshold_low likewise are not used
//     by the hardware evaluator (firmware enforces a fixed 0.50 A cutoff).
// The modal therefore shows those effective firmware thresholds READ-ONLY
// and exposes exactly one editable website/backend setting:
// heartbeat_timeout_minutes (worker status and dashboard connection timeout).
const configModal = document.getElementById("configModal");

function setConfigFormError(message) {
  const el = document.getElementById("configFormError");
  if (!el) return;
  el.textContent = message || "";
  el.hidden = !message;
}

document.getElementById("configBtn").addEventListener("click", async () => {
  setConfigFormError("");
  configModal.classList.add("open");
  try {
    const cfg = await DataService.getSystemConfig();
    // Live Firebase value, including fractional minutes; default only when the
    // field is absent or invalid so the input is never blank/nonsensical.
    const minutes = NodeRegistration.parseHeartbeatTimeout(cfg.heartbeat_timeout_minutes);
    document.getElementById("cfgHeartbeat").value = minutes != null ? minutes : 10;
  } catch (err) {
    console.error("[node-management] could not load operating settings:", err);
    setConfigFormError("Could not load current settings: " + (err && err.message ? err.message : String(err)));
  }
});
document.getElementById("cancelConfigBtn").addEventListener("click", () => configModal.classList.remove("open"));

// Re-entrancy guard: while a config write is in flight, further Save clicks
// are ignored AND the button is disabled (same pattern as Save Node).
let savingConfig = false;

document.getElementById("configForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (savingConfig) return;
  setConfigFormError("");

  const minutes = NodeRegistration.parseHeartbeatTimeout(
    document.getElementById("cfgHeartbeat").value
  );
  if (minutes == null) {
    setConfigFormError("Heartbeat Timeout must be between 0.25 and 60 minutes.");
    return;
  }

  const saveBtn = document.getElementById("saveConfigBtn");
  savingConfig = true;
  if (saveBtn) saveBtn.disabled = true;
  try {
    // Preserve ALL existing config fields, change ONLY
    // heartbeat_timeout_minutes (legacy threshold/lux/tariff fields are
    // written back byte-identical; see the compatibility notes above).
    const current = await DataService.getSystemConfig();
    await DataService.updateSystemConfig({
      ...current,
      heartbeat_timeout_minutes: minutes
    });
    configModal.classList.remove("open");
    showNodeToast("Operating settings updated.");
  } catch (err) {
    console.error("[node-management] settings save failed:", err);
    setConfigFormError(
      "Could not save settings: " + (err && err.message ? err.message : String(err))
    );
  } finally {
    savingConfig = false;
    if (saveBtn) saveBtn.disabled = false;
  }
});

renderNodeTable();

// Delete only the node registration (Super Admin / Admin). Confirm first,
// block duplicate clicks, and leave telemetry and historical records intact.
const deletingNodeIds = new Set();
document.getElementById("nodeTableBody").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-node-action='delete']");
  if (!button || deletingNodeIds.has(button.dataset.streetlightId)) return;

  const id = button.dataset.streetlightId;
  const row = button.closest("tr");
  const label = row?.querySelector("td strong")?.textContent || `node ${id}`;
  if (!window.confirm(`Delete ${label}? Its telemetry, faults, and energy history will remain.`)) return;

  deletingNodeIds.add(id);
  button.disabled = true;
  try {
    await DataService.deleteStreetlight(id);
    showNodeToast(`${label} deleted from registered nodes.`);
    await renderNodeTable();
  } catch (err) {
    console.error("[node-management] node deletion failed:", err);
    showNodeToast("Could not delete node: " + (err && err.message ? err.message : String(err)), {
      type: "error",
      title: "Delete Failed"
    });
    button.disabled = false;
  } finally {
    deletingNodeIds.delete(id);
  }
});

// ---------- Edit Node (onclick -> modal -> partial metadata update) ----------
const editNodeModal = document.getElementById("editNodeModal");
let editingNodeId = null;
let savingEditNode = false;

function openEditNodeModal() {
  if (editNodeModal) editNodeModal.classList.add("open");
}
function closeEditNodeModal() {
  if (editNodeModal) {
    editNodeModal.classList.remove("open");
    editingNodeId = null;
    document.getElementById("editNodeForm").reset();
    document.getElementById("editNodeError").textContent = "";
  }
}

async function editNode(streetlightId) {
  const node = await DataService.getStreetlight(streetlightId);
  if (!node) {
    showNodeToast("Could not load node details.", { type: "error", title: "Load Failed" });
    return;
  }
  editingNodeId = String(node.streetlight_id);
  document.getElementById("editNodeId").value = node.node_id || "";
  document.getElementById("editPoleNumber").value = node.pole_number || "";
  document.getElementById("editLocation").value = node.location || node.barangay || "";
  document.getElementById("editLatitude").value = node.latitude ?? "";
  document.getElementById("editLongitude").value = node.longitude ?? "";
  document.getElementById("editStatus").value = node.status || "Offline";
  openEditNodeModal();
}
window.editNode = editNode;

document.getElementById("cancelEditNodeBtn").addEventListener("click", closeEditNodeModal);
editNodeModal.addEventListener("click", (e) => { if (e.target === editNodeModal) closeEditNodeModal(); });

document.getElementById("editNodeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (savingEditNode || !editingNodeId) return;
  const errBox = document.getElementById("editNodeError");
  errBox.textContent = "";

  const updatedNodeId = String(document.getElementById("editNodeId").value ?? "").trim();
  const updatedPole = String(document.getElementById("editPoleNumber").value ?? "").trim();
  const updatedLocation = String(document.getElementById("editLocation").value ?? "").trim();
  const latRaw = String(document.getElementById("editLatitude").value ?? "").trim();
  const lngRaw = String(document.getElementById("editLongitude").value ?? "").trim();
  const latNum = Number(latRaw);
  const lngNum = Number(lngRaw);

  const errors = [];
  if (!updatedNodeId) errors.push("Node ID is required.");
  if (!updatedPole) errors.push("Pole Number is required.");
  if (!updatedLocation) errors.push("Location Description is required.");
  if (!latRaw || !Number.isFinite(latNum) || Math.abs(latNum) > 90) {
    errors.push("Latitude must be a number between -90 and 90.");
  }
  if (!lngRaw || !Number.isFinite(lngNum) || Math.abs(lngNum) > 180) {
    errors.push("Longitude must be a number between -180 and 180.");
  }
  if (errors.length) {
    const msg = errors.join(" ");
    errBox.textContent = msg;
    showNodeToast(msg, { type: "error", title: "Validation Error" });
    return;
  }

  const saveBtn = document.getElementById("saveEditNodeBtn") ||
    document.querySelector('#editNodeForm button[type="submit"]');
  savingEditNode = true;
  if (saveBtn) saveBtn.disabled = true;
  try {
    const existing = await DataService.getStreetlights();
    const others = (existing || []).filter(n => String(n.streetlight_id) !== String(editingNodeId));
    if (others.some(n => String(n.node_id || "").trim().toLowerCase() === updatedNodeId.toLowerCase())) {
      throw new Error(`Node ID "${updatedNodeId}" is already assigned to another node.`);
    }
    if (others.some(n => String(n.pole_number || "").trim().toLowerCase() === updatedPole.toLowerCase())) {
      throw new Error(`Pole Number "${updatedPole}" is already assigned to another node.`);
    }

    // Partial allowlisted metadata update ONLY: never sends status, last_seen,
    // or any worker-owned fields, so concurrent worker updates are preserved.
    await DataService.updateStreetlightMetadata(editingNodeId, {
      node_id: updatedNodeId,
      pole_number: updatedPole,
      location: updatedLocation,
      latitude: latNum,
      longitude: lngNum
    });
    const label = updatedNodeId || updatedPole || editingNodeId;
    closeEditNodeModal();
    showNodeToast(`Node ${label} details saved successfully.`, { title: "Node Details Saved" });
    await renderNodeTable();
  } catch (err) {
    const msg = err && err.message ? err.message : "Could not update the node. Please try again.";
    errBox.textContent = msg;
    showNodeToast(msg, { type: "error", title: "Update Failed" });
  } finally {
    savingEditNode = false;
    if (saveBtn) saveBtn.disabled = false;
  }
});
