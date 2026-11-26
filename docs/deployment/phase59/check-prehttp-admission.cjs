'use strict';

// Read-only SQLite ledger verification used before permitting bounded pre-HTTP
// cellular failure recovery: proves that a failed attempt never reached server
// admission and left zero unresolved/in-flight receipts.

const { DatabaseSync } = require('node:sqlite');

function checkPreHttpAdmission(ledgerPath, runId, requestId, readingId) {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const legacyPending = db.prepare(
      "SELECT count(*) AS n FROM requests WHERE state IN ('INFLIGHT','PENDING')"
    ).get().n;
    const reqSeen = requestId
      ? db.prepare('SELECT count(*) AS n FROM requests WHERE request_id = ?').get(requestId).n
      : 0;
    const ridSeen = readingId
      ? db.prepare('SELECT count(*) AS n FROM requests WHERE reading_id = ?').get(readingId).n
      : 0;
    let pilotUnsettled = 0;
    let pilotReqSeen = 0;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='phase58b_receipts'").get()) {
      pilotUnsettled = db.prepare(
        "SELECT count(*) AS n FROM phase58b_receipts WHERE outcome IN ('INTENT','HOLD') OR (outcome='CONFIRMED' AND worker NOT IN ('DONE','SKIPPED'))"
      ).get().n;
      if (requestId) {
        pilotReqSeen = db.prepare(
          'SELECT count(*) AS n FROM phase58b_receipts WHERE run_id = ? AND request_id = ?'
        ).get(runId, requestId).n;
      }
    }
    return {
      admitted: (reqSeen + ridSeen + pilotReqSeen) > 0,
      unresolvedCount: legacyPending + pilotUnsettled,
    };
  } finally {
    db.close();
  }
}

function inspectLedgerStatus(ledgerPath) {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const legacyPending = db.prepare(
      "SELECT count(*) AS n FROM requests WHERE state IN ('INFLIGHT','PENDING')"
    ).get().n;
    const totalCompleted = db.prepare(
      "SELECT count(*) AS n FROM requests WHERE state = 'COMPLETE'"
    ).get().n;
    let pilotUnsettled = 0;
    let latestRunId = null;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='phase58b_receipts'").get()) {
      pilotUnsettled = db.prepare(
        "SELECT count(*) AS n FROM phase58b_receipts WHERE outcome IN ('INTENT','HOLD') OR (outcome='CONFIRMED' AND worker NOT IN ('DONE','SKIPPED'))"
      ).get().n;
      const lastPilot = db.prepare(
        "SELECT run_id FROM phase58b_receipts WHERE outcome='CONFIRMED' ORDER BY seq DESC LIMIT 1"
      ).get();
      if (lastPilot) latestRunId = lastPilot.run_id;
    }
    const latestReq = db.prepare(
      "SELECT reading_id, body FROM requests WHERE state = 'COMPLETE' ORDER BY rowid DESC LIMIT 1"
    ).get();
    let latestReadingId = null;
    let latestTimestampUtc = null;
    if (latestReq) {
      latestReadingId = latestReq.reading_id || null;
      try {
        const parsed = JSON.parse(latestReq.body || '{}');
        latestTimestampUtc = parsed.timestamp || null;
      } catch {}
    }
    return {
      ok: true,
      unresolvedCount: legacyPending + pilotUnsettled,
      legacyPending,
      pilotUnsettled,
      totalCompletedRequests: totalCompleted,
      latestReadingId,
      latestTimestampUtc,
      latestRunId,
    };
  } finally {
    db.close();
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--summary' && args[1]) {
    console.log(JSON.stringify(inspectLedgerStatus(args[1])));
    process.exit(0);
  }
  const [ledgerPath, runId, requestId, readingId] = args;
  if (!ledgerPath || !runId) {
    console.error('Usage: node check-prehttp-admission.cjs <ledgerPath> <runId> [requestId] [readingId]');
    process.exit(1);
  }
  const result = checkPreHttpAdmission(ledgerPath, runId, requestId || '', readingId || '');
  console.log(JSON.stringify(result));
}

module.exports = { checkPreHttpAdmission, inspectLedgerStatus };
