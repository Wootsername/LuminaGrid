'use strict';

// ============================================================
// LuminaGrid — Coordinated Local Backend Services Runner
// ------------------------------------------------------------
// Starts and cleanly supervises:
//   1. Authenticated Management REST API (127.0.0.1:8787)
//   2. Guarded Offline Heartbeat Watcher (commissioned SIDs 1,2,3,4)
// Handles graceful SIGINT/SIGTERM shutdown with zero orphaned handles.
// ============================================================

const path = require('node:path');
const { admin, db } = require('./firebase-admin');
const { createApiServer } = require('./api-server');
const { sweepOfflineNodes, DEFAULT_ALLOWLIST } = require('./offline-watcher');

const host = process.env.LUMINAGRID_API_HOST || '127.0.0.1';
const port = Number(process.env.LUMINAGRID_API_PORT || 8787);
const watchIntervalMs = Math.max(Number(process.env.LUMINAGRID_OFFLINE_WATCH_MS || 30000) || 30000, 5000);
const sids = process.env.LUMINAGRID_WATCH_SIDS
  ? process.env.LUMINAGRID_WATCH_SIDS.split(',').map((s) => s.trim()).filter(Boolean)
  : DEFAULT_ALLOWLIST;

const { server, audit } = createApiServer({ auth: admin.auth(), db });

let shuttingDown = false;
let watchBusy = false;
let watchTimer = null;
let hbTimer = null;

async function runOfflineTick() {
  if (shuttingDown || watchBusy) return;
  watchBusy = true;
  try {
    const res = await sweepOfflineNodes({ db, sids, audit });
    if (res.actions > 0) {
      console.log(JSON.stringify({ ts: new Date().toISOString(), component: 'offline-watcher', sids: res.scopedSids, actions: res.actions }));
    }
  } catch (err) {
    console.error('[offline-watcher] tick error:', err && err.message ? err.message : err);
  } finally {
    watchBusy = false;
  }
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: 'luminagrid-backend-services', event: 'stopping', signal }));
  if (watchTimer) clearInterval(watchTimer);
  if (hbTimer) clearInterval(hbTimer);
  await new Promise((resolve) => server.close(resolve));
  try { await admin.app().delete(); } catch (_) {}
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(port, host, () => {
  console.log(JSON.stringify({
    ts: new Date().toISOString(),
    service: 'luminagrid-backend-services',
    api: `http://${host}:${port}`,
    offlineWatcherSids: sids,
    offlineWatchIntervalMs: watchIntervalMs,
  }));
  audit.publishHeartbeat('api_server', { host, port }).catch(() => {});
  runOfflineTick();
  watchTimer = setInterval(runOfflineTick, watchIntervalMs);
  hbTimer = setInterval(() => {
    audit.publishHeartbeat('api_server', { host, port }).catch(() => {});
  }, 60_000);
});
