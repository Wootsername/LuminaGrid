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
  { label: "Admin", path: "node-management.html", roles: ["super", "admin"], icon: "admin", activePaths: ["node-management.html", "user-management.html", "system-logs.html"] }
].map((item) => Object.freeze({
  ...item,
  roles: Object.freeze([...item.roles]),
  activePaths: item.activePaths ? Object.freeze([...item.activePaths]) : undefined
})));

function currentRouteName() {
  const path = window.location.pathname.replace(/\\/g, "/").split("/").pop() || "dashboard.html";
  const routeAliases = {
    energy: "energy_data.html",
    report: "energy-analytics.html",
    notifications: "notifications.html",
    dashboard: "dashboard.html",
    admin: "node-management.html"
  };
  return routeAliases[path] || path;
}

function renderGlobalNav() {
  const nav = document.getElementById("navLinks");
  const role = sessionStorage.getItem("luminagrid_role");
  if (!nav || !role) return;

  const currentRoute = currentRouteName();
  nav.innerHTML = NAV_ITEMS.map((item) => {
    const visible = item.roles.includes(role);
    const active = currentRoute === item.path || (item.activePaths || []).includes(currentRoute);
    const badge = item.icon === "notification"
      ? '<span class="nav-notif-badge" id="navNotifBadge" aria-label="Unread notifications"></span>'
      : '';
    return `<a href="${item.path}" class="${active ? "active" : ""}" data-roles="${item.roles.join(",")}" data-nav-icon="${item.icon}"${active ? ' aria-current="page"' : ""}${visible ? "" : " hidden"}>
      <span class="nav-icon" aria-hidden="true"></span>${item.label}${badge}
    </a>`;
  }).join("");
}

// Call on every protected page to enforce the Use Case Diagram's
// access boundaries (e.g. only 'admin' may see Node Management,
// User Management, Fault Records, System Logs).
// Since Step 9, sessionStorage is only a UI cache: Firebase
// Authentication is the actual source of truth for "is someone
// signed in", so a stale local session must not grant access.
function requireRole(allowedRoles) {
  const role = sessionStorage.getItem("luminagrid_role");
  if (!role) {
    window.location.href = "index.html";
    return null;
  }
  _enforceFirebaseSession();
  if (allowedRoles && !allowedRoles.includes(role)) {
    alert("Your role (" + roleLabel(role) + ") doesn't have access to this page.");
    // Redirect to a page the user can access: admin -> user management,
    // everyone else -> dashboard.
    window.location.href = role === "admin" ? "user-management.html" : "dashboard.html";
    return null;
  }
  return role;
}

// Verify via auth.onAuthStateChanged that Firebase Authentication really
// has a signed-in user, and that the linked /user profile still exists and
// is Active. If not, end the Auth session, clear the cached UI session and
// return to the login page. Smallest change that prevents a logged-out
// user from being treated as authenticated merely because stale
// sessionStorage exists. Role/profile data in sessionStorage remains only
// as UI convenience for the nav/chips.
function _enforceFirebaseSession() {
  if (typeof auth === "undefined" || !auth) return;
  auth.onAuthStateChanged(async (fbUser) => {
    const reject = async () => {
      try { await auth.signOut(); } catch (_) { /* already signed out */ }
      sessionStorage.clear();
      window.location.href = "index.html";
    };
    if (!fbUser) {
      // No Firebase Auth session — only stale local storage remains.
      await reject();
      return;
    }
    try {
      // Step 13 revision: authz-first resolution (auth.uid -> authz/{uid} ->
      // logical user_id -> own profile) so hardened rules never need a whole
      // /user scan. PERMISSION_DENIED means "no authz / deactivated" -> reject.
      // Missing authz under still-permissive rules (transition) falls back to
      // the legacy lookups. Other errors keep the existing blip tolerance.
      let profile = null;
      let entry = null;
      try {
        entry = await DataService.getAuthz(fbUser.uid);
      } catch (err) {
        if (err && err.code === "PERMISSION_DENIED") {
          await reject();
          return;
        }
        throw err; // transient read failure -> outer catch keeps session
      }
      if (entry && entry.user_id) {
        profile = await DataService.getUserById(entry.user_id);
      } else {
        profile = await DataService.getUserByAuthUid(fbUser.uid);
        if (!profile && fbUser.email) {
          profile = await DataService.getUserByEmail(fbUser.email);
        }
      }
      if (!profile || String(profile.status) !== "Active") {
        await reject();
      }
    } catch (_) {
      // Profile read failed (e.g. transient network error) — keep the
      // session rather than locking the user out on a blip.
    }
  });
}

// Wait for Firebase Auth to finish restoring persisted session before
// running initial RTDB reads on page load (no-op in non-Firebase/test VMs).
function waitForFirebaseAuth(timeoutMs = 3000) {
  if (typeof auth === "undefined" || !auth || auth.currentUser) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof unsubscribe === "function") unsubscribe();
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const unsubscribe = auth.onAuthStateChanged(() => finish());
  });
}

function gateNavByRole(role) {
  renderGlobalNav();
  configureRoleNavigation(role);
  document.querySelectorAll("#navLinks a").forEach((link) => {
    const allowed = (link.dataset.roles || "super,electrician,finance")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const visible = allowed.includes(role);
    link.hidden = !visible;
    link.setAttribute("aria-hidden", String(!visible));
  });
  refreshOperationalNavPill(role);
  // Kick off real-time notification badge polling
  _startNotificationBadgePolling();
}

function configureRoleNavigation(role) {
  if (!["super", "admin", "electrician", "finance"].includes(role)) return;

  document.body.classList.add("role-" + role);
  const sidebar = document.querySelector(".app-shell > .sidebar");
  const brand = sidebar && sidebar.querySelector(".brand");
  const nav = document.getElementById("navLinks");
  const userChip = sidebar && sidebar.querySelector(".user-chip");
  const userProfile = userChip && userChip.querySelector(".user-profile");
  const logout = document.getElementById("logoutLink");
  if (!sidebar || !brand || !nav || !userChip || !logout) return;

  setupOperationalNavPill(nav);

  const menuToggle = document.createElement("button");
  menuToggle.type = "button";
  menuToggle.className = "nav-menu-toggle";
  menuToggle.setAttribute("aria-controls", nav.id);
  menuToggle.setAttribute("aria-expanded", "false");
  menuToggle.innerHTML = '<span class="menu-icon" aria-hidden="true"></span><span>Menu</span>';
  brand.insertAdjacentElement("afterend", menuToggle);

  menuToggle.addEventListener("click", () => {
    const isOpen = sidebar.classList.toggle("nav-open");
    menuToggle.setAttribute("aria-expanded", String(isOpen));
    requestAnimationFrame(() => refreshOperationalNavPill(role));
  });
  sidebar.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && sidebar.classList.contains("nav-open")) {
      sidebar.classList.remove("nav-open");
      menuToggle.setAttribute("aria-expanded", "false");
      menuToggle.focus();
    }
  });
  nav.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (link && nav.contains(link)) {
      if (nav._operationalNavPill) {
        nav._operationalNavPill.move(link, link.classList.contains("active") ? "active" : "hover");
      }
      sidebar.classList.remove("nav-open");
      menuToggle.setAttribute("aria-expanded", "false");
    }
  });

  if (userProfile) {
    userProfile.setAttribute("role", "button");
    userProfile.setAttribute("tabindex", "0");
    userProfile.setAttribute("aria-label", "Open profile");
    userProfile.setAttribute("aria-haspopup", "dialog");
    userProfile.title = "View or update profile";
    if (!userProfile._profileTriggerBound) {
      userProfile.addEventListener("click", () => window.openProfileModal());
      userProfile.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          window.openProfileModal();
        }
      });
      userProfile._profileTriggerBound = true;
    }
  }
}

function setupOperationalNavPill(nav) {
  if (!nav || nav._operationalNavPill) return;

  const indicator = document.createElement("span");
  indicator.className = "nav-pill-indicator";
  indicator.setAttribute("aria-hidden", "true");
  nav.insertBefore(indicator, nav.firstChild);

  const activeLink = () =>
    nav.querySelector("a.active:not([hidden])") || nav.querySelector("a:not([hidden])");
  let pendingClickFrame = 0;
  const cancelPendingClickMove = () => {
    if (!pendingClickFrame) return;
    cancelAnimationFrame(pendingClickFrame);
    pendingClickFrame = 0;
  };
  const move = (link, state) => {
    if (!link || link.hidden || !nav.contains(link)) return;
    if (!nav.getClientRects().length) {
      indicator.style.opacity = "0";
      return;
    }

    const initializePosition = !indicator.classList.contains("is-positioned");
    if (initializePosition) indicator.classList.add("is-initializing");

    const navBounds = nav.getBoundingClientRect();
    const linkBounds = link.getBoundingClientRect();
    indicator.style.setProperty("--pill-x", Math.round(linkBounds.left - navBounds.left + nav.scrollLeft) + "px");
    indicator.style.setProperty("--pill-y", Math.round(linkBounds.top - navBounds.top + nav.scrollTop) + "px");
    indicator.style.setProperty("--pill-scale-x", (linkBounds.width / 100).toFixed(4));
    indicator.style.setProperty("--pill-scale-y", (linkBounds.height / 40).toFixed(4));
    indicator.classList.toggle("is-hover", state === "hover");
    nav.classList.toggle("nav-pill-hovering", state === "hover" && !link.classList.contains("active"));
    indicator.style.opacity = "1";

    if (initializePosition) {
      indicator.classList.add("is-positioned");
      indicator.offsetWidth;
      requestAnimationFrame(() => indicator.classList.remove("is-initializing"));
    }
  };
  const restoreActive = () => {
    cancelPendingClickMove();
    move(activeLink(), "active");
  };

  nav.addEventListener("pointerover", (event) => {
    cancelPendingClickMove();
    const link = event.target.closest("a");
    if (link && nav.contains(link)) {
      move(link, link.classList.contains("active") ? "active" : "hover");
    }
  });
  nav.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (!link || !nav.contains(link)) return;
    cancelPendingClickMove();
    pendingClickFrame = requestAnimationFrame(() => {
      pendingClickFrame = 0;
      move(link, link.classList.contains("active") ? "active" : "hover");
    });
  });
  nav.addEventListener("pointerleave", restoreActive);
  nav.addEventListener("focusin", (event) => {
    cancelPendingClickMove();
    const link = event.target.closest("a");
    if (link && nav.contains(link)) {
      move(link, link.classList.contains("active") ? "active" : "hover");
    }
  });
  nav.addEventListener("focusout", (event) => {
    cancelPendingClickMove();
    const nextLink = event.relatedTarget && event.relatedTarget.closest
      ? event.relatedTarget.closest("a")
      : null;
    if (nextLink && nav.contains(nextLink)) {
      move(nextLink, nextLink.classList.contains("active") ? "active" : "hover");
    } else {
      restoreActive();
    }
  });
  window.addEventListener("resize", () => requestAnimationFrame(restoreActive));

  nav._operationalNavPill = { move, restoreActive };
}

function refreshOperationalNavPill(role) {
  if (!["super", "admin", "electrician", "finance"].includes(role)) return;
  const nav = document.getElementById("navLinks");
  if (nav && nav._operationalNavPill) nav._operationalNavPill.restoreActive();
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

function _manilaDayString(date) {
  return date.toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
}

function matchesDateFilter(isoOrMs, mode, specificDate) {
  if (!mode) return true;
  if (!isoOrMs) return false;
  const parsed = isoOrMs instanceof Date ? isoOrMs : new Date(isoOrMs);
  const ms = parsed.getTime();
  if (!Number.isFinite(ms)) return false;

  const recDay = _manilaDayString(parsed);
  const now = new Date();
  const nowDay = _manilaDayString(now);

  if (mode === "week") {
    const diff = now.getTime() - ms;
    return diff >= -60000 && diff <= 7 * 24 * 60 * 60 * 1000;
  }
  if (mode === "month") {
    return recDay.slice(0, 7) === nowDay.slice(0, 7);
  }
  if (mode === "year") {
    return recDay.slice(0, 4) === nowDay.slice(0, 4);
  }
  if (mode === "date") {
    return !specificDate || recDay === specificDate;
  }
  return true;
}

function wireDateFilterControls(selectEl, dateInputEl, onChange) {
  if (!selectEl) return;
  const syncVisibility = () => {
    if (dateInputEl) {
      dateInputEl.hidden = selectEl.value !== "date";
    }
  };
  syncVisibility();
  selectEl.addEventListener("change", () => {
    syncVisibility();
    onChange();
  });
  if (dateInputEl) {
    dateInputEl.addEventListener("change", onChange);
  }
}
