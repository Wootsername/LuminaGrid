'use strict';

const { HttpError } = require('./auth-middleware');

const AUTOMATIC_FAULT_TYPES = new Set(['Power Fault', 'Bulb Fault', 'Node Offline']);
const MAINTENANCE_STATUSES = new Set(['In Progress', 'Pending Parts', 'Completed']);
const NOTIFY_ROLES = new Set(['super', 'electrician']);

function nextMaintenanceId(rawRecords) {
  let max = 0;
  for (const id of Object.keys(rawRecords || {})) {
    const n = parseInt(String(id).replace(/\D/g, ''), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return 'm' + String(max + 1).padStart(3, '0');
}

function resolutionMessage(fault, node) {
  const label = node
    ? node.node_id
      ? `${node.node_id} (${node.pole_number || '—'})`
      : node.pole_number || node.streetlight_id
    : fault
      ? fault.streetlight_id
      : '—';
  return `Fault ${fault ? fault.fault_id : '—'} at Node ${label} has been resolved. The node is back online.`;
}

function createMaintenanceService({ db, audit }) {
  async function nextNotificationId() {
    const counterRef = db.ref('counter/notification');
    const result = await counterRef.transaction((cur) => (typeof cur === 'number' ? cur + 1 : 1));
    const val = result && result.snapshot ? result.snapshot.val() : null;
    if (typeof val !== 'number') throw new HttpError(500, 'counter_failed', 'Could not allocate notification ID.');
    return 'n' + String(val).padStart(3, '0');
  }

  async function dispatchResolutionNotifications(fault, node) {
    const usersSnap = await db.ref('user').once('value');
    const recipients = Object.values(usersSnap.val() || {}).filter(
      (u) => u && u.status === 'Active' && NOTIFY_ROLES.has(u.role)
    );
    const sentAt = new Date().toISOString();
    const message = resolutionMessage(fault, node);
    for (const user of recipients) {
      const nid = await nextNotificationId();
      await db.ref(`notification/${nid}`).set({
        notification_id: nid,
        fault_id: String(fault.fault_id),
        user_id: String(user.user_id),
        notification_type: 'Resolution',
        message,
        status: 'Unread',
        sent_at: sentAt,
      });
    }
  }

  async function listMaintenance(actor) {
    if (!['super', 'admin', 'electrician'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role is not authorized to view maintenance records.');
    }
    const snap = await db.ref('maintenance_record').once('value');
    return Object.values(snap.val() || {}).filter(Boolean);
  }

  async function acknowledgeFault(actor, { fault_id, streetlight_id, remarks } = {}) {
    if (!['super', 'electrician'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role is not authorized to acknowledge faults.');
    }
    const fid = String(fault_id || '').trim();
    if (!fid) throw new HttpError(400, 'missing_fault_id', 'fault_id is required.');

    const faultSnap = await db.ref(`fault_report/${fid}`).once('value');
    if (!faultSnap.exists()) {
      throw new HttpError(404, 'fault_not_found', 'Fault report not found.');
    }
    const fault = faultSnap.val();
    if (fault.status === 'Resolved') {
      return { duplicate: false, alreadyResolved: true, record: null };
    }

    const maintSnap = await db.ref('maintenance_record').once('value');
    const rawMaint = maintSnap.val() || {};
    const existingAck = Object.values(rawMaint).find(
      (r) => r && String(r.fault_id) === fid && Boolean(r.acknowledged_at)
    );
    if (existingAck) {
      return { duplicate: true, record: existingAck };
    }

    const maintenance_id = nextMaintenanceId(rawMaint);
    const nowIso = new Date().toISOString();
    const isAuto = AUTOMATIC_FAULT_TYPES.has(fault.fault_type);
    const record = {
      maintenance_id,
      fault_id: fid,
      streetlight_id: streetlight_id != null ? streetlight_id : fault.streetlight_id,
      user_id: actor.user_id,
      repair_status: 'In Progress',
      acknowledged_at: nowIso,
      repair_date: nowIso,
      remarks: String(remarks || '').trim() || (isAuto
        ? 'Fault acknowledged; inspection in progress. Hardware fault resolves automatically when telemetry confirms recovery.'
        : 'Fault acknowledged; repair in progress.'),
    };

    await db.ref(`maintenance_record/${maintenance_id}`).set(record);
    await audit.recordAudit({
      actor,
      action: 'FAULT_ACKNOWLEDGE',
      target: `maintenance_record/${maintenance_id}`,
      details: { fault_id: fid, streetlight_id: record.streetlight_id, automatic: isAuto },
    });
    return { duplicate: false, record };
  }

  async function createMaintenanceRecord(actor, input) {
    if (!['super', 'electrician'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role is not authorized to log maintenance records.');
    }
    const status = String(input.repair_status || 'In Progress').trim();
    if (!MAINTENANCE_STATUSES.has(status)) {
      throw new HttpError(400, 'invalid_repair_status', `Unsupported repair status: ${status}`);
    }
    if (input.streetlight_id == null || String(input.streetlight_id).trim() === '') {
      throw new HttpError(400, 'missing_streetlight_id', 'streetlight_id is required.');
    }

    const maintSnap = await db.ref('maintenance_record').once('value');
    const maintenance_id = nextMaintenanceId(maintSnap.val() || {});
    const nowIso = new Date().toISOString();
    const record = {
      maintenance_id,
      streetlight_id: input.streetlight_id,
      user_id: actor.user_id,
      repair_status: status,
      repair_date: String(input.repair_date || '').trim() || nowIso,
      remarks: String(input.remarks || '').trim(),
    };
    if (input.fault_id) record.fault_id = String(input.fault_id).trim();
    if (input.acknowledged_at) record.acknowledged_at = String(input.acknowledged_at).trim();

    await db.ref(`maintenance_record/${maintenance_id}`).set(record);
    await audit.recordAudit({
      actor,
      action: 'MAINTENANCE_CREATE',
      target: `maintenance_record/${maintenance_id}`,
      details: { streetlight_id: record.streetlight_id, fault_id: record.fault_id || null, repair_status: status },
    });
    return record;
  }

  async function resolveManualFault(actor, faultId) {
    if (!['super', 'electrician'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role is not authorized to resolve fault reports.');
    }
    const fid = String(faultId || '').trim();
    const ref = db.ref(`fault_report/${fid}`);
    const snap = await ref.once('value');
    if (!snap.exists()) {
      throw new HttpError(404, 'fault_not_found', 'Fault report not found.');
    }
    const report = snap.val();
    if (AUTOMATIC_FAULT_TYPES.has(report.fault_type)) {
      throw new HttpError(409, 'automatic_fault_protected', 'Automatic fault — resolves only when telemetry confirms recovery.');
    }

    const wasPending = report.status === 'Pending';
    const updated = {
      ...report,
      status: 'Resolved',
      resolved_at: report.resolved_at || new Date().toISOString(),
    };
    await ref.set(updated);

    if (wasPending) {
      try {
        const nodeSnap = await db.ref(`streetlight/${report.streetlight_id}`).once('value');
        await dispatchResolutionNotifications(updated, nodeSnap.val() || null);
      } catch (_) {}
    }

    await audit.recordAudit({
      actor,
      action: 'FAULT_RESOLVE_MANUAL',
      target: `fault_report/${fid}`,
      details: { streetlight_id: report.streetlight_id, fault_type: report.fault_type },
    });
    return updated;
  }

  async function updateMaintenanceRecord(actor, maintenanceId, updates) {
    if (!['super', 'electrician'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role is not authorized to update maintenance records.');
    }
    const mid = String(maintenanceId || '').trim();
    const ref = db.ref(`maintenance_record/${mid}`);
    const snap = await ref.once('value');
    if (!snap.exists()) {
      throw new HttpError(404, 'maintenance_not_found', 'Maintenance record not found.');
    }
    const previous = snap.val() || {};

    for (const immutable of ['maintenance_id', 'fault_id', 'streetlight_id', 'user_id', 'acknowledged_at']) {
      if (updates && Object.prototype.hasOwnProperty.call(updates, immutable) && String(updates[immutable]) !== String(previous[immutable])) {
        throw new HttpError(400, 'immutable_field', `Field '${immutable}' is immutable.`);
      }
    }

    const patch = {};
    if (updates && updates.repair_status !== undefined) {
      const st = String(updates.repair_status).trim();
      if (!MAINTENANCE_STATUSES.has(st)) {
        throw new HttpError(400, 'invalid_repair_status', `Unsupported repair status: ${st}`);
      }
      patch.repair_status = st;
    }
    if (updates && updates.repair_date !== undefined) {
      const dt = String(updates.repair_date).trim();
      if (!dt) throw new HttpError(400, 'invalid_repair_date', 'repair_date must be a non-empty string.');
      patch.repair_date = dt;
    }
    if (updates && updates.remarks !== undefined) {
      patch.remarks = String(updates.remarks);
    }

    if (Object.keys(patch).length > 0) {
      await ref.update(patch);
    }

    const updated = { ...previous, ...patch };
    const wasCompleted = previous.repair_status === 'Completed';
    const isCompleted = updated.repair_status === 'Completed';
    if (!wasCompleted && isCompleted && updated.fault_id) {
      const linkedSnap = await db.ref(`fault_report/${updated.fault_id}`).once('value');
      const linked = linkedSnap.val();
      if (linked && !AUTOMATIC_FAULT_TYPES.has(linked.fault_type)) {
        try { await resolveManualFault(actor, updated.fault_id); } catch (_) {}
      }
    }

    await audit.recordAudit({
      actor,
      action: 'MAINTENANCE_UPDATE',
      target: `maintenance_record/${mid}`,
      details: { repair_status: updated.repair_status, fields: Object.keys(patch) },
    });
    return updated;
  }

  return {
    listMaintenance,
    acknowledgeFault,
    createMaintenanceRecord,
    updateMaintenanceRecord,
    resolveManualFault,
  };
}

module.exports = { createMaintenanceService };
