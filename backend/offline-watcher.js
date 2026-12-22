'use strict';

// ============================================================
// LuminaGrid — Guarded Offline Heartbeat Watcher
// ------------------------------------------------------------
// Periodically evaluates ONLY explicitly allowlisted commissioned
// physical streetlight SIDs (default: 1,2,3,4; never uncommissioned
// or demo nodes).
//
// Phase 2D Concurrency & Integrity Contract:
//   - Strictly OFFLINE-ONLY ownership: NEVER runs Power/Bulb fault
//     detection or recovery on online nodes (owned exclusively by
//     the embedded ingestion Fault Worker in stage10-workers.cjs).
//   - Never touches a node whose backend_state/fault/nodes/<sid>
//     has phase === 'pending' (defers to in-flight embedded worker).
//   - Commits all timed-out offline transitions in ONE atomic root
//     RTDB transaction (phase: 'applied', status: 'applied') after
//     revalidating last_seen inside the transaction, so:
//       1) Fresh heartbeats arriving after the initial read abort
//          the stale offline transition with zero writes.
//       2) No intermediate phase='pending' orphan can ever be left
//          behind to trip stage10-workers.cjs::makePlan().
//       3) Existing Pending Power/Bulb faults are preserved untouched.
//       4) Reconnection via qualifyReceipt() seamlessly resolves the
//          Node Offline fault and passes verifyRootTouch()/readProof().
//       5) Minimizes root '/' hash invalidations (1 transaction per
//          sweep instead of 2*N) to stay well within stage10-workers'
//          fail-closed 4-attempt root-transaction retry bound.
// ============================================================

const crypto = require('node:crypto');
const svc = require('./fault-service');
const { nextFaultIdLocked, buildNotificationPlanLocked } = require('./fault-worker');
const { createAuditHealthService } = require('./services/audit-health-service');

const DEFAULT_ALLOWLIST = ['1', '2', '3', '4'];

function pendingFor(root, sid) {
  return Object.entries(root.fault_report || {})
    .filter(([, f]) => f && f.status === 'Pending' && String(f.streetlight_id) === String(sid))
    .map(([key, f]) => ({ ...f, fault_id: key }));
}

function ensureFaultStateRoot(root) {
  root.backend_state ||= {};
  root.backend_state.fault ||= { nodes: {}, events: {} };
  const state = root.backend_state.fault;
  state.nodes ||= {};
  state.events ||= {};
  return state;
}

function applyOfflineSidInRoot(root, sid, clock) {
  const node = root.streetlight?.[sid];
  if (!node || !svc.isNodeEligibleForAutomaticFaults(node)) return null;

  const state = ensureFaultStateRoot(root);
  const old = state.nodes[sid];
  // Never collide with an in-flight embedded Fault Worker claim.
  if (old?.phase === 'pending') return null;

  const nowMs = clock();
  const hbTimeoutMin = root.system_config?.heartbeat_timeout_minutes;
  const hb = svc.heartbeatState(node, hbTimeoutMin, nowMs);
  // Strict offline-only ownership: abort if heartbeat is fresh or never seen.
  if (hb !== 'TIMED_OUT') return null;

  const pending = pendingFor(root, sid);
  const hasPendingOffline = pending.some((f) => f.fault_type === svc.NODE_OFFLINE_TYPE);
  const needFault = !hasPendingOffline;
  const needStatus = node.status !== 'Offline';
  if (!needFault && !needStatus) return null;

  const nowIso = new Date(nowMs).toISOString();
  const sequence = (old?.sequence || 0) + 1;
  const key = `${sid}|${sequence}`;
  const faults = [];
  const notifications = [];

  if (needFault) {
    const fault = {
      fault_id: nextFaultIdLocked(root),
      streetlight_id: node.streetlight_id ?? sid,
      reading_id: null,
      fault_type: svc.NODE_OFFLINE_TYPE,
      severity: svc.FAULT_SEVERITY[svc.NODE_OFFLINE_TYPE],
      description: svc.FAULT_DESCRIPTION[svc.NODE_OFFLINE_TYPE],
      status: 'Pending',
      detected_at: nowIso,
      resolved_at: null,
    };
    root.fault_report ||= {};
    if (root.fault_report[fault.fault_id]) {
      throw new Error('Reserved fault ID collision: ' + fault.fault_id);
    }
    root.fault_report[fault.fault_id] = fault;
    faults.push(fault);

    const plannedNotifs = buildNotificationPlanLocked(root, {
      fault_id: fault.fault_id,
      notification_type: 'Fault Alert',
      message: svc.faultAlertMessage(fault, node),
      sent_at: nowIso,
    });
    root.notification ||= {};
    for (const n of plannedNotifs) {
      if (root.notification[n.notification_id]) {
        throw new Error('Reserved notification ID collision: ' + n.notification_id);
      }
      root.notification[n.notification_id] = n;
      notifications.push(n);
    }
  }

  root.streetlight[sid].status = 'Offline';
  state.events[key] = {
    status: 'applied',
    sid: String(sid),
    sequence,
    faults,
    resolve_ids: [],
    notifications,
    desired_status: 'Offline',
    started_at: nowIso,
    applied_at: nowIso,
  };
  state.nodes[sid] = { phase: 'applied', sequence, event_key: key };

  return {
    sid: String(sid),
    action: needFault ? 'OFFLINE' : 'STATUS',
    committed: true,
    applied: true,
    event_key: key,
    fault_ids: faults.map((f) => f.fault_id),
    types: faults.map((f) => f.fault_type),
    created: faults.map((f) => f.fault_type),
    resolve_ids: [],
    resolved: [],
    notification_ids: notifications.map((n) => n.notification_id),
    status: 'Offline',
  };
}

async function markNodesOfflineAtomic(db, candidateSids, clock) {
  let plannedBySid = {};
  const result = await db.ref().transaction((raw) => {
    // RTDB SDK may invoke the updater with null on an empty local cache;
    // return null (not undefined) so the server supplies current root data.
    if (raw === null) return null;
    const root = raw;
    const nextPlanned = {};
    let changed = false;
    for (const sid of candidateSids) {
      try {
        const meta = applyOfflineSidInRoot(root, sid, clock);
        if (meta) {
          nextPlanned[sid] = meta;
          changed = true;
        }
      } catch (err) {
        nextPlanned[sid] = { sid: String(sid), error: err && err.message ? err.message : String(err) };
      }
    }
    if (!changed) {
      plannedBySid = nextPlanned;
      return undefined;
    }
    plannedBySid = nextPlanned;
    return root;
  }, undefined, false);

  const out = [];
  for (const sid of candidateSids) {
    const item = plannedBySid[sid];
    if (item && item.error) {
      out.push(item);
    } else if (result.committed && item) {
      out.push(item);
    } else {
      out.push({ sid: String(sid), action: 'NO_CHANGE', committed: false });
    }
  }
  return out;
}

async function markNodeOfflineAtomic(db, sid, clock) {
  const [res] = await markNodesOfflineAtomic(db, [String(sid)], clock);
  return res;
}

async function sweepOfflineNodes({
  db,
  sids = DEFAULT_ALLOWLIST,
  nowMs = undefined,
  audit = null,
  smsWebhookUrl = process.env.LUMINAGRID_SMS_WEBHOOK_URL || '',
  batchRootTransaction = true,
} = {}) {
  const safeSids = sids
    .map((s) => String(s).trim())
    .filter((s) => DEFAULT_ALLOWLIST.includes(s));
  if (!safeSids.length) {
    throw new Error('No valid commissioned SIDs provided to offline watcher');
  }

  const clock = typeof nowMs === 'number' ? () => nowMs : () => Date.now();
  const paths = ['streetlight', 'fault_report', 'system_config', 'backend_state/fault/nodes'];
  const snaps = await Promise.all(paths.map((p) => db.ref(p).once('value')));
  const input = {
    streetlight: snaps[0].val() || {},
    fault_report: snaps[1].val() || {},
    system_config: snaps[2].val() || {},
    backend_state: { fault: { nodes: snaps[3].val() || {} } },
  };
  const hbTimeoutMin = input.system_config?.heartbeat_timeout_minutes;

  const resultsBySid = new Map();
  const candidateSids = [];

  for (const sid of safeSids) {
    const node = input.streetlight[sid];
    if (!node) continue;
    try {
      if (!svc.isNodeEligibleForAutomaticFaults(node)) {
        resultsBySid.set(sid, { sid, action: 'STEADY', steady: true, reason: 'ineligible' });
        continue;
      }
      const hb = svc.heartbeatState(node, hbTimeoutMin, clock());
      if (hb !== 'TIMED_OUT') {
        resultsBySid.set(sid, { sid, action: 'STEADY', steady: true, reason: hb === 'OK' ? 'online' : 'never_seen' });
        continue;
      }
      const ns = input.backend_state.fault.nodes[sid];
      if (ns?.phase === 'pending') {
        resultsBySid.set(sid, { sid, action: 'NO_CHANGE', committed: false, reason: 'pending_event_in_flight' });
        continue;
      }
      const hasPendingOffline = pendingFor(input, sid).some((f) => f.fault_type === svc.NODE_OFFLINE_TYPE);
      if (hasPendingOffline && node.status === 'Offline') {
        resultsBySid.set(sid, { sid, action: 'STEADY', steady: true, reason: 'already_offline' });
        continue;
      }
      candidateSids.push(sid);
    } catch (err) {
      resultsBySid.set(sid, { sid, error: err && err.message ? err.message : String(err) });
    }
  }

  if (candidateSids.length) {
    if (batchRootTransaction) {
      try {
        const batched = await markNodesOfflineAtomic(db, candidateSids, clock);
        for (const r of batched) resultsBySid.set(r.sid, r);
      } catch (batchErr) {
        if (candidateSids.length === 1) {
          resultsBySid.set(candidateSids[0], {
            sid: candidateSids[0],
            error: batchErr && batchErr.message ? batchErr.message : String(batchErr),
          });
        } else {
          // Fallback to per-node isolation if a multi-node batch threw.
          for (const sid of candidateSids) {
            try {
              resultsBySid.set(sid, await markNodeOfflineAtomic(db, sid, clock));
            } catch (err) {
              resultsBySid.set(sid, { sid, error: err && err.message ? err.message : String(err) });
            }
          }
        }
      }
    } else {
      for (const sid of candidateSids) {
        try {
          resultsBySid.set(sid, await markNodeOfflineAtomic(db, sid, clock));
        } catch (err) {
          resultsBySid.set(sid, { sid, error: err && err.message ? err.message : String(err) });
        }
      }
    }
  }

  const results = [];
  for (const sid of safeSids) {
    if (resultsBySid.has(sid)) results.push(resultsBySid.get(sid));
  }

  const committedEvents = results.filter(
    (r) => r && r.committed === true && (r.action === 'OFFLINE' || r.action === 'STATUS')
  );
  const actions = committedEvents.length;

  if (audit) {
    // Combine heartbeat + audit_log RTDB writes into ONE multi-path update when
    // using a real RTDB reference, keeping root '/' invalidations minimal (<= 1).
    const canBatchMeta = typeof db?.ref === 'function' && typeof db.ref().update === 'function' && typeof audit.appendJsonl === 'function' && !audit._isMockAudit;
    if (canBatchMeta && committedEvents.length > 0 && audit.recordAudit && !audit._forcePerRecord) {
      const nowIso = new Date().toISOString();
      const metaPatch = {
        'backend_health/offline_watcher': {
          component: 'offline_watcher',
          status: 'healthy',
          last_heartbeat_utc: nowIso,
          pid: process.pid,
          scoped_sids: safeSids,
          actions,
          offline_checked: safeSids.length,
        },
      };
      for (const ev of committedEvents) {
        const auditId = `aud_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const entry = {
          audit_id: auditId,
          timestamp: nowIso,
          actor_uid: 'system',
          actor_user_id: 'offline-watcher',
          actor_name: 'offline-watcher',
          actor_role: 'system',
          action: `FAULT_WATCHER_${ev.action}`,
          target: `streetlight/${ev.sid}`,
          outcome: 'success',
          details: {
            sid: ev.sid,
            event_key: ev.event_key || null,
            fault_ids: ev.fault_ids || [],
            types: ev.types || [],
            created: ev.types || [],
            resolved: [],
            status: ev.status || null,
          },
        };
        audit.appendJsonl('backend-audit.jsonl', entry);
        metaPatch[`audit_log/${auditId}`] = entry;
      }
      try {
        await db.ref().update(metaPatch);
      } catch (err) {
        audit.appendJsonl('backend-errors.jsonl', {
          scope: 'offline_watcher_meta_batch',
          error: err && err.message ? err.message : String(err),
        });
      }
      for (const ev of committedEvents) {
        if (smsWebhookUrl && (ev.types || []).length) {
          await forwardSmsWebhook(smsWebhookUrl, ev, audit);
        }
      }
    } else {
      await audit.publishHeartbeat('offline_watcher', {
        scoped_sids: safeSids,
        actions,
        offline_checked: safeSids.length,
      });
      for (const ev of committedEvents) {
        await audit.recordAudit({
          actor: { uid: 'system', user_id: 'offline-watcher', role: 'system' },
          action: `FAULT_WATCHER_${ev.action}`,
          target: `streetlight/${ev.sid}`,
          details: {
            sid: ev.sid,
            event_key: ev.event_key || null,
            fault_ids: ev.fault_ids || [],
            types: ev.types || [],
            created: ev.types || [],
            resolved: [],
            status: ev.status || null,
          },
        });
        if (smsWebhookUrl && (ev.types || []).length) {
          await forwardSmsWebhook(smsWebhookUrl, ev, audit);
        }
      }
    }
  }
  return { scopedSids: safeSids, actions, results };
}

async function forwardSmsWebhook(url, ev, audit) {
  const faultTypes = ev.types || ev.created || [];
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'luminagrid-offline-watcher',
        streetlight_id: ev.sid,
        fault_ids: ev.fault_ids || [],
        fault_types: faultTypes,
        status: ev.status || null,
        timestamp: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(8000),
    });
    await audit.recordSmsEvent({
      streetlight_id: ev.sid,
      fault_type: faultTypes.join(', '),
      recipient_masked: 'webhook',
      channel: 'backend_webhook',
      status: res.ok ? 'delivered' : `http_${res.status}`,
      message_preview: `Node ${ev.sid}: ${faultTypes.join(', ')}`,
    });
  } catch (err) {
    await audit.recordSmsEvent({
      streetlight_id: ev.sid,
      fault_type: faultTypes.join(', '),
      recipient_masked: 'webhook',
      channel: 'backend_webhook',
      status: 'error',
      message_preview: err && err.message ? err.message : String(err),
    });
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const watch = args.includes('--watch');
  const sidsArg = args.find((a) => a.startsWith('--sids='));
  const intervalArg = args.find((a) => a.startsWith('--interval-ms='));
  const sids = sidsArg
    ? sidsArg.slice('--sids='.length).split(',').map((s) => s.trim()).filter(Boolean)
    : (process.env.LUMINAGRID_WATCH_SIDS
      ? process.env.LUMINAGRID_WATCH_SIDS.split(',').map((s) => s.trim()).filter(Boolean)
      : DEFAULT_ALLOWLIST);
  const intervalMs = Math.max(
    Number(intervalArg ? intervalArg.slice('--interval-ms='.length) : (process.env.LUMINAGRID_OFFLINE_WATCH_MS || 30000)) || 30000,
    5000
  );

  const { admin, db } = require('./firebase-admin');
  const audit = createAuditHealthService({ db });

  let shuttingDown = false;
  let running = false;
  let timer = null;
  let inflight = null;

  const tick = async () => {
    try {
      const res = await sweepOfflineNodes({ db, sids, audit });
      console.log(JSON.stringify({ ts: new Date().toISOString(), component: 'offline-watcher', sids: res.scopedSids, actions: res.actions || 0 }));
    } catch (err) {
      console.error('[offline-watcher] sweep error:', err && err.message ? err.message : err);
    }
  };

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (timer) clearInterval(timer);
    console.log(JSON.stringify({ ts: new Date().toISOString(), component: 'offline-watcher', event: 'stopping', signal }));
    try { if (inflight) await inflight; } catch (_) {}
    try { await admin.app().delete(); } catch (_) {}
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });

  if (!watch) {
    tick().finally(async () => {
      try { await admin.app().delete(); } catch (_) {}
      process.exit(0);
    });
  } else {
    const loop = () => {
      if (shuttingDown || running) return;
      running = true;
      inflight = tick().finally(() => {
        running = false;
        inflight = null;
      });
    };
    loop();
    timer = setInterval(loop, intervalMs);
  }
}

module.exports = { sweepOfflineNodes, markNodeOfflineAtomic, markNodesOfflineAtomic, DEFAULT_ALLOWLIST };
