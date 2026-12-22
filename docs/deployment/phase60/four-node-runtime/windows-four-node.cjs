'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { readLiveApproval } = require('./live-approval-four-node.cjs');
const { startLiveStage10, startSecureStaging, archiveExitedLock } = require('./pilot-runtime-four-node.cjs');
const { credentialPaths, loadRegistry } = require('./production-readiness-four-node.cjs');
const { integrity, inspectRecoveryLedger } = require('./four-node-store.cjs');
const { openAudit } = require('../stage10-runtime/diagnostics/persistent-audit.cjs');

const heartbeatEveryMs = 250;
const ownerStartMs = 65_000;
const ownerSilenceMs = 5_000;

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

function writeStatus(config, message) {
  const output = path.join(config.directory, `${config.runId}.status.json`);
  const temporary = `${output}.${process.pid}.tmp`;
  try { fs.writeFileSync(temporary, message, { flag: 'wx' }); fs.renameSync(temporary, output); }
  catch { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

async function watchOriginProcess(child, restore, report, {
  startMs = ownerStartMs, silenceMs = ownerSilenceMs, lifecycle = () => {}, hostAlive = () => true,
} = {}) {
  const pid = child.pid;
  if (!Number.isInteger(pid) || pid === process.pid) throw integrity('Independent Windows origin process required');
  const started = performance.now();
  let recent = started;
  let ready = false;
  let released = false;
  let killedFor = null;
  const status = message => {
    if (message?.kind === 'ready' || message?.kind === 'heartbeat') {
      recent = performance.now();
      if (message.kind === 'ready') ready = true;
      if (message.status) report(message.status);
    } else if (message?.kind === 'released') released = true;
  };
  child.on('message', status);
  const watchdog = setInterval(() => {
    const now = performance.now();
    if (killedFor) return;
    if (!hostAlive()) killedFor = 'scheduled_host_lost';
    else if (ready ? now - recent >= silenceMs : now - started >= startMs) {
      killedFor = ready ? 'heartbeat_timeout' : 'startup_timeout';
    } else return;
    lifecycle('watchdog_cutoff', { pid, reason: killedFor, silenceMs: Math.round(now - recent) });
    child.kill('SIGKILL');
  }, heartbeatEveryMs);
  try {
    const [code, signal] = await once(child, 'exit');
    lifecycle('origin_exited', { pid, code, signal, ready, released, watchdogReason: killedFor });
    return restore(pid, code === 0 && released);
  } finally {
    clearInterval(watchdog);
    child.off('message', status);
  }
}

function hostLifecycle(config, kind, fields = {}) {
  const entry = JSON.stringify({ at: new Date().toISOString(), runId: config.runId, kind, pid: process.pid, ...fields });
  try { fs.appendFileSync(path.join(config.directory, `${config.runId}.lifecycle.jsonl`), entry + '\n'); }
  catch { console.error('Runtime lifecycle log unavailable'); }
}

function processConfig(runId, ref, stagingOnly) {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA ||
      ['FIREBASE_DATABASE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_DATABASE_URL', 'FIREBASE_SERVICE_ACCOUNT',
        'GOOGLE_APPLICATION_CREDENTIALS', 'GCLOUD_PROJECT', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED']
        .some(name => process.env[name])) throw integrity('An isolated Windows credential environment is required');
  const base = path.join(process.env.LOCALAPPDATA, 'LuminaGrid');
  if (!/^four-node-[a-z0-9-]{4,39}$/.test(runId || '')) throw integrity('Invalid run identity');
  const approval = stagingOnly ? { directory: path.join(base, 'phase60-four-node') } : readLiveApproval(base, runId, ref);
  return { base, runId, approvalReference: ref, releaseFile: path.join(approval.directory, `${runId}.release`), ...approval };
}

async function runScheduledRequest() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) throw integrity('Windows operation host required');
  const directory = path.join(process.env.LOCALAPPDATA, 'LuminaGrid', 'phase60-four-node');
  const requestFile = path.join(directory, 'operation-host.request.json');
  if (!fs.existsSync(requestFile)) return;
  if (!fs.lstatSync(requestFile).isFile()) throw integrity('Scheduled operation request is invalid');
  const request = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
  const { runId, approvalReference } = request;
  if (!/^four-node-[a-z0-9-]{4,39}$/.test(runId || '') ||
      !/^FOUR-NODE-OPERATE-\d{8}-[A-Z0-9-]{3,32}$/.test(approvalReference || '')) {
    throw integrity('Scheduled operation request is invalid');
  }
  const releaseFile = path.join(directory, `${runId}.release`);
  if (fs.existsSync(releaseFile)) return;
  const windowsHostPid = Number(process.env.LUMINAGRID_WINDOWS_HOST_PID);
  if (!Number.isInteger(windowsHostPid) || windowsHostPid <= 0 || windowsHostPid !== process.ppid) {
    throw integrity('Scheduled operation requires the Windows host process');
  }
  const hostAlive = () => processAlive(windowsHostPid);
  const log = path.join(directory, `${runId}.host.log`);
  let recovery = false;
  try { fs.closeSync(fs.openSync(log, 'wx')); }
  catch (error) {
    if (error.code !== 'EEXIST' || !fs.lstatSync(log).isFile()) throw error;
    recovery = true;
  }
  fs.appendFileSync(log, `host_started pid=${process.pid} recovery=${recovery} utc=${new Date().toISOString()}\n`);
  try {
    if (recovery) return await recoverHost(processConfig(runId, undefined, true), { hostAlive });
    return await runSupervisor(processConfig(runId, approvalReference, false), hostAlive);
  } finally {
    fs.appendFileSync(log, `host_exited pid=${process.pid} recovery=${recovery} utc=${new Date().toISOString()}\n`);
  }
}

async function readOnlyReconcile(config) {
  const { open, pending } = inspectRecoveryLedger(path.join(config.directory, 'four-node.sqlite'), config.runId);
  const checks = {};
  if (pending.length) {
    const { openTrustedFirebase } = require('../stage7-runtime/qualification-firebase.cjs');
    const { reconcileNodeUpdate } = require('../multi-node-write-guard.cjs');
    const { bounded } = require('../../phase58b/pilot-firebase.cjs');
    const trusted = openTrustedFirebase(path.join(config.base, 'credentials', 'luminagrid-workers-sa.json'));
    try {
      const read = async key => (await bounded(() => trusted.db.ref(key).once('value'), 4000)).val();
      for (const entry of pending) {
        let state = 'unverified';
        try {
          const row = JSON.parse(entry.body);
          if (!/^[1-4]$/.test(entry.sid) || !/^r_\d+_[a-f0-9]+$/.test(row?.reading_id)) throw integrity('Invalid recovery row');
          const [stored, heartbeat] = await Promise.all([
            read(`sensor_reading/${entry.sid}/${row.reading_id}`), read(`streetlight/${entry.sid}/last_seen`),
          ]);
          const pair = reconcileNodeUpdate(entry.sid, row, stored, heartbeat);
          state = pair === 'confirmed' && entry.sent ? 'committed_worker_review' :
            pair === 'absent' && !entry.sent ? 'absent_no_dispatch' : 'ambiguous';
        } catch { /* The receipt stays unresolved. */ }
        checks[state] = (checks[state] || 0) + 1;
      }
    } finally { await trusted.close(); }
  }
  return { unresolved: pending.length, openRun: open, checks };
}

async function runStaging(config, why, previous = {}, {
  start = () => startSecureStaging(loadRegistry(credentialPaths(config.base), config.activeSids), config.directory, config.runId),
  reconcile = () => readOnlyReconcile(config), hostAlive = () => true,
} = {}) {
  if (fs.existsSync(config.releaseFile)) throw integrity('Staging release marker already exists');
  const staged = await start();
  hostLifecycle(config, 'staging_started', { reason: why });
  const recovering = why !== 'operator_staging';
  const status = { ...previous, runId: config.runId, mode: 'staging', reason: why, reconcileReadOnly: recovering,
    workersRunning: false, telemetryRunning: 0, settled: true };
  if (recovering) { status.unresolved = null; status.emergency = true; }
  let latest;
  const publish = value => { latest = value; const message = JSON.stringify(value); writeStatus(config, message); console.log(message); };
  publish(status);
  try {
    if (recovering) {
      // Receipt verification must never delay the production 403 response or release handling.
      void Promise.resolve().then(reconcile).then(result => {
        if (!fs.existsSync(config.releaseFile) && hostAlive()) {
          publish({ ...status, unresolved: result.unresolved, recovery: result });
          hostLifecycle(config, 'recovery_receipts_checked', result);
        }
      }).catch(() => hostLifecycle(config, 'recovery_receipts_unverified'));
    }
    while (!fs.existsSync(config.releaseFile)) {
      if (!hostAlive()) throw integrity('Scheduled staging controller exited');
      await delay(heartbeatEveryMs);
    }
  }
  finally {
    await staged.close();
    hostLifecycle(config, 'staging_released');
  }
  publish({ ...latest, mode: 'released' });
}

async function recoverHost(config, options) {
  const lock = path.join(config.directory, 'origin.lock');
  if (fs.existsSync(config.releaseFile)) return;
  if (fs.existsSync(lock)) {
    if (!fs.lstatSync(lock).isFile()) throw integrity('Unexpected origin lock type');
    const owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
    if (owner.runId !== config.runId) throw integrity('A different run owns the origin');
    archiveExitedLock(config.directory, config.runId, owner.pid);
  }
  return runStaging(config, 'scheduled_host_exit', {}, options);
}

async function runOrigin(config) {
  if (!process.connected) throw integrity('A parent supervisor is required');
  const audit = openAudit(path.join(config.directory, `${config.runId}.ingress.jsonl`), config.runId);
  const send = message => { if (process.connected) process.send(message, error => { if (error && process.connected) process.disconnect(); }); };
  let runtime;
  let controllerLost = false;
  let auditFailed = false;
  let lastStatus;
  const report = status => {
    if (!controllerLost) { send({ kind: 'heartbeat', status }); return; }
    const document = JSON.stringify(status);
    if (document !== lastStatus) { writeStatus(config, document); lastStatus = document; }
  };
  process.on('disconnect', () => {
    controllerLost = true;
    hostLifecycle(config, 'origin_controller_lost');
    if (runtime) void runtime.stop({ why: 'controller_lost', hard: true }).catch(() => {});
  });
  try {
    runtime = await startLiveStage10({ ...config,
      controllerAlive: () => !auditFailed && !controllerLost && process.connected,
      log: event => {
        if (!auditFailed) {
          try { audit.record(event); }
          catch { auditFailed = true; }
        }
        if (event.kind === 'emergency_cutoff' || event.kind === 'staging_restored') {
          send({ kind: 'heartbeat', status: event });
        }
      } });
    send({ kind: 'ready', status: runtime.summary() });
    while (!controllerLost && !fs.existsSync(config.releaseFile)) {
      const summary = runtime.summary();
      audit.summary(summary);
      report(summary);
      await delay(heartbeatEveryMs);
    }
    await runtime.stop(controllerLost ? { why: 'controller_lost', hard: true } : undefined);
    await runtime.shutdown();
    if (!controllerLost) send({ kind: 'released' });
    if (process.connected) process.disconnect();
  } catch (error) {
    hostLifecycle(config, 'origin_failed', { category: error.code || error.name });
    await runtime?.stop({ hard: true }).catch(() => {});
    await runtime?.shutdown().catch(() => {});
    throw error;
  } finally {
    audit.close(runtime?.summary());
  }
}

async function runSupervisor(config, hostAlive) {
  hostLifecycle(config, 'supervisor_started', { parentPid: process.ppid });
  process.on('exit', code => hostLifecycle(config, 'supervisor_exited', { code }));
  let signature;
  let lastStatus;
  const publish = status => {
    const message = JSON.stringify(status);
    if (message !== signature) {
      if (status.mode) writeStatus(config, message);
      console.log(message);
      signature = message;
      if (status.mode) lastStatus = status;
    }
  };
  const child = fork(__filename, ['origin', config.runId, config.approvalReference], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  hostLifecycle(config, 'origin_spawned', { originPid: child.pid });
  await watchOriginProcess(child, async (pid, released) => {
    if (hostAlive && !hostAlive()) throw integrity('Scheduled host was lost');
    const lock = path.join(config.directory, 'origin.lock');
    if (released && !fs.existsSync(lock)) { publish({ ...lastStatus, runId: config.runId, mode: 'released' }); return; }
    if (fs.existsSync(lock)) archiveExitedLock(config.directory, config.runId, pid);
    try { await runStaging(config, 'origin_exit', lastStatus, { hostAlive }); }
    catch (error) {
      hostLifecycle(config, 'staging_failed', { category: error.code || error.name });
      throw error;
    }
  }, publish, { hostAlive, lifecycle: (kind, fields) => hostLifecycle(config, kind, fields) });
}

if (require.main === module) {
  const [role, id, ref] = process.argv.slice(2);
  (async () => {
    if (role === 'scheduled-request' && process.argv.length === 3) return runScheduledRequest();
    const stagingOnly = role === 'staging' || role === 'recover';
    if ((stagingOnly && process.argv.length !== 4) ||
        (!stagingOnly && (process.argv.length !== 5 || !['supervisor', 'scheduled', 'origin'].includes(role)))) throw integrity('Explicit Stage 10 role required');
    const config = processConfig(id, ref, stagingOnly);
    const parentPid = process.ppid;
    const hostAlive = () => processAlive(parentPid);
    if (role === 'recover') return recoverHost(config, { hostAlive });
    if (stagingOnly) return runStaging(config, 'operator_staging');
    if (role === 'origin') return runOrigin(config);
    return runSupervisor(config, role === 'scheduled' ? hostAlive : undefined);
  })().catch(() => {
    console.error('Stage 10 launch gate or supervisor failed. Inspect the local state without retrying telemetry.');
    process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
}

module.exports = { watchOriginProcess, recoverHost };
