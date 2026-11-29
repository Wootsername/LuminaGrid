// ============================================================
// LuminaGrid — Super Administrator Dashboard
// Requires role "super". Provides account provisioning + user list.
// ============================================================

// Enforce super admin access on this page
const currentRole = requireRole(["super"]);
if (!currentRole) return;

paintUserChip();
wireLogout();

// Show current super admin in top bar
const nameEl = document.getElementById("superUserName");
const roleEl = document.getElementById("superUserRole");
if (nameEl) nameEl.textContent = sessionStorage.getItem("luminagrid_name") || "Super Administrator";
if (roleEl) roleEl.textContent = roleLabel("super");

// ---------- Logout ----------
const superLogout = document.getElementById("superLogout");
if (superLogout) {
  superLogout.addEventListener("click", async (e) => {
    e.preventDefault();
    try {
      if (typeof auth !== "undefined" && auth) await auth.signOut();
    } catch (_) { /* ignore */ }
    sessionStorage.clear();
    window.location.href = "index.html";
  });
}

// ---------- Render all users ----------
async function renderSuperUsers() {
  try {
    const users = await DataService.getUsers();
    const tbody = document.getElementById("superUserTableBody");
    tbody.innerHTML = users
      .map(
        (u) => `
        <tr>
          <td><strong>${escapeHtml(u.user_id)}</strong></td>
          <td>${escapeHtml(u.first_name)} ${escapeHtml(u.last_name)}</td>
          <td>${escapeHtml(u.email)}</td>
          <td><span class="role-badge" style="background:var(--gray-200); color:var(--navy-900);">${roleLabel(u.role)}</span></td>
          <td>${escapeHtml(u.contact_number || "—")}</td>
          <td><span class="status-pill ${u.status === 'Deactivated' ? 'offline' : 'ok'}"">${escapeHtml(u.status || 'Active')}</span></td>
          <td>
            ${u.role === "super" ? "" : `<button class="link-btn danger" onclick="suDeactivate(${escapeHtml(u.user_id)})">Deactivate</button>`}
          </td>
        </tr>`
      )
      .join("");
  } catch (err) {
    const tbody = document.getElementById("superUserTableBody");
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="empty-state">Error loading users: ${escapeHtml(err && err.message ? err.message : String(err))}</td></tr>`;
  }
}

async function suDeactivate(userId) {
  if (!confirm("Deactivate this user account?")) return;
  try {
    await DataService.deactivateUser(userId);
    renderSuperUsers();
  } catch (err) {
    alert("Could not deactivate user: " + (err && err.message ? err.message : String(err)));
  }
}

// ---------- Create user account (any role) ----------
const superCreateForm = document.getElementById("superCreateUserForm");
const superCreateResult = document.getElementById("superCreateResult");
const suCancelBtn = document.getElementById("suCancelBtn");

if (superCreateForm) {
  suCancelBtn.addEventListener("click", () => {
    superCreateForm.reset();
    superCreateResult.textContent = "";
  });

  superCreateForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    superCreateResult.textContent = "";

    try {
      await DataService.addUser({
        first_name: document.getElementById("suFirstName").value.trim(),
        last_name: document.getElementById("suLastName").value.trim(),
        email: document.getElementById("suEmail").value.trim(),
        contact_number: document.getElementById("suContact").value.trim(),
        role: document.getElementById("suRoleSelect").value,
        password: document.getElementById("suPassword").value
      });
      superCreateResult.textContent = `✓ Account created for ${document.getElementById("suFirstName").value} ${document.getElementById("suLastName").value} (${document.getElementById("suRoleSelect").value})`;
      superCreateForm.reset();
      renderSuperUsers();
    } catch (err) {
      superCreateResult.textContent = "";
      alert(err && err.message ? err.message : "Could not create the account. Please try again.");
    }
  });
}

renderSuperUsers();