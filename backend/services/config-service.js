'use strict';

const { HttpError } = require('./auth-middleware');

const CONFIG_FIELDS = [
  'energy_rate_per_kwh',
  'current_threshold_high',
  'current_threshold_low',
  'voltage_threshold_low',
  'heartbeat_timeout_minutes',
  'dusk_lux_threshold',
  'dawn_lux_threshold',
];

function createConfigService({ db, audit }) {
  async function getConfig() {
    const snap = await db.ref('system_config').once('value');
    return snap.val() || {};
  }

  async function updateConfig(actor, updates) {
    if (!['super', 'admin'].includes(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role cannot update system configuration.');
    }
    const current = await getConfig();
    const patch = {};
    for (const field of CONFIG_FIELDS) {
      if (!updates || !Object.prototype.hasOwnProperty.call(updates, field)) continue;
      const num = Number(updates[field]);
      if (!Number.isFinite(num) || num < 0) {
        throw new HttpError(400, 'invalid_config_value', `Field '${field}' must be a non-negative number.`);
      }
      if (field === 'heartbeat_timeout_minutes' && (num < 0.25 || num > 60)) {
        throw new HttpError(400, 'invalid_heartbeat_timeout', 'heartbeat_timeout_minutes must be between 0.25 and 60.');
      }
      patch[field] = num;
    }
    if (Object.keys(patch).length > 0) {
      await db.ref('system_config').update(patch);
      await audit.recordAudit({
        actor,
        action: 'SYSTEM_CONFIG_UPDATE',
        target: 'system_config',
        details: { updated: patch },
      });
    }
    return { ...current, ...patch };
  }

  return { getConfig, updateConfig };
}

module.exports = { createConfigService };
