'use strict';

// Bounded worker-only reconciliation for a Stage 10 receipt whose atomic telemetry
// commit is already CONFIRMED in Firebase RTDB (sent=1) but whose downstream worker
// proof is incomplete (worker='STARTED'/'WAITING', proof=null).
//
// Security invariants:
//   - Never opens a telemetry gateway, port 8443, device Auth session, or device PATCH writer.
//   - Cannot redispatch or mutate sensor_reading/* or streetlight/*/last_seen.
//   - Evaluates worker planning at the confirmed receipt's authoritative UTC timestamp.
//   - Qualifies the receipt ONLY after independent Firebase readback confirms expected state.
//   - Strictly idempotent: repeated invocations verify read-only and perform zero writes.

const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { integrity } = require('./stage10-store.cjs');
const { qualifyReceipt, readProof } = require('./stage10-workers.cjs');

function loadTargetReceipt(store, { runId, seq, requestId, readingId, sid }) {
  const row = store.db.prepare(`
    SELECT r.seq, r.run_id, r.device_id, r.sid, r.request_id, r.outcome, r.worker,
           p.sent, p.plan, p.proof, q.body, q.state AS req_state
    FROM phase60_receipts r
    JOIN stage10_progress p USING (seq)
    JOIN requests q USING (device_id, request_id)
    WHERE r.run_id = ? AND r.seq = ?
  `).get(runId, seq);
  if (!row) throw integrity('Target Stage 10 receipt not found');
  const parsedBody = JSON.parse(row.body);
  if (String(row.sid) !== String(sid) || row.request_id !== requestId ||
      parsedBody.reading_id !== readingId || String(parsedBody.streetlight_id) !== String(sid)) {
    throw integrity('Target Stage 10 receipt identity mismatch');
  }
  if (row.outcome !== 'CONFIRMED' || row.req_state !== 'COMPLETE' || row.sent !== 1) {
    throw integrity('Worker-only reconciliation requires an already CONFIRMED telemetry receipt');
  }
  return {
    seq: row.seq,
    run_id: row.run_id,
    device_id: row.device_id,
    sid: String(row.sid),
    request_id: row.request_id,
    outcome: row.outcome,
    worker: row.worker,
    sent: row.sent,
    plan: row.plan ? JSON.parse(row.plan) : null,
    proof: row.proof ? JSON.parse(row.proof) : null,
    row: parsedBody,
  };
}

async function reconcileConfirmedWorkerReceipt({
  store,
  firebase,
  runId,
  seq,
  requestId,
  readingId,
  sid,
  signal = new AbortController().signal,
  checkpoint = async () => {},
}) {
  const entry = loadTargetReceipt(store, { runId, seq, requestId, readingId, sid });
  const receiptTs = protocol.utc(entry.row.timestamp);
  if (!Number.isFinite(receiptTs)) throw integrity('Invalid receipt timestamp');

  // Strictly idempotent path: already DONE with persisted proof -> pure read-only verification, zero writes.
  if (entry.worker === 'DONE' && entry.proof) {
    const root = await firebase.read('');
    const verified = entry.plan ? readProof(root, entry, entry.plan) : null;
    if (!verified) throw integrity('Previously qualified receipt failed read-only verification');
    return {
      alreadyQualified: true,
      qualified: true,
      proof: verified,
      summary: store.summary(runId),
      unresolved: store.unfinishedAll().length,
    };
  }

  if (!['WAITING', 'STARTED'].includes(entry.worker) || entry.proof !== null) {
    throw integrity(`Unexpected receipt worker state: ${entry.worker}`);
  }

  if (entry.worker === 'WAITING') {
    store.db.prepare("UPDATE phase60_receipts SET worker='STARTED' WHERE seq=? AND worker='WAITING'").run(entry.seq);
    entry.worker = 'STARTED';
  }

  const proof = await qualifyReceipt({
    entry,
    store,
    firebase,
    gate: { readOnly: false, now: () => receiptTs, touchShared: () => {}, check: () => {} },
    signal,
    checkpoint,
  });

  if (!proof) throw integrity('Worker reconciliation did not produce a verified proof');

  // Clear resolved worker_unverified halt for this SID only if zero unfinished receipts remain for this device.
  if (store.isHalted(runId, entry.sid) === 'worker_unverified' && store.unfinishedForDevice(entry.device_id).length === 0) {
    store.db.prepare("DELETE FROM stage10_halts WHERE run_id=? AND sid=? AND reason='worker_unverified'").run(runId, entry.sid);
  }

  return {
    alreadyQualified: false,
    qualified: true,
    proof,
    summary: store.summary(runId),
    unresolved: store.unfinishedAll().length,
  };
}

module.exports = { reconcileConfirmedWorkerReceipt, loadTargetReceipt };
