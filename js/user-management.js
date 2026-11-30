// ============================================================
// LuminaGrid — User Management
// Account Management (Create, Update, Deactivate, Role Mgmt)
// ============================================================

const currentRole = requireRole(["super", "admin"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

async function renderUsers() {
  const body = document.getElementById("userTableBody");
  try {
    if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
    const users = await DataService.getUsers();

    if (users.length === 0) {
      body.innerHTML = `<tr><td colspan="7" class="empty-state">No user accounts found.</td></tr>`;
      return;
    }

    body.innerHTML = users
      .map(
        (u) => `
        <tr>
          <td><strong>${escapeHtml(u.user_id)}</strong></td>
          <td>${escapeHtml(u.first_name)} ${escapeHtml(u.last_name)}</td>
          <td>${escapeHtml(u.email)}</td>
          <td><span class="role-badge" style="background:var(--gray-200); color:var(--navy-900);">${roleLabel(u.role)}</span></td>
          <td>${escapeHtml(u.contact_number || "—")}</td>
          <td><span class="status-pill ${u.status === 'Deactivated' ? 'offline' : 'ok'}">${escapeHtml(u.status || 'Active')}</span></td>
          <td>
            <a href="#" class="link-btn" onclick="editUser(${htmlStringArgument(u.user_id)})">Edit</a>
            ${u.role === "admin" || u.role === "super" ? "" : ` | <button class="link-btn danger" onclick="deactivate(${htmlStringArgument(u.user_id)})">Deactivate</button>`}
          </td>
        </tr>`
      )
      .join("");
  } catch (err) {
    console.error("Failed to load users:", err);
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
    alert("Could not load user profile.");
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

  try {
    await DataService.updateUser(editingUserId, {
      first_name: document.getElementById("editFirstName").value.trim(),
      last_name: document.getElementById("editLastName").value.trim(),
      contact_number: document.getElementById("editContactNumber").value.trim()
    });
    closeEditModal();
    renderUsers();
  } catch (err) {
    errBox.textContent = err && err.message ? err.message : "Could not update the account. Please try again.";
  }
});

const modal = document.getElementById("userModal");
document.getElementById("addUserBtn").addEventListener("click", () => modal.classList.add("open"));
document.getElementById("cancelUserBtn").addEventListener("click", () => modal.classList.remove("open"));

document.getElementById("userForm").addEventListener("submit", async (e) => {
  e.preventDefault();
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
    renderUsers();
  } catch (err) {
    // Surface partial/failed creation clearly instead of pretending it worked.
    alert(err && err.message ? err.message : "Could not create the account. Please try again.");
  }
});

renderUsers();
