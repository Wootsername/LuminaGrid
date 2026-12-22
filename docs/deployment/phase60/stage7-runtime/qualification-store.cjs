'use strict';

const { MultiNodeStore } = require('../multi-node-store.cjs');
const { reconcileNodeUpdate } = require('../multi-node-write-guard.cjs');

const SID = '2';
const DEVICE = 'lg22-node002';
const WINDOW_MS = 120_000;
const DRAIN_MS = 30_000;
const LIMITS = Object.freeze({ telemetry: 2, worker: 12 });

const qualified = `r.outcome='CONFIRMED' AND r.worker='DONE'
  AND p.fault_proof IS NOT NULL AND p.energy_proof IS NOT NULL`;
const unfinished = `r.outcome IN ('INTENT','HOLD') OR (r.outcome='CONFIRMED'
  AND (r.worker<>'DONE' OR p.fault_proof IS NULL OR p.energy_proof IS NULL))`;
const join = 'FROM phase60_receipts r LEFT JOIN phase60_qualification_proof p USING (seq)';

class QualificationStore extends MultiNodeStore {
  constructor(file) {
    super(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS phase60_qualification_run (
        id TEXT PRIMARY KEY, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS phase60_qualification_proof (
        seq INTEGER PRIMARY KEY REFERENCES phase60_receipts(seq),
        fault_plan TEXT, energy_plan TEXT, fault_proof TEXT, energy_proof TEXT
      );
      CREATE TABLE IF NOT EXISTS phase60_qualification_operation (
        id INTEGER PRIMARY KEY, seq INTEGER NOT NULL REFERENCES phase60_receipts(seq),
        kind TEXT NOT NULL, path TEXT NOT NULL
      );
    `);
  }

  begin(runId, now) {
    this.assertNoLegacyPendingForDevice(DEVICE);
    if (this.unfinishedAll().length) throw new Error('Prior unresolved Phase 60 receipts');
    this.db.prepare('INSERT INTO phase60_qualification_run VALUES (?,?,?)').run(runId, now, now + WINDOW_MS);
    return this.run(runId);
  }

  run(runId) {
    return this.db.prepare('SELECT * FROM phase60_qualification_run WHERE id=?').get(runId);
  }

  unfinishedForDevice(deviceId) {
    return this.db.prepare(`SELECT r.* ${join} WHERE r.device_id=? AND (${unfinished}) ORDER BY r.seq`).all(deviceId);
  }

  unfinishedAll() {
    return this.db.prepare(`SELECT r.* ${join} WHERE ${unfinished} ORDER BY r.seq`).all();
  }

  admissionCount(runId) {
    return this.db.prepare('SELECT count(*) AS n FROM phase60_receipts WHERE run_id=?').get(runId).n;
  }

  workerCandidate(runId) {
    const receipt = this.db.prepare(`SELECT r.* ${join} WHERE r.run_id=? AND r.sid=?
      AND r.outcome='CONFIRMED' AND (${unfinished}) ORDER BY r.seq LIMIT 1`).get(runId, SID);
    return receipt && this.entry(receipt);
  }

  entry(receipt) {
    const record = this.request(receipt.device_id, receipt.request_id);
    if (!record || record.sid !== SID || record.device_id !== DEVICE) throw new Error('Invalid SID 2 receipt binding');
    return { ...receipt, row: JSON.parse(record.body) };
  }

  markStarted(seq) {
    const result = this.db.prepare("UPDATE phase60_receipts SET worker='STARTED' WHERE seq=? AND outcome='CONFIRMED'").run(seq);
    if (result.changes !== 1) throw new Error('Invalid worker claim');
  }

  step(seq, kind, type, value) {
    if (!['fault', 'energy'].includes(kind) || !['plan', 'proof'].includes(type)) throw new Error('Invalid worker step');
    const col = `${kind}_${type}`;
    if (value === undefined) {
      const row = this.db.prepare(`SELECT ${col} AS value FROM phase60_qualification_proof WHERE seq=?`).get(seq);
      return row?.value == null ? null : JSON.parse(row.value);
    }
    this.tx(() => {
      if (type === 'proof' && !this.step(seq, kind, 'plan')) throw new Error('Worker plan is missing');
      this.db.prepare('INSERT OR IGNORE INTO phase60_qualification_proof (seq) VALUES (?)').run(seq);
      const result = this.db.prepare(`UPDATE phase60_qualification_proof SET ${col}=? WHERE seq=? AND ${col} IS NULL`)
        .run(JSON.stringify(value), seq);
      if (result.changes !== 1) throw new Error('Worker step already recorded');
      if (this.step(seq, 'fault', 'proof') && this.step(seq, 'energy', 'proof')) this.workerDone(seq);
    });
  }

  reserveOperation(entry, kind, path) {
    this.tx(() => {
      if (!Object.hasOwn(LIMITS, kind) || entry.device_id !== DEVICE || entry.sid !== SID) throw new Error('Operation outside SID 2');
      const valid = this.db.prepare('SELECT run_id, outcome, worker FROM phase60_receipts WHERE seq=? AND sid=?').get(entry.seq, SID);
      if (valid?.run_id !== entry.run_id || (kind === 'telemetry' ? valid.outcome !== 'INTENT' : valid.outcome !== 'CONFIRMED' || valid.worker !== 'STARTED')) {
        throw new Error('Operation lacks durable intent');
      }
      if (this.operationCount(entry.run_id, kind) >= LIMITS[kind] || (kind === 'telemetry' && this.wasDispatched(entry.seq))) {
        throw new Error(`${kind} operation budget exhausted`);
      }
      this.db.prepare('INSERT INTO phase60_qualification_operation (seq,kind,path) VALUES (?,?,?)').run(entry.seq, kind, path);
    });
  }

  operationCount(runId, kind) {
    return this.db.prepare(`SELECT count(*) AS n FROM phase60_qualification_operation o
      JOIN phase60_receipts r USING (seq) WHERE r.run_id=? AND o.kind=?`).get(runId, kind).n;
  }

  wasDispatched(seq) {
    return Boolean(this.db.prepare("SELECT 1 FROM phase60_qualification_operation WHERE seq=? AND kind='telemetry'").get(seq));
  }

  async reconcileDevice(node, readPair) {
    if (node.sid !== SID || node.deviceId !== DEVICE) throw new Error('Invalid reconciliation device');
    for (const entry of this.unfinishedForDevice(DEVICE).filter(r => ['INTENT', 'HOLD'].includes(r.outcome))) {
      const record = this.request(DEVICE, entry.request_id);
      if (!record || !this.active(record)) throw new Error('Unverifiable receipt identity');
      const { row } = this.entry(entry);
      let outcome = 'HOLD';
      try {
        const pair = await readPair(SID, row.reading_id);
        const result = reconcileNodeUpdate(SID, row, pair.row, pair.heartbeat);
        if (result === 'confirmed' && pair.heartbeat === row.timestamp && this.wasDispatched(entry.seq)) outcome = 'CONFIRMED';
        if (result === 'absent' && !this.wasDispatched(entry.seq)) outcome = 'ABSENT';
      } catch {}
      this.tx(() => {
        if (outcome !== 'HOLD') {
          const state = outcome === 'CONFIRMED' ? 'COMPLETE' : 'CONFLICT';
          const changed = this.db.prepare(`UPDATE requests SET state=?,owner=NULL,lease_until=0
            WHERE device_id=? AND request_id=? AND state IN ('PENDING','INFLIGHT')`).run(state, DEVICE, entry.request_id);
          if (changed.changes !== 1) throw new Error('Reconciliation state changed');
        }
        this.db.prepare('UPDATE phase60_receipts SET outcome=? WHERE seq=?').run(outcome, entry.seq);
      });
    }
    return this.unfinishedForDevice(DEVICE);
  }

  summary(runId) {
    const results = this.db.prepare(`SELECT r.seq,r.request_id,r.outcome,r.worker,
      CASE WHEN ${qualified} THEN 1 ELSE 0 END AS qualified, p.fault_proof, p.energy_proof
      ${join} WHERE r.run_id=? ORDER BY r.seq`).all(runId).map(row => ({
      ...row, fault_proof: JSON.parse(row.fault_proof), energy_proof: JSON.parse(row.energy_proof),
    }));
    return {
      admitted: results.length, results, qualified: results.filter(result => result.qualified).length,
      unresolved: this.unfinishedAll().length,
      telemetryOperations: this.operationCount(runId, 'telemetry'), workerOperations: this.operationCount(runId, 'worker'),
    };
  }
}

module.exports = { QualificationStore, SID, DEVICE, WINDOW_MS, DRAIN_MS, LIMITS };
