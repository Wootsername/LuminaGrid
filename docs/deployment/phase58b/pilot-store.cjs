'use strict';

const { Ledger } = require('../../../backend/ingestion-phase7/src/ledger.cjs');
const protocol = require('../../../backend/ingestion-phase7/src/protocol.cjs');
const { reconcileNode1Update } = require('../phase58/atomic-node1-delivery.cjs');

const binding = Object.freeze({
  deviceId: 'lg22-node001', logicalNode: 'node001', sid: '1', keyId: 'k_node001_v1', version: '1',
});

class PilotStore extends Ledger {
  constructor(file) {
    super(file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS phase58b_receipts (
      seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL, request_id TEXT UNIQUE NOT NULL,
      outcome TEXT NOT NULL, worker TEXT NOT NULL DEFAULT 'WAITING'
    )`);
  }

  // The frozen ledger validates and stores the nonce and request. The pilot
  // intent and the active local claim join the same synchronous SQLite transaction.
  tx(operation) {
    return this.db.isTransaction ? operation() : super.tx(operation);
  }

  getPilot(requestId) {
    return this.db.prepare('SELECT * FROM phase58b_receipts WHERE request_id=?').get(requestId);
  }

  admit(meta, payload, identity, now, runId, reserve) {
    return this.tx(() => {
      if (this.unfinished().length) protocol.deny('pilot_unsettled', 503);
      const record = this.accept(meta, payload, identity, now);
      const claimed = this.claim(record.device_id, record.request_id, now);
      if (!claimed) protocol.deny('pilot_claim_unavailable', 503);
      this.db.prepare("INSERT INTO phase58b_receipts(run_id,request_id,outcome) VALUES(?,?,'INTENT')")
        .run(runId, record.request_id);
      // A closed or full lease rolls back both the nonce and the durable intent.
      return { record: claimed, grant: reserve() };
    });
  }

  confirm(record) {
    this.tx(() => {
      this.complete(record);
      const { changes } = this.db.prepare("UPDATE phase58b_receipts SET outcome='CONFIRMED' WHERE request_id=? AND outcome='INTENT'")
        .run(record.request_id);
      if (changes !== 1) throw new Error('Pilot intent missing');
    });
  }

  unfinished() {
    return this.db.prepare(`SELECT * FROM phase58b_receipts
      WHERE outcome IN ('INTENT','HOLD') OR (outcome='CONFIRMED' AND worker NOT IN ('DONE','SKIPPED')) ORDER BY seq`).all();
  }

  assertNoLegacyPending() {
    const { n } = this.db.prepare(`SELECT COUNT(*) AS n FROM requests r
      LEFT JOIN phase58b_receipts p ON p.request_id=r.request_id AND r.device_id=?
      WHERE r.state IN ('PENDING','INFLIGHT') AND p.seq IS NULL`).get(binding.deviceId);
    if (n) throw new Error('Legacy unresolved entries require read-only review');
  }

  confirmedFloor() {
    const { ts } = this.db.prepare(`SELECT max(CASE length(ts)
      WHEN 20 THEN substr(ts,1,19)||'.000Z' ELSE ts END) AS ts
      FROM (SELECT json_extract(body,'$.timestamp') AS ts FROM requests
      WHERE device_id=? AND state='COMPLETE')`).get(binding.deviceId);
    if (ts === null) return -Infinity;
    const ms = protocol.utc(ts);
    if (!Number.isFinite(ms)) throw new Error('Ledger timestamp invalid');
    return ms;
  }

  workerClaim(runId, reserve) {
    return this.tx(() => {
      const pending = this.db.prepare(`SELECT * FROM phase58b_receipts
        WHERE run_id=? AND outcome='CONFIRMED' AND worker='WAITING' ORDER BY seq LIMIT 1`).get(runId);
      if (!pending) return null;
      const grant = reserve();
      this.db.prepare("UPDATE phase58b_receipts SET worker='STARTED' WHERE seq=?").run(pending.seq);
      return { ...pending, grant, row: JSON.parse(this.request(binding.deviceId, pending.request_id).body) };
    });
  }

  workerDone(seq) {
    const { changes } = this.db.prepare("UPDATE phase58b_receipts SET worker='DONE' WHERE seq=? AND worker='STARTED'").run(seq);
    if (changes !== 1) throw new Error('Worker claim missing');
  }

  // Only call after writer shutdown. Reconciliation sends no Firebase writes.
  async reconcile(readPair) {
    for (const entry of this.unfinished().filter(row => row.outcome === 'INTENT' || row.outcome === 'HOLD')) {
      const record = this.request(binding.deviceId, entry.request_id);
      if (!record || !this.active(record)) continue;
      const row = JSON.parse(record.body);
      let result;
      try {
        const pair = await readPair(row.reading_id);
        result = reconcileNode1Update(row, pair.row, pair.heartbeat);
        if (result === 'confirmed' && pair.heartbeat !== row.timestamp) result = 'inconsistent';
      } catch {
        result = 'unverified';
      }
      if (result === 'confirmed') this.confirmReconciled(record);
      else if (result === 'absent') {
        this.tx(() => {
          this.db.prepare("UPDATE requests SET state='CONFLICT',owner=NULL,lease_until=0 WHERE device_id=? AND request_id=?")
            .run(binding.deviceId, record.request_id);
          this.db.prepare("UPDATE phase58b_receipts SET outcome='ABSENT' WHERE seq=?").run(entry.seq);
        });
      } else this.db.prepare("UPDATE phase58b_receipts SET outcome='HOLD' WHERE seq=?").run(entry.seq);
    }
    // There is no permission to begin a fresh worker pass after emergency close.
    this.db.prepare("UPDATE phase58b_receipts SET worker='SKIPPED' WHERE outcome='CONFIRMED' AND worker='WAITING'").run();
    return this.unfinished();
  }

  confirmReconciled(record) {
    this.tx(() => {
      const { changes } = this.db.prepare(`UPDATE requests SET state='COMPLETE',owner=NULL,lease_until=0
        WHERE device_id=? AND request_id=? AND state IN ('INFLIGHT','PENDING')`).run(binding.deviceId, record.request_id);
      if (changes !== 1) throw new Error('Reconciliation state changed');
      this.db.prepare("UPDATE phase58b_receipts SET outcome='CONFIRMED' WHERE request_id=?").run(record.request_id);
    });
  }
}

module.exports = { PilotStore, binding };
