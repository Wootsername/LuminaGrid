// ============================================================
// LuminaGrid — User Management
// Account Management (Create, Update, Deactivate, Role Mgmt)
// ============================================================

const currentRole = requireRole();
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

async function renderUsers() {
  const users = await DataService.getUsers();
  const body = document.getElementById("userTableBody");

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
          ${!["electrician", "finance"].includes(u.role) ? "" : `<button class="link-btn danger" onclick="deactivate(${htmlStringArgument(u.user_id)})">Deactivate</button>`}
        </td>
      </tr>`
    )
    .join("");
}

async function deactivate(userId) {
  if (!confirm("Deactivate this user account?")) return;
  try {
    await DataService.deactivateUser(userId);
    await renderUsers();
  } catch (error) {
    alert(error.message || "Could not deactivate the account.");
  }
}
window.deactivate = deactivate;

const modal = document.getElementById("userModal");
if (currentRole !== "super") document.querySelector('#userRoleSelect option[value="admin"]')?.remove();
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
