'use strict';

// LuminaGrid Phase 59 — Reliable Autonomous Production Runtime.
// Reuses the validated Phase 58B gateway, worker, store, cutoff, and Firebase
// bridges unchanged, while keeping hidden WMI detached staging persistence and
// supporting zero-admission ledger inspection for bounded pre-HTTP recovery.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { claimCutoff } = require('../phase58/pilot-cutoff.cjs');
const { PilotStore, binding } = require('../phase58b/pilot-store.cjs');
const { getReader, getWriter, openHeartbeatBridge, bridgeClient, bounded } = require('../phase58b/pilot-firebase.cjs');
const { startGateway } = require('../phase58b/pilot-gateway.cjs');
const { runWorker } = require('../phase58b/pilot-worker.cjs');
const { createCloudflaredMonitor } = require('./cloudflared-discovery.cjs');

const repo = path.resolve(__dirname, '../../..');
const runner = path.resolve(repo, 'backend/ingestion-phase22n/src/run-phase22n-ingress.cjs');
const [role, configPath] = process.argv.slice(2);
const exec = promisify(execFile);

function loadConfig(file) {
  const config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  assert.match(config.runId, /^[a-z0-9-]{8,64}$/);
  assert.ok(Number.isSafeInteger(config.port) && config.port > 0 && config.port <= 65535);
  config.directory = path.dirname(path.resolve(file));
  config.lease = path.join(config.directory, 'lease.json');
  config.stop = config.lease + '.stop';
  if (config.emulator) {
    assert.match(config.emulator.project, /^demo-[a-z0-9-]+$/);
    assert.ok(Number.isSafeInteger(config.emulator.port) && config.emulator.port > 0 && config.emulator.port !== config.port);
    assert.ok(path.resolve(config.ledgerPath).startsWith(config.directory + path.sep));
  } else {
    assert.equal(process.env.LUMINAGRID_PHASE59_APPROVED, '1', 'Live Phase 59 pilot requires explicit supervisor activation');
    assert.ok(!process.env.FIREBASE_DATABASE_EMULATOR_HOST && !process.env.FIREBASE_DATABASE_URL && !process.env.FIREBASE_SERVICE_ACCOUNT);
    assert.equal(config.port, 8443);
    const base = path.resolve(process.env.LOCALAPPDATA, 'LuminaGrid');
    const runtime = path.join(base, 'phase22n', 'runtime');
    assert.ok(config.directory.startsWith(path.join(base, 'phase59') + path.sep));
    assert.equal(config.ledgerPath, path.join(runtime, 'node1-ledger.sqlite'));
    assert.equal(config.hmacFile, path.join(runtime, 'node1-hmac.hex'));
    assert.equal(config.firebaseAuthFile, path.join(runtime, 'node1-firebase-auth.json'));
    assert.equal(config.readerCredential, path.join(base, 'credentials', 'luminagrid-workers-sa.json'));
    const lease = JSON.parse(fs.readFileSync(config.lease, 'utf8').replace(/^\uFEFF/, ''));
    assert.equal(lease.expiresAt - lease.startsAt, 1_800_000);
    assert.equal(lease.slots, 40);
    assert.equal(lease.runId, config.runId);
    if (role !== 'gateway') process.env.GOOGLE_APPLICATION_CREDENTIALS = config.readerCredential;
  }
  return config;
}

function makeContext(config) {
  const file = name => path.join(config.directory, name);
  const stopped = () => fs.existsSync(config.stop);
  const log = entry => fs.appendFileSync(file(role + '.jsonl'), JSON.stringify({
    utc: new Date().toISOString(), ...entry,
  }) + '\n');
  function stop(reason) {
    try { fs.writeFileSync(config.stop, JSON.stringify({ reason }), { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  function touch(name) {
    try { fs.utimesSync(file(name), new Date(), new Date()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; fs.writeFileSync(file(name), ''); }
  }
  const wall = () => Date.now();
  const monotonic = () => performance.now();
  const checkpoint = async () => { };
  checkpoint.now = wall;
  checkpoint.emulator = !!config.emulator;
  return { config, file, stopped, stop, touch, log, wall, monotonic, checkpoint };
}

function spawnRole(ctx, type, bridgeEnvironment = {}) {
  const env = { ...process.env };
  delete env.LUMINAGRID_ALLOW_LIVE_NODE1_WORKERS;
  delete env.LUMINAGRID_ALLOW_LIVE_NODE1_WRITES;
  if (type === 'gateway') {
    env.LUMINAGRID_ALLOW_LIVE_NODE1_WRITES = '1';
    delete env.GOOGLE_APPLICATION_CREDENTIALS;
    Object.assign(env, bridgeEnvironment);
  }
  if (type === 'workers') env.LUMINAGRID_ALLOW_LIVE_NODE1_WORKERS = '1';
  const fd = fs.openSync(ctx.file(type + '-process.log'), 'a');
  try {
    const child = spawn(process.execPath, [__filename, type, configPath], {
      cwd: repo, detached: false, windowsHide: true, stdio: ['ignore', fd, fd], env,
    });
    child.on('error', () => ctx.log({ event: 'child_spawn_error', role: type }));
    return child;
  } finally { fs.closeSync(fd); }
}

// Spawns hidden persistent staging outside the caller's Windows Job Object via
// WMI Win32_Process.Create with ShowWindow=0, surviving complete pilot tree exit.
async function restorePersistentStaging({ nodeExe = process.execPath, port = 8443, workDir = repo } = {}) {
  assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535);
  const psSingle = s => "'" + String(s).replace(/'/g, "''") + "'";
  const cmdLine = `"${nodeExe}" "${runner}" --mode staging --port ${port}`;
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    `$cmd = ${psSingle(cmdLine)}`,
    `$cwd = ${psSingle(workDir)}`,
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
    '$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $cwd; ProcessStartupInformation = $si }',
    'if ($res.ReturnValue -ne 0 -or -not $res.ProcessId) { throw ("Win32_Process.Create failed: " + $res.ReturnValue) }',
    'Write-Output $res.ProcessId',
  ].join('; ');
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    timeout: 8_000, windowsHide: true,
  });
  const pid = Number(stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 0, 'Invalid restored staging PID');

  const until = performance.now() + 10_000;
  while (performance.now() < until) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/v1/preview/node001`, {
        signal: AbortSignal.timeout(1500),
      });
      if (resp.ok) {
        const body = await resp.json();
        if (body && body.firebase_written === false) return pid;
      }
    } catch { }
    await delay(120);
  }
  return null;
}

const exited = child => child.exitCode !== null || child.signalCode !== null || !child.pid;
function recent(file, maxAge) {
  try {
    const age = Date.now() - fs.statSync(file).mtimeMs;
    return age >= -500 && age <= maxAge;
  } catch { return false; }
}

function openStore(ctx) {
  const store = new PilotStore(ctx.config.ledgerPath);
  if (ctx.config.emulator && !store.device(binding.deviceId)) {
    try { store.provision(binding); } catch (error) { if (!store.device(binding.deviceId)) throw error; }
  }
  return store;
}

async function launchGateway(ctx) {
  const store = openStore(ctx);
  let gateway;
  let writer;
  let reader;
  try {
    const cutoff = claimCutoff(ctx.config.lease, 'writer', { wall: ctx.wall, monotonic: ctx.monotonic });
    const key = Buffer.from(ctx.config.emulator ? 'ab'.repeat(32) : fs.readFileSync(ctx.config.hmacFile, 'ascii').trim(), 'hex');
    try {
      if (ctx.stopped()) throw new Error('Lease already stopped');
      store.assertNoLegacyPending();
      if (store.unfinished().length) throw new Error('Unsettled journal blocks startup');
      writer = getWriter(ctx.config, ctx.checkpoint);
      reader = bridgeClient();
      const beat = await reader.heartbeat();
      const ms = require('../../../backend/ingestion-phase7/src/protocol.cjs').utc(beat);
      assert.ok(Number.isFinite(ms) && ms >= store.confirmedFloor(), 'Heartbeat preflight failed');
      gateway = await startGateway({
        store, key, writer, reader, cutoff, clock: ctx.wall, runId: ctx.config.runId,
        port: ctx.config.port, onFailure: ctx.stop, log: ctx.log, checkpoint: ctx.checkpoint,
      });
      ctx.log({
        event: 'origin_ready', mode: 'phase59-autonomous', port: gateway.address.port,
        liveFirebaseWrites: !ctx.config.emulator
      });
      ctx.touch('gateway.ready');
      while (!ctx.stopped()) {
        ctx.touch('gateway.health');
        if (!recent(ctx.file('watchdog.health'), 6_000)) ctx.stop('watchdog_lost');
        const state = cutoff.state();
        if (state.closedReason === 'deadline') ctx.stop('deadline');
        if (state.closedReason === 'slot_limit' && store.unfinished().length === 0) ctx.stop('slot_limit');
        await delay(125);
      }
      cutoff.close('shutdown');
      ctx.log({ event: 'gateway_cutoff', ...cutoff.state() });
    } finally {
      if (gateway) await gateway.close();
      await writer?.close();
      key.fill(0);
    }
  } finally { store.close(); }
}

async function launchWorkers(ctx) {
  if (process.env.LUMINAGRID_ALLOW_LIVE_NODE1_WORKERS !== '1') throw new Error('Worker flag required');
  const cutoff = claimCutoff(ctx.config.lease, 'workers', { wall: ctx.wall, monotonic: ctx.monotonic });
  if (ctx.stopped()) throw new Error('Lease already stopped');
  const store = openStore(ctx);
  const reader = getReader(ctx.config);
  const heartbeat = setInterval(() => {
    ctx.touch('workers.health');
    if (!recent(ctx.file('watchdog.health'), 6_000)) ctx.stop('watchdog_lost');
  }, 100);
  try {
    ctx.touch('workers.ready');
    await runWorker({
      store, runId: ctx.config.runId, cutoff, db: reader.db, reader, clock: ctx.wall,
      checkpoint: ctx.checkpoint, onFailure: ctx.stop, log: ctx.log, pollMs: 200,
    });
    ctx.log({ event: 'worker_cutoff', ...cutoff.state() });
    while (!ctx.stopped()) await delay(50);
  } finally {
    clearInterval(heartbeat);
    await reader.close();
    store.close();
  }
}

async function waitChildren(children, timeout) {
  const until = performance.now() + timeout;
  while (children.some(child => !exited(child)) && performance.now() < until) await delay(45);
  const killed = children.filter(child => !exited(child));
  for (const child of killed) child.kill();
  const killUntil = performance.now() + 3_000;
  while (children.some(child => !exited(child)) && performance.now() < killUntil) await delay(45);
  return { forced: killed.length, alive: children.filter(child => !exited(child)).length };
}

async function checkHardware(ctx, cloudflaredMonitor) {
  if (ctx.config.emulator) return null;
  const [pnp, connector] = await Promise.allSettled([
    exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$p=@(Get-PnpDevice -PresentOnly -Class Ports | Where-Object { $_.FriendlyName -match '\\(COM8\\)$' -and $_.InstanceId -eq 'USB\\VID_10C4&PID_EA60\\0001' -and $_.Status -eq 'OK' }); if ($p.Count -ne 1) { exit 1 }"],
      { timeout: 2500, windowsHide: true }),
    cloudflaredMonitor.check().then(result => {
      if (!result || !result.ok) throw new Error(result?.reason || 'Tunnel unavailable');
      return result;
    }),
  ]);
  if (pnp.status !== 'fulfilled') throw new Error('com8_missing');
  if (connector.status !== 'fulfilled') {
    ctx.log({ event: 'cloudflare_ready_failed', reason: connector.reason?.message || 'connector_timeout' });
    throw new Error('connector_timeout');
  }
  return connector.value;
}

async function watch(ctx) {
  const settings = JSON.parse(fs.readFileSync(ctx.config.lease, 'utf8').replace(/^\uFEFF/, ''));
  fs.writeFileSync(ctx.file('watchdog.claimed'), String(process.pid), { flag: 'wx' });
  const deadline = ctx.monotonic() + settings.expiresAt - ctx.wall();
  const children = [];
  const cloudflaredMonitor = createCloudflaredMonitor({
    onEvent: evt => ctx.log(evt),
  });
  let bridge;
  let bridgeReader;
  let switched = false;
  try {
    await checkHardware(ctx, cloudflaredMonitor);
    if (!recent(ctx.file('supervisor.health'), 15_000) || ctx.wall() >= settings.expiresAt || ctx.stopped()) {
      throw new Error('supervisor_not_ready');
    }
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$c=@(Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue); if($c.Count -ne 1){exit 1}; $c[0].OwningProcess"],
      { timeout: 4_000, windowsHide: true });
    const pid = Number(stdout.trim());
    assert.equal(pid, ctx.config.stagingPid);
    if (ctx.stopped()) throw new Error('operator_stop');
    process.kill(pid);
    switched = true;
    await delay(600);

    bridgeReader = getReader(ctx.config);
    bridge = await openHeartbeatBridge(bridgeReader);
    ctx.touch('watchdog.health');
    children.push(spawnRole(ctx, 'gateway', bridge.env), spawnRole(ctx, 'workers'));
    const startup = performance.now() + 14_000;
    let lastHardware = -Infinity;
    while (!ctx.stopped()) {
      ctx.touch('watchdog.health');
      if (ctx.wall() >= settings.expiresAt || ctx.monotonic() >= deadline) { ctx.stop('deadline'); break; }
      if (!recent(ctx.file('supervisor.health'), 15_000)) { ctx.stop('supervisor_lost'); break; }
      if (children.some(exited)) { ctx.stop(exited(children[0]) ? 'gateway_exit' : 'worker_exit'); break; }
      const ready = ['gateway', 'workers'].every(name => fs.existsSync(ctx.file(name + '.ready')));
      if (performance.now() > startup &&
        (!ready || ['gateway', 'workers'].some(name => !recent(ctx.file(name + '.health'), 4000)))) {
        ctx.stop('child_unhealthy');
        break;
      }
      if (performance.now() - lastHardware > 1000) {
        await checkHardware(ctx, cloudflaredMonitor);
        lastHardware = performance.now();
      }
      await delay(150);
    }
  } catch (error) {
    ctx.stop(['com8_missing', 'connector_timeout', 'supervisor_not_ready'].includes(error.message) ? error.message : 'watchdog_failure');
  } finally {
    const result = await waitChildren(children, 15_000);
    await bridge?.close();
    await bridgeReader?.close().catch(() => { });
    let stagingPid = switched ? null : ctx.config.stagingPid;
    let unresolved = [];
    let recoveryError = false;
    if (switched) {
      if (result.alive) recoveryError = true;
      else {
        try {
          stagingPid = await restorePersistentStaging({ nodeExe: process.execPath, port: ctx.config.port, workDir: repo });
          if (!stagingPid) recoveryError = true;
        } catch { recoveryError = true; }
        let reader;
        let store;
        try {
          store = openStore(ctx);
          reader = getReader(ctx.config);
          unresolved = await bounded(() => store.reconcile(id => reader.pair(id)), 9_000);
        } catch { recoveryError = true; }
        finally {
          await reader?.close().catch(() => { });
          store?.close();
        }
      }
    }
    const maxDisarm = performance.now() + 30_000;
    while (!fs.existsSync(ctx.file('device-disarmed.json')) && performance.now() < maxDisarm &&
      recent(ctx.file('supervisor.health'), 15_000)) await delay(100);
    const disarmedDoc = fs.existsSync(ctx.file('device-disarmed.json'))
      ? JSON.parse(fs.readFileSync(ctx.file('device-disarmed.json'), 'utf8'))
      : null;
    const closeout = {
      stop: JSON.parse(fs.readFileSync(ctx.config.stop, 'utf8')).reason,
      stagingPid,
      stagingDetachedViaWmi: true,
      forcedProcesses: result.forced,
      liveChildren: result.alive,
      unresolved,
      reconciliationError: recoveryError,
      gprsDisarmVerified: Boolean(disarmedDoc?.gprsDisarmed),
      smsDisarmVerified: Boolean(disarmedDoc?.smsDisarmed),
    };
    ctx.log({ event: 'pilot_closeout', ...closeout });
    fs.writeFileSync(ctx.file('closeout.json'), JSON.stringify(closeout, null, 2) + '\n');
  }
}

if (require.main === module) (async () => {
  const ctx = makeContext(loadConfig(configPath));
  if (role === 'gateway') await launchGateway(ctx);
  else if (role === 'workers') await launchWorkers(ctx);
  else if (role === 'watchdog') await watch(ctx);
  else throw new Error('Unknown pilot role');
})().catch(error => {
  console.error(error.code || error.name, /scope mismatch/.test(error.message) ? error.message : 'Pilot process failed');
  process.exitCode = 1;
});

module.exports = { restorePersistentStaging };
