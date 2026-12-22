// ============================================================
// LuminaGrid — User Management
// Account Management (Create, Update, Deactivate, Reactivate, Role Mgmt)
// All lifecycle mutations use DataService -> Trusted Backend API
// (server-side Firebase Auth sync, RBAC, and tamper-proof audit logging).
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

function normalizeContactNumber(value) {
  const raw = String(value || "").trim();
  const compact = raw.replace(/[\s\-()]+/g, "");
  return CONTACT_NUMBER_PATTERN.test(compact) ? compact : raw;
}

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

function renderUserRows(users) {
  const body = document.getElementById("userTableBody");
  updateUserAccountsCount(users.length, _allUsers.length);

  if (users.length === 0) {
    const searchEl = document.getElementById("userSearchInput");
    const roleEl = document.getElementById("userRoleFilter");
    const statusEl = document.getElementById("userStatusFilter");
    const hasFilters = (searchEl && searchEl.value.trim()) ||
      (roleEl && roleEl.value) ||
      (statusEl && statusEl.value);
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
  const searchEl = document.getElementById("userSearchInput");
  const roleEl = document.getElementById("userRoleFilter");
  const statusEl = document.getElementById("userStatusFilter");
  const query = searchEl ? searchEl.value.trim().toLowerCase() : "";
  const role = roleEl ? roleEl.value : "";
  const status = statusEl ? statusEl.value : "";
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
    await DataService.deactivateUser(userId);
    if (typeof showLuminaToast === "function") {
      showLuminaToast("The account is deactivated and can be reactivated later.", { title: "Account Deactivated" });
    }
    await renderUsers();
  } catch (err) {
    const msg = err && err.message ? err.message : "Could not deactivate the account.";
    if (typeof showLuminaToast === "function") {
      showLuminaToast(msg, { type: "error", title: "Deactivation Failed" });
    } else {
      alert(msg);
    }
  }
}
window.deactivate = deactivate;

async function reactivate(userId) {
  if (!confirm("Reactivate this user account?")) return;
  try {
    await DataService.reactivateUser(userId);
    if (typeof showLuminaToast === "function") {
      showLuminaToast("The account is active again.", { title: "Account Reactivated" });
    }
    await renderUsers();
  } catch (err) {
    const msg = err && err.message ? err.message : "Could not reactivate the account.";
    if (typeof showLuminaToast === "function") {
      showLuminaToast(msg, { type: "error", title: "Reactivation Failed" });
    } else {
      alert(msg);
    }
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
  // Normalize historical formatted Philippine numbers (e.g. 0917-000-0000 -> 09170000000)
  // so legacy records remain smoothly editable without breaking validation.
  document.getElementById("editContactNumber").value = normalizeContactNumber(user.contact_number || "");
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

  const contactInput = document.getElementById("editContactNumber");
  const contactNumber = contactInput.value.trim();
  if (!isValidContactNumber(contactNumber)) {
    errBox.textContent = "Enter 11 digits (09170000000) or +63 followed by 10 digits (+639170000000), with no spaces or dashes.";
    contactInput.focus();
    return;
  }

  const updatedName = `${document.getElementById("editFirstName").value.trim()} ${document.getElementById("editLastName").value.trim()}`.trim();
  try {
    await DataService.updateUser(editingUserId, {
      first_name: document.getElementById("editFirstName").value.trim(),
      last_name: document.getElementById("editLastName").value.trim(),
      contact_number: contactNumber
    });
    closeEditModal();
    if (typeof showLuminaToast === "function") {
      showLuminaToast(`${updatedName || "User"} account updated successfully.`, { title: "Account Updated" });
    }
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
if (currentRole !== "super") document.querySelector('#userRoleSelect option[value="admin"]')?.remove();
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

const userSearchInput = document.getElementById("userSearchInput");
const userRoleFilter = document.getElementById("userRoleFilter");
const userStatusFilter = document.getElementById("userStatusFilter");
if (userSearchInput) userSearchInput.addEventListener("input", applyUserFilters);
if (userRoleFilter) userRoleFilter.addEventListener("change", applyUserFilters);
if (userStatusFilter) userStatusFilter.addEventListener("change", applyUserFilters);

document.getElementById("userForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const contactInput = document.getElementById("contactNumber");
  const contactNumber = contactInput.value.trim();
  if (!isValidContactNumber(contactNumber)) {
    contactInput.setCustomValidity("Enter 11 digits or +63 followed by 10 digits, with no spaces or dashes.");
    contactInput.reportValidity();
    contactInput.focus();
    return;
  }
  contactInput.setCustomValidity("");

  const createdName = `${document.getElementById("firstName").value.trim()} ${document.getElementById("lastName").value.trim()}`.trim();
  try {
    await DataService.addUser({
      first_name: document.getElementById("firstName").value.trim(),
      last_name: document.getElementById("lastName").value.trim(),
      email: document.getElementById("email").value.trim(),
      contact_number: contactNumber,
      role: document.getElementById("userRoleSelect").value,
      // Consumed by Firebase Auth only (server Admin SDK / secondary UserCreator app) —
      // never written to the Realtime Database /user node.
      password: document.getElementById("userPassword").value
    });
    modal.classList.remove("open");
    e.target.reset();
    if (userPasswordToggle) userPasswordToggle.reset();
    if (typeof showLuminaToast === "function") {
      showLuminaToast(`${createdName || "User"} account created successfully.`, { title: "Account Created" });
    }
    renderUsers();
  } catch (err) {
    const msg = err && err.message ? err.message : "Could not create the account. Please try again.";
    if (typeof showLuminaToast === "function") {
      showLuminaToast(msg, { type: "error", title: "Account Creation Failed" });
    } else {
      alert(msg);
    }
  }
});

renderUsers();
