'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const {
  reconcileStaleOpenRun,
  computeTableDigests,
} = require('../../docs/deployment/phase60/four-node-runtime/reconcile-stale-run.cjs');
const {
  Stage10Store,
  OPERATING_LIMITS,
} = require('../../docs/deployment/phase60/four-node-runtime/four-node-store.cjs');

const TARGET_RUN = 'four-node-defense-20261204-004423';
const PRE_BACKUP_DB = path.join(
  process.env.LOCALAPPDATA,
  'LuminaGrid',
  'phase2b-reconcile-backups-20261216-071302',
  'four-node.pre-reconciliation.sqlite'
);

function sha256(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex').toUpperCase();
}

function makeDisposableCopy() {
  assert.ok(fs.existsSync(PRE_BACKUP_DB), `Pre-reconciliation backup must exist: ${PRE_BACKUP_DB}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-reconcile-test-'));
  const dbPath = path.join(dir, 'four-node.copy.sqlite');
  fs.copyFileSync(PRE_BACKUP_DB, dbPath, fs.constants.COPYFILE_EXCL);
  return { dir, dbPath };
}

test('1. Reconciles exact target run cleanly, sets emergency=1, preserves all 8 other tables and 20 other runs, and allows new Stage10Store::begin()', () => {
  const { dir, dbPath } = makeDisposableCopy();
  const auditOut = path.join(dir, 'audit.json');
  const fixedTs = Date.parse('2026-12-16T07:15:00.000Z');
  try {
    const rec = reconcileStaleOpenRun({
      dbPath,
      runId: TARGET_RUN,
      authRef: 'TEST-PHASE2B-01',
      auditOutPath: auditOut,
      reconciledAtMs: fixedTs,
      backupPath: PRE_BACKUP_DB,
    });

    assert.equal(rec.runId, TARGET_RUN);
    assert.equal(rec.beforeRow.stopped, null);
    assert.equal(rec.beforeRow.emergency, null);
    assert.equal(rec.afterRow.stopped, fixedTs);
    assert.equal(rec.afterRow.emergency, 1);
    assert.equal(rec.cleanShutdown, false);
    assert.deepEqual(rec.associatedReceipts.sequences, [248, 249, 250, 251, 252, 253, 254]);
    assert.equal(rec.otherStage10RunsDigestUnchanged, true);
    for (const [tbl, ok] of Object.entries(rec.unrelatedTablesUnchanged)) {
      assert.equal(ok, true, `Unrelated table ${tbl} must stay unchanged`);
    }
    assert.equal(fs.existsSync(auditOut), true);

    // 2. Second reconciliation attempt must be rejected fail-closed
    const auditOut2 = path.join(dir, 'audit2.json');
    const hashBeforeRetry = sha256(dbPath);
    assert.throws(
      () => reconcileStaleOpenRun({
        dbPath,
        runId: TARGET_RUN,
        authRef: 'TEST-PHASE2B-02',
        auditOutPath: auditOut2,
        reconciledAtMs: fixedTs + 1000,
      }),
      /No open run exists/i
    );
    assert.equal(sha256(dbPath), hashBeforeRetry);
    assert.equal(fs.existsSync(auditOut2), false);

    // 3. New-run admission gate (Stage10Store::begin) must succeed with emergency=1 on prior run
    const store = new Stage10Store(dbPath, OPERATING_LIMITS);
    try {
      store.begin('four-node-exhibit-test-20261216', fixedTs + 5000);
      const created = store.lookupRun('four-node-exhibit-test-20261216');
      assert.equal(created.id, 'four-node-exhibit-test-20261216');
      assert.equal(created.stopped, null);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Rejects incorrect operation ID without modifying database', () => {
  const { dir, dbPath } = makeDisposableCopy();
  const auditOut = path.join(dir, 'audit.json');
  const beforeHash = sha256(dbPath);
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  const before = computeTableDigests(ro);
  ro.close();
  try {
    assert.throws(
      () => reconcileStaleOpenRun({
        dbPath,
        runId: 'four-node-wrong-20261204-999999',
        authRef: 'TEST-WRONG-ID',
        auditOutPath: auditOut,
      }),
      /Open run ID mismatch/i
    );
    assert.equal(sha256(dbPath), beforeHash, 'Rejected call must leave DB byte-for-byte unchanged');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.deepEqual(computeTableDigests(db).digests, before.digests);
    } finally { db.close(); }
    assert.equal(fs.existsSync(auditOut), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Rejects reconciliation when unresolved receipts exist', () => {
  const { dir, dbPath } = makeDisposableCopy();
  const auditOut = path.join(dir, 'audit.json');
  const db = new DatabaseSync(dbPath);
  db.exec("UPDATE phase60_receipts SET worker = 'WAITING' WHERE seq = 254");
  db.close();
  try {
    assert.throws(
      () => reconcileStaleOpenRun({
        dbPath,
        runId: TARGET_RUN,
        authRef: 'TEST-UNRESOLVED',
        auditOutPath: auditOut,
      }),
      /unresolved receipt/i
    );
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(check.prepare('SELECT stopped FROM stage10_runs WHERE id=?').get(TARGET_RUN).stopped, null);
    } finally { check.close(); }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Rejects reconciliation when multiple open operations exist', () => {
  const { dir, dbPath } = makeDisposableCopy();
  const auditOut = path.join(dir, 'audit.json');
  const db = new DatabaseSync(dbPath);
  db.exec("INSERT INTO stage10_runs (id, started, stopped, emergency) VALUES ('four-node-extra-open-01', 1796346000000, NULL, NULL)");
  db.close();
  try {
    assert.throws(
      () => reconcileStaleOpenRun({
        dbPath,
        runId: TARGET_RUN,
        authRef: 'TEST-MULTI-OPEN',
        auditOutPath: auditOut,
      }),
      /2 open runs found/i
    );
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(check.prepare('SELECT COUNT(*) AS c FROM stage10_runs WHERE stopped IS NULL').get().c, 2);
    } finally { check.close(); }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. Rejects reconciliation when SQLite integrity check fails', () => {
  const { dir, dbPath } = makeDisposableCopy();
  const auditOut = path.join(dir, 'audit.json');
  // Corrupt middle bytes of disposable copy
  const buf = fs.readFileSync(dbPath);
  buf.fill(0xff, 8192, 16384);
  fs.writeFileSync(dbPath, buf);
  try {
    assert.throws(
      () => reconcileStaleOpenRun({
        dbPath,
        runId: TARGET_RUN,
        authRef: 'TEST-CORRUPT',
        auditOutPath: auditOut,
      }),
      /integrity check failed|malformed|SQL logic|not a database/i
    );
    assert.equal(fs.existsSync(auditOut), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('6. Fails closed and rolls back atomically if interrupted mid-transaction', () => {
  const { dir, dbPath } = makeDisposableCopy();
  const auditOut = path.join(dir, 'audit.json');
  try {
    assert.throws(
      () => reconcileStaleOpenRun({
        dbPath,
        runId: TARGET_RUN,
        authRef: 'TEST-INTERRUPTED',
        auditOutPath: auditOut,
        beforeCommitHook: () => { throw new Error('SIMULATED_CRASH_BEFORE_COMMIT'); },
      }),
      /SIMULATED_CRASH_BEFORE_COMMIT/
    );
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = check.prepare('SELECT stopped, emergency FROM stage10_runs WHERE id=?').get(TARGET_RUN);
      assert.equal(row.stopped, null, 'Transaction rollback must leave stopped=NULL');
      assert.equal(row.emergency, null, 'Transaction rollback must leave emergency=NULL');
    } finally { check.close(); }
    assert.equal(fs.existsSync(auditOut), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
