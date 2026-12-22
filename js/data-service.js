// ============================================================
// LuminaGrid — Data Service
// ------------------------------------------------------------
// Every page reads and writes data through the functions below,
// never through raw fetch()/Firebase calls directly. Since Steps
// 4-12 ALL of the internals call Firebase Realtime Database
// (streetlight, sensor_reading, fault_report, notification,
// maintenance_record, user, system_config, energy_monthly) and
// Firebase Authentication (Email/Password) — no runtime mock backend
// remains. The function names and return shapes stay the same so
// dashboard.js, energy-analytics.js, etc. never need to change.
//
// Field names throughout match the finalized ERD (Figure 29)
// exactly: fault_id (not report_id), detected_at/resolved_at,
// description, severity, ambient_light, power_consumption,
// light_status, repair_date/repair_status/remarks, user_id FK
// on both maintenance_record and notification.
// ============================================================

const DataService = (() => {
  // ---------- Authenticated Backend Management API ----------
  // Production permanent hosted origins default to https://api.luminagridph.com
  // (routed via Cloudflare Tunnel /api/v1/* -> 127.0.0.1:8787 without interfering
  // with GSM telemetry /v1/device/telemetry -> 127.0.0.1:8443).
  // Security-sensitive Firebase Auth lifecycle operations (addUser, deactivateUser)
  // fail CLOSED on hosted origins when the Management API is unreachable so
  // server-side Auth disabling, refresh-token revocation, and audit_log cannot
  // be silently bypassed. Read-only and RTDB-rules-enforced operational actions
  // still degrade gracefully when the local backend host is offline.
  const DEFAULT_HOSTED_API_BASE = "https://api.luminagridph.com";
  let _lastApiState = { reachable: null, baseUrl: null, lastCheckedAt: null, lastError: null };

  function _isHostedWebOrigin() {
    try {
      if (typeof window === "undefined" || !window.location) return false;
      const host = String(window.location.hostname || "").toLowerCase();
      return host === "luminagrid-cf8c4.web.app" ||
        host === "luminagrid-cf8c4.firebaseapp.com" ||
        host === "luminagridph.com" ||
        host === "www.luminagridph.com";
    } catch (_) {
      return false;
    }
  }

  function getApiBaseUrl() {
    try {
      if (typeof window !== "undefined" && window.LUMINAGRID_API_URL) {
        return String(window.LUMINAGRID_API_URL).replace(/\/+$/, "");
      }
      if (typeof localStorage !== "undefined") {
        const saved = localStorage.getItem("luminagrid_api_url");
        if (saved && /^https?:\/\//i.test(saved.trim())) {
          return saved.trim().replace(/\/+$/, "");
        }
      }
      if (_isHostedWebOrigin()) {
        return DEFAULT_HOSTED_API_BASE;
      }
    } catch (_) { /* test VM without window/localStorage */ }
    return null;
  }

  function setApiBaseUrl(url) {
    try {
      if (typeof localStorage === "undefined") return;
      if (!url) localStorage.removeItem("luminagrid_api_url");
      else localStorage.setItem("luminagrid_api_url", String(url).trim().replace(/\/+$/, ""));
    } catch (_) {}
  }

  function getApiConnectionState() {
    return { ..._lastApiState, configuredBaseUrl: getApiBaseUrl() };
  }

  async function _tryBackendApi(method, apiPath, body, { requireServer = false } = {}) {
    const base = getApiBaseUrl();
    if (!base || typeof fetch !== "function") {
      if (requireServer && _isHostedWebOrigin()) {
        throw new Error("LuminaGrid Management API is not configured. Server-side Firebase Auth administration cannot be bypassed.");
      }
      return { used: false };
    }
    let token = null;
    try {
      const user = typeof firebase !== "undefined" && firebase.auth && firebase.auth().currentUser;
      if (!user || typeof user.getIdToken !== "function") {
        if (requireServer && _isHostedWebOrigin()) {
          throw new Error("An authenticated Firebase session is required for server-side account management.");
        }
        return { used: false };
      }
      token = await user.getIdToken();
    } catch (err) {
      if (requireServer && _isHostedWebOrigin()) throw err;
      return { used: false };
    }
    if (!token) return { used: false };

    let res;
    try {
      const opts = {
        method,
        headers: { Authorization: "Bearer " + token },
      };
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        opts.signal = AbortSignal.timeout(6000);
      }
      if (body !== undefined) {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
      res = await fetch(base + apiPath, opts);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      _lastApiState = { reachable: false, baseUrl: base, lastCheckedAt: new Date().toISOString(), lastError: msg };
      if (requireServer) {
        throw new Error(
          `Management API (${base}) is unreachable (${msg}). Server-side Firebase Auth account creation/deactivation and token revocation cannot be bypassed via direct browser fallback.`
        );
      }
      console.warn("[data-service] backend API unreachable; falling back to RTDB:", msg);
      return { used: false };
    }

    if (res.status >= 500 || res.status === 404) {
      _lastApiState = { reachable: false, baseUrl: base, lastCheckedAt: new Date().toISOString(), lastError: `HTTP ${res.status}` };
      if (requireServer) {
        throw new Error(
          `Management API (${base}${apiPath}) returned HTTP ${res.status}. Ensure START_BACKEND_API.cmd is running and Cloudflare Tunnel routes /api/v1/* -> 127.0.0.1:8787.`
        );
      }
      console.warn("[data-service] backend API returned HTTP " + res.status + "; falling back to RTDB.");
      return { used: false };
    }

    let payload = null;
    try { payload = await res.json(); } catch (_) {}
    _lastApiState = { reachable: true, baseUrl: base, lastCheckedAt: new Date().toISOString(), lastError: null };
    if (!res.ok) {
      const msg = payload && payload.error && payload.error.message
        ? payload.error.message
        : `Backend API request failed (HTTP ${res.status}).`;
      throw new Error(msg);
    }
    return { used: true, data: payload };
  }

  // ---------- Streetlights ----------

  const AUTOMATIC_FAULT_TYPES = ["Power Fault", "Bulb Fault", "Node Offline"];
  function isAutomaticFaultType(type) { return AUTOMATIC_FAULT_TYPES.includes(type); }

  // Status is persisted by the trusted worker. Reading a page cannot advance
  // the automatic lifecycle or optimistically declare a node recovered.
  function _enrich(node) {
    return node ? { ...node, status: node.status || "Offline" } : null;
  }

  // Compose the canonical "Fault Alert" message for a fault report + node pair.
  // Always derives the node identity from the live node record so the text can
  // never go stale (e.g. pole_number changed after the alert was first sent).
  function _faultAlertMessage(fault, node) {
    const label = node
      ? (node.node_id ? `${node.node_id} (${node.pole_number || "—"})` : (node.pole_number || node.streetlight_id))
      : (fault ? fault.streetlight_id : "—");
    return `Fault detected at Node ${label} — ${fault.fault_type}. ${fault.description || ""}`;
  }

  // Rewrite every "Fault Alert" notification tied to one of this node's fault
  // reports so the message reflects the node's CURRENT identity. Called when a
  // node is edited (node_id / pole_number changed), so the notification feed
  // never carries a stale node/pole label. Step 13 FINAL: reads Firebase
  // /fault_report + /notification and updates ONLY the message field of the
  // matching records via RECORD-LEVEL writes — notification_id, fault_id,
  // user_id, notification_type, status and sent_at are never touched.
  async function _refreshNodeAlertMessages(node) {
    const [faultsSnap, notifsSnap] = await Promise.all([
      db.ref("fault_report").once("value"),
      db.ref("notification").once("value")
    ]);
    const faults = faultsSnap.val() || {};
    const messageUpdates = [];
    Object.entries(notifsSnap.val() || {}).forEach(([key, n]) => {
      if (!n || n.notification_type !== "Fault Alert") return;
      const fault = n.fault_id && faults[n.fault_id];
      if (fault && String(fault.streetlight_id) === String(node.streetlight_id)) {
        messageUpdates.push([key, _faultAlertMessage(fault, node)]);
      }
    });
    // Step 13 FINAL: record-level writes only — the candidate rules contain
    // no /notification parent .write; message changes are authorized per
    // record at notification/{id} (admin/electrician lifecycle branch).
    for (const [key, message] of messageUpdates) {
      await db.ref("notification/" + key).update({ message });
    }
  }

  // Compose the "Resolution" message for a node that has just returned ONLINE.
  function _resolutionMessage(fault, node) {
    const label = node
      ? (node.node_id ? `${node.node_id} (${node.pole_number || "—"})` : (node.pole_number || node.streetlight_id))
      : (fault ? fault.streetlight_id : "—");
    if (fault && fault.fault_type === "Node Offline") {
      return `Node ${label} is back online. Heartbeat resumed and the offline alert has been cleared.`;
    }
    return `Fault ${fault ? fault.fault_id : "—"} at Node ${label} has been resolved. The node is back online.`;
  }

  // Automatic fault fan-out is owned by the trusted worker. This dispatcher
  // remains for manual/non-automatic fault resolution only.

  // Highest numeric portion among existing Firebase notification ids (n001,
  // n002, ...). Step 13 REVISION: ids come from an internal Firebase counter
  // (counter/notification) incremented with a transaction — never from reading
  // notification records — so computing an id never exposes another user's
  // notification content to electricians. Candidate rules validate the counter
  // as a number advancing by exactly +1; it is bootstrapped from the highest
  // existing n### suffix before publication (live node currently empty -> 0).
  // Safe initial creation: a missing counter starts at 1 (-> n001).
  async function _nextNotificationNum() {
    const counterRef = db.ref("counter/notification");
    const result = await counterRef.transaction((current) => {
      if (typeof current === "number") return current + 1;
      return 1;
    });
    if (!result || !result.committed) {
      throw new Error("Could not allocate a notification id from counter/notification.");
    }
    return result.snapshot.val();
  }

  // Fan out one Unread notification per ACTIVE user to Firebase
  // notification/{n###}. The recipient list is read from the Firebase
  // /user node. All records are written in a single multi-path update.
  async function _dispatchFirebaseNotifications(fault, notificationType, message) {
    if (!fault) return [];
    const activeUsers = (await getUsers()).filter(
      (user) => user && user.status === "Active"
    );
    if (activeUsers.length === 0) return [];

    const sentAt = new Date().toISOString();
    const created = [];

    // Step 13 FINAL: one counter transaction + one RECORD-LEVEL set() per
    // notification — the candidate rules have no /notification parent .write,
    // so each create is authorized at notification/{id} itself (admin/
    // electrician lifecycle branch). Duplicate prevention: every id comes
    // from a committed counter transaction immediately before its own set(),
    // so ids stay unique even if the loop is interrupted mid fan-out.
    for (const user of activeUsers) {
      const nextNum = await _nextNotificationNum();
      const notificationId = "n" + String(nextNum).padStart(3, "0");
      const notification = {
        notification_id: notificationId,
        fault_id: fault.fault_id,
        user_id: user.user_id,
        notification_type: notificationType,
        message,
        status: "Unread",
        sent_at: sentAt
      };
      await db.ref("notification/" + notificationId).set(notification);
      created.push(notification);
    }

    return created;
  }

  async function getStreetlights() {
    // Stored status is worker-owned; listing nodes needs no fault/config reads.
    const snapshot = await db.ref("streetlight").once("value");
    return Object.values(snapshot.val() || {}).filter(Boolean).map(node =>
      _enrich({ ...node, streetlight_id: String(node.streetlight_id) }));
  }

  async function getStreetlight(streetlightId) {
    // Step 10: the node, its fault reports and the system configuration are
    // read in parallel from Firebase — no mock-nodes.json load remains here.
    const [snapshot, faultsSnap, configSnap] = await Promise.all([
      db.ref("streetlight/" + streetlightId).once("value"),
      db.ref("fault_report").once("value"),
      db.ref("system_config").once("value")
    ]);

    const node = snapshot.val();

    if (!node) {
      return null;
    }

    const enriched = {
      ...node,
      streetlight_id: String(node.streetlight_id)
    };

    const enrichData = {
      fault_reports: faultsSnap.val() || {},
      system_config: configSnap.val() || {}
    };

    return _enrich(enriched, enrichData);
  }

  const STREETLIGHT_METADATA_FIELDS = Object.freeze([
    "node_id", "pole_number", "location", "latitude", "longitude"
  ]);

  function _effectiveSession() {
    if (typeof currentSessionProfile === "function") {
      return currentSessionProfile();
    }
    try {
      const role = sessionStorage.getItem("luminagrid_role");
      const userId = sessionStorage.getItem("luminagrid_user_id");
      if (role || userId) return { role: role || null, user_id: userId || null };
    } catch (_) { /* no sessionStorage in test VM */ }
    return null;
  }

  // Step 12: new-node registration writes a complete initial record to
  // streetlight/{streetlightId}. Editing an existing node MUST use
  // updateStreetlightMetadata() so worker-owned fields (status, last_seen,
  // etc.) can never be overwritten by a stale modal snapshot.
  async function upsertStreetlight(node) {
    const prevSnap = await db
      .ref("streetlight/" + node.streetlight_id)
      .once("value");
    const prev = prevSnap.val();
    if (!prev) {
      const apiRes = await _tryBackendApi("POST", "/api/v1/streetlights", node);
      if (apiRes.used && apiRes.data && apiRes.data.streetlight) return apiRes.data.streetlight;
    }

    const record = { ...node, streetlight_id: Number(node.streetlight_id) };
    if (record.latitude != null) record.latitude = Number(record.latitude);
    if (record.longitude != null) record.longitude = Number(record.longitude);

    await db.ref("streetlight/" + node.streetlight_id).set(record);

    // If the node's displayed identity (node_id / pole_number) changed, refresh
    // the stored fault-alert messages so they never reference a stale label.
    if (prev && (prev.node_id !== node.node_id || prev.pole_number !== node.pole_number)) {
      await _refreshNodeAlertMessages(node);
    }
    return node;
  }

  // Partial allowlisted metadata edit for an existing monitoring node.
  // Writes ONLY metadata fields via Firebase update(), preserving concurrent
  // worker-owned status, last_seen, and any other operational fields.
  async function updateStreetlightMetadata(streetlightId, updates) {
    const caller = _effectiveSession();
    if (caller && !["super", "admin"].includes(caller.role)) {
      throw new Error("Your role cannot edit monitoring node metadata.");
    }
    const sid = String(streetlightId ?? "").trim();
    if (!sid) throw new Error("Missing streetlight_id.");

    const apiRes = await _tryBackendApi("PATCH", "/api/v1/streetlights/" + encodeURIComponent(sid), updates);
    if (apiRes.used && apiRes.data && apiRes.data.streetlight) return apiRes.data.streetlight;

    const ref = db.ref("streetlight/" + sid);
    const prevSnap = await ref.once("value");
    if (!prevSnap.exists()) {
      throw new Error("Monitoring node not found.");
    }
    const prev = prevSnap.val() || {};

    const patch = {};
    STREETLIGHT_METADATA_FIELDS.forEach((field) => {
      if (!updates || !Object.prototype.hasOwnProperty.call(updates, field)) return;
      if (field === "latitude" || field === "longitude") {
        const raw = typeof updates[field] === "string" ? updates[field].trim() : updates[field];
        const num = Number(raw);
        const max = field === "latitude" ? 90 : 180;
        if (raw === "" || raw == null || !Number.isFinite(num) || Math.abs(num) > max) {
          throw new Error(`Invalid ${field} coordinate.`);
        }
        patch[field] = num;
      } else {
        const text = String(updates[field] ?? "").trim();
        if (!text) {
          throw new Error(`Field ${field} is required.`);
        }
        patch[field] = text;
      }
    });

    if (Object.keys(patch).length > 0) {
      await ref.update(patch);
    }

    const updated = { ...prev, ...patch, streetlight_id: String(sid) };
    const identityChanged =
      (Object.prototype.hasOwnProperty.call(patch, "node_id") && prev.node_id !== patch.node_id) ||
      (Object.prototype.hasOwnProperty.call(patch, "pole_number") && prev.pole_number !== patch.pole_number);
    if (identityChanged) {
      try {
        await _refreshNodeAlertMessages(updated);
      } catch (err) {
        console.warn("[data-service] alert message refresh skipped:", err && err.message ? err.message : err);
      }
    }
    return updated;
  }

  // Delete only the registered node record (Super Admin / Admin only).
  // Telemetry, fault reports, and monthly energy history are retained so
  // removing a node does not erase its operational history.
  async function deleteStreetlight(streetlightId) {
    const caller = _effectiveSession();
    if (caller && !["super", "admin"].includes(caller.role)) {
      throw new Error("Your role cannot delete monitoring node registrations.");
    }
    const id = String(streetlightId == null ? "" : streetlightId).trim();
    if (!/^\d+$/.test(id)) {
      throw new Error("A valid streetlight ID is required to delete a node.");
    }
    const apiRes = await _tryBackendApi(
      "DELETE",
      "/api/v1/streetlights/" + encodeURIComponent(id),
      undefined,
      { requireServer: _isHostedWebOrigin() }
    );
    if (apiRes.used) return id;
    await db.ref("streetlight/" + id).remove();
    return id;
  }

  // ---------- Sensor readings ----------
  // Match the trusted worker's UTC-only policy before calling Date.parse:
  // V8 can interpret legacy uptime-* strings as dates far in the future.
  const TELEMETRY_ISO_MIN = "2000-01-01T00:00:00.000Z";
  const TELEMETRY_ISO_MAX = "9999-12-31T23:59:59Z";
  const { parseTelemetryTimestamp, timestampAge } = TelemetryTime;

  async function getLatestReading(streetlightId) {
    const entry = await getLatestReadingEntry(streetlightId);
    return entry ? entry.reading : null; // existing public return shape
  }

  // Include the Firebase key for a dashboard snapshot without changing the row.
  async function getLatestReadingEntry(streetlightId) {
    // Filter before limiting so legacy uptime rows cannot hide ISO data.
    const snapshot = await db
      .ref("sensor_reading/" + streetlightId)
      .orderByChild("timestamp")
      .startAt(TELEMETRY_ISO_MIN)
      .endAt(TELEMETRY_ISO_MAX)
      .limitToLast(20)
      .once("value");

    let best = null;
    for (const [key, reading] of Object.entries(snapshot.val() || {})) {
      const ms = parseTelemetryTimestamp(reading && reading.timestamp);
      if (!Number.isFinite(ms) || reading.timestamp < TELEMETRY_ISO_MIN || reading.timestamp > TELEMETRY_ISO_MAX) continue;
      // Within one second, .123Z sorts BEFORE Z lexically but is newer.
      // Use parsed time, with the worker's stable key tie-break for ties.
      if (!best || ms > best.ms || (ms === best.ms && key > best.key)) {
        best = { key, reading, ms };
      }
    }
    return best ? { key: best.key, reading: best.reading } : null;
  }

  function _sessionProfile() {
    return typeof currentSessionProfile === "function" ? currentSessionProfile() : null;
  }

  async function getAllReadings() {
    const callerRole = _sessionProfile()?.role;
    if (callerRole && !["super", "electrician"].includes(callerRole)) {
      throw new Error("Your role is not authorized to access raw sensor readings.");
    }
    const snapshot = await db
      .ref("sensor_reading")
      .once("value");

    const raw = snapshot.val() || {};

    const rows = [];

    Object.values(raw)
      .filter(Boolean)
      .forEach((readings) => {

        Object.values(readings)
          .filter(Boolean)
          .forEach((reading) => {
            rows.push(reading);
          });

      });

    return rows;
  }

  function compareTimestampsNewestFirst(first, second) {
    const firstMs = new Date(first ?? NaN).getTime();
    const secondMs = new Date(second ?? NaN).getTime();
    if (!Number.isFinite(firstMs)) return Number.isFinite(secondMs) ? 1 : 0;
    if (!Number.isFinite(secondMs)) return -1;
    return secondMs - firstMs;
  }

  // ---------- Fault reports ----------
  async function getFaultReports({ status } = {}) {
    const snapshot = await db.ref("fault_report").once("value");
    const raw = snapshot.val() || {};
    let reports = Object.values(raw).filter(Boolean);
    if (status) reports = reports.filter((r) => r.status === status);
    return reports.sort((a, b) => compareTimestampsNewestFirst(a.detected_at, b.detected_at));
  }

  async function resolveFaultReport(faultId) {
    const callerRole = _sessionProfile()?.role;
    if (callerRole && !["super", "electrician"].includes(callerRole)) {
      throw new Error("Your role is not authorized to resolve fault reports.");
    }
    const apiRes = await _tryBackendApi("POST", "/api/v1/faults/" + encodeURIComponent(String(faultId)) + "/resolve");
    if (apiRes.used && apiRes.data && apiRes.data.fault) return apiRes.data.fault;
    const snapshot = await db.ref("fault_report/" + faultId).once("value");
    const report = snapshot.val();

    if (!report) return null;
    if (isAutomaticFaultType(report.fault_type)) {
      throw new Error("Automatic fault — resolves when telemetry confirms recovery.");
    }

    // Only a genuine Pending -> Resolved transition may emit a Resolution
    // notification; re-resolving an already Resolved fault must not.
    const wasPending = report.status === "Pending";

    report.status = "Resolved";
    report.resolved_at = report.resolved_at || new Date().toISOString();

    // Update fault report in Firebase
    await db.ref("fault_report/" + faultId).set(report);

    const sid = report.streetlight_id;

    // Check if there are other pending hardware faults for this streetlight
    const allFaultsSnap = await db.ref("fault_report").once("value");
    const allFaults = Object.values(allFaultsSnap.val() || {}).filter(Boolean);
    const stillPending = allFaults.some(
      (r) => String(r.streetlight_id) === String(sid) && r.status === "Pending"
    );

    // The worker reconciles stored status, including heartbeat state. Manual
    // repair must not force an offline node Active or mask an automatic fault.
    const [heartbeatSnap, configSnap] = await Promise.all([
      db.ref("streetlight/" + sid).once("value"), db.ref("system_config").once("value")
    ]);
    const seenAge = timestampAge((heartbeatSnap.val() || {}).last_seen).effectiveAgeMs;
    const timeoutMin = Number((configSnap.val() || {}).heartbeat_timeout_minutes) || 10;
    if (!stillPending && Number.isFinite(seenAge) && seenAge <= timeoutMin * 60000) {
      if (wasPending) {
        try {
          const nodeSnap = await db.ref("streetlight/" + sid).once("value");
          const node = nodeSnap.val() || null;
          await _dispatchFirebaseNotifications(
            report,
            "Resolution",
            _resolutionMessage(report, node)
          );
        } catch (err) {
          console.error("Failed to create Resolution notifications:", err);
        }
      }
    }

    return report;
  }

  // ---------- Maintenance records ----------
  // Firebase node name is exactly "maintenance_record" (singular, per the ERD).
  // The mock dataset kept the same records under "maintenance_records"; the
  // working field names and the m### id convention are preserved unchanged:
  //   maintenance_id, fault_id, streetlight_id, user_id,
  //   repair_status, repair_date, remarks, acknowledged_at
  const MAINTENANCE_FIELDS = [
    "maintenance_id", "fault_id", "streetlight_id", "user_id",
    "repair_status", "repair_date", "remarks", "acknowledged_at"
  ];

  // Terminal (completion) repair status used by this application: the only
  // value present in the mock dataset, the value the maintenance history table
  // compares against ("resolved" pill) and the first option of the log form.
  const MAINTENANCE_COMPLETED_STATUS = "Completed";
  // Exact status values validated by deployed Firebase RTDB rules.
  const MAINTENANCE_STATUSES = Object.freeze(["In Progress", "Pending Parts", "Completed"]);
  const MAINTENANCE_UPDATABLE_FIELDS = ["repair_status", "repair_date", "remarks"];

  // Next m### id derived purely from the existing Firebase keys, preserving the
  // m001/m002... convention (no Firebase push IDs). Empty node -> "m001".
  async function _nextMaintenanceId() {
    const snapshot = await db.ref("maintenance_record").once("value");
    const nums = Object.keys(snapshot.val() || {})
      .map((id) => parseInt(String(id).replace(/\D/g, ""), 10))
      .filter((n) => !isNaN(n));
    const next = (nums.length ? Math.max(...nums) : 0) + 1;
    return "m" + String(next).padStart(3, "0");
  }

  async function getMaintenanceRecords() {
    const snapshot = await db.ref("maintenance_record").once("value");
    const raw = snapshot.val() || {};
    return Object.values(raw).filter(Boolean);
  }

  async function addMaintenanceRecord(record) {
    const profile = _sessionProfile();
    if (profile && !["super", "electrician"].includes(profile.role)) {
      throw new Error("Your role is not authorized to log maintenance records.");
    }
    const apiRes = await _tryBackendApi("POST", "/api/v1/maintenance", record || {});
    if (apiRes.used && apiRes.data && apiRes.data.record) return apiRes.data.record;
    const input = record || {};
    if (input.repair_status && !MAINTENANCE_STATUSES.includes(input.repair_status)) {
      throw new Error("Unsupported repair status: " + input.repair_status);
    }
    const maintenanceId = await _nextMaintenanceId();
    input.maintenance_id = maintenanceId;
    if (!input.user_id && profile?.user_id) {
      input.user_id = profile.user_id;
    }

    // Persist only the known maintenance schema fields.
    const saved = {};
    MAINTENANCE_FIELDS.forEach((field) => {
      if (input[field] !== undefined) saved[field] = input[field];
    });

    // The referenced fault lives in Firebase fault_report; this function only
    // stores the fault_id link (the current app never read faults from mock
    // data here). Fault/user resolution is handled by the maintenance page via
    // the Firebase-backed getFaultReports()/getStreetlight() helpers.
    await db.ref("maintenance_record/" + maintenanceId).set(saved);

    return saved;
  }

  // Acknowledge a pending fault without marking repair Completed or resolving
  // the fault. Stores acknowledged_at + responsible user_id on a linked
  // maintenance_record (compatible with live deployed RTDB schema) and rejects
  // duplicate acknowledgments for the same fault_id.
  async function acknowledgeFaultReport(faultId, streetlightId, remarks) {
    const profile = _sessionProfile();
    if (profile && !["super", "electrician"].includes(profile.role)) {
      throw new Error("Your role is not authorized to acknowledge faults.");
    }
    const apiRes = await _tryBackendApi("POST", "/api/v1/maintenance/acknowledge", {
      fault_id: String(faultId),
      streetlight_id: streetlightId,
      remarks: remarks || undefined,
    });
    if (apiRes.used && apiRes.data) return apiRes.data;
    const userId = profile?.user_id;
    if (!userId) {
      throw new Error("An authenticated electrician session is required to acknowledge faults.");
    }
    const faultSnap = await db.ref("fault_report/" + String(faultId)).once("value");
    if (!faultSnap.exists()) return null;
    const fault = faultSnap.val();
    if (fault.status === "Resolved") {
      return { duplicate: false, alreadyResolved: true, record: null };
    }

    const existingRecords = await getMaintenanceRecords();
    const existingAck = existingRecords.find(
      (r) => r && String(r.fault_id) === String(faultId) && Boolean(r.acknowledged_at)
    );
    if (existingAck) {
      return { duplicate: true, record: existingAck };
    }

    const nowIso = new Date().toISOString();
    const automatic = isAutomaticFaultType(fault.fault_type);
    const saved = await addMaintenanceRecord({
      fault_id: String(faultId),
      streetlight_id: streetlightId != null ? streetlightId : fault.streetlight_id,
      user_id: userId,
      repair_status: "In Progress",
      acknowledged_at: nowIso,
      repair_date: nowIso,
      remarks: remarks || (automatic
        ? "Fault acknowledged; inspection in progress. Hardware fault resolves automatically when telemetry confirms recovery."
        : "Fault acknowledged; repair in progress.")
    });
    return { duplicate: false, record: saved };
  }

  async function updateMaintenanceRecord(id, updates) {
    const profile = _sessionProfile();
    if (profile && !["super", "electrician"].includes(profile.role)) {
      throw new Error("Your role is not authorized to update maintenance records.");
    }
    const apiRes = await _tryBackendApi("PATCH", "/api/v1/maintenance/" + encodeURIComponent(String(id)), updates);
    if (apiRes.used && apiRes.data && apiRes.data.record) return apiRes.data.record;
    if (updates && updates.repair_status !== undefined && !MAINTENANCE_STATUSES.includes(updates.repair_status)) {
      throw new Error("Unsupported repair status: " + updates.repair_status);
    }
    const ref = db.ref("maintenance_record/" + id);

    const snapshot = await ref.once("value");

    if (!snapshot.exists()) {
      return null;
    }

    const previous = snapshot.val() || {};

    // Apply only mutable fields (keep maintenance_id, fault_id, streetlight_id,
    // user_id, and acknowledged_at immutable to preserve audit history and live rules).
    const patch = {};
    MAINTENANCE_UPDATABLE_FIELDS.forEach((field) => {
      if (updates && updates[field] !== undefined) patch[field] = updates[field];
    });

    if (Object.keys(patch).length) {
      await ref.update(patch);
    }

    const updated = { ...previous, ...patch };

    // Only a real transition into the terminal "Completed" status may resolve
    // the linked fault. resolveFaultReport() is the existing Firebase-aware
    // lifecycle (status, resolved_at, streetlight status, pending-hardware
    // check, Resolution notifications) — it is reused, never duplicated.
    const wasCompleted = previous.repair_status === MAINTENANCE_COMPLETED_STATUS;
    const isCompleted = updated.repair_status === MAINTENANCE_COMPLETED_STATUS;
    if (!wasCompleted && isCompleted && updated.fault_id) {
      try {
        const linked = (await db.ref("fault_report/" + updated.fault_id).once("value")).val();
        if (linked && !isAutomaticFaultType(linked.fault_type)) await resolveFaultReport(updated.fault_id);
      } catch (err) {
        console.error("Failed to resolve fault for completed maintenance record:", err);
      }
    }

    return updated;
  }

  // ---------- Notifications ----------
  // Step 13 (notification privacy): never whole-node read /notification from a
  // non-admin session — the candidate hardened rules require non-admin reads
  // to be a Firebase query (orderByChild("user_id").equalTo(...)). No argument
  // resolves the target from the signed-in session: admins keep the full feed
  // (System Logs / full Notifications view); everyone else reads only their
  // own copies (the fan-out model already gives every active user a personal
  // record per event, so no content is lost). Return shape (array) and the
  // sent_at descending sort are unchanged.
  async function getNotifications(userId) {
    const profile = _effectiveSession();
    if (!profile || !["super", "electrician"].includes(profile.role)) return [];
    const target = profile.role === "super" ? userId || null : profile.user_id;
    return readNotifications(target);
  }

  async function getSystemNotificationLog() {
    if (!["super", "admin"].includes(_effectiveSession()?.role)) return [];
    return readNotifications(null);
  }

  async function readNotifications(target) {
    let snapshot;
    if (target) {
      snapshot = await db
        .ref("notification")
        .orderByChild("user_id")
        .equalTo(String(target))
        .once("value");
    } else {
      snapshot = await db.ref("notification").once("value");
    }

    const raw = snapshot.val() || {};

    let items = Object.values(raw)
      .filter(Boolean);

    if (target) {
      items = items.filter(
        (n) => String(n.user_id) === String(target)
      );
    }

    return items.sort((a, b) => compareTimestampsNewestFirst(a.sent_at, b.sent_at));
  }

  async function markNotificationRead(notificationId) {
    const profile = _effectiveSession();
    if (!profile || !["super", "electrician"].includes(profile.role)) return null;
    const ref = db.ref(
      "notification/" + notificationId
    );

    const snapshot = await ref.once("value");

    if (!snapshot.exists()) {
      return null;
    }
    const current = snapshot.val();
    if (String(current.user_id) !== String(profile.user_id)) return null;
    // Step 13 revision: the candidate owner-write rule only permits the
    // Unread -> Read transition, so an already-Read record needs no write.
    if (current.status === "Read") {
      return current;
    }

    await ref.update({
      status: "Read"
    });

    return {
      ...current,
      status: "Read"
    };
  }

  async function markAllNotificationsRead() {
    const target = _effectiveSession()?.user_id;
    if (!target) return 0;
    const notifs = await getNotifications(target);
    const unread = notifs.filter((n) => n.status === "Unread");
    let updated = 0;
    for (const n of unread) {
      if (await markNotificationRead(n.notification_id)) updated += 1;
    }
    return updated;
  }

  async function getUnreadCount() {
    const target = _effectiveSession()?.user_id;
    if (!target) return 0;
    const notifs = await getNotifications(target);
    return notifs.filter((n) => n.status === "Unread").length;
  }

  // ---------- Users ----------
  // Firebase /user is keyed by the LuminaGrid LOGICAL user id (u001, u002, ...).
  // The Firebase Auth UID is stored separately as auth_uid and must never
  // replace the logical id referenced by notification.user_id and
  // maintenance_record.user_id. Passwords are NEVER stored here — credentials
  // exist only in Firebase Authentication.
  const USER_FIELDS = Object.freeze([
    "user_id", "auth_uid", "email", "first_name", "last_name",
    "role", "contact_number", "status", "created_at"
  ]);
  const USER_ACTIVE_STATUS = "Active";
  const USER_DEACTIVATED_STATUS = "Deactivated";

  // Copy only the allowed profile fields from a source object. Acts as the
  // single choke point that guarantees a "password" property (or any other
  // unknown field) can never be written to Realtime Database.
  function _pickUserFields(source) {
    const picked = {};
    USER_FIELDS.forEach((field) => {
      if (source && Object.prototype.hasOwnProperty.call(source, field)) {
        picked[field] = source[field];
      }
    });
    return picked;
  }

  // Next logical user id (u###) derived from existing FIREBASE /user keys
  // only: highest numeric suffix + 1, so gaps are handled correctly
  // (u001, u003 -> u004) and an empty node starts at u001. Never
  // keys.length + 1 and never a Firebase push id.
  function _nextUserId(raw) {
    const keys = Array.isArray(raw) ? raw : Object.keys(raw || {});
    let max = 0;
    keys.forEach((key) => {
      const match = /^u(\d+)$/i.exec(String(key));
      if (match) max = Math.max(max, parseInt(match[1], 10));
    });
    return "u" + String(max + 1).padStart(3, "0");
  }

  // SECONDARY Firebase app used solely to create accounts for other users.
  // The DEFAULT app's auth instance must never call
  // createUserWithEmailAndPassword — that would sign the currently
  // signed-in administrator out and sign in as the newly created user.
  // Prototype-only convenience: client-side account creation is NOT a
  // server-side admin-only security boundary (that would require the
  // Firebase Admin SDK / Cloud Functions, which this project does not have).
  const _CREATOR_APP_NAME = "UserCreator";
  function _getCreatorAuth() {
    const existing = firebase.apps.find((app) => app.name === _CREATOR_APP_NAME);
    const app = existing || firebase.initializeApp(firebaseConfig, _CREATOR_APP_NAME);
    return app.auth();
  }

  async function getUsers() {
    const snapshot = await db.ref("user").once("value");
    const raw = snapshot.val() || {};
    return Object.values(raw).filter(Boolean);
  }

  async function getUserByEmail(email) {
    const snapshot = await db.ref("user").once("value");
    const raw = snapshot.val() || {};
    const target = String(email || "").trim().toLowerCase();
    return (
      Object.values(raw).find(
        (user) => user && String(user.email || "").trim().toLowerCase() === target
      ) || null
    );
  }

  // Step 13 revision: read the internal authorization record for a Firebase
  // Auth UID — authz/{uid} = { user_id, role, status }. Rules-support node only.
  // Login/session use it to resolve auth.uid -> logical user_id -> user record
  // WITHOUT a whole-/user scan, which the candidate /user rules no longer grant
  // to every active user. Under hardened rules a missing or Deactivated entry
  // is read-DENIED; callers must treat a thrown error (PERMISSION_DENIED) as
  // "not provisioned / not active" and fall back or reject accordingly.
  async function getAuthz(authUid) {
    if (!authUid) return null;
    const snapshot = await db.ref("authz/" + String(authUid)).once("value");
    return snapshot.exists() ? snapshot.val() : null;
  }

  // Find a profile by its Firebase Auth UID link (the auth_uid field). This
  // is the primary key used to resolve a signed-in Firebase Auth user to the
  // LuminaGrid logical profile.
  async function getUserByAuthUid(authUid) {
    if (!authUid) return null;
    const snapshot = await db.ref("user").once("value");
    const raw = snapshot.val() || {};
    const target = String(authUid);
    return (
      Object.values(raw).find(
        (user) => user && String(user.auth_uid || "") === target
      ) || null
    );
  }

  // Persist the link between a Firebase Auth UID and the logical user id.
  // Used when a pre-existing profile signs in for the first time (profiles
  // created before Step 9 have no auth_uid yet). Best-effort and non-fatal.
  async function setAuthUid(userId, authUid) {
    const snapshot = await db.ref("user/" + String(userId)).once("value");
    if (!snapshot.exists()) return null;
    await db.ref("user/" + String(userId) + "/auth_uid").set(String(authUid));
    return { ...snapshot.val(), auth_uid: String(authUid) };
  }

  // Create BOTH a Firebase Authentication account and a /user profile.
  // The password is consumed ONLY by Firebase Auth (secondary "UserCreator"
  // app) and is never written to Realtime Database — see _pickUserFields.
  // The DEFAULT auth instance (the current administrator's session) is never
  // touched, so the signed-in admin stays signed in. If the profile write
  // fails after the Auth account was created, the new Auth user is deleted
  // again so no orphaned credential is left behind.
  async function addUser(user) {
    const input = user || {};
    const caller = currentSessionProfile()?.role;
    const allowedRoles = caller === "super" ? ["admin", "electrician", "finance"] : ["electrician", "finance"];
    if (!["super", "admin"].includes(caller) || !allowedRoles.includes(input.role)) {
      throw new Error("Your role cannot create this account.");
    }
    const apiRes = await _tryBackendApi("POST", "/api/v1/users", input, { requireServer: _isHostedWebOrigin() });
    if (apiRes.used && apiRes.data && apiRes.data.user) return apiRes.data.user;
    const password = input.password;
    if (!password) {
      throw new Error("A password is required to create a sign-in account.");
    }

    // Generate the logical id from existing FIREBASE /user keys only.
    const existingSnapshot = await db.ref("user").once("value");
    const userId = _nextUserId(existingSnapshot.val() || {});

    const record = _pickUserFields(input);
    record.user_id = userId;
    record.status = record.status || USER_ACTIVE_STATUS;
    record.created_at = record.created_at || new Date().toISOString();
    if (!record.email) {
      throw new Error("An email address is required to create an account.");
    }

    const creatorAuth = _getCreatorAuth();
    let cred = null;
    try {
      cred = await creatorAuth.createUserWithEmailAndPassword(record.email, password);
      record.auth_uid = cred.user.uid;
    } catch (err) {
      // Firebase Auth rejected the request (email in use, weak password, ...).
      // Nothing was written to /user — sign the secondary instance out and
      // surface the failure.
      try { await creatorAuth.signOut(); } catch (_) { /* secondary was never signed in */ }
      throw err;
    }

    try {
      // Step 13: one atomic multi-path update provisions the /user profile AND
      // the internal /authz authorization record (rules-support only — the
      // logical u### id, all eight application schemas and the primary admin
      // session stay untouched). authz holds exactly {user_id, role, status};
      // the password never reaches Realtime Database. If this update fails the
      // existing rollback below still deletes the just-created Auth account.
      const writes = {};
      writes["user/" + userId] = record;
      writes["authz/" + record.auth_uid] = {
        user_id: userId,
        role: record.role,
        status: record.status
      };
      await db.ref().update(writes);
    } catch (err) {
      // Partial failure: the Auth account exists but the profile save failed.
      // Roll the Auth account back, sign the secondary instance out, then
      // report the failure clearly instead of pretending the user exists.
      try { if (cred && cred.user) await cred.user.delete(); } catch (_) { /* best effort */ }
      try { await creatorAuth.signOut(); } catch (_) { /* ignore */ }
      throw new Error(
        "The sign-in account was created, but the user profile could not be saved, so the account was rolled back. Please try again."
      );
    }

    // Always leave the secondary auth instance signed out; the primary
    // administrator session (DEFAULT auth instance) remains unchanged.
    try { await creatorAuth.signOut(); } catch (_) { /* ignore */ }
    return record;
  }

  // Soft-deactivate a profile: set /user/{userId}/status to the
  // application's inactive label. The profile itself, and every historical
  // notification/maintenance reference to it, is preserved (never deleted).
  // LIMITATION: the Firebase browser client SDK cannot disable another
  // account in Firebase Authentication — that requires the Admin SDK, which
  // this project does not have. Enforcement therefore happens in the app:
  // login rejects Deactivated profiles and session checks do the same.
  async function deactivateUser(userId) {
    if (!["super", "admin"].includes(currentSessionProfile()?.role)) {
      throw new Error("Your role cannot deactivate accounts.");
    }
    const apiRes = await _tryBackendApi(
      "POST",
      "/api/v1/users/" + encodeURIComponent(String(userId)) + "/deactivate",
      undefined,
      { requireServer: _isHostedWebOrigin() }
    );
    if (apiRes.used && apiRes.data && apiRes.data.user) return apiRes.data.user;
    const snapshot = await db.ref("user/" + String(userId)).once("value");
    if (!snapshot.exists()) return null;
    const profile = snapshot.val();
    if (!["electrician", "finance"].includes(profile.role)) {
      throw new Error("This account cannot be deactivated from the dashboard.");
    }
    if (!profile.auth_uid) {
      throw new Error("Cannot deactivate account: linked Firebase Authentication UID is missing.");
    }
    const writes = {};
    writes["user/" + String(userId) + "/status"] = USER_DEACTIVATED_STATUS;
    writes["authz/" + profile.auth_uid + "/status"] = USER_DEACTIVATED_STATUS;
    await db.ref().update(writes);
    return { ...profile, status: USER_DEACTIVATED_STATUS };
  }

  // Restore a deactivated user account through the trusted Management API so
  // Firebase Authentication enabled state, /user/{id}/status, /authz/{uid}/status,
  // and server-side audit_log stay strictly synchronized.
  async function reactivateUser(userId) {
    if (!["super", "admin"].includes(currentSessionProfile()?.role)) {
      throw new Error("Your role cannot reactivate accounts.");
    }
    const id = String(userId == null ? "" : userId).trim();
    if (!id) throw new Error("A valid user ID is required to reactivate an account.");
    const apiRes = await _tryBackendApi(
      "POST",
      "/api/v1/users/" + encodeURIComponent(id) + "/reactivate",
      undefined,
      { requireServer: _isHostedWebOrigin() }
    );
    if (apiRes.used && apiRes.data && apiRes.data.user) return apiRes.data.user;
    const snapshot = await db.ref("user/" + id).once("value");
    if (!snapshot.exists()) return null;
    const profile = snapshot.val();
    if (!["electrician", "finance"].includes(profile.role)) {
      throw new Error("This account cannot be reactivated from the dashboard.");
    }
    if (!profile.auth_uid) {
      throw new Error("Cannot reactivate account: linked Firebase Authentication UID is missing.");
    }
    const writes = {};
    writes["user/" + id + "/status"] = USER_ACTIVE_STATUS;
    writes["authz/" + profile.auth_uid + "/status"] = USER_ACTIVE_STATUS;
    await db.ref().update(writes);
    return { ...profile, status: USER_ACTIVE_STATUS };
  }

  async function getUserById(userId) {
    const snapshot = await db.ref("user/" + String(userId)).once("value");
    return snapshot.exists() ? snapshot.val() : null;
  }

  // Partial update of an existing user's own profile. Only the caller's own
  // record should ever be passed here (enforced by js/profile.js using the
  // user_id stored in sessionStorage at login).
  // Allowlist: only the profile fields the current application actually
  // edits. "password" is never allowed (not a profile field — Firebase Auth
  // owns credentials), and "email" is excluded because writing it to /user
  // alone would desync the Firebase Auth login email (changing another
  // account's Auth email requires the Admin SDK — see migration report).
  async function updateUser(userId, updates) {
    const caller = _sessionProfile();
    if (caller && String(caller.user_id) !== String(userId) && !["super", "admin"].includes(caller.role)) {
      throw new Error("You can only update your own account profile.");
    }
    const apiRes = await _tryBackendApi("PATCH", "/api/v1/users/" + encodeURIComponent(String(userId)), updates || {});
    if (apiRes.used && apiRes.data && apiRes.data.user) return apiRes.data.user;
    const snapshot = await db.ref("user/" + String(userId)).once("value");
    if (!snapshot.exists()) return null;
    const current = snapshot.val();
    const patch = {};
    ["first_name", "last_name", "contact_number"].forEach((field) => {
      if (updates && Object.prototype.hasOwnProperty.call(updates, field)) {
        patch[field] = updates[field];
      }
    });
    if (Object.keys(patch).length > 0) {
      await db.ref("user/" + String(userId)).update(patch);
    }
    return { ...current, ...patch };
  }

  // ---------- Energy aggregation ----------
  // power_consumption is INSTANTANEOUS power in Watts — it is NOT kWh. The
  // correct, integrated daily energy is computed by the trusted Admin SDK
  // backend worker (backend/energy-worker.js), which stores today's running
  // total at energy_monthly/{YYYY-MM}/today/{YYYY-MM-DD}. That lives INSIDE the
  // current monthly record — an existing CLIENT-READABLE aggregate — so the
  // browser never touches the private backend_state node nor a forbidden
  // energy_daily path (both are default-deny under the deployed rules). If no
  // daily aggregate exists yet this returns 0; it never fabricates a value.
  async function getTotalKwhToday() {
    const now = Date.now();
    const monthKey = _manilaMonthKey(now);
    const dayKey = _manilaDayKey(now);
    const snap = await db
      .ref("energy_monthly/" + monthKey + "/today/" + dayKey)
      .once("value");
    const val = snap.val();
    return typeof val === "number" ? val : 0;
  }

  // Asia/Manila calendar day key (YYYY-MM-DD) for a given epoch ms.
  function _manilaDayKey(ms) {
    const dtf = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    });
    const p = Object.fromEntries(
      dtf.formatToParts(new Date(ms)).map((x) => [x.type, x.value])
    );
    return `${p.year}-${p.month}-${p.day}`;
  }

  // Asia/Manila calendar month key (YYYY-MM) for a given epoch ms.
  function _manilaMonthKey(ms) {
    const dtf = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit"
    });
    const p = Object.fromEntries(
      dtf.formatToParts(new Date(ms)).map((x) => [x.type, x.value])
    );
    return `${p.year}-${p.month}`;
  }

  // Public: current (or given) Asia/Manila billing month key, e.g. "2026-10".
  function getManilaMonthKey(ms) {
    return _manilaMonthKey(ms == null ? Date.now() : ms);
  }

  // Step 11: the final data node. energy_monthly is read-only seeded
  // history — the exact dataset formerly served by data/mock-nodes.json
  // now lives at the Firebase /energy_monthly node (flat object keyed by
  // "YYYY-MM", each record { month, total_kwh, cost }, numeric types
  // preserved). No filtering, sorting or transformation is applied, and
  // no mock fallback remains.
  async function getMonthlyEnergy() {
    const snapshot = await db.ref("energy_monthly").once("value");
    return snapshot.val() || {};
  }

  // ---------- System config ----------
  // Step 10: /system_config lives in Firebase Realtime Database as a FLAT
  // object — the exact field names, values and types of the former
  // data/mock-nodes.json "system_config" block are preserved unchanged
  // (no wrapper object, no per-user/per-streetlight nesting).
  const SYSTEM_CONFIG_FIELDS = [
    "energy_rate_per_kwh",
    "current_threshold_high",
    "current_threshold_low",
    "voltage_threshold_low",
    "heartbeat_timeout_minutes",
    "dusk_lux_threshold",
    "dawn_lux_threshold"
  ];

  // Read the complete config from Firebase. When the node is absent the
  // same safe fallback as before is returned ({}), and every caller applies
  // its own already-documented default (e.g. _enrich() falls back to
  // heartbeat_timeout_minutes = 10, energy-data.js to 13.60 per kWh, the
  // thresholds modal keeps its HTML defaults). Never falls back to
  // mock-nodes.json after Step 10.
  async function getSystemConfig() {
    const snapshot = await db.ref("system_config").once("value");
    return snapshot.val() || {};
  }

  // Merge `updates` into the stored config and return the complete updated
  // object — same signature and return behavior as the mock implementation.
  // Allowlist: only known configuration fields are written; unknown keys are
  // ignored, so UI input can never invent new config fields. A multi-path
  // update() touches only the provided allowlisted keys, so unrelated config
  // values are never overwritten, and values are written exactly as supplied
  // (number/boolean/string types preserved — numbers never become strings).
  async function updateSystemConfig(updates) {
    const apiRes = await _tryBackendApi("PATCH", "/api/v1/system/config", updates);
    if (apiRes.used && apiRes.data && apiRes.data.config) return apiRes.data.config;
    const snapshot = await db.ref("system_config").once("value");
    const current = snapshot.val() || {};
    const patch = {};
    SYSTEM_CONFIG_FIELDS.forEach((field) => {
      if (updates && Object.prototype.hasOwnProperty.call(updates, field)) {
        patch[field] = updates[field];
      }
    });
    if (Object.keys(patch).length > 0) {
      await db.ref("system_config").update(patch);
    }
    return { ...current, ...patch };
  }

  // ---------- Backend Audit Log, SMS Events & Health ----------
  async function getAuditLogs(limit = 200) {
    if (!["super", "admin"].includes(_effectiveSession()?.role)) return [];
    const apiRes = await _tryBackendApi("GET", "/api/v1/audit-logs?limit=" + encodeURIComponent(String(limit)));
    if (apiRes.used && apiRes.data && Array.isArray(apiRes.data.items)) return apiRes.data.items;
    const snap = await db.ref("audit_log").once("value");
    const toEpoch = (ts) => {
      if (typeof ts === "number" && Number.isFinite(ts)) return ts;
      const ms = Date.parse(String(ts || ""));
      return Number.isFinite(ms) ? ms : 0;
    };
    return Object.entries(snap.val() || {})
      .filter(([, entry]) => entry && typeof entry === "object")
      .map(([auditId, entry]) => ({ ...entry, audit_id: entry.audit_id || auditId }))
      .sort((a, b) => toEpoch(b.timestamp) - toEpoch(a.timestamp))
      .slice(0, limit);
  }

  async function getSmsEvents(limit = 100) {
    if (!["super", "admin"].includes(_effectiveSession()?.role)) return [];
    const apiRes = await _tryBackendApi("GET", "/api/v1/sms-events?limit=" + encodeURIComponent(String(limit)));
    if (apiRes.used && apiRes.data && Array.isArray(apiRes.data.items)) return apiRes.data.items;
    const snap = await db.ref("sms_events").once("value");
    return Object.values(snap.val() || {})
      .filter(Boolean)
      .sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")))
      .slice(0, limit);
  }

  async function getBackendStatus() {
    if (!["super", "admin"].includes(_effectiveSession()?.role)) return null;
    const apiRes = await _tryBackendApi("GET", "/api/v1/system/status");
    if (apiRes.used && apiRes.data) return apiRes.data;
    const snap = await db.ref("backend_health").once("value");
    return { ok: true, mode: "rtdb_only", backendHealth: snap.val() || null };
  }

  return {
    getApiBaseUrl, setApiBaseUrl, getApiConnectionState,
    getStreetlights, getStreetlight, upsertStreetlight, updateStreetlightMetadata, deleteStreetlight,
    getLatestReading, getLatestReadingEntry, getAllReadings, parseTelemetryTimestamp, timestampAge,
    compareTimestampsNewestFirst,
    getFaultReports, resolveFaultReport, isAutomaticFaultType,
    getMaintenanceRecords, addMaintenanceRecord, acknowledgeFaultReport, updateMaintenanceRecord, MAINTENANCE_STATUSES,
    getNotifications, getSystemNotificationLog, markNotificationRead, markAllNotificationsRead, getUnreadCount,
    getUsers, getUserByEmail, getUserById, getUserByAuthUid, setAuthUid, getAuthz,
    addUser, deactivateUser, reactivateUser, updateUser,
    getTotalKwhToday, getMonthlyEnergy,
    getManilaMonthKey,
    getSystemConfig, updateSystemConfig,
    getAuditLogs, getSmsEvents, getBackendStatus
  };
})();
