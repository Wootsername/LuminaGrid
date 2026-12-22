'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const { MultiNodeStore } = require('../multi-node-store.cjs');
const { reconcileNodeUpdate } = require('../multi-node-write-guard.cjs');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');

const LIMITS = Object.freeze({ perNode: 2, total: 4, admissionMs: 180_000, drainMs: 30_000 });
const HISTORY_SOURCES = Object.freeze(['phase58b-phase59b', 'stage7-stage8']);
const pending = `p.seq IS NULL OR r.outcome IN ('INTENT','HOLD') OR (r.outcome='CONFIRMED' AND (r.worker<>'DONE' OR p.proof IS NULL))`;
const progressJoin = 'FROM phase60_receipts r LEFT JOIN stage10_progress p USING (seq)';
const hash = value => createHash('sha256').update(value).digest('hex');
const integrity = message => Object.assign(new Error(message), { code: 'GLOBAL_SECURITY_VIOLATION' });

class Stage10Store extends MultiNodeStore {
  constructor(file) {
    super(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS stage10_runs (id TEXT PRIMARY KEY, started INTEGER NOT NULL, stopped INTEGER, emergency INTEGER);
      CREATE TABLE IF NOT EXISTS stage10_progress (
        seq INTEGER PRIMARY KEY REFERENCES phase60_receipts(seq), sent INTEGER NOT NULL DEFAULT 0, plan TEXT, proof TEXT
      );
      CREATE TABLE IF NOT EXISTS stage10_halts (run_id TEXT NOT NULL, sid TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(run_id,sid));
      CREATE TABLE IF NOT EXISTS stage10_history (source TEXT PRIMARY KEY, digest TEXT NOT NULL, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS stage10_seen (kind TEXT NOT NULL, owner TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind,owner,value));
    `);
  }

  importHistory(sources, registry) {
    if (sources.length !== HISTORY_SOURCES.length || !HISTORY_SOURCES.every(name => sources.filter(s => s.name === name).length === 1)) {
      throw integrity('Incomplete replay inventory');
    }
    return this.tx(() => sources.map(({ name, file, hash: expectedDigest }) => {
      if (!file || fs.existsSync(`${file}-wal`) || fs.existsSync(`${file}-journal`)) throw integrity('A quiesced replay snapshot is required');
      const bytes = fs.readFileSync(file);
      const digest = hash(bytes);
      if (digest !== expectedDigest) throw integrity('Historical snapshot digest mismatch');
      // SQLite may create WAL/SHM files even when the main file is opened read-only.
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-stage10-history-'));
      const copy = path.join(scratch, 'copy.sqlite');
      let db;
      let count = 0;
      try {
        fs.writeFileSync(copy, bytes, { flag: 'wx' });
        db = new DatabaseSync(copy, { readOnly: true });
        if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw integrity('Invalid replay snapshot');
        const insert = this.db.prepare('INSERT OR IGNORE INTO stage10_seen VALUES (?,?,?)');
        const devices = new Set();
        for (const binding of db.prepare('SELECT device_id,sid,logical_node,key_id,version,active FROM devices').all()) {
          const node = registry.byDeviceId(binding.device_id);
          if (!node && !registry.hasSid(binding.sid)) continue;
          if (!node || binding.sid !== node.sid || binding.logical_node !== node.logicalNode || binding.key_id !== node.keyId ||
              binding.version !== node.version || binding.active !== 1) throw integrity('Historical ledger binding mismatch');
          devices.add(node.deviceId);
        }
        const owningSid = name === 'phase58b-phase59b' ? '1' : '2';
        if (!devices.has(registry.bySid(owningSid)?.deviceId)) throw integrity('Historical ledger lacks its required device');
        const unresolved = name === 'phase58b-phase59b'
          ? db.prepare(`SELECT 1 FROM phase58b_receipts WHERE outcome IN ('INTENT','HOLD')
              OR (outcome='CONFIRMED' AND worker<>'DONE') LIMIT 1`).get()
          : db.prepare(`SELECT 1 FROM phase60_receipts r LEFT JOIN phase60_qualification_proof p USING (seq)
              WHERE r.sid=? AND (r.outcome IN ('INTENT','HOLD') OR (r.outcome='CONFIRMED'
              AND (r.worker<>'DONE' OR p.fault_proof IS NULL OR p.energy_proof IS NULL))) LIMIT 1`).get(owningSid);
        if (unresolved) throw integrity('Historical receipt has unresolved worker proof');
        const requests = new Set();
        for (const row of db.prepare('SELECT device_id,request_id,sid,reading_id,state,body FROM requests').all()) {
          const node = registry.byDeviceId(row.device_id);
          if (!node && !registry.hasSid(row.sid)) continue;
          if (!node || !devices.has(node.deviceId) || node.sid !== row.sid || !/^[a-f0-9]{32}$/.test(row.request_id) ||
              !/^r_\d+_[a-f0-9]+$/.test(row.reading_id) || !['COMPLETE', 'CONFLICT', 'REVOKED'].includes(row.state)) {
            throw integrity('Historical request is unresolved or invalid');
          }
          const body = JSON.parse(row.body);
          if (String(body.streetlight_id) !== node.sid || body.reading_id !== row.reading_id || !Number.isFinite(protocol.utc(body.timestamp))) {
            throw integrity('Historical reading binding mismatch');
          }
          requests.add(`${node.deviceId}:${row.request_id}`);
          insert.run('request', node.deviceId, row.request_id);
          insert.run('reading', node.sid, row.reading_id);
          count++;
        }
        const nonceRequests = new Set();
        for (const row of db.prepare('SELECT device_id,nonce,request_id FROM nonces').all()) {
          if (!registry.byDeviceId(row.device_id)) continue;
          const key = `${row.device_id}:${row.request_id}`;
          if (!requests.has(key) || !/^[a-f0-9]{32}$/.test(row.nonce)) throw integrity('Historical nonce binding mismatch');
          nonceRequests.add(key);
          insert.run('nonce', row.device_id, row.nonce);
        }
        if (requests.size !== nonceRequests.size) throw integrity('Historical requests lack nonce evidence');
      } finally {
        db?.close();
        for (const artifact of [copy, `${copy}-wal`, `${copy}-shm`, `${copy}-journal`]) {
          if (fs.existsSync(artifact)) fs.unlinkSync(artifact);
        }
        fs.rmdirSync(scratch);
      }
      if (hash(fs.readFileSync(file)) !== digest || fs.existsSync(`${file}-wal`) || fs.existsSync(`${file}-journal`)) {
        throw integrity('Historical snapshot changed during import');
      }
      this.db.prepare(`INSERT INTO stage10_history VALUES (?,?,?)
        ON CONFLICT(source) DO UPDATE SET digest=excluded.digest,count=excluded.count`).run(name, digest, count);
      return { name, digest, count };
    }));
  }

  importExistingReadings(registry, bySid) {
    return this.tx(() => {
      const insert = this.db.prepare("INSERT OR IGNORE INTO stage10_seen VALUES ('reading',?,?)");
      return Object.fromEntries(registry.sids().map(sid => {
        const keys = Object.keys(bySid[sid] || {}).filter(key => /^r_\d+_[a-f0-9]+$/.test(key));
        for (const key of keys) insert.run(sid, key);
        return [sid, keys.length];
      }));
    });
  }

  begin(id, time) {
    if (this.unfinishedAll().length) throw integrity('Unresolved Stage 10 work requires recovery');
    if (this.db.prepare('SELECT 1 FROM stage10_runs WHERE stopped IS NULL LIMIT 1').get()) throw integrity('Prior Stage 10 run is still open');
    this.db.prepare('INSERT INTO stage10_runs (id,started) VALUES (?,?)').run(id, time);
  }

  lookupRun(id) { return this.db.prepare('SELECT * FROM stage10_runs WHERE id=?').get(id); }

  stop(id, time, emergency) {
    this.db.prepare('UPDATE stage10_runs SET stopped=coalesce(stopped,?),emergency=max(coalesce(emergency,0),?) WHERE id=?')
      .run(time, Number(emergency), id);
  }

  admit(node, meta, payload, identity, now, runId, reserve) {
    return this.tx(() => {
      const matches = this.db.prepare('SELECT 1 FROM stage10_seen WHERE kind=? AND owner=? AND value=?');
      if (matches.get('request', node.deviceId, meta.requestId) || matches.get('nonce', node.deviceId, meta.nonce) ||
          matches.get('reading', node.sid, payload.row.reading_id)) protocol.deny('previous_runtime_replay', 409);
      if (this.isHalted(runId, node.sid)) protocol.deny('node_halted_for_reconciliation', 503);
      if (this.count(runId, node.sid) >= LIMITS.perNode) protocol.deny('node_slot_limit', 429);
      if (this.count(runId) >= LIMITS.total) protocol.deny('stage10_slot_limit', 429);
      this.beforeAdmit?.(node, payload.row, this.count(runId, node.sid));
      const entry = super.admit(node, meta, payload, identity, now, runId, reserve);
      this.db.prepare('INSERT INTO stage10_progress (seq) VALUES (?)').run(this.getReceipt(node.deviceId, meta.requestId).seq);
      return entry;
    });
  }

  count(run, sid = null) {
    return this.db.prepare('SELECT count(*) AS n FROM phase60_receipts WHERE run_id=? AND (? IS NULL OR sid=?)').get(run, sid, sid).n;
  }

  halt(run, sid, reason) { this.db.prepare('INSERT OR IGNORE INTO stage10_halts VALUES (?,?,?)').run(run, sid, reason); }
  isHalted(run, sid) { return this.db.prepare('SELECT reason FROM stage10_halts WHERE run_id=? AND sid=?').get(run, sid)?.reason; }

  markSent(entry) {
    const result = this.db.prepare(`UPDATE stage10_progress SET sent=1 WHERE sent=0 AND seq=(SELECT seq FROM phase60_receipts
      WHERE device_id=? AND request_id=? AND outcome='INTENT')`).run(entry.device_id, entry.request_id);
    if (result.changes !== 1) throw integrity('Invalid telemetry dispatch intent');
  }

  unfinishedForDevice(id) { return this.db.prepare(`SELECT r.* ${progressJoin} WHERE r.device_id=? AND (${pending}) ORDER BY r.seq`).all(id); }
  unfinishedAll() { return this.db.prepare(`SELECT r.* ${progressJoin} WHERE ${pending} ORDER BY r.seq`).all(); }

  takeWorker(run, resume, alreadyChecked = []) {
    return this.tx(() => {
      const row = this.db.prepare(`SELECT r.*, p.plan FROM phase60_receipts r JOIN stage10_progress p USING(seq)
        WHERE r.run_id=? AND r.outcome='CONFIRMED' AND (r.worker='WAITING' OR (?=1 AND r.worker='STARTED'))
        AND (?=1 OR NOT EXISTS (SELECT 1 FROM stage10_halts h WHERE h.run_id=r.run_id AND h.sid=r.sid)) ORDER BY seq`)
        .all(run, Number(resume), Number(resume)).find(item => !alreadyChecked.includes(item.seq));
      if (!row) return null;
      this.db.prepare("UPDATE phase60_receipts SET worker='STARTED' WHERE seq=?").run(row.seq);
      return { ...row, plan: JSON.parse(row.plan), row: JSON.parse(this.request(row.device_id, row.request_id).body) };
    });
  }

  savePlan(seq, plan) {
    if (this.db.prepare('UPDATE stage10_progress SET plan=? WHERE seq=? AND plan IS NULL').run(JSON.stringify(plan), seq).changes !== 1) {
      throw integrity('Worker plan already exists');
    }
  }

  verifyWorker(seq, proof) {
    this.tx(() => {
      const result = this.db.prepare('UPDATE stage10_progress SET proof=? WHERE seq=? AND plan IS NOT NULL AND proof IS NULL')
        .run(JSON.stringify(proof), seq);
      if (result.changes !== 1) throw integrity('Invalid worker proof');
      this.workerDone(seq);
    });
  }

  async reconcileDevice(node, readPair) {
    const candidates = this.unfinishedForDevice(node.deviceId).filter(r => r.outcome === 'INTENT' || r.outcome === 'HOLD');
    for (const entry of candidates) {
      const record = this.request(entry.device_id, entry.request_id);
      const progress = this.db.prepare('SELECT sent FROM stage10_progress WHERE seq=?').get(entry.seq);
      if (!record || !this.active(record) || !progress) throw integrity('Unverified telemetry intent');
      const row = JSON.parse(record.body);
      let outcome = 'HOLD';
      try {
        const pair = await readPair(node.sid, row.reading_id);
        const match = reconcileNodeUpdate(node.sid, row, pair.row, pair.heartbeat);
        if (match === 'confirmed' && progress.sent && pair.heartbeat === row.timestamp) outcome = 'CONFIRMED';
        if (match === 'absent' && !progress.sent) outcome = 'ABSENT';
      } catch { /* Read failure leaves intent held. */ }
      this.tx(() => {
        if (outcome !== 'HOLD') {
          const state = outcome === 'CONFIRMED' ? 'COMPLETE' : 'CONFLICT';
          const changed = this.db.prepare(`UPDATE requests SET state=?,owner=NULL,lease_until=0
            WHERE device_id=? AND request_id=? AND state='INFLIGHT'`).run(state, entry.device_id, entry.request_id);
          if (changed.changes !== 1) throw integrity('Reconciliation state changed');
        }
        this.db.prepare('UPDATE phase60_receipts SET outcome=? WHERE seq=?').run(outcome, entry.seq);
      });
    }
    return this.unfinishedForDevice(node.deviceId);
  }

  summary(run) {
    return this.db.prepare(`SELECT r.seq,r.sid,r.request_id,r.outcome,r.worker,p.sent,p.proof,
      json_extract(q.body,'$.reading_id') AS readingId,json_extract(q.body,'$.timestamp') AS timestamp
      FROM phase60_receipts r JOIN stage10_progress p USING(seq) JOIN requests q USING(device_id,request_id)
      WHERE r.run_id=? ORDER BY seq`).all(run).map(x => ({ ...x, proof: JSON.parse(x.proof) }));
  }
}

module.exports = { Stage10Store, LIMITS, HISTORY_SOURCES, integrity };
