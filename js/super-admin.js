// ============================================================
// LuminaGrid — Super Admin
// ============================================================

if (typeof paintUserChip === "function") paintUserChip();
if (typeof wireLogout === "function") wireLogout();

const createAdminForm = document.getElementById("createAdminForm");
if (createAdminForm) {
  createAdminForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const resultDiv = document.getElementById("createAdminResult");

    const newAdmin = {
      first_name: document.getElementById("saFirstName").value.trim(),
      last_name: document.getElementById("saLastName").value.trim(),
      email: document.getElementById("saEmail").value.trim(),
      contact_number: document.getElementById("saContact").value.trim(),
      role: "admin",
      // Consumed by Firebase Auth only (secondary UserCreator app) —
      // never written to the Realtime Database /user node.
      password: document.getElementById("saPassword").value
    };

    try {
      // Creates BOTH the Firebase Auth account and the /user profile on the
      // secondary app, so no currently signed-in session is replaced.
      await DataService.addUser(newAdmin);
      resultDiv.textContent = `✓ Barangay Administrator account created for ${newAdmin.first_name} ${newAdmin.last_name} (${newAdmin.email})`;
      createAdminForm.reset();
    } catch (err) {
      resultDiv.textContent = "";
      alert(err && err.message ? err.message : "Could not create the administrator account. Please try again.");
    }
  });
}
