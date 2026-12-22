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
  { label: "Admin", path: "node-management.html", roles: ["super", "admin"], icon: "admin", activePaths: ["node-management.html", "user-management.html", "system-logs.html"], relatedPaths: ["user-management.html", "system-logs.html"] }
].map((item) => Object.freeze({
  ...item,
  roles: Object.freeze([...item.roles]),
  activePaths: item.activePaths ? Object.freeze([...item.activePaths]) : undefined,
  relatedPaths: item.relatedPaths ? Object.freeze([...item.relatedPaths]) : undefined
})));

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

function loadProtectedScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Could not load " + src));
    document.body.appendChild(script);
  });
}

function openProtectedPage(page, scripts) {
  protectedPage = page;
  const pageAccess = NAV_ITEMS.find(item =>
    item.path === page || item.relatedPaths?.includes(page) || item.activePaths?.includes(page)
  );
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

function currentRouteName() {
  if (protectedPage) return protectedPage;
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
  const role = currentSessionProfile()?.role || sessionStorage.getItem("luminagrid_role");
  if (!nav || !role) return;

  const currentRoute = currentRouteName();
  const existingLinks = Array.from(nav.querySelectorAll(":scope > a"));
  const canReuseExisting =
    existingLinks.length === NAV_ITEMS.length &&
    NAV_ITEMS.every((item, idx) => {
      const link = existingLinks[idx];
      return link && link.getAttribute("href") === item.path && link.dataset.navIcon === item.icon;
    });

  if (canReuseExisting) {
    NAV_ITEMS.forEach((item, idx) => {
      const link = existingLinks[idx];
      const visible = item.roles.includes(role);
      const active = currentRoute === item.path || (item.activePaths || []).includes(currentRoute);
      link.classList.toggle("active", active);
      link.dataset.roles = item.roles.join(",");
      if (active) {
        link.setAttribute("aria-current", "page");
      } else {
        link.removeAttribute("aria-current");
      }
      link.hidden = !visible;
      link.setAttribute("aria-hidden", String(!visible));
      if (item.icon === "notification" && !link.querySelector("#navNotifBadge")) {
        const badge = document.createElement("span");
        badge.className = "nav-notif-badge";
        badge.id = "navNotifBadge";
        badge.setAttribute("aria-label", "Unread notifications");
        link.appendChild(badge);
      }
    });
    return;
  }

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

function requireRole(allowedRoles) {
  const verified = currentSessionProfile();
  if (verified) {
    if (allowedRoles && !allowedRoles.includes(verified.role)) {
      window.location.href = defaultLandingPage(verified.role);
      return null;
    }
    return verified.role;
  }
  if (protectedPage) return null;
  const role = sessionStorage.getItem("luminagrid_role");
  if (!role) {
    window.location.href = "index.html";
    return null;
  }
  _enforceFirebaseSession(allowedRoles);
  if (allowedRoles && !allowedRoles.includes(role)) {
    alert("Your role (" + roleLabel(role) + ") doesn't have access to this page.");
    window.location.href = defaultLandingPage(role);
    return null;
  }
  return role;
}

function _enforceFirebaseSession(allowedRoles) {
  if (typeof auth === "undefined" || !auth) return;
  auth.onAuthStateChanged(async (fbUser) => {
    const reject = async () => {
      try { await auth.signOut(); } catch (_) { /* already signed out */ }
      sessionStorage.clear();
      window.location.href = "index.html";
    };
    if (!fbUser) {
      await reject();
      return;
    }
    try {
      let profile = null;
      let entry = null;
      try {
        entry = await DataService.getAuthz(fbUser.uid);
      } catch (err) {
        if (err && err.code === "PERMISSION_DENIED") {
          await reject();
          return;
        }
        throw err;
      }
      if (entry) {
        if (String(entry.status) !== "Active" || !USER_ROLES.has(entry.role) || !entry.user_id) {
          await reject();
          return;
        }
        profile = await DataService.getUserById(entry.user_id);
      } else {
        profile = await DataService.getUserByAuthUid(fbUser.uid);
        if (!profile && fbUser.email) {
          profile = await DataService.getUserByEmail(fbUser.email);
        }
      }
      if (!profile || String(profile.status) !== "Active") {
        await reject();
        return;
      }
      if (entry && profile.role && entry.role !== profile.role) {
        await reject();
        return;
      }
      const authoritativeRole = (entry && entry.role) || profile.role;
      if (!authoritativeRole || !USER_ROLES.has(authoritativeRole)) {
        await reject();
        return;
      }
      if (sessionStorage.getItem("luminagrid_role") !== authoritativeRole) {
        sessionStorage.setItem("luminagrid_role", authoritativeRole);
      }
      if (profile.user_id && sessionStorage.getItem("luminagrid_user_id") !== String(profile.user_id)) {
        sessionStorage.setItem("luminagrid_user_id", String(profile.user_id));
      }
      if (allowedRoles && !allowedRoles.includes(authoritativeRole)) {
        window.location.href = defaultLandingPage(authoritativeRole);
      }
    } catch (_) {
      // Transient read failure keeps existing session; security rules remain authoritative.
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

function applyOperationalNavVisibility(role) {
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
}

function gateNavByRole(role) {
  applyOperationalNavVisibility(role);
  // Kick off real-time notification badge polling
  _startNotificationBadgePolling();
}

function configureRoleNavigation(role) {
  if (!["super", "admin", "electrician", "finance"].includes(role)) return;

  document.body.classList.remove("role-super", "role-admin", "role-electrician", "role-finance");
  document.body.classList.add("role-" + role);
  const sidebar = document.querySelector(".app-shell > .sidebar");
  const brand = sidebar && sidebar.querySelector(".brand");
  const nav = document.getElementById("navLinks");
  const userChip = sidebar && sidebar.querySelector(".user-chip");
  const userProfile = userChip && userChip.querySelector(".user-profile");
  const logout = document.getElementById("logoutLink");
  if (!sidebar || !brand || !nav || !userChip || !logout) return;

  setupOperationalNavPill(nav);

  let menuToggle = sidebar.querySelector(".nav-menu-toggle");
  if (!menuToggle) {
    menuToggle = document.createElement("button");
    menuToggle.type = "button";
    menuToggle.className = "nav-menu-toggle";
    menuToggle.setAttribute("aria-controls", nav.id);
    menuToggle.setAttribute("aria-expanded", "false");
    menuToggle.setAttribute("aria-label", "Toggle navigation menu");
    menuToggle.innerHTML = '<span class="menu-icon" aria-hidden="true"></span><span class="sr-only">Menu</span>';
    userChip.insertAdjacentElement("afterend", menuToggle);

    const closeNavDropdown = (restoreFocus = false) => {
      if (!sidebar.classList.contains("nav-open")) return;
      sidebar.classList.remove("nav-open");
      menuToggle.setAttribute("aria-expanded", "false");
      if (restoreFocus) menuToggle.focus();
    };

    menuToggle.addEventListener("click", (event) => {
      event.stopPropagation();
      const isOpen = sidebar.classList.toggle("nav-open");
      menuToggle.setAttribute("aria-expanded", String(isOpen));
      requestAnimationFrame(() => refreshOperationalNavPill(role));
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && sidebar.classList.contains("nav-open")) {
        closeNavDropdown(true);
      }
    });

    document.addEventListener("pointerdown", (event) => {
      if (!sidebar.classList.contains("nav-open")) return;
      if (sidebar.contains(event.target)) return;
      closeNavDropdown(false);
    });

    nav.addEventListener("click", (event) => {
      const link = event.target.closest("a");
      if (link && nav.contains(link)) {
        closeNavDropdown(false);
      }
    });

    window.addEventListener("resize", () => {
      if (window.innerWidth >= 1024 && sidebar.classList.contains("nav-open")) {
        closeNavDropdown(false);
      }
    });
  }

  // Mobile/tablet dropdown Logout action (reuses existing desktop #logoutLink handler).
  if (!nav.querySelector("#mobileLogoutLink")) {
    const divider = document.createElement("div");
    divider.className = "nav-dropdown-divider";
    divider.setAttribute("aria-hidden", "true");

    const mobileLogout = document.createElement("button");
    mobileLogout.type = "button";
    mobileLogout.className = "nav-dropdown-logout";
    mobileLogout.id = "mobileLogoutLink";
    mobileLogout.innerHTML = '<span class="logout-icon" aria-hidden="true"></span><span>Logout</span>';
    mobileLogout.addEventListener("click", () => {
      sidebar.classList.remove("nav-open");
      menuToggle.setAttribute("aria-expanded", "false");
      logout.click();
    });

    nav.appendChild(divider);
    nav.appendChild(mobileLogout);
  }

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

const NAV_PILL_HANDOFF_KEY = "luminagrid_nav_pill_from";

function readNavPillHandoff() {
  try {
    const raw = sessionStorage.getItem(NAV_PILL_HANDOFF_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data.dx !== "number" || typeof data.w !== "number") return null;
    if (Date.now() - (Number(data.ts) || 0) > 3500) {
      sessionStorage.removeItem(NAV_PILL_HANDOFF_KEY);
      return null;
    }
    return data;
  } catch (_) {
    return null;
  }
}

function clearNavPillHandoff() {
  try { sessionStorage.removeItem(NAV_PILL_HANDOFF_KEY); } catch (_) { /* ignore */ }
}

function prefersReducedMotion() {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function triggerFallbackPageEntrance() {
  if (prefersReducedMotion()) return;
  const target = document.querySelector(".app-shell > .app-content") ||
    document.querySelector(".app-shell > .page-wrap");
  if (!target || target.dataset.pageEnterPlayed === "1") return;
  target.dataset.pageEnterPlayed = "1";
  target.classList.add("page-content-enter");
  target.addEventListener("animationend", () => {
    target.classList.remove("page-content-enter");
  }, { once: true });
}

function setupOperationalNavPill(nav) {
  if (!nav || nav._operationalNavPill) return;

  // Single reusable sliding underline indicator shared across hover, focus, click, and page transitions.
  let indicator = nav.querySelector(":scope > .nav-pill-indicator");
  if (!indicator) {
    indicator = document.createElement("span");
    indicator.className = "nav-pill-indicator";
    indicator.setAttribute("aria-hidden", "true");
    nav.insertBefore(indicator, nav.firstChild);
  }

  const activeLink = () =>
    nav.querySelector("a.active:not([hidden])") || nav.querySelector("a:not([hidden])");

  const isMobileNavMode = () =>
    typeof window !== "undefined" && window.innerWidth <= 1023;

  const UNDERLINE_HEIGHT = 3;
  const UNDERLINE_GAP = 7;

  const measureLink = (link) => {
    if (!link || link.hidden || !nav.contains(link) || !nav.getClientRects().length || isMobileNavMode()) return null;
    const navBounds = nav.getBoundingClientRect();
    const linkBounds = link.getBoundingClientRect();
    if (!linkBounds.width || !linkBounds.height) return null;

    const cs = typeof getComputedStyle === "function" ? getComputedStyle(link) : null;
    const padLeft = cs ? parseFloat(cs.paddingLeft) || 0 : 0;
    const padRight = cs ? parseFloat(cs.paddingRight) || 0 : 0;

    let contentLeft = linkBounds.left + padLeft;
    let contentRight = linkBounds.right - padRight;
    let contentBottom = 0;

    const icon = link.querySelector(".nav-icon");
    if (icon) {
      const iconBounds = icon.getBoundingClientRect();
      if (iconBounds.width && iconBounds.height) {
        contentLeft = iconBounds.left;
        contentBottom = Math.max(contentBottom, iconBounds.bottom);
      }
    }

    // Measure actual text label bounds (excluding absolute badges) so underline matches icon + text width.
    if (typeof document.createRange === "function") {
      let textLeft = Infinity;
      let textRight = -Infinity;
      for (const node of link.childNodes) {
        if (node.nodeType === 3 && node.textContent && node.textContent.trim()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          const textBounds = range.getBoundingClientRect();
          if (textBounds.width > 0 && textBounds.height > 0) {
            textLeft = Math.min(textLeft, textBounds.left);
            textRight = Math.max(textRight, textBounds.right);
            contentBottom = Math.max(contentBottom, textBounds.bottom);
          }
        }
      }
      if (textRight > -Infinity) {
        if (!icon) contentLeft = textLeft;
        contentRight = textRight;
      }
    }

    const width = Math.max(20, contentRight - contentLeft);
    const maxY = linkBounds.bottom - navBounds.top + nav.scrollTop - UNDERLINE_HEIGHT;
    const idealY = contentBottom > 0
      ? (contentBottom - navBounds.top + nav.scrollTop + UNDERLINE_GAP)
      : maxY;

    return {
      x: Number((contentLeft - navBounds.left + nav.scrollLeft).toFixed(2)),
      y: Number(Math.min(idealY, maxY).toFixed(2)),
      w: Number(width.toFixed(2)),
      h: UNDERLINE_HEIGHT
    };
  };

  let lastAppliedRect = null;
  const applyRect = (rect) => {
    if (
      lastAppliedRect &&
      Math.abs(lastAppliedRect.x - rect.x) <= 0.25 &&
      Math.abs(lastAppliedRect.y - rect.y) <= 0.25 &&
      Math.abs(lastAppliedRect.w - rect.w) <= 0.25 &&
      Math.abs(lastAppliedRect.h - rect.h) <= 0.25
    ) {
      return false;
    }
    lastAppliedRect = { ...rect };
    indicator.style.setProperty("--pill-x", rect.x + "px");
    indicator.style.setProperty("--pill-y", rect.y + "px");
    indicator.style.setProperty("--pill-w", rect.w + "px");
    indicator.style.setProperty("--pill-h", rect.h + "px");
    return true;
  };

  const getVisualIndicatorRect = () => {
    if (!indicator.classList.contains("is-positioned") || isMobileNavMode()) return null;
    const indBounds = indicator.getBoundingClientRect();
    const navBounds = nav.getBoundingClientRect();
    if (!indBounds.width) return null;
    return {
      x: Number((indBounds.left - navBounds.left + nav.scrollLeft).toFixed(2)),
      y: Number((indBounds.top - navBounds.top + nav.scrollTop).toFixed(2)),
      w: Number(indBounds.width.toFixed(2)),
      h: Number((indBounds.height || UNDERLINE_HEIGHT).toFixed(2))
    };
  };

  let hoverTargetLink = null;
  let hoverLeaveTimer = 0;

  const cancelHoverLeaveTimer = () => {
    if (hoverLeaveTimer) {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = 0;
    }
  };

  const setHoverTarget = (link) => {
    if (hoverTargetLink && hoverTargetLink !== link) {
      hoverTargetLink.classList.remove("is-hover-target");
    }
    hoverTargetLink = link || null;
    if (hoverTargetLink && !hoverTargetLink.classList.contains("active")) {
      hoverTargetLink.classList.add("is-hover-target");
    }
  };

  const supportsCrossDocVT = () =>
    typeof window !== "undefined" &&
    "onpagereveal" in window &&
    "onpageswap" in window &&
    !prefersReducedMotion();

  let glideTimer = 0;
  let clickSlideTimer = 0;
  let isGlidingFromNav = false;
  let navigatingLink = null;
  let cameFromNavHandoff = false;

  const stopGlidingState = () => {
    if (glideTimer) {
      clearTimeout(glideTimer);
      glideTimer = 0;
    }
    if (clickSlideTimer) {
      clearTimeout(clickSlideTimer);
      clickSlideTimer = 0;
    }
    isGlidingFromNav = false;
    nav.classList.remove("nav-pill-gliding");
  };

  const saveHandoffForLink = (destLink) => {
    const visual = getVisualIndicatorRect();
    const destRect = measureLink(destLink);
    if (!visual || !destRect || !destRect.w) return;
    try {
      sessionStorage.setItem(NAV_PILL_HANDOFF_KEY, JSON.stringify({
        dx: Number((visual.x - destRect.x).toFixed(2)),
        dy: Number((visual.y - destRect.y).toFixed(2)),
        w: visual.w,
        h: visual.h,
        targetHref: destLink.getAttribute("href") || "",
        ts: Date.now()
      }));
    } catch (_) { /* ignore storage errors */ }
  };

  const startFallbackActiveGlide = (target, fromRect) => {
    const rect = measureLink(target);
    if (!rect) return;
    indicator.classList.add("is-initializing");
    applyRect(fromRect);
    indicator.style.opacity = "1";
    indicator.classList.add("is-positioned");
    nav.classList.add("nav-pill-ready", "nav-pill-gliding");
    indicator.offsetWidth;

    isGlidingFromNav = true;
    requestAnimationFrame(() => {
      const freshTargetRect = measureLink(target) || rect;
      indicator.classList.remove("is-initializing");
      applyRect(freshTargetRect);
      glideTimer = setTimeout(() => {
        nav.classList.remove("nav-pill-gliding");
        glideTimer = setTimeout(() => {
          isGlidingFromNav = false;
          glideTimer = 0;
          const settledRect = measureLink(navigatingLink || hoverTargetLink || activeLink());
          if (settledRect) applyRect(settledRect);
        }, 420);
      }, 120);
    });
  };

  const moveIndicator = (link, options = {}) => {
    const rect = measureLink(link);
    if (!rect) {
      if (!nav.getClientRects().length || isMobileNavMode()) indicator.style.opacity = "0";
      return;
    }

    const firstPaint = !indicator.classList.contains("is-positioned");
    const instant = options.instant === true || (firstPaint && !options.fromRect);

    if (firstPaint && options.fromRect && !prefersReducedMotion()) {
      startFallbackActiveGlide(link, options.fromRect);
      return;
    }

    if (instant) {
      indicator.classList.add("is-initializing");
    } else {
      indicator.classList.remove("is-initializing");
    }
    applyRect(rect);
    indicator.style.opacity = "1";
    nav.classList.add("nav-pill-ready");

    if (instant) {
      indicator.classList.add("is-positioned");
      indicator.offsetWidth;
      requestAnimationFrame(() => indicator.classList.remove("is-initializing"));
    }
  };

  const glideToHoverLink = (link) => {
    if (!link || isMobileNavMode()) return;
    cancelHoverLeaveTimer();
    stopGlidingState();
    setHoverTarget(link);
    moveIndicator(link);
  };

  const returnToActiveLink = (immediate = false) => {
    cancelHoverLeaveTimer();
    const performReturn = () => {
      hoverLeaveTimer = 0;
      if (navigatingLink) return;
      setHoverTarget(null);
      const current = activeLink();
      if (current) moveIndicator(current, { instant: immediate && !indicator.classList.contains("is-positioned") });
    };
    if (immediate) {
      performReturn();
    } else {
      hoverLeaveTimer = setTimeout(performReturn, 45);
    }
  };

  const applySavedHandoffIfNeeded = (target) => {
    const handoff = readNavPillHandoff();
    const targetHref = target.getAttribute("href") || "";
    const targetRect = measureLink(target);
    if (handoff && targetRect && handoff.targetHref === targetHref) {
      cameFromNavHandoff = true;
      clearNavPillHandoff();
      const needsGlide =
        Math.abs(handoff.dx) > 1.5 ||
        Math.abs(handoff.dy) > 1.5 ||
        Math.abs(handoff.w - targetRect.w) > 1.5;
      if (needsGlide && !prefersReducedMotion()) {
        startFallbackActiveGlide(target, {
          x: targetRect.x + handoff.dx,
          y: targetRect.y + handoff.dy,
          w: handoff.w,
          h: handoff.h
        });
        return true;
      }
    }
    clearNavPillHandoff();
    return false;
  };

  const restoreActive = (options = {}) => {
    const target = navigatingLink || hoverTargetLink || activeLink();
    if (!target) return;

    if (!indicator.classList.contains("is-positioned")) {
      // With native Cross-Document View Transitions, place the single indicator at the
      // destination link so ::view-transition-new captures it cleanly; pagereveal handles
      // CSS handoff fallback if the View Transition did not run.
      if (supportsCrossDocVT()) {
        moveIndicator(target, { instant: true });
        return;
      }
      if (applySavedHandoffIfNeeded(target)) {
        triggerFallbackPageEntrance();
        return;
      }
      moveIndicator(target, { instant: true });
      return;
    }

    if (isGlidingFromNav && !options.instant) {
      const rect = measureLink(target);
      if (rect) applyRect(rect);
      return;
    }

    moveIndicator(target, options);
  };

  nav.addEventListener("pointerover", (event) => {
    if (navigatingLink || event.pointerType === "touch" || isMobileNavMode()) return;
    const link = event.target.closest("a");
    if (!link || !nav.contains(link) || link.hidden) return;
    glideToHoverLink(link);
  });

  nav.addEventListener("pointerdown", (event) => {
    if (isMobileNavMode()) return;
    const link = event.target.closest("a");
    if (!link || !nav.contains(link)) return;
    indicator.classList.add("is-pressed");
  });

  const clearPressed = () => {
    indicator.classList.remove("is-pressed");
  };
  window.addEventListener("pointerup", clearPressed);
  window.addEventListener("pointercancel", clearPressed);

  nav.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (!link || !nav.contains(link)) return;
    clearPressed();
    if (isMobileNavMode()) return;
    const isModified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0;
    if (event.defaultPrevented || isModified || link.classList.contains("active")) return;

    // Preserve live visual underline position so already-hovered links never restart or flicker.
    cancelHoverLeaveTimer();
    stopGlidingState();
    saveHandoffForLink(link);
    navigatingLink = link;

    const visual = getVisualIndicatorRect();
    const destRect = measureLink(link);
    const alreadyUnderLink = Boolean(
      visual && destRect &&
      Math.abs(visual.x - destRect.x) <= 2 &&
      Math.abs(visual.w - destRect.w) <= 2
    );

    const activateLinkNow = () => {
      clickSlideTimer = 0;
      setHoverTarget(null);
      const currentActive = activeLink();
      if (currentActive && currentActive !== link) {
        currentActive.classList.remove("active");
        currentActive.removeAttribute("aria-current");
      }
      link.classList.add("active");
      link.setAttribute("aria-current", "page");
      moveIndicator(link);
    };

    if (alreadyUnderLink) {
      activateLinkNow();
    } else if (supportsCrossDocVT()) {
      clickSlideTimer = setTimeout(activateLinkNow, 90);
    } else {
      activateLinkNow();
    }
  });

  // Coordinate cleanly with native Cross-Document View Transitions.
  window.addEventListener("pageswap", (event) => {
    if (clickSlideTimer) {
      clearTimeout(clickSlideTimer);
      clickSlideTimer = 0;
    }
    if (navigatingLink && !event.viewTransition) {
      saveHandoffForLink(navigatingLink);
    }
  });

  // Update handoff right before document swap for non-VT browsers.
  window.addEventListener("pagehide", () => {
    if (navigatingLink) saveHandoffForLink(navigatingLink);
  });

  window.addEventListener("pagereveal", (event) => {
    if (event.viewTransition) {
      clearNavPillHandoff();
      return;
    }
    const target = navigatingLink || activeLink();
    if (target && applySavedHandoffIfNeeded(target)) {
      triggerFallbackPageEntrance();
    } else if (cameFromNavHandoff) {
      triggerFallbackPageEntrance();
    }
  });

  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      navigatingLink = null;
      cancelHoverLeaveTimer();
      stopGlidingState();
      clearPressed();
      setHoverTarget(null);
      restoreActive({ instant: true });
    }
  });

  nav.addEventListener("pointerleave", (event) => {
    clearPressed();
    if (event.pointerType === "touch" || isMobileNavMode() || navigatingLink) return;
    returnToActiveLink(false);
  });

  nav.addEventListener("focusin", (event) => {
    if (navigatingLink || isMobileNavMode()) return;
    const link = event.target.closest("a");
    if (!link || !nav.contains(link) || link.hidden) return;
    glideToHoverLink(link);
  });

  nav.addEventListener("focusout", (event) => {
    if (navigatingLink || isMobileNavMode()) return;
    const nextLink = event.relatedTarget && event.relatedTarget.closest
      ? event.relatedTarget.closest("a")
      : null;
    if (nextLink && nav.contains(nextLink) && !nextLink.hidden) {
      glideToHoverLink(nextLink);
    } else {
      returnToActiveLink(false);
    }
  });

  window.addEventListener("resize", () => requestAnimationFrame(() => {
    lastAppliedRect = null;
    if (isMobileNavMode()) {
      indicator.style.opacity = "0";
      return;
    }
    restoreActive({ instant: true });
  }));

  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => {
      if (!indicator.classList.contains("is-positioned") || isMobileNavMode()) return;
      const target = navigatingLink || hoverTargetLink || activeLink();
      const rect = measureLink(target);
      if (!rect) return;
      if (isGlidingFromNav) {
        applyRect(rect);
      } else {
        moveIndicator(target, { instant: true });
      }
    });
    ro.observe(nav);
  }

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      if (indicator.classList.contains("is-positioned") && !isGlidingFromNav && !isMobileNavMode()) {
        restoreActive({ instant: true });
      }
    });
  }

  nav._operationalNavPill = { move: moveIndicator, restoreActive };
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

// ---- Global Top-Right Toast Notification System ----
const LUMINA_TOAST_ICONS = {
  success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m9 12.2 2 2 4.2-4.4"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>',
  warning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.46 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
  error: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.5h.01"/></svg>',
  neutral: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>'
};

const LUMINA_TOAST_TITLES = {
  success: "Success",
  info: "Information",
  warning: "Warning",
  error: "Error",
  neutral: "Notification"
};

const LUMINA_TOAST_DURATIONS = {
  success: 4800,
  info: 4800,
  neutral: 4800,
  warning: 6000,
  error: 8000
};

function getLuminaToastStack() {
  let stack = document.getElementById("luminaToastStack");
  if (!stack) {
    stack = document.createElement("div");
    stack.id = "luminaToastStack";
    stack.className = "lumina-toast-stack";
    stack.setAttribute("aria-label", "System notifications");
    document.body.appendChild(stack);
  }
  return stack;
}

function showLuminaToast(message, options = {}) {
  if (typeof document === "undefined" || !document.body) return null;
  const opts = typeof options === "string" ? { type: options } : (options || {});
  const rawType = opts.type === "default" ? "neutral" : opts.type;
  const type = ["success", "info", "warning", "error", "neutral"].includes(rawType) ? rawType : "success";
  const title = opts.title || LUMINA_TOAST_TITLES[type];
  const duration = Number.isFinite(opts.duration) ? opts.duration : LUMINA_TOAST_DURATIONS[type];

  const stack = getLuminaToastStack();
  // Cap visible stack to 4 notifications to prevent visual clutter
  while (stack.children.length >= 4) {
    stack.firstElementChild.remove();
  }

  const toast = document.createElement("div");
  toast.className = `lumina-toast is-${type}`;
  toast.setAttribute("role", type === "error" ? "alert" : "status");
  toast.setAttribute("aria-live", type === "error" ? "assertive" : "polite");
  toast.setAttribute("aria-atomic", "true");

  toast.innerHTML = `
    <span class="lumina-toast-icon">${LUMINA_TOAST_ICONS[type]}</span>
    <div class="lumina-toast-content">
      <div class="lumina-toast-title">${escapeHtml(title)}</div>
      <div class="lumina-toast-message">${escapeHtml(message)}</div>
    </div>
    <button type="button" class="lumina-toast-close" aria-label="Dismiss notification"><svg class="close-x-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
  `;

  let remaining = duration;
  let startedAt = 0;
  let timerId = 0;
  let dismissed = false;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(timerId);
    if (prefersReducedMotion()) {
      toast.remove();
      return;
    }
    toast.classList.add("is-leaving");
    const finish = () => toast.remove();
    toast.addEventListener("animationend", finish, { once: true });
    setTimeout(finish, 240);
  };

  const startTimer = () => {
    if (dismissed || remaining <= 0) return;
    clearTimeout(timerId);
    startedAt = Date.now();
    timerId = setTimeout(dismiss, remaining);
  };

  const pauseTimer = () => {
    if (!timerId) return;
    clearTimeout(timerId);
    timerId = 0;
    remaining = Math.max(800, remaining - (Date.now() - startedAt));
  };

  const closeBtn = toast.querySelector(".lumina-toast-close");
  if (closeBtn) closeBtn.addEventListener("click", dismiss);

  toast.addEventListener("mouseenter", pauseTimer);
  toast.addEventListener("mouseleave", startTimer);
  toast.addEventListener("focusin", pauseTimer);
  toast.addEventListener("focusout", (event) => {
    if (!toast.contains(event.relatedTarget)) startTimer();
  });

  stack.appendChild(toast);
  startTimer();
  return toast;
}
if (typeof window !== "undefined") window.showLuminaToast = showLuminaToast;

// Shared password visibility toggle helper.
// Ensures passwords start hidden (eye-off icon), switches cleanly to open-eye
// when visible, preserves input value & focus/caret, and keeps ARIA labels in sync.
const PW_TOGGLE_SVGS_HTML =
  '<svg class="pw-icon pw-icon-hidden" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/>' +
    '<path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/>' +
    '<path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/>' +
    '<path d="m2 2 20 20"/>' +
  '</svg>' +
  '<svg class="pw-icon pw-icon-visible" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/>' +
    '<circle cx="12" cy="12" r="3"/>' +
  '</svg>';

function wirePasswordToggle(toggleBtn, inputEl) {
  if (!toggleBtn || !inputEl) return null;

  if (!toggleBtn.querySelector(".pw-icon-hidden") || !toggleBtn.querySelector(".pw-icon-visible")) {
    toggleBtn.innerHTML = PW_TOGGLE_SVGS_HTML;
  }

  const sync = () => {
    const isVisible = inputEl.type !== "password";
    toggleBtn.classList.toggle("is-visible", isVisible);
    const label = isVisible ? "Hide password" : "Show password";
    toggleBtn.setAttribute("aria-label", label);
    toggleBtn.setAttribute("title", label);
    toggleBtn.setAttribute("aria-pressed", String(isVisible));
  };

  const reset = () => {
    inputEl.type = "password";
    sync();
  };

  if (toggleBtn.dataset.pwToggleWired === "true") {
    sync();
    return { sync, reset };
  }
  toggleBtn.dataset.pwToggleWired = "true";

  // Keep focus on the password input when clicking the toggle with a mouse/pointer.
  toggleBtn.addEventListener("mousedown", (event) => {
    event.preventDefault();
  });

  toggleBtn.addEventListener("click", () => {
    const wasFocused = document.activeElement === inputEl;
    let start = null;
    let end = null;
    if (wasFocused) {
      try {
        start = inputEl.selectionStart;
        end = inputEl.selectionEnd;
      } catch (_) {}
    }

    inputEl.type = inputEl.type === "password" ? "text" : "password";
    sync();

    if (wasFocused) {
      inputEl.focus({ preventScroll: true });
      if (start !== null && end !== null) {
        try {
          inputEl.setSelectionRange(start, end);
        } catch (_) {}
      }
    }
  });

  if (inputEl.form) {
    inputEl.form.addEventListener("reset", () => {
      setTimeout(reset, 0);
    });
  }

  // Always enforce hidden default on initialization.
  reset();
  return { sync, reset };
}
if (typeof window !== "undefined") window.wirePasswordToggle = wirePasswordToggle;

// Synchronously pre-paint the operational navbar, user chip, and sliding pill
// before first paint so multi-page navigation never flashes placeholder dashes
// or jumps layout.
(function bootstrapOperationalNavEarly() {
  if (typeof document === "undefined" || typeof sessionStorage === "undefined") return;
  if (typeof document.querySelector !== "function" || typeof document.querySelectorAll !== "function") return;
  const role = sessionStorage.getItem("luminagrid_role");
  if (!["super", "admin", "electrician", "finance"].includes(role)) return;
  if (!document.getElementById("navLinks")) return;
  paintUserChip();
  applyOperationalNavVisibility(role);
})();
