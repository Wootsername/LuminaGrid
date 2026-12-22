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
const loginPasswordInput = document.getElementById("loginPassword");
if (toggleBtn && loginPasswordInput && typeof wirePasswordToggle === "function") {
  wirePasswordToggle(toggleBtn, loginPasswordInput);
}

// Forgot password (forgot-password.html) -> Firebase Authentication's email-based
// password reset. Reuses Firebase Auth directly without exposing whether an
// address is registered, and prevents duplicate submissions while in flight.
const forgotPasswordForm = document.getElementById("forgotPasswordForm");
if (forgotPasswordForm) {
  const emailInput = document.getElementById("forgotEmail");
  const errorBox = document.getElementById("forgotError");
  const sendBtn = document.getElementById("sendResetBtn");
  const formView = document.getElementById("forgotFormView");
  const confirmView = document.getElementById("forgotConfirmationView");
  const retryBtn = document.getElementById("forgotRetryBtn");
  let sendingReset = false;

  const showForgotError = (message) => {
    if (!errorBox) return;
    errorBox.textContent = message;
    errorBox.style.display = "block";
  };

  const clearForgotError = () => {
    if (!errorBox) return;
    errorBox.textContent = "";
    errorBox.style.display = "none";
  };

  const showForgotConfirmation = () => {
    if (formView) formView.hidden = true;
    if (confirmView) confirmView.hidden = false;
    if (typeof showLuminaToast === "function") {
      showLuminaToast(
        "If an account is associated with that address, check your inbox and spam folder for a password reset link.",
        { type: "success", title: "Reset Link Sent" }
      );
    }
  };

  if (emailInput) {
    emailInput.addEventListener("input", () => {
      if (errorBox && errorBox.style.display === "block") clearForgotError();
    });
  }

  if (retryBtn) {
    retryBtn.addEventListener("click", () => {
      if (confirmView) confirmView.hidden = true;
      if (formView) formView.hidden = false;
      clearForgotError();
      if (emailInput) emailInput.focus();
    });
  }

  forgotPasswordForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (sendingReset) return;

    const target = emailInput ? emailInput.value.trim() : "";
    clearForgotError();

    if (!target || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
      showForgotError("Please enter a valid email address.");
      if (emailInput) emailInput.focus();
      return;
    }

    sendingReset = true;
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.textContent = "Sending Reset Link...";
    }

    try {
      await auth.sendPasswordResetEmail(target);
      showForgotConfirmation();
    } catch (err) {
      // Account-enumeration protection: auth/user-not-found must behave identically
      // to a registered account so callers cannot probe which emails exist.
      const code = err && err.code ? String(err.code) : "";
      if (code === "auth/user-not-found") {
        showForgotConfirmation();
        return;
      }
      let message = "Could not send the password reset email. Please check your connection and try again.";
      if (code === "auth/invalid-email") {
        message = "Please enter a valid email address.";
      } else if (code === "auth/too-many-requests") {
        message = "Too many reset requests. Please wait a moment and try again.";
      } else if (code === "auth/network-request-failed") {
        message = "Network error while sending the reset request. Please check your connection and try again.";
      }
      showForgotError(message);
      if (typeof showLuminaToast === "function") {
        showLuminaToast(message, { type: "error", title: "Reset Request Failed" });
      }
    } finally {
      sendingReset = false;
      if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.textContent = "Send Reset Link";
      }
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
