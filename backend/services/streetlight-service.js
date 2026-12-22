'use strict';

const { HttpError } = require('./auth-middleware');

const METADATA_FIELDS = ['node_id', 'pole_number', 'location', 'barangay', 'latitude', 'longitude'];

function manilaDateKey(ms = Date.now()) {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const p = Object.fromEntries(dtf.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function nextStreetlightId(existingList) {
  let max = 0;
  for (const node of existingList) {
    const n = Number(node && node.streetlight_id);
    if (Number.isInteger(n) && n > max) max = n;
  }
  return max + 1;
}

function parseCoordinate(raw, field) {
  const str = typeof raw === 'string' ? raw.trim() : raw;
  const num = Number(str);
  const max = field === 'latitude' ? 90 : 180;
  if (str === '' || str == null || !Number.isFinite(num) || Math.abs(num) > max) {
    throw new HttpError(400, 'invalid_coordinate', `Invalid ${field} coordinate.`);
  }
  return num;
}

function faultAlertMessage(fault, node) {
  const label = node
    ? node.node_id
      ? `${node.node_id} (${node.pole_number || '—'})`
      : node.pole_number || node.streetlight_id
    : fault
      ? fault.streetlight_id
      : '—';
  return `Fault detected at Node ${label} — ${fault.fault_type}. ${fault.description || ''}`;
}

function createStreetlightService({ db, audit }) {
  async function listStreetlights() {
    const snap = await db.ref('streetlight').once('value');
    return Object.values(snap.val() || {})
      .filter(Boolean)
      .map((n) => ({ ...n, streetlight_id: String(n.streetlight_id), status: n.status || 'Offline' }));
  }

  async function registerStreetlight(actor, input) {
    if (!['super', 'admin'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role cannot register monitoring nodes.');
    }
    const node_id = String(input.node_id || '').trim();
    const pole_number = String(input.pole_number || '').trim();
    const location = String(input.location || '').trim();
    const barangay = String(input.barangay || 'Guadalupe').trim() || 'Guadalupe';
    if (!node_id) throw new HttpError(400, 'missing_node_id', 'Node ID is required.');
    if (!pole_number) throw new HttpError(400, 'missing_pole_number', 'Pole number is required.');
    if (!location) throw new HttpError(400, 'missing_location', 'Location description is required.');
    const latitude = parseCoordinate(input.latitude, 'latitude');
    const longitude = parseCoordinate(input.longitude, 'longitude');

    const existing = await listStreetlights();
    if (existing.some((n) => String(n.node_id || '').trim().toLowerCase() === node_id.toLowerCase())) {
      throw new HttpError(409, 'duplicate_node_id', `Node ID '${node_id}' is already registered.`);
    }
    if (existing.some((n) => String(n.pole_number || '').trim().toLowerCase() === pole_number.toLowerCase())) {
      throw new HttpError(409, 'duplicate_pole_number', `Pole number '${pole_number}' is already registered.`);
    }

    const sid = nextStreetlightId(existing);
    const record = {
      streetlight_id: sid,
      node_id,
      pole_number,
      barangay,
      location,
      latitude,
      longitude,
      installation_date: String(input.installation_date || '').trim() || manilaDateKey(),
      status: 'Offline',
    };

    await db.ref(`streetlight/${sid}`).set(record);
    await audit.recordAudit({
      actor,
      action: 'STREETLIGHT_REGISTER',
      target: `streetlight/${sid}`,
      entity_type: 'Node',
      entity_id: String(sid),
      summary: `Registered node ${node_id} (${pole_number}) at ${location}.`,
      details: { streetlight_id: sid, node_id, pole_number, latitude, longitude },
    });
    return { ...record, streetlight_id: String(sid) };
  }

  async function refreshNodeAlertMessages(node) {
    const [faultsSnap, notifsSnap] = await Promise.all([
      db.ref('fault_report').once('value'),
      db.ref('notification').once('value'),
    ]);
    const faults = faultsSnap.val() || {};
    const updates = [];
    for (const [key, n] of Object.entries(notifsSnap.val() || {})) {
      if (!n || n.notification_type !== 'Fault Alert') continue;
      const fault = n.fault_id && faults[n.fault_id];
      if (fault && String(fault.streetlight_id) === String(node.streetlight_id)) {
        updates.push([key, faultAlertMessage(fault, node)]);
      }
    }
    for (const [key, message] of updates) {
      await db.ref(`notification/${key}`).update({ message });
    }
  }

  async function updateStreetlightMetadata(actor, streetlightId, updates) {
    if (!['super', 'admin'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role cannot edit monitoring node metadata.');
    }
    const sid = String(streetlightId || '').trim();
    if (!/^\d+$/.test(sid)) {
      throw new HttpError(400, 'invalid_sid', 'A valid numeric streetlight ID is required.');
    }
    const ref = db.ref(`streetlight/${sid}`);
    const snap = await ref.once('value');
    if (!snap.exists()) {
      throw new HttpError(404, 'node_not_found', 'Monitoring node not found.');
    }
    const prev = snap.val() || {};

    // Reject attempts to overwrite worker-owned operational fields
    if (updates && (Object.prototype.hasOwnProperty.call(updates, 'status') || Object.prototype.hasOwnProperty.call(updates, 'last_seen'))) {
      throw new HttpError(400, 'immutable_operational_field', 'Worker-owned status and last_seen cannot be modified through metadata edits.');
    }

    const patch = {};
    for (const field of METADATA_FIELDS) {
      if (!updates || !Object.prototype.hasOwnProperty.call(updates, field)) continue;
      if (field === 'latitude' || field === 'longitude') {
        patch[field] = parseCoordinate(updates[field], field);
      } else {
        const text = String(updates[field] ?? '').trim();
        if (!text) throw new HttpError(400, 'missing_field', `Field '${field}' is required.`);
        patch[field] = text;
      }
    }

    if (Object.keys(patch).length > 0) {
      const existing = await listStreetlights();
      if (patch.node_id && existing.some((n) => String(n.streetlight_id) !== sid && String(n.node_id || '').toLowerCase() === patch.node_id.toLowerCase())) {
        throw new HttpError(409, 'duplicate_node_id', `Node ID '${patch.node_id}' is already registered.`);
      }
      if (patch.pole_number && existing.some((n) => String(n.streetlight_id) !== sid && String(n.pole_number || '').toLowerCase() === patch.pole_number.toLowerCase())) {
        throw new HttpError(409, 'duplicate_pole_number', `Pole number '${patch.pole_number}' is already registered.`);
      }
      await ref.update(patch);
    }

    const updated = { ...prev, ...patch, streetlight_id: sid };
    const identityChanged =
      (patch.node_id !== undefined && prev.node_id !== patch.node_id) ||
      (patch.pole_number !== undefined && prev.pole_number !== patch.pole_number);
    if (identityChanged) {
      try { await refreshNodeAlertMessages(updated); } catch (_) {}
    }

    await audit.recordAudit({
      actor,
      action: 'STREETLIGHT_METADATA_UPDATE',
      target: `streetlight/${sid}`,
      entity_type: 'Node',
      entity_id: sid,
      summary: `Updated node ${updated.node_id || sid} (${updated.pole_number || '—'}); fields: ${Object.keys(patch).join(', ') || 'none'}.`,
      details: { fields: Object.keys(patch) },
    });
    return updated;
  }

  async function deleteStreetlight(actor, streetlightId) {
    if (!['super', 'admin'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role cannot delete monitoring node registrations.');
    }
    const sid = String(streetlightId || '').trim();
    if (!/^\d+$/.test(sid)) {
      throw new HttpError(400, 'invalid_sid', 'A valid numeric streetlight ID is required.');
    }
    const ref = db.ref(`streetlight/${sid}`);
    const snap = await ref.once('value');
    if (!snap.exists()) {
      throw new HttpError(404, 'node_not_found', 'Monitoring node not found.');
    }
    const prev = snap.val() || {};

    // Protect active physical nodes from accidental removal.
    let heartbeatTimeoutMs = 10 * 60 * 1000;
    try {
      const cfgSnap = await db.ref('system_config/heartbeat_timeout_minutes').once('value');
      const mins = Number(cfgSnap.val());
      if (Number.isFinite(mins) && mins > 0) heartbeatTimeoutMs = mins * 60 * 1000;
    } catch (_) {}
    const lastSeenMs = prev.last_seen ? Date.parse(String(prev.last_seen)) : NaN;
    const hasFreshHeartbeat = Number.isFinite(lastSeenMs) && (Date.now() - lastSeenMs) <= heartbeatTimeoutMs && (Date.now() - lastSeenMs) >= -60000;
    if (prev.status === 'Active' || hasFreshHeartbeat) {
      await audit.recordAudit({
        actor,
        action: 'STREETLIGHT_DELETE',
        target: `streetlight/${sid}`,
        entity_type: 'Node',
        entity_id: sid,
        outcome: 'rejected',
        summary: `Blocked deletion of active/online node ${prev.node_id || sid} (${prev.pole_number || '—'}).`,
        details: { streetlight_id: sid, reason: 'active_node_protected', status: prev.status || null },
      });
      throw new HttpError(
        409,
        'active_node_protected',
        `Cannot delete active physical node ${prev.node_id || sid}. Decommission/power down the node until it is Offline first.`
      );
    }

    // Prevent orphaned active device authorizations bound to this streetlight ID.
    try {
      const devSnap = await db.ref('device_authz').once('value');
      const devEntries = Object.entries(devSnap.val() || {});
      const boundActive = devEntries.find(([, rec]) => rec && String(rec.streetlight_id) === sid && String(rec.status || 'Active') === 'Active');
      if (boundActive) {
        await audit.recordAudit({
          actor,
          action: 'STREETLIGHT_DELETE',
          target: `streetlight/${sid}`,
          entity_type: 'Node',
          entity_id: sid,
          outcome: 'rejected',
          summary: `Blocked deletion of node ${prev.node_id || sid}: active device authorization still bound.`,
          details: { streetlight_id: sid, reason: 'active_device_authz' },
        });
        throw new HttpError(
          409,
          'active_device_authz',
          `Cannot delete node ${prev.node_id || sid} while an active device authorization is still bound to it.`
        );
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
    }

    // Remove only the streetlight registration; fault_report, energy_monthly,
    // maintenance_record, and sensor_reading history are preserved intact.
    await ref.remove();
    await audit.recordAudit({
      actor,
      action: 'STREETLIGHT_DELETE',
      target: `streetlight/${sid}`,
      entity_type: 'Node',
      entity_id: sid,
      summary: `Deleted retired node ${prev.node_id || sid} (${prev.pole_number || '—'}); historical records preserved.`,
      details: { streetlight_id: sid, node_id: prev.node_id || null, pole_number: prev.pole_number || null, history_preserved: true },
    });
    return { deleted: true, streetlight_id: sid, history_preserved: true };
  }

  return {
    listStreetlights,
    registerStreetlight,
    updateStreetlightMetadata,
    deleteStreetlight,
  };
}

module.exports = { createStreetlightService };
