// ============================================================
// LuminaGrid — Super Administrator
// Two-step entry:
//   1) Developer passphrase (extra security gate)
//   2) Firebase Authentication (email/password) + role check
// ============================================================

// Prototype developer passphrase. Change this before deployment.
const SUPER_ADMIN_PASSPHRASE = "LuminaGridSuper2026!";

// ---------- Step 1: Passphrase gate ----------
const passphraseForm = document.getElementById("passphraseForm");
const passphraseError = document.getElementById("passphraseError");
const stepPassphrase = document.getElementById("stepPassphrase");
const stepLogin = document.getElementById("stepLogin");

if (passphraseForm) {
  passphraseForm.addEventListener("submit", (e) => {
    e.preventDefault();
    passphraseError.textContent = "";
    passphraseError.style.display = "none";

    const pass = document.getElementById("superPassphrase").value;
    if (!pass) return;

    if (pass === SUPER_ADMIN_PASSPHRASE) {
      stepPassphrase.style.display = "none";
      stepLogin.style.display = "block";
      document.getElementById("superEmail").focus();
    } else {
      passphraseError.textContent = "Incorrect passphrase. Please try again.";
      passphraseError.style.display = "block";
      document.getElementById("superPassphrase").value = "";
      document.getElementById("superPassphrase").focus();
    }
  });
}

// Password visibility toggle for super admin login
const superToggle = document.getElementById("superTogglePassword");
if (superToggle) {
  superToggle.addEventListener("click", () => {
    const pw = document.getElementById("superPassword");
    const isHidden = pw.type === "password";
    pw.type = isHidden ? "text" : "password";
    superToggle.textContent = isHidden ? "🙈" : "👁";
  });
}

// ---------- Step 2: Firebase Authentication ----------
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

      // Resolve the LuminaGrid profile to confirm role is "super"
      let user = null;
      try {
        const authzEntry = await DataService.getAuthz(credential.user.uid);
        if (authzEntry && authzEntry.user_id) {
          user = await DataService.getUserById(authzEntry.user_id);
        }
      } catch (_) { /* fall through to legacy lookups */ }
      if (!user) {
        try { user = await DataService.getUserByAuthUid(credential.user.uid); } catch (_) { /* fall through */ }
      }
      if (!user && credential.user.email) {
        try { user = await DataService.getUserByEmail(credential.user.email); } catch (_) { /* fall through */ }
      }

      if (!user) {
        await auth.signOut();
        throw new Error("no-profile");
      }
      if (String(user.status) !== "Active") {
        await auth.signOut();
        throw new Error("inactive");
      }
      if (user.role !== "super") {
        await auth.signOut();
        throw new Error("not-super");
      }

      // Cache session for UI
      const fullName = user.first_name + " " + user.last_name;
      const initials = typeof formatInitials === "function"
        ? formatInitials(fullName)
        : fullName.split(/\s+/).filter(Boolean).slice(0, 3).map(part => part.charAt(0).toUpperCase()).join("");
      sessionStorage.setItem("luminagrid_role", user.role);
      sessionStorage.setItem("luminagrid_name", fullName);
      sessionStorage.setItem("luminagrid_initials", initials);
      sessionStorage.setItem("luminagrid_user_id", user.user_id);

      window.location.href = "dashboard.html";
    } catch (err) {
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
      superLoginBtn.textContent = "Sign In as Super Administrator";
    }
  });
}