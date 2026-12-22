'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (_) {
  DatabaseSync = null;
}

function defaultLogDir() {
  if (process.env.LUMINAGRID_LOG_DIR) return process.env.LUMINAGRID_LOG_DIR;
  if (process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'LuminaGrid', 'logs');
  return path.join(process.cwd(), 'logs');
}

function createAuditHealthService({ db, logDir = defaultLogDir(), dataDir = null } = {}) {
  const startedAt = Date.now();
  const resolvedLogDir = logDir;
  const resolvedDataDir =
    dataDir ||
    (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'LuminaGrid') : null);

  function appendJsonl(filename, entry) {
    if (!resolvedLogDir) return;
    try {
      fs.mkdirSync(resolvedLogDir, { recursive: true });
      const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
      fs.appendFileSync(path.join(resolvedLogDir, filename), line, 'utf8');
    } catch (_) {
      // Never crash request handling on disk log failure.
    }
  }

  async function recordAudit({ actor, action, target, entity_type = null, entity_id = null, summary = null, details = {}, outcome = 'success' }) {
    const id = `aud_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const entry = {
      audit_id: id,
      timestamp: new Date().toISOString(),
      actor_uid: actor?.uid || 'system',
      actor_user_id: actor?.user_id || 'system',
      actor_name: actor?.name || actor?.user_id || 'System',
      actor_role: actor?.role || 'system',
      action: String(action || 'UNKNOWN'),
      target: String(target || ''),
      outcome: String(outcome || 'success'),
      details: sanitizeDetails(details),
    };
    if (entity_type) entry.entity_type = String(entity_type);
    if (entity_id != null && String(entity_id) !== '') entry.entity_id = String(entity_id);
    if (summary) entry.summary = String(summary).slice(0, 320);
    appendJsonl('backend-audit.jsonl', entry);
    if (db) {
      try {
        await db.ref(`audit_log/${id}`).set(entry);
      } catch (err) {
        appendJsonl('backend-errors.jsonl', {
          scope: 'audit_log_write',
          audit_id: id,
          error: err && err.message ? err.message : String(err),
        });
      }
    }
    return entry;
  }

  async function recordSmsEvent({ streetlight_id, fault_type, recipient_masked, channel = 'firmware_sim800l', status = 'recorded', message_preview = '' }) {
    const id = `sms_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const entry = {
      sms_id: id,
      timestamp: new Date().toISOString(),
      streetlight_id: String(streetlight_id ?? ''),
      fault_type: String(fault_type || ''),
      recipient_masked: String(recipient_masked || 'redacted'),
      channel: String(channel),
      status: String(status),
      message_preview: String(message_preview || '').slice(0, 160),
    };
    appendJsonl('backend-sms-events.jsonl', entry);
    if (db) {
      await db.ref(`sms_events/${id}`).set(entry);
    }
    return entry;
  }

  async function listAuditLogs({ limit = 100 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
    const snap = await db.ref('audit_log').once('value');
    const items = Object.values(snap.val() || {}).filter(Boolean);
    const toEpoch = (ts) => {
      if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
      const ms = Date.parse(String(ts || ''));
      return Number.isFinite(ms) ? ms : 0;
    };
    items.sort((a, b) => toEpoch(b.timestamp) - toEpoch(a.timestamp));
    return items.slice(0, safeLimit);
  }

  async function listSmsEvents({ limit = 100 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
    const snap = await db.ref('sms_events').once('value');
    const items = Object.values(snap.val() || {}).filter(Boolean);
    items.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
    return items.slice(0, safeLimit);
  }

  function inspectSqliteReadOnly(filePath, queries) {
    if (!DatabaseSync || !filePath || !fs.existsSync(filePath)) {
      return { present: false, path: filePath || null };
    }
    let conn = null;
    try {
      conn = new DatabaseSync(filePath, { readOnly: true });
      const stats = {};
      for (const [key, sql] of Object.entries(queries)) {
        try {
          const row = conn.prepare(sql).get();
          stats[key] = row ? Number(row.c ?? Object.values(row)[0]) : 0;
        } catch (_) {
          stats[key] = null;
        }
      }
      return {
        present: true,
        sizeBytes: fs.statSync(filePath).size,
        walPresent: fs.existsSync(`${filePath}-wal`),
        stats,
      };
    } catch (err) {
      return { present: true, error: err && err.message ? err.message : String(err) };
    } finally {
      try { conn?.close(); } catch (_) {}
    }
  }

  async function getSystemStatus() {
    let rtdbReachable = false;
    let backendHealth = null;
    let streetlightCount = 0;
    let pendingFaultCount = 0;
    if (db) {
      try {
        const [slSnap, faultSnap, healthSnap] = await Promise.all([
          db.ref('streetlight').once('value'),
          db.ref('fault_report').once('value'),
          db.ref('backend_health').once('value'),
        ]);
        rtdbReachable = true;
        streetlightCount = Object.values(slSnap.val() || {}).filter(Boolean).length;
        pendingFaultCount = Object.values(faultSnap.val() || {}).filter(
          (f) => f && f.status === 'Pending'
        ).length;
        backendHealth = healthSnap.val() || null;
      } catch (_) {
        rtdbReachable = false;
      }
    }

    const node1LedgerPath = resolvedDataDir
      ? path.join(resolvedDataDir, 'phase22n', 'runtime', 'node1-ledger.sqlite')
      : null;
    const fourNodeLedgerPath = resolvedDataDir
      ? path.join(resolvedDataDir, 'phase60-four-node', 'four-node.sqlite')
      : null;

    return {
      ok: rtdbReachable,
      service: 'luminagrid-backend-api',
      timestamp: new Date().toISOString(),
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      nodeVersion: process.version,
      firebase: {
        rtdbReachable,
        streetlightCount,
        pendingFaultCount,
        backendHealth,
      },
      ledgers: {
        standaloneNode1: inspectSqliteReadOnly(node1LedgerPath, {
          completeRequests: "SELECT COUNT(*) AS c FROM requests WHERE state='COMPLETE'",
          unresolvedRequests: "SELECT COUNT(*) AS c FROM requests WHERE state NOT IN ('COMPLETE','CONFLICT','REVOKED')",
          nonces: 'SELECT COUNT(*) AS c FROM nonces',
        }),
        fourNode: inspectSqliteReadOnly(fourNodeLedgerPath, {
          completeReceipts: "SELECT COUNT(*) AS c FROM phase60_receipts WHERE outcome='CONFIRMED' AND worker='DONE'",
          unresolvedReceipts: "SELECT COUNT(*) AS c FROM phase60_receipts WHERE outcome IN ('INTENT','HOLD') OR (outcome='CONFIRMED' AND worker<>'DONE')",
          seenNonces: 'SELECT COUNT(*) AS c FROM stage10_seen',
          halts: 'SELECT COUNT(*) AS c FROM stage10_halts',
        }),
      },
    };
  }

  async function publishHeartbeat(component, extra = {}) {
    if (!db) return null;
    const payload = {
      component: String(component),
      status: 'healthy',
      last_heartbeat_utc: new Date().toISOString(),
      pid: process.pid,
      uptime_sec: Math.floor((Date.now() - startedAt) / 1000),
      ...extra,
    };
    await db.ref(`backend_health/${component}`).set(payload);
    return payload;
  }

  return {
    appendJsonl,
    recordAudit,
    recordSmsEvent,
    listAuditLogs,
    listSmsEvents,
    getSystemStatus,
    publishHeartbeat,
  };
}

function sanitizeDetails(details) {
  const out = {};
  for (const [k, v] of Object.entries(details || {})) {
    if (/password|secret|token|key|hmac/i.test(k)) continue;
    if (v === undefined) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v.slice(0, 20).map((x) => (typeof x === 'object' ? JSON.stringify(x).slice(0, 120) : x));
    } else {
      out[k] = JSON.stringify(v).slice(0, 240);
    }
  }
  return out;
}

module.exports = { createAuditHealthService };
