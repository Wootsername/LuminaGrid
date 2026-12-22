'use strict';

const { HttpError } = require('./auth-middleware');

const ALLOWED_ROLES = new Set(['super', 'admin', 'electrician', 'finance']);
const PH_CONTACT_COMPACT = /^(?:09\d{9}|\+639\d{9}|\d{11})$/;

function normalizeAndValidateContactNumber(raw, { required = false } = {}) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    if (required) {
      throw new HttpError(400, 'invalid_contact_number', 'Contact number is required (11 digits or +63 followed by 10 digits).');
    }
    return '';
  }
  const compact = trimmed.replace(/[\s\-()]+/g, '');
  if (!PH_CONTACT_COMPACT.test(compact)) {
    throw new HttpError(
      400,
      'invalid_contact_number',
      'Contact number must be 11 digits (e.g. 09170000000) or +63 followed by 10 digits (+639170000000).'
    );
  }
  return compact;
}

function nextUserId(rawUsers) {
  let max = 0;
  for (const key of Object.keys(rawUsers || {})) {
    const m = /^u(\d+)$/i.exec(String(key));
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return 'u' + String(max + 1).padStart(3, '0');
}

function createUserService({ auth, db, audit }) {
  async function listUsers(actor) {
    if (!['super', 'admin', 'electrician'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Not authorized to list users.');
    }
    const snap = await db.ref('user').once('value');
    return Object.values(snap.val() || {}).filter(Boolean);
  }

  async function createUser(actor, input) {
    const allowedTargetRoles =
      actor.role === 'super'
        ? ['admin', 'electrician', 'finance']
        : actor.role === 'admin'
          ? ['electrician', 'finance']
          : [];
    if (!allowedTargetRoles.length) {
      throw new HttpError(403, 'forbidden', 'Your role cannot create user accounts.');
    }

    const email = String(input.email || '').trim().toLowerCase();
    const password = String(input.password || '');
    const first_name = String(input.first_name || '').trim();
    const last_name = String(input.last_name || '').trim();
    const contact_number = normalizeAndValidateContactNumber(input.contact_number, { required: false });
    const role = String(input.role || '').trim();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new HttpError(400, 'invalid_email', 'A valid email address is required.');
    }
    if (password.length < 6) {
      throw new HttpError(400, 'weak_password', 'Password must be at least 6 characters.');
    }
    if (!first_name || !last_name) {
      throw new HttpError(400, 'missing_name', 'First name and last name are required.');
    }
    if (!ALLOWED_ROLES.has(role) || !allowedTargetRoles.includes(role)) {
      throw new HttpError(403, 'forbidden_role', `Your role cannot create a '${role || 'unknown'}' account.`);
    }

    const existingSnap = await db.ref('user').once('value');
    const existingRaw = existingSnap.val() || {};
    const dup = Object.values(existingRaw).find(
      (u) => u && String(u.email || '').trim().toLowerCase() === email
    );
    if (dup) {
      throw new HttpError(409, 'email_exists', 'An account with this email already exists.');
    }

    const userId = nextUserId(existingRaw);
    let createdAuthUser = null;
    try {
      createdAuthUser = await auth.createUser({
        email,
        password,
        displayName: `${first_name} ${last_name}`,
        disabled: false,
      });
    } catch (err) {
      const code = err && err.code ? String(err.code) : 'auth_create_failed';
      const status = /email-already-exists/i.test(code) ? 409 : 400;
      throw new HttpError(status, code, err && err.message ? err.message : 'Firebase Auth creation failed.');
    }

    const record = {
      user_id: userId,
      auth_uid: createdAuthUser.uid,
      email,
      first_name,
      last_name,
      role,
      contact_number,
      status: 'Active',
      created_at: new Date().toISOString(),
    };

    try {
      await db.ref().update({
        [`user/${userId}`]: record,
        [`authz/${createdAuthUser.uid}`]: {
          user_id: userId,
          role,
          status: 'Active',
        },
      });
    } catch (err) {
      try { await auth.deleteUser(createdAuthUser.uid); } catch (_) {}
      throw new HttpError(500, 'rtdb_write_failed', 'Failed to persist user profile; Auth account rolled back.');
    }

    await audit.recordAudit({
      actor,
      action: 'USER_CREATE',
      target: `user/${userId}`,
      entity_type: 'User',
      entity_id: userId,
      summary: `Created user ${userId} (${first_name} ${last_name}), role ${role}.`,
      details: { user_id: userId, role, email },
    });
    return record;
  }

  async function setUserStatus(actor, userId, targetStatus) {
    if (!['super', 'admin'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role cannot change account status.');
    }
    if (!['Active', 'Deactivated'].includes(targetStatus)) {
      throw new HttpError(400, 'invalid_status', 'Status must be Active or Deactivated.');
    }
    const id = String(userId || '').trim();
    const snap = await db.ref(`user/${id}`).once('value');
    if (!snap.exists()) {
      throw new HttpError(404, 'user_not_found', 'User account not found.');
    }
    const profile = snap.val();
    if (profile.role === 'super') {
      throw new HttpError(403, 'protected_account', 'Super Admin accounts cannot be modified.');
    }
    if (actor.role === 'admin' && !['electrician', 'finance'].includes(profile.role)) {
      throw new HttpError(403, 'forbidden', 'Admin can only manage electrician and finance accounts.');
    }
    const authUid = String(profile.auth_uid || '').trim();
    if (!authUid) {
      await audit.recordAudit({
        actor,
        action: targetStatus === 'Deactivated' ? 'USER_DEACTIVATE' : 'USER_REACTIVATE',
        target: `user/${id}`,
        entity_type: 'User',
        entity_id: id,
        outcome: 'rejected',
        summary: `Rejected status change to ${targetStatus} for user ${id}: missing linked Firebase Auth UID.`,
        details: { user_id: id, reason: 'missing_auth_uid' },
      });
      throw new HttpError(409, 'missing_auth_uid', 'User profile is missing a linked Firebase Authentication UID; status cannot be synchronized safely.');
    }

    const disabled = targetStatus === 'Deactivated';
    try {
      await auth.updateUser(authUid, { disabled });
      if (disabled) {
        await auth.revokeRefreshTokens(authUid);
      }
    } catch (err) {
      throw new HttpError(502, 'auth_sync_failed', err && err.message ? `Firebase Authentication sync failed: ${err.message}` : 'Firebase Authentication sync failed.');
    }

    const writes = {
      [`user/${id}/status`]: targetStatus,
      [`authz/${authUid}/status`]: targetStatus,
    };
    try {
      await db.ref().update(writes);
    } catch (err) {
      // Roll back Firebase Auth state so Auth and RTDB never drift out of sync.
      try { await auth.updateUser(authUid, { disabled: !disabled }); } catch (_) {}
      throw new HttpError(500, 'rtdb_write_failed', 'Failed to persist account status; Firebase Authentication state rolled back.');
    }

    const fullName = [profile.first_name, profile.last_name].filter(Boolean).join(' ') || 'unnamed';
    await audit.recordAudit({
      actor,
      action: disabled ? 'USER_DEACTIVATE' : 'USER_REACTIVATE',
      target: `user/${id}`,
      entity_type: 'User',
      entity_id: id,
      summary: `${disabled ? 'Deactivated' : 'Reactivated'} user ${id} (${fullName}).`,
      details: { user_id: id, role: profile.role, status: targetStatus, auth_disabled_synced: true },
    });
    return { ...profile, status: targetStatus, auth_synced: true };
  }

  async function updateUserProfile(actor, userId, updates) {
    const id = String(userId || '').trim();
    const isSelf = String(actor.user_id) === id;
    if (!isSelf && !['super', 'admin'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'You can only update your own account profile.');
    }
    const snap = await db.ref(`user/${id}`).once('value');
    if (!snap.exists()) {
      throw new HttpError(404, 'user_not_found', 'User account not found.');
    }
    const current = snap.val();
    if (!isSelf && actor.role === 'admin' && !['electrician', 'finance'].includes(current.role)) {
      throw new HttpError(403, 'forbidden', 'Admin cannot edit Super Admin or other Admin profiles.');
    }

    const patch = {};
    for (const field of ['first_name', 'last_name', 'contact_number']) {
      if (Object.prototype.hasOwnProperty.call(updates || {}, field)) {
        if (field === 'contact_number') {
          const val = String(updates[field] ?? '').trim();
          // Preserve unchanged legacy contact numbers on non-contact edits; validate changed values.
          if (val && val !== String(current.contact_number || '').trim()) {
            patch[field] = normalizeAndValidateContactNumber(val, { required: false });
          } else {
            patch[field] = val ? normalizeAndValidateContactNumber(val, { required: false }) : '';
          }
        } else {
          const val = String(updates[field] ?? '').trim();
          if (!val) {
            throw new HttpError(400, 'invalid_field', `${field} cannot be empty.`);
          }
          patch[field] = val;
        }
      }
    }
    if (Object.keys(patch).length > 0) {
      await db.ref(`user/${id}`).update(patch);
      const updatedName = [patch.first_name || current.first_name, patch.last_name || current.last_name].filter(Boolean).join(' ') || 'unnamed';
      await audit.recordAudit({
        actor,
        action: 'USER_PROFILE_UPDATE',
        target: `user/${id}`,
        entity_type: 'User',
        entity_id: id,
        summary: `Updated user ${id} (${updatedName}); fields: ${Object.keys(patch).join(', ')}.`,
        details: { fields: Object.keys(patch) },
      });
    }
    return { ...current, ...patch };
  }

  return {
    listUsers,
    createUser,
    deactivateUser: (actor, id) => setUserStatus(actor, id, 'Deactivated'),
    reactivateUser: (actor, id) => setUserStatus(actor, id, 'Active'),
    updateUserProfile,
  };
}

module.exports = { createUserService };
