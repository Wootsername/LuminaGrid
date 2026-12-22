'use strict';

// LuminaGrid Phase 60 - Multi-Node SQLite Telemetry Admission & Receipt Store.
// Reuses the frozen Phase 7 Ledger unchanged and adds per-node receipt tracking
// (phase60_receipts) with strict per-node admission isolation so a failure on one
// physical node never blocks admission or reconciliation for another node.

const { Ledger } = require('../../../backend/ingestion-phase7/src/ledger.cjs');
const protocol = require('../../../backend/ingestion-phase7/src/protocol.cjs');
const { reconcileNodeUpdate } = require('./multi-node-write-guard.cjs');

class MultiNodeStore extends Ledger {
  constructor(file) {
    super(file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS phase60_receipts (
      seq INTEGER PRIMARY KEY,
      run_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      sid TEXT NOT NULL,
      request_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      worker TEXT NOT NULL DEFAULT 'WAITING',
      UNIQUE(device_id, request_id)
    )`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_phase60_receipts_node
      ON phase60_receipts(device_id, outcome, worker)`);
  }

  tx(operation) {
    return this.db.isTransaction ? operation() : super.tx(operation);
  }

  provisionNodes(registry) {
    for (const node of registry.list()) {
      const existing = this.device(node.deviceId);
      if (!existing) {
        this.provision({
          deviceId: node.deviceId,
          logicalNode: node.logicalNode,
          sid: node.sid,
          keyId: node.keyId,
          version: node.version,
        });
      }
    }
  }

  getReceipt(deviceId, requestId) {
    return this.db.prepare(
      'SELECT * FROM phase60_receipts WHERE device_id=? AND request_id=?'
    ).get(deviceId, requestId);
  }

  unfinishedForDevice(deviceId) {
    return this.db.prepare(`SELECT * FROM phase60_receipts
      WHERE device_id=? AND (outcome IN ('INTENT','HOLD') OR (outcome='CONFIRMED' AND worker NOT IN ('DONE','SKIPPED')))
      ORDER BY seq`).all(deviceId);
  }

  unfinishedAll() {
    return this.db.prepare(`SELECT * FROM phase60_receipts
      WHERE outcome IN ('INTENT','HOLD') OR (outcome='CONFIRMED' AND worker NOT IN ('DONE','SKIPPED'))
      ORDER BY seq`).all();
  }

  assertNoLegacyPendingForDevice(deviceId) {
    const { n } = this.db.prepare(`SELECT COUNT(*) AS n FROM requests r
      LEFT JOIN phase60_receipts p ON p.request_id=r.request_id AND p.device_id=r.device_id
      WHERE r.device_id=? AND r.state IN ('PENDING','INFLIGHT') AND p.seq IS NULL`).get(deviceId);
    if (n) throw new Error(`Legacy unresolved entries exist for ${deviceId}`);
  }

  confirmedFloor(deviceId) {
    const { ts } = this.db.prepare(`SELECT max(CASE length(ts)
      WHEN 20 THEN substr(ts,1,19)||'.000Z' ELSE ts END) AS ts
      FROM (SELECT json_extract(body,'$.timestamp') AS ts FROM requests
      WHERE device_id=? AND state='COMPLETE')`).get(deviceId);
    if (ts === null) return -Infinity;
    const ms = protocol.utc(ts);
    if (!Number.isFinite(ms)) throw new Error(`Ledger timestamp invalid for ${deviceId}`);
    return ms;
  }

  admit(node, meta, payload, identity, now, runId, reserve) {
    return this.tx(() => {
      if (this.unfinishedForDevice(node.deviceId).length) {
        protocol.deny('node_unsettled', 503);
      }
      const record = this.accept(meta, payload, identity, now);
      const claimed = this.claim(record.device_id, record.request_id, now);
      if (!claimed) protocol.deny('node_claim_unavailable', 503);
      this.db.prepare(
        "INSERT INTO phase60_receipts(run_id,device_id,sid,request_id,outcome) VALUES(?,?,?,?,'INTENT')"
      ).run(runId, node.deviceId, node.sid, record.request_id);
      return { record: claimed, grant: reserve() };
    });
  }

  confirm(record) {
    this.tx(() => {
      this.complete(record);
      const { changes } = this.db.prepare(
        "UPDATE phase60_receipts SET outcome='CONFIRMED' WHERE device_id=? AND request_id=? AND outcome='INTENT'"
      ).run(record.device_id, record.request_id);
      if (changes !== 1) throw new Error('Multi-node intent missing');
    });
  }

  workerClaim(runId, allowedSids, reserve) {
    return this.tx(() => {
      const pendingList = this.db.prepare(`SELECT * FROM phase60_receipts
        WHERE run_id=? AND outcome='CONFIRMED' AND worker='WAITING' ORDER BY seq`).all(runId);
      const pending = pendingList.find(p => allowedSids.has(String(p.sid)));
      if (!pending) return null;
      const grant = reserve(pending);
      this.db.prepare("UPDATE phase60_receipts SET worker='STARTED' WHERE seq=?").run(pending.seq);
      const req = this.request(pending.device_id, pending.request_id);
      return { ...pending, grant, row: JSON.parse(req.body) };
    });
  }

  workerDone(seq) {
    const { changes } = this.db.prepare(
      "UPDATE phase60_receipts SET worker='DONE' WHERE seq=? AND worker='STARTED'"
    ).run(seq);
    if (changes !== 1) throw new Error('Worker claim missing');
  }

  async reconcileDevice(node, readPair) {
    const unsettled = this.unfinishedForDevice(node.deviceId).filter(
      row => row.outcome === 'INTENT' || row.outcome === 'HOLD'
    );
    for (const entry of unsettled) {
      const record = this.request(node.deviceId, entry.request_id);
      if (!record || !this.active(record)) continue;
      const row = JSON.parse(record.body);
      let result;
      try {
        const pair = await readPair(node.sid, row.reading_id);
        result = reconcileNodeUpdate(node.sid, row, pair.row, pair.heartbeat);
        if (result === 'confirmed' && pair.heartbeat !== row.timestamp) result = 'inconsistent';
      } catch {
        result = 'unverified';
      }
      if (result === 'confirmed') {
        this.tx(() => {
          const { changes } = this.db.prepare(`UPDATE requests SET state='COMPLETE',owner=NULL,lease_until=0
            WHERE device_id=? AND request_id=? AND state IN ('INFLIGHT','PENDING')`).run(node.deviceId, record.request_id);
          if (changes !== 1) throw new Error('Reconciliation state changed');
          this.db.prepare("UPDATE phase60_receipts SET outcome='CONFIRMED' WHERE seq=?").run(entry.seq);
        });
      } else if (result === 'absent') {
        this.tx(() => {
          this.db.prepare("UPDATE requests SET state='CONFLICT',owner=NULL,lease_until=0 WHERE device_id=? AND request_id=?")
            .run(node.deviceId, record.request_id);
          this.db.prepare("UPDATE phase60_receipts SET outcome='ABSENT' WHERE seq=?").run(entry.seq);
        });
      } else {
        this.db.prepare("UPDATE phase60_receipts SET outcome='HOLD' WHERE seq=?").run(entry.seq);
      }
    }
    this.db.prepare(
      "UPDATE phase60_receipts SET worker='SKIPPED' WHERE device_id=? AND outcome='CONFIRMED' AND worker='WAITING'"
    ).run(node.deviceId);
    return this.unfinishedForDevice(node.deviceId);
  }
}

module.exports = { MultiNodeStore };
