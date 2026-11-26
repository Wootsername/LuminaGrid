// ============================================================
// LuminaGrid — Login (index.html)
// Authenticates with Firebase Authentication
// (auth.signInWithEmailAndPassword) and verifies the matching
// LuminaGrid authorization record and active user profile.
//
// The password is checked ONLY by Firebase Authentication — it is
// never compared against mock-nodes.json and never stored in
// localStorage/sessionStorage or Realtime Database.
//
// No registration flow here: per the Use Case Diagram, account
// creation is administrative -- the Admin manages user accounts
// (electrician / finance) and the Super Admin creates the
// Barangay/LGU Administrator account. See user-management.html
// and super-admin.html.
// ============================================================

// Password visibility toggle
const toggleBtn = document.getElementById("togglePassword");
if (toggleBtn) {
  toggleBtn.addEventListener("click", () => {
    const pwInput = document.getElementById("loginPassword");
    const isHidden = pwInput.type === "password";
    pwInput.type = isHidden ? "text" : "password";
    toggleBtn.textContent = isHidden ? "🙈" : "👁";
  });
}

// Forgot password -> Firebase Authentication's email-based password reset.
// This client-only architecture has no OTP backend, so the previously
// inert link now sends Firebase's own reset email to the address typed
// in the Username field above.
const forgotLink = document.querySelector(".forgot-link");
if (forgotLink) {
  forgotLink.addEventListener("click", async (e) => {
    e.preventDefault();
    const emailInput = document.getElementById("loginEmail");
    const target = emailInput ? emailInput.value.trim() : "";
    if (!target) {
      alert("Enter your registered email in the field above first, then click \"forgot password?\".");
      return;
    }
    try {
      await auth.sendPasswordResetEmail(target);
      alert("Password reset email sent to " + target + ". Please check your inbox.");
    } catch (_) {
      // Generic message — do not reveal whether the address is registered.
      alert("Could not send the password reset email. Please check the email address and try again.");
    }
  });
}

const loginForm = document.getElementById("loginForm");
if (loginForm) {
  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();

    const email = document.getElementById("loginEmail").value.trim();
    const password = document.getElementById("loginPassword").value;
    const errorBox = document.getElementById("loginError");
    const btn = document.getElementById("loginBtn");

    errorBox.style.display = "none";
    btn.disabled = true;
    btn.textContent = "Signing in...";

    try {
      // 1) Real Firebase Authentication — credentials are verified by
      //    Firebase, not by any local/mock password comparison.
      const credential = await auth.signInWithEmailAndPassword(email, password);

      const profile = await resolveSessionProfile(credential.user);
      if (!profile) throw new Error("no-profile");
      cacheSessionProfile(profile);
      window.location.href = defaultLandingPage(profile.role);
    } catch (err) {
      try { await auth.signOut(); } catch (_) { /* The cached session is cleared below. */ }
      sessionStorage.clear();
      if (err && err.message === "no-profile") {
        errorBox.textContent = "No LuminaGrid profile is linked to this account. Contact your administrator.";
      } else if (err && err.message === "inactive") {
        errorBox.textContent = "This account has been deactivated. Contact your administrator.";
      } else {
        errorBox.textContent = "No account found with those credentials.";
      }
      errorBox.style.display = "block";
      btn.disabled = false;
      btn.textContent = "Log-In";
    }
  });
}
