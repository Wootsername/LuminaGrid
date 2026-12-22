'use strict';

// ============================================================
// LuminaGrid — Opt-In Supervised Offline Watcher Process Wrapper
// ------------------------------------------------------------
// Independent process supervisor for backend/offline-watcher.js.
// Reuses the verified lock, log-rotation, and PID utilities from
// management-api-supervisor.cjs without modifying or coupling to
// the running LuminaGrid-ManagementAPI task.
//
// Features:
//   - Strict commissioned SID allowlist validation (subset of 1,2,3,4)
//   - Single-instance lockfile with live-PID verification
//   - Intentional stop marker (offline-watcher.stop) respected by watchdog
//   - Secret-safe credential loading via env var (zero CLI secrets)
//   - Bounded log rotation (5 MB x 3 archives per stream)
//   - Bounded exponential restart backoff (3s -> 6s -> 12s -> 30s)
//   - Graceful shutdown on SIGINT, SIGTERM, or .stop marker
//   - Read-only status reporting (--status)
// ============================================================

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  rotateLogIfNeeded,
  acquireSupervisorLock,
  releaseSupervisorLock,
  isPidAlive,
} = require('./management-api-supervisor.cjs');
const { DEFAULT_ALLOWLIST } = require('../offline-watcher');

const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_LOG_ARCHIVES = 3;
const BACKOFF_MS = [3000, 6000, 12000, 30000];
const HEALTHY_RESET_MS = 60_000;
const RAPID_CRASH_WINDOW_MS = 5 * 60_000;
const RAPID_CRASH_LIMIT = 5;
const RAPID_CRASH_COOLDOWN_MS = 60_000;
const activeLocksInProcess = new Set();

function appendBoundedLog(filePath, chunk, maxBytes = DEFAULT_MAX_LOG_BYTES, maxArchives = DEFAULT_MAX_LOG_ARCHIVES) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    rotateLogIfNeeded(filePath, maxBytes, maxArchives);
    fs.appendFileSync(filePath, chunk);
  } catch {
    // Never crash supervisor on transient disk log failures.
  }
}

function updateLockFile(lockFile, state) {
  const tmp = `${lockFile}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(tmp, lockFile);
  } catch {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function validateSids(rawSids) {
  const list = Array.isArray(rawSids)
    ? rawSids
    : String(rawSids || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) {
    throw new Error('Explicit commissioned SIDs required (subset of 1,2,3,4)');
  }
  const unique = [];
  for (const s of list) {
    const clean = String(s).trim();
    if (!DEFAULT_ALLOWLIST.includes(clean)) {
      throw new Error(`Invalid or uncommissioned SID rejected: ${clean}`);
    }
    if (!unique.includes(clean)) unique.push(clean);
  }
  return unique;
}

function resolveWatcherConfig(overrides = {}) {
  const repoRoot = overrides.repoRoot || path.resolve(__dirname, '..', '..');
  const localAppData = overrides.localAppData || process.env.LOCALAPPDATA || path.join(repoRoot, '.local-state');
  const dataRoot = overrides.dataRoot || path.join(localAppData, 'LuminaGrid');
  const logDir = overrides.logDir || path.join(dataRoot, 'logs');
  const credentialsPath = overrides.credentialsPath || path.join(dataRoot, 'credentials', 'luminagrid-workers-sa.json');
  const watcherScript = overrides.watcherScript || path.join(repoRoot, 'backend', 'offline-watcher.js');
  const nodeExe = overrides.nodeExe || process.execPath;
  const sids = validateSids(overrides.sids ?? process.env.LUMINAGRID_WATCH_SIDS ?? DEFAULT_ALLOWLIST);
  const intervalMs = Math.max(Number(overrides.intervalMs ?? process.env.LUMINAGRID_OFFLINE_WATCH_MS ?? 30000) || 30000, 5000);
  return {
    repoRoot,
    logDir,
    credentialsPath,
    watcherScript,
    nodeExe,
    sids,
    intervalMs,
    lockFile: path.join(logDir, 'offline-watcher.supervisor.lock'),
    stopMarkerFile: path.join(logDir, 'offline-watcher.stop'),
    supervisorLog: path.join(logDir, 'offline-watcher.supervisor.log'),
    stdoutLog: path.join(logDir, 'offline-watcher.stdout.log'),
    stderrLog: path.join(logDir, 'offline-watcher.stderr.log'),
    maxLogBytes: overrides.maxLogBytes || DEFAULT_MAX_LOG_BYTES,
    maxLogArchives: overrides.maxLogArchives || DEFAULT_MAX_LOG_ARCHIVES,
    backoffMs: overrides.backoffMs || BACKOFF_MS,
    stopPollMs: overrides.stopPollMs || 500,
  };
}

function readWatcherStatus(overrides = {}) {
  const cfg = resolveWatcherConfig(overrides);
  let lockData = null;
  if (fs.existsSync(cfg.lockFile)) {
    try { lockData = JSON.parse(fs.readFileSync(cfg.lockFile, 'utf8')); } catch { lockData = null; }
  }
  const supervisorAlive = Boolean(lockData && Number.isInteger(lockData.pid) && isPidAlive(lockData.pid));
  const childAlive = Boolean(lockData && Number.isInteger(lockData.childPid) && isPidAlive(lockData.childPid));
  return {
    component: 'offline-watcher-supervisor',
    running: supervisorAlive && childAlive,
    supervisorAlive,
    childAlive,
    supervisorPid: supervisorAlive ? lockData.pid : null,
    childPid: childAlive ? lockData.childPid : null,
    stopMarkerPresent: fs.existsSync(cfg.stopMarkerFile),
    scopedSids: lockData?.sids || cfg.sids,
    intervalMs: lockData?.intervalMs || cfg.intervalMs,
    lockFile: cfg.lockFile,
    stopMarkerFile: cfg.stopMarkerFile,
  };
}

async function runOfflineWatcherSupervisor(overrides = {}) {
  const cfg = resolveWatcherConfig(overrides);
  const logEvent = (event, extra = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), component: 'offline-watcher-supervisor', pid: process.pid, event, ...extra }) + '\n';
    appendBoundedLog(cfg.supervisorLog, line, cfg.maxLogBytes, cfg.maxLogArchives);
  };

  if (fs.existsSync(cfg.stopMarkerFile)) {
    logEvent('skipped_intentional_stop_marker', { stopMarkerFile: cfg.stopMarkerFile });
    return { status: 'stopped_by_marker', exitCode: 0 };
  }

  if (!fs.existsSync(cfg.watcherScript)) {
    logEvent('startup_failed_missing_watcher_script', { watcherScript: cfg.watcherScript });
    return { status: 'missing_watcher_script', exitCode: 1 };
  }
  if (!overrides.skipCredentialFileCheck && !fs.existsSync(cfg.credentialsPath)) {
    logEvent('startup_failed_missing_credentials_file', { credentialsPath: cfg.credentialsPath });
    return { status: 'missing_credentials', exitCode: 1 };
  }

  const resolvedLockPath = path.resolve(cfg.lockFile).toLowerCase();
  if (activeLocksInProcess.has(resolvedLockPath)) {
    logEvent('skipped_duplicate_supervisor_in_process', { ownerPid: process.pid });
    return { status: 'duplicate_supervisor', ownerPid: process.pid, exitCode: 0 };
  }

  const lockState = {
    pid: process.pid,
    childPid: null,
    sids: cfg.sids,
    intervalMs: cfg.intervalMs,
    startedUtc: new Date().toISOString(),
  };
  const lock = acquireSupervisorLock(cfg.lockFile, lockState);
  if (!lock.acquired) {
    logEvent('skipped_duplicate_supervisor', { ownerPid: lock.ownerPid });
    return { status: 'duplicate_supervisor', ownerPid: lock.ownerPid, exitCode: 0 };
  }
  activeLocksInProcess.add(resolvedLockPath);

  let shuttingDown = false;
  let activeChild = null;
  let sleepTimer = null;
  let sleepResolve = null;
  let consecutiveFailures = 0;
  const rapidCrashTimes = [];

  const interruptibleSleep = (ms) => new Promise((resolve) => {
    sleepResolve = resolve;
    sleepTimer = setTimeout(() => {
      sleepTimer = null;
      sleepResolve = null;
      resolve();
    }, ms);
  });

  const requestShutdown = (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logEvent('shutdown_requested', { reason, childPid: activeChild ? activeChild.pid : null });
    if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = null; }
    if (sleepResolve) { const fn = sleepResolve; sleepResolve = null; fn(); }
    if (activeChild && !activeChild.killed && activeChild.exitCode === null) {
      try { activeChild.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        if (activeChild && activeChild.exitCode === null) {
          try { activeChild.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, 4500).unref();
    }
  };

  const onSigInt = () => requestShutdown('SIGINT');
  const onSigTerm = () => requestShutdown('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  const stopPoller = setInterval(() => {
    if (!shuttingDown && fs.existsSync(cfg.stopMarkerFile)) {
      requestShutdown('stop_marker_detected');
    }
  }, cfg.stopPollMs);

  logEvent('supervisor_started', { sids: cfg.sids, intervalMs: cfg.intervalMs, nodeExe: cfg.nodeExe, workingDir: cfg.repoRoot });

  try {
    while (!shuttingDown) {
      if (fs.existsSync(cfg.stopMarkerFile)) {
        requestShutdown('stop_marker_detected');
        break;
      }

      const childStartedAt = Date.now();
      const childEnv = {
        ...process.env,
        LUMINAGRID_WATCH_SIDS: cfg.sids.join(','),
        LUMINAGRID_OFFLINE_WATCH_MS: String(cfg.intervalMs),
        LUMINAGRID_LOG_DIR: cfg.logDir,
      };
      if (!overrides.skipCredentialFileCheck) {
        childEnv.GOOGLE_APPLICATION_CREDENTIALS = cfg.credentialsPath;
      }

      const childArgs = [
        cfg.watcherScript,
        '--watch',
        `--sids=${cfg.sids.join(',')}`,
        `--interval-ms=${cfg.intervalMs}`,
      ];

      const child = spawn(cfg.nodeExe, childArgs, {
        cwd: cfg.repoRoot,
        env: childEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      activeChild = child;

      lockState.childPid = child.pid || null;
      lockState.childStartedUtc = new Date(childStartedAt).toISOString();
      updateLockFile(cfg.lockFile, lockState);
      logEvent('child_started', { childPid: child.pid });

      child.stdout.on('data', (chunk) => appendBoundedLog(cfg.stdoutLog, chunk, cfg.maxLogBytes, cfg.maxLogArchives));
      child.stderr.on('data', (chunk) => appendBoundedLog(cfg.stderrLog, chunk, cfg.maxLogBytes, cfg.maxLogArchives));

      const { code, signal } = await new Promise((resolve) => {
        child.once('exit', (c, s) => resolve({ code: c, signal: s }));
        child.once('error', (err) => {
          logEvent('child_spawn_error', { error: err && err.message ? err.message : String(err) });
          resolve({ code: -1, signal: null });
        });
      });

      const runtimeMs = Date.now() - childStartedAt;
      activeChild = null;
      lockState.childPid = null;
      updateLockFile(cfg.lockFile, lockState);
      logEvent('child_exited', { code, signal, runtimeMs });

      if (shuttingDown || fs.existsSync(cfg.stopMarkerFile)) break;

      if (runtimeMs >= HEALTHY_RESET_MS) {
        consecutiveFailures = 0;
        rapidCrashTimes.length = 0;
      } else {
        consecutiveFailures++;
        const now = Date.now();
        rapidCrashTimes.push(now);
        while (rapidCrashTimes.length && now - rapidCrashTimes[0] > RAPID_CRASH_WINDOW_MS) {
          rapidCrashTimes.shift();
        }
      }

      const delayMs = rapidCrashTimes.length >= RAPID_CRASH_LIMIT
        ? RAPID_CRASH_COOLDOWN_MS
        : cfg.backoffMs[Math.min(Math.max(consecutiveFailures - 1, 0), cfg.backoffMs.length - 1)];

      logEvent('restart_scheduled', { consecutiveFailures, rapidCrashesIn5m: rapidCrashTimes.length, delayMs });
      await interruptibleSleep(delayMs);
    }
  } finally {
    clearInterval(stopPoller);
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    activeLocksInProcess.delete(resolvedLockPath);
    releaseSupervisorLock(cfg.lockFile);
    logEvent('supervisor_exited');
  }

  return { status: 'stopped_cleanly', exitCode: 0 };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--status')) {
    console.log(JSON.stringify(readWatcherStatus(), null, 2));
    process.exit(0);
  }
  const sidsArg = args.find((a) => a.startsWith('--sids='));
  const intervalArg = args.find((a) => a.startsWith('--interval-ms='));
  const overrides = {};
  if (sidsArg) overrides.sids = sidsArg.slice('--sids='.length);
  if (intervalArg) overrides.intervalMs = Number(intervalArg.slice('--interval-ms='.length));

  runOfflineWatcherSupervisor(overrides).then((res) => {
    process.exit(res && typeof res.exitCode === 'number' ? res.exitCode : 0);
  }).catch((err) => {
    console.error('[offline-watcher-supervisor] FATAL:', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = {
  runOfflineWatcherSupervisor,
  resolveWatcherConfig,
  readWatcherStatus,
  validateSids,
};
