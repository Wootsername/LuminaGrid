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

  // Step 12: registration/edit now writes straight to Firebase
  // streetlight/{streetlightId} with set() — the same whole-record
  // replacement the mock implementation performed. The caller's object is
  // stored verbatim (including optional node_id/location/last_seen supplied
  // by the existing form); streetlight_id, latitude and longitude are
  // coerced to numbers to match the existing Firebase records.
  async function upsertStreetlight(node) {
    const prevSnap = await db
      .ref("streetlight/" + node.streetlight_id)
      .once("value");
    const prev = prevSnap.val();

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

  // ---------- Fault reports ----------
  async function getFaultReports({ status } = {}) {
    const snapshot = await db.ref("fault_report").once("value");
    const raw = snapshot.val() || {};
    let reports = Object.values(raw).filter(Boolean);
    if (status) reports = reports.filter((r) => r.status === status);
    return reports.sort((a, b) => new Date(b.detected_at) - new Date(a.detected_at));
  }

  async function resolveFaultReport(faultId) {
    const callerRole = _sessionProfile()?.role;
    if (callerRole && !["super", "electrician"].includes(callerRole)) {
      throw new Error("Your role is not authorized to resolve fault reports.");
    }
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

    // The current application passes no filter arguments and applies no
    // explicit sort, so none are invented here: records are returned as stored
    // (Firebase orders children by key — m001, m002, ... — which matches the
    // chronological m### sequence the mock dataset used).
    return Object.values(raw)
      .filter(Boolean);
  }

  async function addMaintenanceRecord(record) {
    const profile = _sessionProfile();
    if (profile && !["super", "electrician"].includes(profile.role)) {
      throw new Error("Your role is not authorized to log maintenance records.");
    }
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
    const profile = currentSessionProfile();
    if (!profile || !["super", "electrician"].includes(profile.role)) return [];
    const target = profile.role === "super" ? userId || null : profile.user_id;
    return readNotifications(target);
  }

  async function getSystemNotificationLog() {
    if (!["super", "admin"].includes(currentSessionProfile()?.role)) return [];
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

    return items.sort(
      (a, b) =>
        new Date(b.sent_at) -
        new Date(a.sent_at)
    );
  }

  async function markNotificationRead(notificationId) {
    const profile = currentSessionProfile();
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

  // Step 13 revision: Mark-All-As-Read operates on the CURRENT user's own
  // notification copies only. It resolves the logical user_id from the verified session,
  // queries the user's own records via the same orderByChild path
  // getNotifications() uses, then flips each still-"Unread" copy to "Read"
  // with an individual RECORD-LEVEL write that changes ONLY status. Reuses
  // markNotificationRead() so all other fields (notification_id, fault_id,
  // notification_type, message, sent_at) are preserved exactly and already-Read
  // records are skipped. Returns the number of records updated (0 if none).
  async function markAllNotificationsRead() {
    const target = currentSessionProfile()?.user_id;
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
    const target = currentSessionProfile()?.user_id;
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
    const snapshot = await db.ref("user/" + String(userId)).once("value");
    if (!snapshot.exists()) return null;
    const profile = snapshot.val();
    if (!["electrician", "finance"].includes(profile.role)) {
      throw new Error("This account cannot be deactivated from the dashboard.");
    }
    // Step 13: mirror the status flip into /authz in the SAME atomic update as
    // the profile. The authz record is never deleted (historical references
    // stay intact) — only its status changes. Profiles that predate the
    // auth_uid link have no authz entry to mirror; the profile still flips and
    // the skipped sync is reported via console.warn.
    const writes = {};
    writes["user/" + String(userId) + "/status"] = USER_DEACTIVATED_STATUS;
    if (profile.auth_uid) {
      writes["authz/" + profile.auth_uid + "/status"] = USER_DEACTIVATED_STATUS;
    } else {
      console.warn(
        "[authz] status sync skipped for " + userId + ": profile has no auth_uid."
      );
    }
    await db.ref().update(writes);
    return { ...profile, status: USER_DEACTIVATED_STATUS };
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

  return {
    getStreetlights, getStreetlight, upsertStreetlight,
    getLatestReading, getLatestReadingEntry, getAllReadings, parseTelemetryTimestamp, timestampAge,
    getFaultReports, resolveFaultReport, isAutomaticFaultType,
    getMaintenanceRecords, addMaintenanceRecord, acknowledgeFaultReport, updateMaintenanceRecord, MAINTENANCE_STATUSES,
    getNotifications, getSystemNotificationLog, markNotificationRead, markAllNotificationsRead, getUnreadCount,
    getUsers, getUserByEmail, getUserById, getUserByAuthUid, setAuthUid, getAuthz,
    addUser, deactivateUser, updateUser,
    getTotalKwhToday, getMonthlyEnergy,
    getManilaMonthKey,
    getSystemConfig, updateSystemConfig
  };
})();
