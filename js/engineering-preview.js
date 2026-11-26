// ============================================================
// LuminaGrid — Isolated Node 1 Cellular Engineering Preview
//
// Read-only local browser controller for uncalibrated live
// SIM800L HTTPS sensor readings stored strictly on the local
// Phase 22N ingress server (127.0.0.1:8443/v1/preview/node001).
//
// ISOLATION GUARANTEES:
// 1. NEVER writes to Firebase RTDB and NEVER calls DataService.
// 2. NEVER alters production streetlight KPIs, map markers,
//    fault alerts, notifications, or energy/billing records.
// 3. Clearly distinguishes CONNECTED (<= 90s), STALE (> 90s),
//    WAITING (ingress online, 0 cellular samples yet), and
//    DISCONNECTED (local ingress unreachable).
// 4. Explicitly labels voltage, current, and power as
//    UNCALIBRATED ESTIMATE (benchVerified=false).
// ============================================================

(function initEngineeringPreview(globalScope) {
  "use strict";

  const DEFAULT_PREVIEW_URL = "http://127.0.0.1:8443/v1/preview/node001";
  const PREVIEW_POLL_MS = 3000;
  const PREVIEW_FRESH_MS = 90000;
  const PREVIEW_FETCH_TIMEOUT_MS = 2500;
  const AUTHORIZED_PREVIEW_ROLES = new Set(["super", "electrician"]);

  // Authoritative runtime role check (never trusts mutable sessionStorage).
  function getVerifiedRole(scope = globalScope) {
    if (!scope) return null;
    try {
      if (typeof scope.currentSessionProfile === "function") {
        const profile = scope.currentSessionProfile();
        if (profile && typeof profile.role === "string") return profile.role;
      }
      if (typeof scope.requireRole === "function") {
        const role = scope.requireRole();
        if (typeof role === "string") return role;
      }
    } catch {}
    return null;
  }

  function isRoleAuthorized(scope = globalScope) {
    return AUTHORIZED_PREVIEW_ROLES.has(getVerifiedRole(scope));
  }

  function formatAgeSeconds(ageMs) {
    if (!Number.isFinite(ageMs)) return "";
    if (ageMs < 0) return "(clock skew)";
    const sec = Math.floor(ageMs / 1000);
    if (sec < 60) return `(${sec}s ago)`;
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return `(${min}m ${rem}s ago)`;
  }

  function classifyPreviewState(snapshot, reachable, nowMs) {
    if (!reachable || !snapshot || typeof snapshot !== "object") {
      return {
        state: "DISCONNECTED",
        pillClass: "offline",
        detail: "Local ingress unreachable (127.0.0.1:8443)",
        ageMs: NaN,
      };
    }
    const latest = snapshot.latest;
    if (!latest || typeof latest !== "object" || typeof latest.timestamp !== "string") {
      return {
        state: "WAITING",
        pillClass: "waiting",
        detail: "Local ingress online · awaiting Node 1 cellular packet",
        ageMs: NaN,
      };
    }
    const tsMs = Date.parse(latest.timestamp);
    if (!Number.isFinite(tsMs)) {
      return {
        state: "STALE",
        pillClass: "stale",
        detail: "Received sample has invalid UTC timestamp",
        ageMs: NaN,
      };
    }
    const ageMs = nowMs - tsMs;
    if (ageMs <= PREVIEW_FRESH_MS && ageMs >= -300000) {
      return {
        state: "CONNECTED",
        pillClass: "active",
        detail: "Live SIM800L cellular preview active",
        ageMs,
      };
    }
    return {
      state: "STALE",
      pillClass: "stale",
      detail: `Last cellular packet older than ${Math.round(PREVIEW_FRESH_MS / 1000)}s`,
      ageMs,
    };
  }

  function formatZeroMode(zeroMode) {
    if (zeroMode === "SESSION_BULB_OFF_CAL") return "Session Bulb-OFF Zero";
    if (zeroMode === "PROVISIONAL_833MV") return "Provisional 833 mV";
    if (zeroMode === "UNZEROED_RAW_ONLY") return "Unzeroed (Raw ADC mV Only)";
    return "—";
  }

  function renderEngineeringPreview(doc, snapshot, reachable, nowMs) {
    if (!isRoleAuthorized()) return;
    const el = id => doc.getElementById(id);
    if (!el("engineeringPreviewPanel")) return;

    const status = classifyPreviewState(snapshot, reachable, nowMs);
    const badge = el("engPreviewConnBadge");
    if (badge) {
      badge.textContent = status.state;
      badge.className = `status-pill ${status.pillClass}`;
    }
    const connDetail = el("engPreviewConnDetail");
    if (connDetail) connDetail.textContent = status.detail;

    const latest = reachable && snapshot && snapshot.latest && typeof snapshot.latest === "object"
      ? snapshot.latest
      : null;

    if (!latest) {
      if (el("engPreviewLdr")) el("engPreviewLdr").textContent = "—";
      if (el("engPreviewLdrSub")) el("engPreviewLdrSub").textContent = "0 = Daylight · 1 = Night";
      if (el("engPreviewVoltage")) el("engPreviewVoltage").textContent = "—";
      if (el("engPreviewVoltageSub")) el("engPreviewVoltageSub").textContent = "GPIO34 raw ADC: —";
      if (el("engPreviewCurrent")) el("engPreviewCurrent").textContent = "—";
      if (el("engPreviewCurrentSub")) el("engPreviewCurrentSub").textContent = "GPIO35 raw ADC: —";
      if (el("engPreviewPower")) el("engPreviewPower").textContent = "—";
      if (el("engPreviewPowerSub")) el("engPreviewPowerSub").textContent = "V_est × I_est (unverified)";
      if (el("engPreviewLastUtc")) el("engPreviewLastUtc").textContent = "—";
      if (el("engPreviewAge")) el("engPreviewAge").textContent = "";
      if (el("engPreviewPackets")) {
        el("engPreviewPackets").textContent = reachable && Number.isInteger(snapshot?.commit_count)
          ? String(snapshot.commit_count)
          : "0";
      }
      if (el("engPreviewZeroMode")) el("engPreviewZeroMode").textContent = "—";
      if (el("engPreviewReceipt")) el("engPreviewReceipt").textContent = "—";
      return;
    }

    const ldrText = latest.ambient_light === 1 ? "Night (1)" : latest.ambient_light === 0 ? "Daylight (0)" : "—";
    if (el("engPreviewLdr")) el("engPreviewLdr").textContent = ldrText;
    if (el("engPreviewLdrSub")) {
      el("engPreviewLdrSub").textContent = latest.settling
        ? "GPIO27 transitioning / settling"
        : "GPIO27 stable digital LDR";
    }

    if (el("engPreviewVoltage")) {
      el("engPreviewVoltage").textContent = Number.isFinite(latest.voltage_est_v)
        ? `${latest.voltage_est_v.toFixed(2)} V`
        : Number.isFinite(latest.v_adc_mv)
          ? `${latest.v_adc_mv.toFixed(1)} mV (raw)`
          : "—";
    }
    if (el("engPreviewVoltageSub")) {
      const rawTxt = Number.isInteger(latest.v_adc_raw) ? `GPIO34 raw: ${latest.v_adc_raw}` : "GPIO34 raw: —";
      const mvTxt = Number.isFinite(latest.v_adc_mv) ? ` · ${latest.v_adc_mv.toFixed(1)} mV` : "";
      el("engPreviewVoltageSub").textContent = `${rawTxt}${mvTxt}`;
    }

    if (el("engPreviewCurrent")) {
      if (Number.isFinite(latest.current_est_a)) {
        el("engPreviewCurrent").textContent = `${latest.current_est_a.toFixed(3)} A`;
      } else if (Number.isFinite(latest.i_adc_mv)) {
        el("engPreviewCurrent").textContent = `${latest.i_adc_mv.toFixed(1)} mV (raw)`;
      } else {
        el("engPreviewCurrent").textContent = "—";
      }
    }
    if (el("engPreviewCurrentSub")) {
      const rawTxt = Number.isInteger(latest.i_adc_raw) ? `GPIO35 raw: ${latest.i_adc_raw}` : "GPIO35 raw: —";
      const mvTxt = Number.isFinite(latest.i_adc_mv) ? ` · ${latest.i_adc_mv.toFixed(1)} mV` : "";
      const note = latest.current_est_a === null ? " · Unzeroed (A not claimed)" : "";
      el("engPreviewCurrentSub").textContent = `${rawTxt}${mvTxt}${note}`;
    }

    if (el("engPreviewPower")) {
      el("engPreviewPower").textContent = Number.isFinite(latest.power_est_w)
        ? `${latest.power_est_w.toFixed(2)} W`
        : "Unzeroed";
    }
    if (el("engPreviewPowerSub")) {
      el("engPreviewPowerSub").textContent = Number.isFinite(latest.power_est_w)
        ? "Uncalibrated V_est × I_est (benchVerified=false)"
        : "Raw ADC mode · A/W not claimed until zeroed";
    }

    if (el("engPreviewLastUtc")) el("engPreviewLastUtc").textContent = latest.timestamp || "—";
    if (el("engPreviewAge")) el("engPreviewAge").textContent = formatAgeSeconds(status.ageMs);
    if (el("engPreviewPackets")) {
      el("engPreviewPackets").textContent = Number.isInteger(snapshot.commit_count)
        ? String(snapshot.commit_count)
        : "1";
    }
    if (el("engPreviewZeroMode")) el("engPreviewZeroMode").textContent = formatZeroMode(latest.zero_mode);
    if (el("engPreviewReceipt")) {
      el("engPreviewReceipt").textContent = typeof latest.request_id === "string" && latest.request_id.length >= 8
        ? `${latest.request_id.slice(0, 8)}…`
        : "—";
    }
  }

  let pollInFlightPromise = null;
  let lastSnapshot = null;
  let lastReachable = false;
  let activeNodeIsNode1 = false;

  function isLocalPreviewAllowed(scope = globalScope) {
    if (!isRoleAuthorized(scope)) return false;
    if (scope && typeof scope.LUMINAGRID_PREVIEW_URL === "string" && scope.LUMINAGRID_PREVIEW_URL) {
      return true;
    }
    const loc = scope && scope.location;
    if (!loc) return true;
    if (loc.protocol === "file:") return true;
    const host = String(loc.hostname || "").trim().toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  }

  function isNode1Target(streetlightId, node) {
    if (streetlightId != null && String(streetlightId).trim() === "1") return true;
    if (node && typeof node === "object") {
      if (node.streetlight_id != null && String(node.streetlight_id).trim() === "1") return true;
      if (typeof node.pole_number === "string" && node.pole_number.trim().toUpperCase() === "P-001") return true;
    }
    return false;
  }

  function purgeUnauthorizedPanel(doc) {
    const panel = doc && doc.getElementById("engineeringPreviewPanel");
    if (!panel) return;
    if (panel.style) panel.style.display = "none";
    if (typeof panel.remove === "function") panel.remove();
  }

  function applyPanelVisibility(doc) {
    const panel = doc && doc.getElementById("engineeringPreviewPanel");
    if (!panel || !panel.style) return;
    if (!isRoleAuthorized()) {
      purgeUnauthorizedPanel(doc);
      return;
    }
    panel.style.display = (isLocalPreviewAllowed() && activeNodeIsNode1) ? "block" : "none";
  }

  function syncNodeDetail(streetlightId, node) {
    const doc = globalScope.document;
    if (!isRoleAuthorized()) {
      activeNodeIsNode1 = false;
      lastSnapshot = null;
      lastReachable = false;
      purgeUnauthorizedPanel(doc);
      return;
    }
    const wasNode1 = activeNodeIsNode1;
    activeNodeIsNode1 = isNode1Target(streetlightId, node);
    applyPanelVisibility(doc);
    if (!isLocalPreviewAllowed()) return;
    if (activeNodeIsNode1 && doc) {
      renderEngineeringPreview(doc, lastSnapshot, lastReachable, Date.now());
      if (!wasNode1 && typeof globalScope.fetch === "function") {
        pollOnce();
      }
    }
  }

  function pollOnce() {
    if (!isRoleAuthorized()) {
      lastSnapshot = null;
      lastReachable = false;
      if (typeof globalScope.document !== "undefined") purgeUnauthorizedPanel(globalScope.document);
      return Promise.resolve();
    }
    if (pollInFlightPromise) return pollInFlightPromise;
    if (!isLocalPreviewAllowed()) return Promise.resolve();
    if (typeof globalScope.fetch !== "function" || typeof globalScope.document === "undefined") {
      return Promise.resolve();
    }
    if (!globalScope.document.getElementById("engineeringPreviewPanel")) {
      return Promise.resolve();
    }

    pollInFlightPromise = (async () => {
      const url = (typeof globalScope.LUMINAGRID_PREVIEW_URL === "string" && globalScope.LUMINAGRID_PREVIEW_URL)
        ? globalScope.LUMINAGRID_PREVIEW_URL
        : DEFAULT_PREVIEW_URL;
      let controller = null;
      let timer = null;
      try {
        const fetchOpts = { method: "GET", cache: "no-store" };
        if (typeof globalScope.AbortController === "function") {
          controller = new globalScope.AbortController();
          fetchOpts.signal = controller.signal;
          timer = setTimeout(() => controller.abort(), PREVIEW_FETCH_TIMEOUT_MS);
        }
        const res = await globalScope.fetch(url, fetchOpts);
        if (!res || !res.ok) {
          lastSnapshot = null;
          lastReachable = false;
          renderEngineeringPreview(globalScope.document, null, false, Date.now());
          applyPanelVisibility(globalScope.document);
          return;
        }
        const data = await res.json();
        lastSnapshot = data;
        lastReachable = true;
        renderEngineeringPreview(globalScope.document, data, true, Date.now());
        applyPanelVisibility(globalScope.document);
      } catch {
        lastSnapshot = null;
        lastReachable = false;
        renderEngineeringPreview(globalScope.document, null, false, Date.now());
        applyPanelVisibility(globalScope.document);
      } finally {
        if (timer) clearTimeout(timer);
        pollInFlightPromise = null;
      }
    })();
    return pollInFlightPromise;
  }

  globalScope.LuminaGridEngineeringPreview = Object.freeze({
    DEFAULT_PREVIEW_URL,
    PREVIEW_FRESH_MS,
    AUTHORIZED_PREVIEW_ROLES: Object.freeze(["super", "electrician"]),
    isRoleAuthorized,
    isLocalPreviewAllowed,
    isNode1Target,
    classifyPreviewState,
    renderEngineeringPreview,
    syncNodeDetail,
    pollOnce,
  });

  try {
    if (typeof globalScope.document !== "undefined" &&
      globalScope.document.getElementById("engineeringPreviewPanel")) {
      if (!isRoleAuthorized()) {
        purgeUnauthorizedPanel(globalScope.document);
      } else {
        applyPanelVisibility(globalScope.document);
        if (isLocalPreviewAllowed() && typeof globalScope.fetch === "function") {
          pollOnce();
          globalScope.setInterval(pollOnce, PREVIEW_POLL_MS);
        }
      }
    }
  } catch {}
})(typeof window !== "undefined" ? window : globalThis);
