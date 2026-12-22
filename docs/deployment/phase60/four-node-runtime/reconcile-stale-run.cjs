'use strict';

// ============================================================
// LuminaGrid — Auditable Stale Open-Run Reconciliation Utility
// ------------------------------------------------------------
// Safely reconciles a single abnormally terminated Stage 10 /
// Four-Node run whose receipts are 100% CONFIRMED + DONE with
// zero unresolved requests and zero halts, reusing the existing
// Stage10Store::stop(runId, reconciledAtMs, true) method inside
// an atomic SQLite transaction.
// ============================================================

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { Stage10Store, OPERATING_LIMITS } = require('./four-node-store.cjs');

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').toUpperCase();
}

function parseNamedArgs(argv) {
  const allowed = new Set([
    'db',
    'run-id',
    'auth-ref',
    'audit-out',
    'reconciled-at-ms',
    'backup-path',
    'interruption-evidence',
    'interruption-evidence-file',
  ]);
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith('--') || tok === '--' || tok === '-') {
      throw new Error(`Positional or malformed argument rejected: ${JSON.stringify(tok)}`);
    }
    const key = tok.slice(2);
    if (!allowed.has(key)) throw new Error(`Unsupported argument: --${key}`);
    if (Object.hasOwn(out, key)) throw new Error(`Duplicate argument: --${key}`);
    if (i + 1 >= argv.length) throw new Error(`Missing value for --${key}`);
    const val = argv[++i];
    if (!val || val === '-' || val.startsWith('--')) throw new Error(`Invalid value for --${key}`);
    out[key] = val;
  }
  if (!out.db || !out['run-id'] || !out['auth-ref'] || !out['audit-out']) {
    throw new Error('Required arguments: --db <path> --run-id <id> --auth-ref <ref> --audit-out <path>');
  }
  return out;
}

function computeTableDigests(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map(r => r.name);
  const counts = {};
  const digests = {};
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map(c => c.name);
    const orderBy = cols.map(c => `"${c}" ASC`).join(', ');
    const rows = db.prepare(`SELECT * FROM "${t}" ORDER BY ${orderBy}`).all();
    counts[t] = rows.length;
    digests[t] = sha256Text(JSON.stringify({ columns: cols, rows }));
  }
  return { tables, counts, digests };
}

function reconcileStaleOpenRun({
  dbPath,
  runId,
  authRef,
  auditOutPath,
  reconciledAtMs = Date.now(),
  backupPath = null,
  interruptionEvidence = null,
  beforeCommitHook = null,
} = {}) {
  if (!dbPath || !runId || !authRef || !auditOutPath) {
    throw new Error('Missing required reconciliation parameters.');
  }
  if (!/^four-node-[a-z0-9-]{4,39}$/.test(runId)) {
    throw new Error(`Invalid runId format: ${runId}`);
  }
  if (!Number.isInteger(reconciledAtMs) || reconciledAtMs <= 0) {
    throw new Error(`Invalid reconciledAtMs epoch ms: ${reconciledAtMs}`);
  }

  const resolvedDb = path.resolve(dbPath);
  const resolvedAudit = path.resolve(auditOutPath);
  if (resolvedDb.toLowerCase().startsWith('d:\\')) {
    throw new Error(`Refusing to modify USB recovery drive: ${resolvedDb}`);
  }
  if (!fs.existsSync(resolvedDb) || !fs.lstatSync(resolvedDb).isFile()) {
    throw new Error(`Database file does not exist: ${resolvedDb}`);
  }
  if (fs.existsSync(resolvedAudit)) {
    throw new Error(`Audit output already exists (refusing overwrite): ${resolvedAudit}`);
  }

  // 1. Pre-flight READ-ONLY checks (ZERO writes if ANY gate fails!)
  const ro = new DatabaseSync(resolvedDb, { readOnly: true });
  try {
    const ic = ro.prepare('PRAGMA integrity_check').all();
    const qc = ro.prepare('PRAGMA quick_check').all();
    const fk = ro.prepare('PRAGMA foreign_key_check').all();
    if (ic.length !== 1 || ic[0].integrity_check !== 'ok' || qc.length !== 1 || qc[0].quick_check !== 'ok') {
      throw new Error(`Pre-reconciliation integrity check failed: ${JSON.stringify({ ic, qc })}`);
    }
    if (fk.length !== 0) {
      throw new Error(`Pre-reconciliation foreign key violations detected: ${fk.length}`);
    }
    const pendingClause = `p.seq IS NULL OR r.outcome IN ('INTENT','HOLD') OR (r.outcome='CONFIRMED' AND (r.worker<>'DONE' OR p.proof IS NULL))`;
    const roUnresolved = ro.prepare(
      `SELECT COUNT(*) AS c FROM phase60_receipts r LEFT JOIN stage10_progress p USING (seq) WHERE ${pendingClause}`
    ).get().c;
    if (roUnresolved !== 0) {
      throw new Error(`Cannot reconcile: ${roUnresolved} unresolved receipt(s) exist in ledger.`);
    }
    const roHalts = ro.prepare('SELECT COUNT(*) AS c FROM stage10_halts').get().c;
    if (roHalts !== 0) {
      throw new Error(`Cannot reconcile: ${roHalts} runtime halt(s) exist in stage10_halts.`);
    }
    const roOpen = ro.prepare('SELECT * FROM stage10_runs WHERE stopped IS NULL ORDER BY started ASC').all();
    if (roOpen.length === 0) {
      throw new Error(`No open run exists in stage10_runs (target ${runId} may already be closed).`);
    }
    if (roOpen.length > 1) {
      throw new Error(`Refusing reconciliation: ${roOpen.length} open runs found (${roOpen.map(r => r.id).join(', ')}).`);
    }
    if (roOpen[0].id !== runId) {
      throw new Error(`Open run ID mismatch: found "${roOpen[0].id}", expected "${runId}".`);
    }
    if (reconciledAtMs < roOpen[0].started) {
      throw new Error(`reconciledAtMs (${reconciledAtMs}) precedes run start (${roOpen[0].started}).`);
    }
  } finally {
    ro.close();
  }

  // 2. Open via existing Stage10Store (with OPERATING_LIMITS)
  const store = new Stage10Store(resolvedDb, OPERATING_LIMITS);
  try {
    // Check unresolved work & halts across entire ledger
    const unresolved = store.unfinishedAll();
    if (unresolved.length !== 0) {
      throw new Error(`Cannot reconcile: ${unresolved.length} unresolved receipt(s) exist in ledger.`);
    }
    const halts = store.db.prepare('SELECT * FROM stage10_halts').all();
    if (halts.length !== 0) {
      throw new Error(`Cannot reconcile: ${halts.length} runtime halt(s) exist in stage10_halts.`);
    }

    // Verify exact single open run matches target runId
    const openRuns = store.db.prepare('SELECT * FROM stage10_runs WHERE stopped IS NULL ORDER BY started ASC').all();
    if (openRuns.length === 0) {
      throw new Error(`No open run exists in stage10_runs (target ${runId} may already be closed).`);
    }
    if (openRuns.length > 1) {
      throw new Error(`Refusing reconciliation: ${openRuns.length} open runs found (${openRuns.map(r => r.id).join(', ')}).`);
    }
    if (openRuns[0].id !== runId) {
      throw new Error(`Open run ID mismatch: found "${openRuns[0].id}", expected "${runId}".`);
    }

    const beforeRow = { ...openRuns[0] };
    if (reconciledAtMs < beforeRow.started) {
      throw new Error(`reconciledAtMs (${reconciledAtMs}) precedes run start (${beforeRow.started}).`);
    }

    // Verify every receipt belonging to this run is 100% COMPLETE + CONFIRMED + DONE + has valid nonce & proof
    const runReceipts = store.db.prepare(
      `SELECT r.seq, r.sid, r.device_id, r.request_id, r.outcome, r.worker,
              p.sent, p.proof IS NOT NULL AS hasProof, q.state AS reqState, q.reading_id,
              (SELECT COUNT(*) FROM nonces n WHERE n.device_id = r.device_id AND n.request_id = r.request_id) AS nonceCount
       FROM phase60_receipts r
       LEFT JOIN stage10_progress p USING (seq)
       LEFT JOIN requests q USING (device_id, request_id)
       WHERE r.run_id = ?
       ORDER BY r.seq ASC`
    ).all(runId);

    for (const r of runReceipts) {
      if (r.outcome !== 'CONFIRMED' || r.worker !== 'DONE' || r.reqState !== 'COMPLETE' ||
          r.sent !== 1 || r.hasProof !== 1 || r.nonceCount !== 1) {
        throw new Error(`Receipt seq=${r.seq} in ${runId} is not fully settled/verified: ${JSON.stringify(r)}`);
      }
    }

    const beforeSnap = computeTableDigests(store.db);
    const otherRunsBefore = store.db
      .prepare('SELECT * FROM stage10_runs WHERE id <> ? ORDER BY started ASC')
      .all(runId);
    const otherRunsDigestBefore = sha256Text(JSON.stringify(otherRunsBefore));

    // 3. Atomic closure via Stage10Store::stop(runId, reconciledAtMs, true /* emergency=1 */)
    let afterRow;
    store.tx(() => {
      store.stop(runId, reconciledAtMs, true);
      if (typeof beforeCommitHook === 'function') {
        beforeCommitHook(store);
      }
      afterRow = store.lookupRun(runId);
      if (!afterRow || afterRow.stopped !== reconciledAtMs || afterRow.emergency !== 1) {
        throw new Error(`Post-stop assertion failed inside transaction: ${JSON.stringify(afterRow)}`);
      }
      const remainingOpen = store.db.prepare('SELECT COUNT(*) AS c FROM stage10_runs WHERE stopped IS NULL').get().c;
      if (remainingOpen !== 0) {
        throw new Error(`Expected 0 open runs after stop, found ${remainingOpen}`);
      }
    });

    // 4. Post-commit integrity, FK, and exact table-level preservation assertions
    const postIc = store.db.prepare('PRAGMA integrity_check').all();
    const postFk = store.db.prepare('PRAGMA foreign_key_check').all();
    if (postIc.length !== 1 || postIc[0].integrity_check !== 'ok' || postFk.length !== 0) {
      throw new Error(`Post-reconciliation integrity/FK failure: ${JSON.stringify({ postIc, postFk })}`);
    }

    const afterSnap = computeTableDigests(store.db);
    const otherRunsAfter = store.db
      .prepare('SELECT * FROM stage10_runs WHERE id <> ? ORDER BY started ASC')
      .all(runId);
    const otherRunsDigestAfter = sha256Text(JSON.stringify(otherRunsAfter));
    if (otherRunsDigestAfter !== otherRunsDigestBefore) {
      throw new Error('Unrelated stage10_runs rows changed during reconciliation!');
    }

    const unrelatedTablesUnchanged = {};
    for (const t of beforeSnap.tables) {
      if (t === 'stage10_runs') continue;
      const same = beforeSnap.digests[t] === afterSnap.digests[t] && beforeSnap.counts[t] === afterSnap.counts[t];
      unrelatedTablesUnchanged[t] = same;
      if (!same) {
        throw new Error(`Unrelated table "${t}" changed unexpectedly during reconciliation!`);
      }
    }

    // Ensure clean DELETE journal checkpoint if WAL was activated by Stage10Store constructor
    const ckpt = store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    const jm = store.db.prepare('PRAGMA journal_mode = DELETE').get();
    store.close();

    const auditRecord = {
      authorizationReference: authRef,
      auditNote: 'Plain JSON audit evidence artifact (not cryptographically tamper-proof on its own; verified via SHA-256 and backups).',
      databasePath: resolvedDb,
      databaseSha256After: sha256File(resolvedDb),
      preReconciliationBackupPath: backupPath,
      runId,
      classification: 'ABNORMAL_HOST_TERMINATION_EMERGENCY_1',
      cleanShutdown: false,
      reconciledAtMs,
      reconciledAtUtc: new Date(reconciledAtMs).toISOString(),
      historicalTimestampSemantics: {
        storedStoppedEpochMs: reconciledAtMs,
        storedStoppedUtc: new Date(reconciledAtMs).toISOString(),
        isActualHistoricalCrashTimestamp: false,
        explanation:
          'Exact millisecond host crash time was not persisted to SQLite. stage10_runs.stopped records the auditable reconciliation timestamp paired with emergency=1; historical interruption bounds are recorded below.',
        interruptionEvidence: interruptionEvidence || null,
      },
      beforeRow,
      afterRow,
      associatedReceipts: {
        count: runReceipts.length,
        sequences: runReceipts.map(r => r.seq),
        readingIds: runReceipts.map(r => r.reading_id),
      },
      integrityChecks: {
        integrityCheck: postIc,
        foreignKeyViolations: postFk.length,
        checkpoint: ckpt,
        journalModeAfter: jm,
      },
      beforeTableCounts: beforeSnap.counts,
      afterTableCounts: afterSnap.counts,
      beforeTableDigests: beforeSnap.digests,
      afterTableDigests: afterSnap.digests,
      unrelatedTablesUnchanged,
      otherStage10RunsDigestUnchanged: otherRunsDigestBefore === otherRunsDigestAfter,
    };

    fs.mkdirSync(path.dirname(resolvedAudit), { recursive: true });
    fs.writeFileSync(resolvedAudit, JSON.stringify(auditRecord, null, 2) + '\n', { flag: 'wx' });
    return auditRecord;
  } catch (err) {
    try { store.close(); } catch { /* ignore */ }
    throw err;
  }
}

if (require.main === module) {
  try {
    const args = parseNamedArgs(process.argv.slice(2));
    const reconciledAtMs = args['reconciled-at-ms'] ? Number(args['reconciled-at-ms']) : Date.now();
    const interruptionEvidence = args['interruption-evidence-file']
      ? JSON.parse(fs.readFileSync(path.resolve(args['interruption-evidence-file']), 'utf8'))
      : args['interruption-evidence']
        ? JSON.parse(args['interruption-evidence'])
        : null;
    const rec = reconcileStaleOpenRun({
      dbPath: args.db,
      runId: args['run-id'],
      authRef: args['auth-ref'],
      auditOutPath: args['audit-out'],
      reconciledAtMs,
      backupPath: args['backup-path'] || null,
      interruptionEvidence,
    });
    console.log(JSON.stringify(rec, null, 2));
  } catch (err) {
    console.error(`[reconcile-stale-run] ERROR: ${err && err.message ? err.message : err}`);
    process.exit(1);
  }
}

module.exports = { reconcileStaleOpenRun, parseNamedArgs, computeTableDigests };
