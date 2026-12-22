'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { readLiveApproval } = require('./live-approval.cjs');
const { startLiveStage10, startSecureStaging, archiveExitedLock } = require('./pilot-runtime-stage10.cjs');
const { credentialPaths, loadRegistry } = require('./production-readiness.cjs');
const { integrity } = require('./stage10-store.cjs');

const heartbeatEveryMs = 250;
const ownerStartMs = 65_000;
const ownerSilenceMs = 5_000;

function writeStatus(config, message) {
  const output = path.join(config.directory, `${config.runId}.status.json`);
  const temporary = `${output}.${process.pid}.tmp`;
  try { fs.writeFileSync(temporary, message, { flag: 'wx' }); fs.renameSync(temporary, output); }
  catch { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

async function watchOriginProcess(child, restore, report, { startMs = ownerStartMs, silenceMs = ownerSilenceMs } = {}) {
  const pid = child.pid;
  if (!Number.isInteger(pid) || pid === process.pid) throw integrity('Independent Windows origin process required');
  const started = performance.now();
  let recent = started;
  let ready = false;
  let released = false;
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
    if ((!ready && now - started >= startMs) || (ready && now - recent >= silenceMs)) child.kill('SIGKILL');
  }, heartbeatEveryMs);
  try {
    const [code] = await once(child, 'exit');
    return restore(pid, code === 0 && released);
  } finally {
    clearInterval(watchdog);
    child.off('message', status);
  }
}

function processConfig(runId, ref, stagingOnly) {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA ||
      ['FIREBASE_DATABASE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_DATABASE_URL', 'FIREBASE_SERVICE_ACCOUNT',
        'GOOGLE_APPLICATION_CREDENTIALS', 'GCLOUD_PROJECT', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED']
        .some(name => process.env[name])) throw integrity('An isolated Windows credential environment is required');
  const base = path.join(process.env.LOCALAPPDATA, 'LuminaGrid');
  if (!/^stage10-[a-z0-9-]{4,39}$/.test(runId || '')) throw integrity('Invalid run identity');
  const approval = stagingOnly ? { directory: path.join(base, 'phase60-stage10') } : readLiveApproval(base, runId, ref);
  return { base, runId, approvalReference: ref, releaseFile: path.join(approval.directory, `${runId}.release`), ...approval };
}

async function runStaging(config, why, previous = {}) {
  if (fs.existsSync(config.releaseFile)) throw integrity('Staging release marker already exists');
  const staged = await startSecureStaging(loadRegistry(credentialPaths(config.base)), config.directory, config.runId);
  const status = { ...previous, runId: config.runId, mode: 'staging', reason: why, reconcileReadOnly: why === 'origin_exit',
    workersRunning: false, telemetryRunning: 0, settled: true };
  const publish = value => { const message = JSON.stringify(value); writeStatus(config, message); console.log(message); };
  publish(status);
  try { while (!fs.existsSync(config.releaseFile)) await delay(heartbeatEveryMs); }
  finally { await staged.close(); }
  publish({ ...status, mode: 'released' });
}

async function runOrigin(config) {
  if (!process.connected) throw integrity('A parent supervisor is required');
  const send = message => { if (process.connected) process.send(message, error => { if (error && process.connected) process.disconnect(); }); };
  let runtime;
  let controllerLost = false;
  let lastStatus;
  const report = status => {
    if (!controllerLost) { send({ kind: 'heartbeat', status }); return; }
    const document = JSON.stringify(status);
    if (document !== lastStatus) { writeStatus(config, document); lastStatus = document; }
  };
  process.on('disconnect', () => {
    controllerLost = true;
    if (runtime) void runtime.stop({ why: 'controller_lost', hard: true }).catch(() => {});
  });
  runtime = await startLiveStage10({ ...config, controllerAlive: () => !controllerLost && process.connected,
    log: event => { if (event.kind === 'emergency_cutoff' || event.kind === 'staging_restored') send({ kind: 'heartbeat', status: event }); } });
  send({ kind: 'ready', status: runtime.summary() });
  try {
    while (!fs.existsSync(config.releaseFile)) {
      report(runtime.summary());
      await delay(heartbeatEveryMs);
    }
    await runtime.stop();
    await runtime.shutdown();
    if (controllerLost) report({ ...runtime.summary(), mode: 'released' });
    send({ kind: 'released' });
    if (process.connected) process.disconnect();
  } catch (error) {
    await runtime.stop({ hard: true }).catch(() => {});
    await runtime.shutdown().catch(() => {});
    throw error;
  }
}

async function runSupervisor(config) {
  let signature;
  let lastStatus;
  const publish = status => {
    const message = JSON.stringify(status);
    if (message !== signature) {
      writeStatus(config, message);
      console.log(message);
      signature = message;
      if (status.mode) lastStatus = status;
    }
  };
  const child = fork(__filename, ['origin', config.runId, config.approvalReference], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  await watchOriginProcess(child, async (pid, released) => {
    const lock = path.join(config.directory, 'origin.lock');
    if (released && !fs.existsSync(lock)) { publish({ ...lastStatus, runId: config.runId, mode: 'released' }); return; }
    if (fs.existsSync(lock)) archiveExitedLock(config.directory, config.runId, pid);
    await runStaging(config, 'origin_exit', lastStatus);
  }, publish);
}

if (require.main === module) {
  const [role, id, ref] = process.argv.slice(2);
  (async () => {
    const stagingOnly = role === 'staging';
    if ((stagingOnly && process.argv.length !== 4) ||
        (!stagingOnly && (process.argv.length !== 5 || !['supervisor', 'origin'].includes(role)))) throw integrity('Explicit Stage 10 role required');
    const config = processConfig(id, ref, stagingOnly);
    if (stagingOnly) return runStaging(config, 'operator_staging');
    if (role === 'origin') return runOrigin(config);
    return runSupervisor(config);
  })().catch(() => {
    console.error('Stage 10 launch gate or supervisor failed. Inspect the local state without retrying telemetry.');
    process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
}

module.exports = { watchOriginProcess };
