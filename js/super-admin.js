// ============================================================
// LuminaGrid — Super Administrator Portal & Provisioning Panel
// Server-side authorization via Firebase Authentication +
// /authz/{uid} + Firebase Security Rules (role === "super").
// ============================================================

const superAuthView = document.getElementById("superAuthView");
const superPanelShell = document.getElementById("superPanelShell");
let verifiedSuperProfile = null;

function showSuperLoginView() {
  verifiedSuperProfile = null;
  if (superAuthView) superAuthView.hidden = false;
  if (superPanelShell) superPanelShell.hidden = true;
}

function showSuperPanelView(profile) {
  verifiedSuperProfile = profile;
  if (typeof cacheSessionProfile === "function") cacheSessionProfile(profile);
  if (superAuthView) superAuthView.hidden = true;
  if (superPanelShell) superPanelShell.hidden = false;
  if (typeof paintUserChip === "function") paintUserChip();
  if (typeof wireLogout === "function") wireLogout();
}

// Reconcile existing Firebase Auth session on load:
// - Verified active "super" -> open Super Admin Control Panel (#superPanelShell)
// - Signed in as another role -> redirect to that role's authorized landing page
// - Unauthenticated -> show Super Admin Sign-In portal (#superAuthView)
if (typeof auth !== "undefined" && auth && typeof auth.onAuthStateChanged === "function") {
  auth.onAuthStateChanged(async (fbUser) => {
    if (!fbUser) {
      showSuperLoginView();
      return;
    }
    try {
      const profile = typeof resolveSessionProfile === "function"
        ? await resolveSessionProfile(fbUser)
        : null;
      if (!profile) {
        try { await auth.signOut(); } catch (_) { /* ignore */ }
        sessionStorage.clear();
        showSuperLoginView();
        return;
      }
      if (profile.role !== "super") {
        window.location.replace(
          typeof defaultLandingPage === "function" ? defaultLandingPage(profile.role) : "dashboard.html"
        );
        return;
      }
      showSuperPanelView(profile);
    } catch (_) {
      try { await auth.signOut(); } catch (_) { /* ignore */ }
      sessionStorage.clear();
      showSuperLoginView();
    }
  });
}

// Password visibility toggle for super admin login
const superToggle = document.getElementById("superTogglePassword");
const superPasswordInput = document.getElementById("superPassword");
if (superToggle && superPasswordInput && typeof wirePasswordToggle === "function") {
  wirePasswordToggle(superToggle, superPasswordInput);
}

// ---------- Firebase Authentication Sign-In ----------
const superLoginForm = document.getElementById("superLoginForm");
const superLoginError = document.getElementById("superLoginError");
const superLoginBtn = document.getElementById("superLoginBtn");

if (superLoginForm) {
  superLoginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    superLoginError.textContent = "";
    superLoginError.style.display = "none";

    const email = document.getElementById("superEmail").value.trim();
    const password = document.getElementById("superPassword").value;
    if (!email || !password) return;

    superLoginBtn.disabled = true;
    superLoginBtn.textContent = "Signing in...";

    try {
      const credential = await auth.signInWithEmailAndPassword(email, password);
      const profile = await resolveSessionProfile(credential.user);
      if (!profile) {
        await auth.signOut();
        throw new Error("no-profile");
      }
      if (profile.role !== "super") {
        await auth.signOut();
        throw new Error("not-super");
      }
      cacheSessionProfile(profile);
      window.location.href = "dashboard.html";
    } catch (err) {
      try { await auth.signOut(); } catch (_) { /* ignore */ }
      sessionStorage.clear();
      if (err && err.message === "no-profile") {
        superLoginError.textContent = "No Super Administrator profile is linked to this account.";
      } else if (err && err.message === "inactive") {
        superLoginError.textContent = "This Super Administrator account has been deactivated.";
      } else if (err && err.message === "not-super") {
        superLoginError.textContent = "This account is not a Super Administrator.";
      } else {
        superLoginError.textContent = "Invalid email or password.";
      }
      superLoginError.style.display = "block";
      superLoginBtn.disabled = false;
      superLoginBtn.textContent = "Sign In as Super Admin";
    }
  });
}

// ---------- Create Barangay / LGU Administrator Account ----------
const createAdminForm = document.getElementById("createAdminForm");
if (createAdminForm) {
  createAdminForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const resultDiv = document.getElementById("createAdminResult");
    const activeRole = verifiedSuperProfile?.role ||
      (typeof currentSessionProfile === "function" && currentSessionProfile()?.role);
    if (activeRole !== "super") {
      const msg = "Only a verified Super Administrator session may create an Administrator account.";
      if (typeof showLuminaToast === "function") {
        showLuminaToast(msg, { type: "error", title: "Authorization Required" });
      } else {
        alert(msg);
      }
      return;
    }

    const newAdmin = {
      first_name: document.getElementById("saFirstName").value.trim(),
      last_name: document.getElementById("saLastName").value.trim(),
      email: document.getElementById("saEmail").value.trim(),
      contact_number: document.getElementById("saContact").value.trim(),
      role: "admin",
      password: document.getElementById("saPassword").value
    };

    try {
      await DataService.addUser(newAdmin);
      const msg = `Barangay Administrator account created for ${newAdmin.first_name} ${newAdmin.last_name} (${newAdmin.email})`;
      if (resultDiv) resultDiv.textContent = "✓ " + msg;
      if (typeof showLuminaToast === "function") {
        showLuminaToast(msg, { title: "Administrator Created" });
      }
      createAdminForm.reset();
    } catch (err) {
      if (resultDiv) resultDiv.textContent = "";
      const msg = err && err.message ? err.message : "Could not create the administrator account. Please try again.";
      if (typeof showLuminaToast === "function") {
        showLuminaToast(msg, { type: "error", title: "Creation Failed" });
      } else {
        alert(msg);
      }
    }
  });
}
