// ============================================================
// LuminaGrid — User Management
// Account Management (Create, Update, Deactivate, Role Mgmt)
// ============================================================

const currentRole = requireRole(["super", "admin"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

function userRoleClass(role) {
  switch (role) {
    case "super": return "role-super";
    case "admin": return "role-admin";
    case "electrician": return "role-electrician";
    case "finance": return "role-finance";
    default: return "role-default";
  }
}

const CONTACT_NUMBER_PATTERN = /^(?:[0-9]{11}|\+63[0-9]{10})$/;

function isValidContactNumber(value) {
  const contactNumber = String(value || "").trim();
  return CONTACT_NUMBER_PATTERN.test(contactNumber);
}

function updateUserAccountsCount(visible, total) {
  const badge = document.getElementById("userAccountsCount");
  if (!badge) return;
  const shown = Number.isFinite(visible) ? visible : 0;
  const all = Number.isFinite(total) ? total : 0;
  badge.textContent = shown === all
    ? `${all} ${all === 1 ? "Account" : "Accounts"}`
    : `${shown} of ${all} Accounts`;
}

let _allUsers = [];

async function recordUserAudit(action, userId, summary) {
  try {
    await DataService.addAuditLog({
      action,
      entity_type: "User",
      entity_id: userId,
      summary
    });
    return true;
  } catch (err) {
    console.warn("Could not save user audit entry:", err);
    return false;
  }
}

function showUserActionResult(auditSaved, successMessage, title) {
  const message = auditSaved
    ? successMessage
    : `${successMessage} The audit entry could not be saved; check Firebase rules for /audit_log.`;
  if (typeof showLuminaToast === "function") {
    showLuminaToast(message, { type: auditSaved ? "success" : "warning", title });
  }
}

function renderUserRows(users) {
  const body = document.getElementById("userTableBody");
  updateUserAccountsCount(users.length, _allUsers.length);

  if (users.length === 0) {
    const hasFilters = document.getElementById("userSearchInput").value.trim() ||
      document.getElementById("userRoleFilter").value ||
      document.getElementById("userStatusFilter").value;
    body.innerHTML = `<tr><td colspan="7" class="empty-state">${hasFilters ? "No accounts match these filters." : "No user accounts found."}</td></tr>`;
    return;
  }

  body.innerHTML = users
    .map((u) => {
      const status = u.status || "Active";
      const protectedAccount = u.role === "admin" || u.role === "super";
      const statusAction = protectedAccount
        ? ""
        : status === "Deactivated"
          ? `<button type="button" class="user-action-btn user-action-reactivate" onclick="reactivate(${htmlStringArgument(u.user_id)})">Reactivate</button>`
          : `<button type="button" class="user-action-btn user-action-danger" onclick="deactivate(${htmlStringArgument(u.user_id)})">Deactivate</button>`;
      return `
        <tr>
          <td class="users-id-cell" data-label="User ID"><strong>${escapeHtml(u.user_id)}</strong></td>
          <td class="users-name-cell" data-label="Name">${escapeHtml(u.first_name)} ${escapeHtml(u.last_name)}</td>
          <td class="users-email-cell" data-label="Email / Username">${escapeHtml(u.email)}</td>
          <td class="users-role-cell" data-label="Assigned Role"><span class="user-role-pill ${userRoleClass(u.role)}">${escapeHtml(roleLabel(u.role))}</span></td>
          <td class="users-contact-cell" data-label="Contact">${escapeHtml(u.contact_number || "—")}</td>
          <td class="users-status-cell" data-label="Status"><span class="status-pill ${status === "Deactivated" ? "offline" : "ok"}">${escapeHtml(status)}</span></td>
          <td class="users-action-cell" data-label="Action">
            <div class="user-action-group">
              <button type="button" class="user-action-btn user-action-edit" onclick="editUser(${htmlStringArgument(u.user_id)})">Edit</button>
              ${statusAction}
            </div>
          </td>
        </tr>`;
    })
    .join("");
}

function applyUserFilters() {
  const query = document.getElementById("userSearchInput").value.trim().toLowerCase();
  const role = document.getElementById("userRoleFilter").value;
  const status = document.getElementById("userStatusFilter").value;
  const filtered = _allUsers.filter((user) => {
    const normalizedStatus = user.status || "Active";
    const haystack = [
      user.user_id,
      user.first_name,
      user.last_name,
      user.email,
      user.contact_number,
      roleLabel(user.role)
    ].filter(Boolean).join(" ").toLowerCase();
    return (!query || haystack.includes(query)) &&
      (!role || user.role === role) &&
      (!status || normalizedStatus === status);
  });
  renderUserRows(filtered);
}

async function renderUsers() {
  const body = document.getElementById("userTableBody");
  try {
    if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
    _allUsers = await DataService.getUsers();
    applyUserFilters();
  } catch (err) {
    console.error("Failed to load users:", err);
    _allUsers = [];
    updateUserAccountsCount(0, 0);
    if (body) body.innerHTML = `<tr><td colspan="7" class="empty-state">Could not load users (${escapeHtml(err && err.message ? err.message : String(err))}).</td></tr>`;
  }
}

async function deactivate(userId) {
  if (!confirm("Deactivate this user account?")) return;
  try {
    const user = await DataService.deactivateUser(userId);
    const auditSaved = await recordUserAudit(
      "deactivated",
      userId,
      `Deactivated user ${userId} (${[user && user.first_name, user && user.last_name].filter(Boolean).join(" ") || "unnamed"}).`
    );
    showUserActionResult(auditSaved, "The account is deactivated and can be reactivated later.", "Account Deactivated");
    await renderUsers();
  } catch (err) {
    const message = err && err.message ? err.message : "Could not deactivate this account.";
    if (typeof showLuminaToast === "function") showLuminaToast(message, { type: "error", title: "Update Failed" });
    else alert(message);
  }
}
window.deactivate = deactivate;

async function reactivate(userId) {
  if (!confirm("Reactivate this user account?")) return;
  try {
    const user = await DataService.reactivateUser(userId);
    const auditSaved = await recordUserAudit(
      "reactivated",
      userId,
      `Reactivated user ${userId} (${[user && user.first_name, user && user.last_name].filter(Boolean).join(" ") || "unnamed"}).`
    );
    showUserActionResult(auditSaved, "The account is active again.", "Account Reactivated");
    await renderUsers();
  } catch (err) {
    const message = err && err.message ? err.message : "Could not reactivate this account.";
    if (typeof showLuminaToast === "function") showLuminaToast(message, { type: "error", title: "Update Failed" });
    else alert(message);
  }
}
window.reactivate = reactivate;

// ---------- Edit User (onclick -> modal -> update) ----------
const editModal = document.getElementById("editUserModal");
let editingUserId = null;

function openEditModal() {
  if (editModal) editModal.classList.add("open");
}
function closeEditModal() {
  if (editModal) {
    editModal.classList.remove("open");
    editingUserId = null;
    document.getElementById("editUserForm").reset();
    document.getElementById("editUserError").textContent = "";
  }
}

async function editUser(userId) {
  const user = await DataService.getUserById(userId);
  if (!user) {
    if (typeof showLuminaToast === "function") {
      showLuminaToast("Could not load user profile.", { type: "error", title: "Load Failed" });
    } else {
      alert("Could not load user profile.");
    }
    return;
  }
  editingUserId = userId;
  document.getElementById("editFirstName").value = user.first_name || "";
  document.getElementById("editLastName").value = user.last_name || "";
  document.getElementById("editEmail").value = user.email || "";
  document.getElementById("editContactNumber").value = user.contact_number || "";
  document.getElementById("editRoleSelect").value = user.role || "electrician";
  openEditModal();
}
window.editUser = editUser;

document.getElementById("cancelEditUserBtn").addEventListener("click", closeEditModal);
editModal.addEventListener("click", (e) => { if (e.target === editModal) closeEditModal(); });

document.getElementById("editUserForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errBox = document.getElementById("editUserError");
  errBox.textContent = "";
  if (!editingUserId) return;

  const contactNumber = document.getElementById("editContactNumber").value.trim();
  if (!isValidContactNumber(contactNumber)) {
    errBox.textContent = "Enter 11 digits (09170000000) or +63 followed by 10 digits (+639170000000), with no spaces or dashes.";
    document.getElementById("editContactNumber").focus();
    return;
  }

  const updatedName = `${document.getElementById("editFirstName").value.trim()} ${document.getElementById("editLastName").value.trim()}`.trim();
  try {
    await DataService.updateUser(editingUserId, {
      first_name: document.getElementById("editFirstName").value.trim(),
      last_name: document.getElementById("editLastName").value.trim(),
      contact_number: contactNumber
    });
    const auditSaved = await recordUserAudit(
      "updated",
      editingUserId,
      `Updated user ${editingUserId} (${updatedName || "unnamed"}); changed fields: name, contact number.`
    );
    closeEditModal();
    showUserActionResult(auditSaved, `${updatedName || "User"} account updated successfully.`, "Account Updated");
    renderUsers();
  } catch (err) {
    const msg = err && err.message ? err.message : "Could not update the account. Please try again.";
    errBox.textContent = msg;
    if (typeof showLuminaToast === "function") {
      showLuminaToast(msg, { type: "error", title: "Update Failed" });
    }
  }
});

const modal = document.getElementById("userModal");
const userPasswordToggle = (typeof wirePasswordToggle === "function")
  ? wirePasswordToggle(document.getElementById("toggleUserPassword"), document.getElementById("userPassword"))
  : null;
document.getElementById("addUserBtn").addEventListener("click", () => {
  if (userPasswordToggle) userPasswordToggle.reset();
  modal.classList.add("open");
});
document.getElementById("cancelUserBtn").addEventListener("click", () => {
  if (userPasswordToggle) userPasswordToggle.reset();
  modal.classList.remove("open");
});

document.getElementById("userSearchInput").addEventListener("input", applyUserFilters);
document.getElementById("userRoleFilter").addEventListener("change", applyUserFilters);
document.getElementById("userStatusFilter").addEventListener("change", applyUserFilters);

document.getElementById("userForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const contactNumber = document.getElementById("contactNumber").value.trim();
  if (!isValidContactNumber(contactNumber)) {
    document.getElementById("contactNumber").setCustomValidity("Enter 11 digits or +63 followed by 10 digits, with no spaces or dashes.");
    document.getElementById("contactNumber").reportValidity();
    document.getElementById("contactNumber").focus();
    return;
  }
  document.getElementById("contactNumber").setCustomValidity("");
  const createdName = `${document.getElementById("firstName").value.trim()} ${document.getElementById("lastName").value.trim()}`.trim();
  try {
    const createdUser = await DataService.addUser({
      first_name: document.getElementById("firstName").value.trim(),
      last_name: document.getElementById("lastName").value.trim(),
      email: document.getElementById("email").value.trim(),
      contact_number: contactNumber,
      role: document.getElementById("userRoleSelect").value,
      // Consumed by Firebase Auth only (secondary UserCreator app) —
      // never written to the Realtime Database /user node.
      password: document.getElementById("userPassword").value
    });
    const auditSaved = await recordUserAudit(
      "created",
      createdUser.user_id,
      `Created user ${createdUser.user_id} (${createdName || "unnamed"}), role ${createdUser.role || "unknown"}.`
    );
    modal.classList.remove("open");
    e.target.reset();
    showUserActionResult(auditSaved, `${createdName || "User"} account created successfully.`, "Account Created");
    renderUsers();
  } catch (err) {
    // Surface partial/failed creation clearly instead of pretending it worked.
    const msg = err && err.message ? err.message : "Could not create the account. Please try again.";
    if (typeof showLuminaToast === "function") {
      showLuminaToast(msg, { type: "error", title: "Account Creation Failed" });
    } else {
      alert(msg);
    }
  }
});

renderUsers();
