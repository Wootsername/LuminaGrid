'use strict';

// ============================================================
// LuminaGrid — Read-Only Exhibit State Inspector
// ------------------------------------------------------------
// Strictly READ-ONLY inspection of:
//   1. Stage 10 SQLite ledger (four-node.sqlite) via { readOnly: true }
//   2. Active operation status / owner files (phase60-four-node)
//   3. Firebase RTDB streetlight/<1..4> and backend_health (optional --rtdb)
// Never modifies SQLite, Firebase, lock files, or hardware.
// ============================================================

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function inspectSqlite(sqlitePath, filterRunId = null) {
  if (!fs.existsSync(sqlitePath)) {
    return { present: false, error: 'SQLite file not found', path: sqlitePath };
  }
  let db = null;
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true });
    const integrity = db.prepare('PRAGMA quick_check').get()?.quick_check || 'unknown';
    const totalReceipts = db.prepare('SELECT COUNT(*) AS n FROM phase60_receipts').get().n;
    const confirmedDone = db.prepare("SELECT COUNT(*) AS n FROM phase60_receipts WHERE outcome='CONFIRMED' AND worker='DONE'").get().n;
    const unresolved = db.prepare("SELECT COUNT(*) AS n FROM phase60_receipts WHERE outcome IN ('INTENT','HOLD') OR (outcome='CONFIRMED' AND worker<>'DONE')").get().n;
    const halts = db.prepare('SELECT COUNT(*) AS n FROM stage10_halts').get().n;
    const openRuns = db.prepare('SELECT id AS run_id, started, emergency FROM stage10_runs WHERE stopped IS NULL').all();
    const totalRuns = db.prepare('SELECT COUNT(*) AS n FROM stage10_runs').get().n;
    const latestReceipt = db.prepare(
      'SELECT seq, run_id, sid, request_id, outcome, worker FROM phase60_receipts ORDER BY seq DESC LIMIT 1'
    ).get() || null;

    const perSid = {};
    for (const sid of ['1', '2', '3', '4']) {
      const row = db.prepare(
        "SELECT seq, run_id, request_id, outcome, worker FROM phase60_receipts WHERE sid=? AND outcome='CONFIRMED' ORDER BY seq DESC LIMIT 1"
      ).get(sid) || null;
      perSid[sid] = row;
    }

    let runReceipts = null;
    if (filterRunId) {
      runReceipts = db.prepare('SELECT COUNT(*) AS n FROM phase60_receipts WHERE run_id=?').get(filterRunId).n;
    }

    return {
      present: true,
      quickCheck: integrity,
      totalReceipts,
      confirmedDone,
      unresolved,
      halts,
      totalRuns,
      openRunsCount: openRuns.length,
      openRuns,
      latestReceipt,
      perSid,
      runReceipts,
    };
  } catch (err) {
    return { present: true, error: err && err.message ? err.message : String(err) };
  } finally {
    try { db?.close(); } catch (_) {}
  }
}

async function inspectRtdb(baseDir) {
  const credPath = path.join(baseDir, 'credentials', 'luminagrid-workers-sa.json');
  if (!fs.existsSync(credPath)) {
    return { reachable: false, error: 'Missing credentials file' };
  }
  process.env.GOOGLE_APPLICATION_CREDENTIALS = credPath;
  const { admin, db } = require('../firebase-admin');
  try {
    const withTimeout = (p, ms = 6000) => Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error('RTDB read timeout')), ms)),
    ]);
    const [slSnap, cfgSnap, healthSnap] = await withTimeout(Promise.all([
      db.ref('streetlight').once('value'),
      db.ref('system_config/heartbeat_timeout_minutes').once('value'),
      db.ref('backend_health').once('value'),
    ]));
    const sl = slSnap.val() || {};
    const timeoutMin = Number(cfgSnap.val()) || 10;
    const nowMs = Date.now();
    const nodes = {};
    for (const sid of ['1', '2', '3', '4']) {
      const n = sl[sid];
      if (!n) { nodes[sid] = null; continue; }
      const ms = n.last_seen ? Date.parse(n.last_seen) : NaN;
      const ageSec = Number.isFinite(ms) ? Math.max(0, Math.round((nowMs - ms) / 1000)) : null;
      nodes[sid] = {
        pole_number: n.pole_number || null,
        node_id: n.node_id || null,
        status: n.status || null,
        last_seen: n.last_seen || null,
        ageSec,
        connection: ageSec !== null && ageSec <= timeoutMin * 60 ? 'ONLINE' : 'OFFLINE',
      };
    }
    return {
      reachable: true,
      heartbeatTimeoutMin: timeoutMin,
      backendHealth: healthSnap.val() || null,
      nodes,
    };
  } catch (err) {
    return { reachable: false, error: err && err.message ? err.message : String(err) };
  } finally {
    try { await admin.app().delete(); } catch (_) {}
  }
}

async function main() {
  const args = process.argv.slice(2);
  const includeRtdb = args.includes('--rtdb');
  const runArg = args.find((a) => a.startsWith('--run-id='));
  const filterRunId = runArg ? runArg.slice('--run-id='.length) : null;
  const sqliteArg = args.find((a) => a.startsWith('--sqlite='));

  const baseDir = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'LuminaGrid')
    : path.resolve(process.cwd(), '.local-state', 'LuminaGrid');
  const stageDir = path.join(baseDir, 'phase60-four-node');
  const sqlitePath = sqliteArg ? sqliteArg.slice('--sqlite='.length) : path.join(stageDir, 'four-node.sqlite');

  const owner = readJsonSafe(path.join(stageDir, 'owner.json'));
  const activeExhibit = readJsonSafe(path.join(stageDir, 'active-exhibit-run.json'));
  const activeDefense = readJsonSafe(path.join(stageDir, 'active-defense-run.json'));
  const activeRunId = owner?.runId || activeExhibit?.runId || activeDefense?.runId || null;
  const statusDoc = activeRunId ? readJsonSafe(path.join(stageDir, `${activeRunId}.status.json`)) : null;

  const sqlite = inspectSqlite(sqlitePath, filterRunId || activeRunId);
  const rtdb = includeRtdb ? await inspectRtdb(baseDir) : null;

  const output = {
    checkedUtc: new Date().toISOString(),
    operation: {
      activeRunId,
      ownerPresent: Boolean(owner),
      activeExhibitMarker: Boolean(activeExhibit),
      activeDefenseMarker: Boolean(activeDefense),
      mode: statusDoc?.mode || 'idle',
      emergency: Boolean(statusDoc?.emergency),
      reason: statusDoc?.reason || null,
      workersRunning: Boolean(statusDoc?.workersRunning),
      activeSids: statusDoc?.activeSids || activeExhibit?.sids || activeDefense?.sids || null,
    },
    sqlite,
    rtdb,
  };
  console.log(JSON.stringify(output, null, 2));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(JSON.stringify({ error: err && err.message ? err.message : String(err) }));
    process.exitCode = 1;
  });
}

module.exports = { inspectSqlite, inspectRtdb };
