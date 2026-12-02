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

function updateUserAccountsCount(total) {
  const badge = document.getElementById("userAccountsCount");
  if (!badge) return;
  const count = Number.isFinite(total) ? total : 0;
  badge.textContent = `${count} ${count === 1 ? "Account" : "Accounts"}`;
}

async function renderUsers() {
  const body = document.getElementById("userTableBody");
  try {
    if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
    const users = await DataService.getUsers();
    updateUserAccountsCount(users.length);

    if (users.length === 0) {
      body.innerHTML = `<tr><td colspan="7" class="empty-state">No user accounts found.</td></tr>`;
      return;
    }

    body.innerHTML = users
      .map(
        (u) => `
        <tr>
          <td class="users-id-cell"><strong>${escapeHtml(u.user_id)}</strong></td>
          <td class="users-name-cell">${escapeHtml(u.first_name)} ${escapeHtml(u.last_name)}</td>
          <td class="users-email-cell">${escapeHtml(u.email)}</td>
          <td class="users-role-cell"><span class="user-role-pill ${userRoleClass(u.role)}">${escapeHtml(roleLabel(u.role))}</span></td>
          <td class="users-contact-cell">${escapeHtml(u.contact_number || "—")}</td>
          <td class="users-status-cell"><span class="status-pill ${u.status === 'Deactivated' ? 'offline' : 'ok'}">${escapeHtml(u.status || 'Active')}</span></td>
          <td class="users-action-cell">
            <div class="user-action-group">
              <button type="button" class="user-action-btn user-action-edit" onclick="editUser(${htmlStringArgument(u.user_id)})">Edit</button>
              ${u.role === "admin" || u.role === "super" ? "" : `<button type="button" class="user-action-btn user-action-danger" onclick="deactivate(${htmlStringArgument(u.user_id)})">Deactivate</button>`}
            </div>
          </td>
        </tr>`
      )
      .join("");
  } catch (err) {
    console.error("Failed to load users:", err);
    updateUserAccountsCount(0);
    if (body) body.innerHTML = `<tr><td colspan="7" class="empty-state">Could not load users (${escapeHtml(err && err.message ? err.message : String(err))}).</td></tr>`;
  }
}

async function deactivate(userId) {
  if (!confirm("Deactivate this user account?")) return;
  await DataService.deactivateUser(userId);
  renderUsers();
}
window.deactivate = deactivate;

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

  const updatedName = `${document.getElementById("editFirstName").value.trim()} ${document.getElementById("editLastName").value.trim()}`.trim();
  try {
    await DataService.updateUser(editingUserId, {
      first_name: document.getElementById("editFirstName").value.trim(),
      last_name: document.getElementById("editLastName").value.trim(),
      contact_number: document.getElementById("editContactNumber").value.trim()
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
document.getElementById("addUserBtn").addEventListener("click", () => modal.classList.add("open"));
document.getElementById("cancelUserBtn").addEventListener("click", () => modal.classList.remove("open"));

document.getElementById("userForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const createdName = `${document.getElementById("firstName").value.trim()} ${document.getElementById("lastName").value.trim()}`.trim();
  try {
    await DataService.addUser({
      first_name: document.getElementById("firstName").value.trim(),
      last_name: document.getElementById("lastName").value.trim(),
      email: document.getElementById("email").value.trim(),
      contact_number: document.getElementById("contactNumber").value.trim(),
      role: document.getElementById("userRoleSelect").value,
      // Consumed by Firebase Auth only (secondary UserCreator app) —
      // never written to the Realtime Database /user node.
      password: document.getElementById("userPassword").value
    });
    modal.classList.remove("open");
    e.target.reset();
    if (typeof showLuminaToast === "function") {
      showLuminaToast(`${createdName || "User"} account created successfully.`, { title: "Account Created" });
    }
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
