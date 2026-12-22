'use strict';

// ============================================================
// LuminaGrid — Supervised Management API Process Wrapper
// ------------------------------------------------------------
// Supervises ONLY backend/api-server.js (127.0.0.1:8787).
// Does NOT launch Offline Watcher, Fault Worker, Energy Worker,
// or GSM Ingestion.
//
// Features:
//   - Single-instance lockfile with live-PID verification
//   - Intentional stop marker (.stop) respected by PT1M watchdog
//   - Secret-safe credential loading via env var (zero CLI secrets)
//   - Bounded log rotation (max 5 MB x 3 archives per stream)
//   - Bounded exponential restart backoff (3s -> 6s -> 12s -> 30s)
//   - Graceful shutdown on SIGINT, SIGTERM, or .stop marker
// ============================================================

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB
const DEFAULT_MAX_LOG_ARCHIVES = 3;
const BACKOFF_MS = [3000, 6000, 12000, 30000];
const HEALTHY_RESET_MS = 60_000;
const RAPID_CRASH_WINDOW_MS = 5 * 60_000;
const RAPID_CRASH_LIMIT = 5;
const RAPID_CRASH_COOLDOWN_MS = 60_000;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function rotateLogIfNeeded(filePath, maxBytes = DEFAULT_MAX_LOG_BYTES, maxArchives = DEFAULT_MAX_LOG_ARCHIVES) {
  try {
    if (!fs.existsSync(filePath)) return;
    const st = fs.statSync(filePath);
    if (st.size < maxBytes) return;
    for (let i = maxArchives; i >= 1; i--) {
      const older = `${filePath}.${i}`;
      if (i === maxArchives && fs.existsSync(older)) {
        fs.unlinkSync(older);
      }
      const prev = i === 1 ? filePath : `${filePath}.${i - 1}`;
      if (fs.existsSync(prev)) {
        fs.renameSync(prev, older);
      }
    }
  } catch {
    // Never crash supervisor on rotation error.
  }
}

function appendBoundedLog(filePath, chunk, maxBytes = DEFAULT_MAX_LOG_BYTES, maxArchives = DEFAULT_MAX_LOG_ARCHIVES) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    rotateLogIfNeeded(filePath, maxBytes, maxArchives);
    fs.appendFileSync(filePath, chunk);
  } catch {
    // Ignore transient disk log failures.
  }
}

function checkLocalHealth(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/api/v1/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve(res.statusCode === 200 && parsed && parsed.ok === true && parsed.service === 'luminagrid-backend-api');
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function acquireSupervisorLock(lockFile, initialState) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify(initialState, null, 2) + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, ownerPid: process.pid };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      } catch {
        existing = null;
      }
      if (existing && Number.isInteger(existing.pid) && existing.pid !== process.pid && isPidAlive(existing.pid)) {
        return { acquired: false, ownerPid: existing.pid, existing };
      }
      // Stale lock from dead supervisor PID — replace cleanly
      try { fs.unlinkSync(lockFile); } catch { /* retry */ }
    }
  }
  return { acquired: false, ownerPid: null };
}

function updateSupervisorLock(lockFile, state) {
  const tmp = `${lockFile}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(tmp, lockFile);
  } catch {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function releaseSupervisorLock(lockFile) {
  try {
    if (!fs.existsSync(lockFile)) return;
    const data = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (data && data.pid === process.pid) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // Never remove a lock owned by another PID.
  }
}

function resolveDefaultConfig(overrides = {}) {
  const repoRoot = overrides.repoRoot || path.resolve(__dirname, '..', '..');
  const localAppData = overrides.localAppData || process.env.LOCALAPPDATA || path.join(repoRoot, '.local-state');
  const dataRoot = overrides.dataRoot || path.join(localAppData, 'LuminaGrid');
  const logDir = overrides.logDir || path.join(dataRoot, 'logs');
  const credentialsPath = overrides.credentialsPath || path.join(dataRoot, 'credentials', 'luminagrid-workers-sa.json');
  const apiScript = overrides.apiScript || path.join(repoRoot, 'backend', 'api-server.js');
  const nodeExe = overrides.nodeExe || process.execPath;
  const host = overrides.host || process.env.LUMINAGRID_API_HOST || '127.0.0.1';
  const port = Number(overrides.port || process.env.LUMINAGRID_API_PORT || 8787);
  return {
    repoRoot,
    logDir,
    credentialsPath,
    apiScript,
    nodeExe,
    host,
    port,
    lockFile: path.join(logDir, 'management-api.supervisor.lock'),
    stopMarkerFile: path.join(logDir, 'management-api.stop'),
    supervisorLog: path.join(logDir, 'management-api.supervisor.log'),
    stdoutLog: path.join(logDir, 'management-api.stdout.log'),
    stderrLog: path.join(logDir, 'management-api.stderr.log'),
    maxLogBytes: overrides.maxLogBytes || DEFAULT_MAX_LOG_BYTES,
    maxLogArchives: overrides.maxLogArchives || DEFAULT_MAX_LOG_ARCHIVES,
    backoffMs: overrides.backoffMs || BACKOFF_MS,
    stopPollMs: overrides.stopPollMs || 500,
  };
}

async function runSupervisor(overrides = {}) {
  const cfg = resolveDefaultConfig(overrides);
  const logEvent = (event, extra = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), component: 'management-api-supervisor', pid: process.pid, event, ...extra }) + '\n';
    appendBoundedLog(cfg.supervisorLog, line, cfg.maxLogBytes, cfg.maxLogArchives);
  };

  // 1. Respect intentional operator shutdown marker BEFORE doing anything else
  if (fs.existsSync(cfg.stopMarkerFile)) {
    logEvent('skipped_intentional_stop_marker', { stopMarkerFile: cfg.stopMarkerFile });
    return { status: 'stopped_by_marker', exitCode: 0 };
  }

  // 2. Verify required files exist (fail closed; never print credential contents)
  if (!fs.existsSync(cfg.apiScript)) {
    logEvent('startup_failed_missing_api_script', { apiScript: cfg.apiScript });
    return { status: 'missing_api_script', exitCode: 1 };
  }
  if (!overrides.skipCredentialFileCheck && !fs.existsSync(cfg.credentialsPath)) {
    logEvent('startup_failed_missing_credentials_file', { credentialsPath: cfg.credentialsPath });
    return { status: 'missing_credentials', exitCode: 1 };
  }

  // 3. Acquire single-instance supervisor lock
  const lockState = {
    pid: process.pid,
    childPid: null,
    host: cfg.host,
    port: cfg.port,
    startedUtc: new Date().toISOString(),
  };
  const lock = acquireSupervisorLock(cfg.lockFile, lockState);
  if (!lock.acquired) {
    logEvent('skipped_duplicate_supervisor', { ownerPid: lock.ownerPid });
    return { status: 'duplicate_supervisor', ownerPid: lock.ownerPid, exitCode: 0 };
  }

  // 4. Also refuse to spawn duplicate if another healthy Management API already owns host:port
  const alreadyHealthy = await checkLocalHealth(cfg.host, cfg.port, 1500);
  if (alreadyHealthy) {
    logEvent('skipped_existing_healthy_listener', { host: cfg.host, port: cfg.port });
    releaseSupervisorLock(cfg.lockFile);
    return { status: 'duplicate_listener', exitCode: 0 };
  }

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
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (sleepResolve) {
      const fn = sleepResolve;
      sleepResolve = null;
      fn();
    }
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

  logEvent('supervisor_started', { host: cfg.host, port: cfg.port, nodeExe: cfg.nodeExe, workingDir: cfg.repoRoot });

  try {
    while (!shuttingDown) {
      if (fs.existsSync(cfg.stopMarkerFile)) {
        requestShutdown('stop_marker_detected');
        break;
      }

      const childStartedAt = Date.now();
      const childEnv = {
        ...process.env,
        LUMINAGRID_API_HOST: cfg.host,
        LUMINAGRID_API_PORT: String(cfg.port),
        LUMINAGRID_LOG_DIR: cfg.logDir,
      };
      if (!overrides.skipCredentialFileCheck) {
        childEnv.GOOGLE_APPLICATION_CREDENTIALS = cfg.credentialsPath;
      }

      const child = spawn(cfg.nodeExe, [cfg.apiScript], {
        cwd: cfg.repoRoot,
        env: childEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      activeChild = child;

      lockState.childPid = child.pid || null;
      lockState.childStartedUtc = new Date(childStartedAt).toISOString();
      updateSupervisorLock(cfg.lockFile, lockState);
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
      updateSupervisorLock(cfg.lockFile, lockState);
      logEvent('child_exited', { code, signal, runtimeMs });

      if (shuttingDown || fs.existsSync(cfg.stopMarkerFile)) {
        break;
      }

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
    releaseSupervisorLock(cfg.lockFile);
    logEvent('supervisor_exited');
  }

  return { status: 'stopped_cleanly', exitCode: 0 };
}

if (require.main === module) {
  runSupervisor().then((res) => {
    process.exit(res && typeof res.exitCode === 'number' ? res.exitCode : 0);
  }).catch((err) => {
    console.error('[management-api-supervisor] FATAL:', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = {
  runSupervisor,
  resolveDefaultConfig,
  rotateLogIfNeeded,
  acquireSupervisorLock,
  releaseSupervisorLock,
  checkLocalHealth,
  isPidAlive,
};
