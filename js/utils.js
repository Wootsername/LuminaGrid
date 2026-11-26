// ============================================================
// LuminaGrid — Shared Utilities
// Loaded on every page after firebase-config.js / data-service.js.
// ============================================================

const HTML_ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => HTML_ENTITIES[character]);
}

function htmlStringArgument(value) {
  // Quote for JavaScript, then escape for the surrounding HTML attribute.
  return escapeHtml(JSON.stringify(String(value)));
}

function streetlightCoordinates({ latitude, longitude }) {
  const coordinates = [latitude, longitude].map(value =>
    typeof value === "string" && value.trim() ? Number(value) : value);
  const [lat, lng] = coordinates;
  return Number.isFinite(lat) && Math.abs(lat) <= 90 &&
    Number.isFinite(lng) && Math.abs(lng) <= 180 ? coordinates : null;
}

function roleLabel(role) {
  switch (role) {
    case "super": return "Super Administrator";
    case "admin": return "Barangay / LGU Administrator";
    case "electrician": return "Maintenance Electrician";
    case "finance": return "Budget / Finance Officer";
    default: return "User";
  }
}

function formatInitials(name) {
  if (!name) return "—";
  const normalized = name.trim();

  if (normalized.toLowerCase() === "juan dela cruz") {
    return "JDL";
  }

  const parts = normalized.split(/\s+/).filter(Boolean);
  if (!parts.length) return "—";

  const initials = parts
    .slice(0, 3)
    .map(part => part.charAt(0).toUpperCase())
    .join("");

  return initials || "—";
}

const NAV_ITEMS = Object.freeze([
  { label: "Dashboard", path: "dashboard.html", roles: ["super", "electrician", "finance"], icon: "dashboard" },
  { label: "Energy", path: "energy_data.html", roles: ["super", "finance"], icon: "energy" },
  { label: "Notification", path: "notifications.html", roles: ["super", "electrician"], icon: "notification" },
  { label: "Report", path: "energy-analytics.html", roles: ["super", "finance"], icon: "report" },
  { label: "History", path: "fault-records.html", roles: ["super", "electrician"], icon: "history" },
  { label: "Maintenance", path: "maintenance.html", roles: ["super", "electrician"], icon: "maintenance" },
  { label: "Admin", path: "node-management.html", roles: ["super", "admin"], icon: "admin",
    relatedPaths: ["user-management.html", "system-logs.html"] },
  { label: "Super Admin", path: "super-admin.html", roles: ["super"], icon: "admin" }
]);

const USER_ROLES = new Set(["super", "admin", "electrician", "finance"]);
let pageSession = null;
let protectedPage = null;

function defaultLandingPage(role) {
  return role === "admin" ? "user-management.html" : "dashboard.html";
}

async function resolveSessionProfile(fbUser) {
  if (!fbUser?.uid) return null;
  const entry = await DataService.getAuthz(fbUser.uid);
  if (!entry?.user_id || entry.status !== "Active" || !USER_ROLES.has(entry.role)) return null;
  const profile = await DataService.getUserById(entry.user_id);
  if (profile?.status === "Deactivated") throw new Error("inactive");
  if (!profile || profile.status !== "Active" || profile.role !== entry.role
      || profile.user_id !== entry.user_id || (profile.auth_uid && profile.auth_uid !== fbUser.uid)) return null;
  return profile;
}

function cacheSessionProfile(profile) {
  const displayName = [profile.first_name, profile.last_name].filter(Boolean).join(" ")
    || profile.full_name || "";
  sessionStorage.setItem("luminagrid_role", profile.role);
  sessionStorage.setItem("luminagrid_user_id", profile.user_id);
  sessionStorage.setItem("luminagrid_name", displayName);
  sessionStorage.setItem("luminagrid_initials", formatInitials(displayName));
}

function currentSessionProfile() {
  return pageSession?.profile || null;
}

function requireRole() {
  return currentSessionProfile()?.role || null;
}

function loadProtectedScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Could not load " + src));
    document.body.append(script);
  });
}

function openProtectedPage(page, scripts) {
  protectedPage = page;
  const pageAccess = NAV_ITEMS.find(item => item.path === page || item.relatedPaths?.includes(page));
  const redirect = (target) => {
    pageSession = null;
    document.documentElement.setAttribute("data-auth-pending", "");
    window.location.replace(target);
  };
  const endSession = () => {
    sessionStorage.clear();
    redirect("index.html");
  };
  if (typeof auth === "undefined" || !auth) {
    endSession();
    return;
  }
  const observe = auth.onIdTokenChanged || auth.onAuthStateChanged;
  let attempt = 0;
  observe.call(auth, async fbUser => {
    const checking = ++attempt;
    if (!fbUser) {
      endSession();
      return;
    }
    let profile = null;
    try {
      profile = await resolveSessionProfile(fbUser);
    } catch (error) {
      if (checking !== attempt) return;
      if (error.code !== "PERMISSION_DENIED" && error.message !== "inactive") {
        console.warn("LuminaGrid session verification failed.", error.code || error.name);
      }
    }
    if (checking !== attempt) return;
    if (!profile) {
      endSession();
      try { await auth.signOut(); } catch (_) { /* The page session has ended. */ }
      return;
    }
    if (!pageAccess?.roles.includes(profile.role)) {
      redirect(defaultLandingPage(profile.role));
      return;
    }
    if (pageSession) {
      if (pageSession.uid !== fbUser.uid || pageSession.profile.role !== profile.role
          || pageSession.profile.user_id !== profile.user_id) {
        pageSession = null;
        document.documentElement.setAttribute("data-auth-pending", "");
        window.location.reload();
      }
      return;
    }

    pageSession = { uid: fbUser.uid, profile: Object.freeze(profile) };
    cacheSessionProfile(profile);
    try {
      for (const script of scripts) {
        if (!pageSession) return;
        await loadProtectedScript(script);
      }
    } catch (error) {
      console.error(error);
      const message = document.createElement("p");
      message.setAttribute("role", "alert");
      message.textContent = "This page could not load. Refresh to try again.";
      document.body.prepend(message);
    }
    if (pageSession) document.documentElement.removeAttribute("data-auth-pending");
  });
}

function renderGlobalNav() {
  const nav = document.getElementById("navLinks");
  const role = requireRole();
  if (!nav || !role) return;

  nav.innerHTML = NAV_ITEMS.filter(item => item.roles.includes(role)).map(item => {
    const active = protectedPage === item.path || item.relatedPaths?.includes(protectedPage);
    const badge = item.icon === "notification"
      ? '<span class="nav-notif-badge" id="navNotifBadge" aria-label="Unread notifications"></span>'
      : "";
    return `<a href="${item.path}"${active ? ' class="active" aria-current="page"' : ""} data-nav-icon="${item.icon}">
      <span class="nav-icon" aria-hidden="true"></span>${item.label}${badge}
    </a>`;
  }).join("");
}

function gateNavByRole() {
  renderGlobalNav();
  if (document.getElementById("navNotifBadge")) _startNotificationBadgePolling();
}

// ---- Real-time notification badge ----
let _notifBadgeInterval = null;

async function _updateNotificationBadge() {
  try {
    if (typeof DataService === "undefined") return;
    const count = await DataService.getUnreadCount();
    const badge = document.getElementById("navNotifBadge");
    if (!badge) return;
    if (count > 0) {
      badge.textContent = count > 99 ? "99+" : count;
      badge.classList.add("visible");
      badge.setAttribute("aria-label", count + " unread notifications");
    } else {
      badge.textContent = "";
      badge.classList.remove("visible");
      badge.setAttribute("aria-label", "No unread notifications");
    }
  } catch (_) { /* silent — badge is non-critical */ }
}

function _startNotificationBadgePolling() {
  if (_notifBadgeInterval) return; // already running
  _updateNotificationBadge(); // immediate first paint
  _notifBadgeInterval = setInterval(_updateNotificationBadge, 3000);
}

function paintUserChip() {
  const nameEl = document.getElementById("userName");
  const roleEl = document.getElementById("userRole");
  const avatarEl = document.querySelector(".user-avatar");
  const fullName = sessionStorage.getItem("luminagrid_name") || "";
  const initials = sessionStorage.getItem("luminagrid_initials") || formatInitials(fullName);

  if (nameEl) nameEl.textContent = fullName || "User";
  if (roleEl) roleEl.textContent = roleLabel(sessionStorage.getItem("luminagrid_role"));
  // Fill the round initials circle with the real logged-in user's initials,
  // so it matches the name (this also updates live after a profile edit).
  if (avatarEl) avatarEl.textContent = initials || "—";
}

function wireLogout() {
  const link = document.getElementById("logoutLink");
  if (!link) return;
  link.addEventListener("click", async (e) => {
    e.preventDefault();
    // Firebase Authentication is the actual session — end it FIRST, then
    // clear the UI cache and apply the existing redirect behavior.
    try {
      if (typeof auth !== "undefined" && auth) await auth.signOut();
    } catch (_) { /* still clear local state */ }
    sessionStorage.clear();
    window.location.href = "index.html";
  });
}

function formatDateTime(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-PH", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
  });
}
