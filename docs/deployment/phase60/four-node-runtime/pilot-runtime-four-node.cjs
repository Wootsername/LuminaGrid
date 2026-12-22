'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createNodeRegistry, isOrderedPhysicalSidSet } = require('../multi-node-registry.cjs');
const { startMultiNodeGateway } = require('../multi-node-gateway.cjs');
const { openEmulator, ORIGIN_PORT } = require('../stage10-runtime/emulator-firebase.cjs');
const { Stage10Store, LIMITS, OPERATING_LIMITS, integrity } = require('./four-node-store.cjs');
const { qualifyReceipt } = require('../stage10-runtime/stage10-workers.cjs');
const { heartbeatState } = require('../../../../backend/fault-service.js');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');

const AUTHORIZED = Object.freeze(['1', '2', '3', '4']);

function openLock(directory, runId) {
  const file = path.join(directory, 'origin.lock');
  const owner = JSON.stringify({ pid: process.pid, runId, token: randomUUID() });
  const fd = fs.openSync(file, 'wx');
  try { fs.writeFileSync(fd, owner); } finally { fs.closeSync(fd); }
  const ours = () => {
    try { return fs.readFileSync(file, 'utf8') === owner; }
    catch { return false; }
  };
  return { ours, close() {
    if (!ours()) throw integrity('Stage 10 origin lock changed');
    fs.unlinkSync(file);
  } };
}

function verifyInputs({ mode, runId, directory, entries, history, recovery, activeSids, operating }) {
  if (mode !== 'emulator' || !/^[a-z0-9-]{8,48}$/.test(runId) || ![undefined, 'verify', 'resume'].includes(recovery)) {
    throw integrity('Stage 10 launch accepts only explicit offline emulator mode');
  }
  if (!Array.isArray(entries) || entries.length !== AUTHORIZED.length || !AUTHORIZED.every(sid => entries.some(n => n.sid === sid)) ||
      !entries.every(n => n.expectedUid === `synthetic-stage10-${n.sid}`)) throw integrity('Stage 10 synthetic allowlist mismatch');
  if (!path.isAbsolute(directory) || !fs.statSync(directory).isDirectory()) throw integrity('Dedicated absolute Stage 10 directory required');
  if (!Array.isArray(history) || !history.every(s => typeof s.file === 'string' && s.file !== path.join(directory, 'four-node.sqlite'))) {
    throw integrity('Separate historical snapshots required');
  }
  const selected = activeSids || AUTHORIZED;
  if (!isOrderedPhysicalSidSet(selected) ||
      (operating ? !!recovery : !['1,2,3,4', '3,4', '4'].includes(selected.join(',')))) {
    throw integrity('Unsupported four-node active SID scope');
  }
  const historyRegistry = createNodeRegistry(entries);
  const registry = selected.length === AUTHORIZED.length ? historyRegistry :
    createNodeRegistry(entries.filter(entry => selected.includes(entry.sid)));
  const limits = operating ? OPERATING_LIMITS : selected.length === AUTHORIZED.length ? LIMITS :
    selected.length === 1 ? { ...LIMITS, perNode: 1, total: 1 } : { ...LIMITS, total: 4 };
  return { registry, historyRegistry, limits };
}

async function startStage10(options) {
  const { registry, historyRegistry, limits } = verifyInputs(options);
  return startUsing({ ...options, historyRegistry, limits }, registry, () => openEmulator(options.emulatorPort));
}

function operatingAdmission(_node, row, _admitted, previous) {
  if (protocol.utc(row.timestamp) - previous() < 15_000) protocol.deny('operating_cadence', 429);
}

async function startUsing(options, registry, openFirebase) {
  const { runId, directory, history, recovery, clock = Date.now, monotonic = () => performance.now(),
    checkpoint = async () => {}, log = () => {}, controllerAlive = () => true,
    beforeBind = () => {}, limit, limits = LIMITS, historyRegistry = registry, traceHttp = false, port = ORIGIN_PORT } = options;
  const operating = limits.admissionMs === null;
  const monitoredSids = operating ? AUTHORIZED : registry.sids();
  let release;
  let store;
  let firebase;
  let gateway;
  let timer;
  let connectivityTimer;
  let connectivityBusy = false;
  let heartbeatTimeoutMinutes;
  let alarm;
  let running;
  let closing;
  let reason = 'startup';
  let emergency = false;
  let lease;
  let drain;
  let ownedRun = false;
  let settled = false;
  let finalStatus;
  const reserved = new Map();
  const recoveryChecked = [];
  const connectivity = new Map();
  const cancellation = new AbortController();
  const event = (kind, fields = {}) => log({ at: new Date(clock()).toISOString(), runId, kind, ...fields });
  const emergencyFile = path.join(directory, `${runId}.emergency`);
  const stopFile = path.join(directory, `${runId}.stop`);
  const timedOut = bound => clock() >= bound.wall || monotonic() >= bound.mono;

  function closeAdmission(why, cutoff = false) {
    const transition = !reason || reason === 'startup';
    if (transition) {
      reason = why;
      drain = { wall: Math.min(lease?.wall ?? clock(), clock()) + limits.drainMs,
        mono: Math.min(lease?.mono ?? monotonic(), monotonic()) + limits.drainMs };
      event('staging_restored', { reason });
      alarm = setTimeout(refresh, Math.max(1, Math.min(drain.wall - clock(), drain.mono - monotonic())));
    }
    function enforceEmergency(cause) {
      emergency = true;
      cancellation.abort(integrity(cause));
      firebase?.db.goOffline();
      event('emergency_cutoff', { reason: cause });
    }
    const hardTransition = cutoff && !emergency;
    if (hardTransition) enforceEmergency(why);
    if (ownedRun && (transition || hardTransition)) {
      try { store.stop(runId, clock(), emergency); }
      catch { if (!emergency) enforceEmergency('stop_state_unavailable'); }
    }
  }

  function refresh() {
    if (settled) return;
    if (ownedRun) {
      if (!release.ours() || !controllerAlive() || fs.existsSync(emergencyFile)) closeAdmission('emergency_marker_or_lock_lost', true);
      else if (!reason && fs.existsSync(stopFile)) closeAdmission('operator_stop');
      else if (!reason && lease && timedOut(lease)) closeAdmission('admission_deadline');
      else if (drain && timedOut(drain)) closeAdmission('worker_drain_deadline', true);
    }
  }

  const cutoff = {
    state() { refresh(); return { closedReason: reason }; },
    close(why) { closeAdmission(why); },
    reserve(node) {
      refresh();
      if (reason || reserved.has(node.sid)) protocol.deny('admission_closed', 503);
      const grant = {
        sid: node.sid,
        started: false,
        startOperation() {
          refresh();
          if (reason || reserved.get(node.sid) !== grant || grant.started) throw new Error('Telemetry grant is closed');
          grant.started = true;
        },
        isOpen() { return reserved.get(node.sid) === grant; },
        finish() { reserved.delete(node.sid); },
      };
      reserved.set(node.sid, grant);
      return grant;
    },
  };

  function gatewayLog(record) {
    if (record.event === 'writer_admitted') {
      const grant = reserved.get(record.sid);
      if (!grant) throw integrity('Gateway reservation missing');
      grant.intent = { device_id: record.deviceId, request_id: record.requestId };
    }
    if (!operating && record.event === 'receipt_confirmed' && store.count(runId) === limits.total && reserved.size === 0) closeAdmission('admission_count');
    event('gateway', record);
  }

  function summary() {
    if (finalStatus) return { ...finalStatus, workersRunning: Boolean(running), telemetryRunning: reserved.size };
    refresh();
    const receipts = store.summary(runId, operating ? 20 : null);
    return { runId, mode: reason ? 'staging' : 'admitting', reason, emergency, settled, workersRunning: Boolean(running),
      telemetryRunning: reserved.size, admitted: operating ? store.count(runId) : receipts.length,
      qualified: operating ? store.qualifiedCount(runId) : receipts.filter(r => r.worker === 'DONE' && r.proof).length,
      unresolved: store.unfinishedAll().length,
      ...(operating && { activeSids: registry.sids() }),
      bySid: Object.fromEntries(monitoredSids.map(sid => [sid, {
        admitted: store.count(runId, sid), halted: store.isHalted(runId, sid) || null,
        connectivity: connectivity.get(sid) || { state: 'UNKNOWN', observedUtc: null },
      }])), receipts };
  }

  async function sampleConnectivity() {
    if (connectivityBusy || settled) return;
    connectivityBusy = true;
    try {
      await Promise.all(monitoredSids.map(async sid => {
        try {
          const lastSeen = await firebase.heartbeat(sid);
          connectivity.set(sid, { state: heartbeatState({ last_seen: lastSeen }, heartbeatTimeoutMinutes, clock()),
            lastSeen: lastSeen ?? null, observedUtc: new Date(clock()).toISOString() });
        } catch {
          connectivity.set(sid, { state: 'UNKNOWN', observedUtc: new Date(clock()).toISOString() });
        }
      }));
    } finally { connectivityBusy = false; }
  }

  async function workOnce(readOnly) {
    refresh();
    if ((!readOnly && emergency) || settled) return false;
    const entry = store.takeWorker(runId, !!recovery, recoveryChecked);
    if (!entry) return false;
    if (recovery) recoveryChecked.push(entry.seq);
    let sharedTouched = false;
    const gate = {
      readOnly, now: clock, touchShared: () => { sharedTouched = true; },
      check() { refresh(); if (emergency || settled) throw new Error('Worker write gate closed'); },
    };
    event('worker_start', { sid: entry.sid, seq: entry.seq, readOnly });
    try {
      const node = registry.bySid(entry.sid);
      if (!node || node.deviceId !== entry.device_id || node.streetlightId !== entry.row.streetlight_id) throw integrity('Unbound worker receipt');
      if (!readOnly) await checkpoint('before-worker', { sid: entry.sid, seq: entry.seq });
      const proof = await qualifyReceipt({ entry, store, firebase, gate, signal: cancellation.signal, checkpoint });
      event(proof ? 'worker_verified' : 'worker_unverified', { sid: entry.sid, seq: entry.seq, proof });
      return true;
    } catch (error) {
      store.halt(runId, entry.sid, 'worker_unverified');
      event('worker_failed', { sid: entry.sid, seq: entry.seq, category: error.code || error.name,
        ...(options.mode === 'emulator' && { detail: error.message }) });
      if (error.code === 'GLOBAL_SECURITY_VIOLATION' || error.code === 'NODE_WRITE_SCOPE_VIOLATION' ||
          error.message?.startsWith(`NODE${entry.sid}_WRITE_SCOPE_VIOLATION`) || sharedTouched) {
        closeAdmission('shared_worker_integrity', true);
      }
      return true;
    }
  }

  function pump(readOnly = false) {
    if (!running) running = workOnce(readOnly).finally(() => { running = null; });
    return running;
  }

  async function reconcile() {
    for (const node of registry.list()) await store.reconcileDevice(node, firebase.pair);
    return summary();
  }

  function stop({ why = 'operator_stop', hard = false } = {}) {
    if (settled) return Promise.resolve(finalStatus);
    closeAdmission(why, hard);
    if (!closing) closing = (async () => {
      while (reserved.size || running) {
        refresh();
        if (drain && timedOut(drain)) break;
        await delay(20);
      }
      if (!recovery) {
        while (!emergency && await pump()) { /* Drain the FIFO one receipt at a time. */ }
      }
      refresh();
      await reconcile();
      settled = true;
      clearInterval(timer);
      clearInterval(connectivityTimer);
      clearTimeout(alarm);
      finalStatus = summary();
      return finalStatus;
    })();
    return closing;
  }

  async function shutdown() {
    try { await stop(); }
    finally {
      clearInterval(timer);
      clearInterval(connectivityTimer);
      clearTimeout(alarm);
      await gateway.close();
      if (running) await running;
      await firebase.close();
      store.close();
      registry.zeroSecrets();
      release.close();
    }
  }

  try {
    release = openLock(directory, runId);
    const ledgerFile = path.join(directory, 'four-node.sqlite');
    if (fs.existsSync(ledgerFile) && !fs.lstatSync(ledgerFile).isFile()) throw integrity('Stage 10 ledger is not a regular file');
    store = new Stage10Store(ledgerFile, limits);
    store.provisionNodes(registry);
    const imported = store.importHistory(history, historyRegistry);
    if (historyRegistry !== registry) historyRegistry.zeroSecrets();
    firebase = await openFirebase();
    await firebase.verifyRegistry(registry);
    heartbeatTimeoutMinutes = await firebase.read('system_config/heartbeat_timeout_minutes');
    if (!Number.isFinite(Number(heartbeatTimeoutMinutes)) || Number(heartbeatTimeoutMinutes) <= 0) {
      throw integrity('Invalid heartbeat timeout configuration');
    }
    await sampleConnectivity();
    if (registry.sids().some(sid => connectivity.get(sid)?.state === 'UNKNOWN')) {
      throw integrity('Initial connectivity read failed');
    }
    const protectedReadings = recovery ? null : store.importExistingReadings(registry, Object.fromEntries(await Promise.all(
      registry.sids().map(async sid => [sid, await firebase.read(`sensor_reading/${sid}`)]))));
    const writersBySid = new Map(registry.list().map(node => [node.sid, firebase.writer(node,
      grant => store.markSent(grant.intent), cancellation.signal, checkpoint)]));
    beforeBind();
    gateway = await startMultiNodeGateway({ registry, store, writersBySid, reader: firebase, cutoff, runId, port, clock,
      checkpoint: (kind, sid) => checkpoint(kind, { sid }), log: gatewayLog, traceHttp,
      onGlobalFailure: () => closeAdmission('shared_gateway_integrity', true),
      onNodeFailure(node, why) {
        store.halt(runId, node.sid, why);
        // Reconcile only after the gateway settles the failed reservation. No replacement dispatch.
      },
    });
    if (recovery) {
      const existing = store.lookupRun(runId);
      if (!existing) throw integrity('Unknown Stage 10 recovery run');
      ownedRun = true;
      lease = { wall: existing.started + limits.admissionMs, mono: monotonic() + existing.started + limits.admissionMs - clock() };
      closeAdmission('recovery', Boolean(existing.emergency));
      await reconcile();
      if (recovery === 'resume' && (existing.stopped !== null || fs.existsSync(emergencyFile))) {
        throw integrity('Worker resume requires a crashed emulator run without a recorded cutoff');
      }
      while (await pump(recovery === 'verify')) { /* Reconcile journals without re-dispatching telemetry. */ }
      await stop();
    } else {
      const started = clock();
      if (fs.existsSync(emergencyFile) || fs.existsSync(stopFile) || !controllerAlive()) throw integrity('Admission cancelled before startup');
      store.begin(runId, started);
      ownedRun = true;
      if (!operating) lease = { wall: started + limits.admissionMs, mono: monotonic() + limits.admissionMs };
      const admissionPolicy = operating ? operatingAdmission : limit;
      if (admissionPolicy) {
        store.beforeAdmit = (node, row, admitted) => admissionPolicy(node, row, admitted,
          () => store.confirmedFloor(node.deviceId));
      }
      reason = null;
      connectivityTimer = setInterval(() => { void sampleConnectivity(); }, 5000);
      timer = setInterval(() => {
        refresh();
        if (reason) { void stop().catch(() => closeAdmission('reconciliation_failed', true)); return; }
        void pump().catch(() => closeAdmission('worker_supervisor_failed', true));
      }, 50);
    }
    return { address: gateway.address, summary, stop, shutdown, imported, protectedReadings };
  } catch (error) {
    clearInterval(timer);
    clearInterval(connectivityTimer);
    clearTimeout(alarm);
    if (gateway) await gateway.close();
    await firebase?.close();
    store?.close();
    registry.zeroSecrets();
    if (historyRegistry !== registry) historyRegistry.zeroSecrets();
    release?.close();
    throw error;
  }
}

if (require.main === module) {
  console.error('Use the four-node launcher. Direct origin execution is prohibited.');
  process.exitCode = 1;
}

async function watchStage10Origin(options, originProcess) {
  const { registry, historyRegistry } = verifyInputs(options);
  registry.zeroSecrets();
  if (historyRegistry !== registry) historyRegistry.zeroSecrets();
  const pid = originProcess.pid;
  if (!Number.isInteger(pid) || pid === process.pid) throw integrity('An independent Stage 10 origin process is required');
  await once(originProcess, 'exit');
  archiveExitedLock(options.directory, options.runId, pid);
  return startStage10({ ...options, recovery: 'verify' });
}

function archiveExitedLock(directory, runId, pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) throw integrity('Invalid origin PID');
  const file = path.join(directory, 'origin.lock');
  if (!fs.lstatSync(file).isFile()) throw integrity('Unexpected origin lock type');
  const ownership = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (ownership.pid !== pid || ownership.runId !== runId || !/^[a-f0-9-]{36}$/.test(ownership.token)) {
    throw integrity('Origin lock does not belong to the exited process');
  }
  try { process.kill(pid, 0); }
  catch (error) {
    if (error.code !== 'ESRCH') throw error;
    fs.renameSync(file, path.join(directory, `origin-${ownership.token}.crashed.lock`));
    return;
  }
  throw integrity('Recorded origin PID is still running');
}

async function startLiveStage10({ base, runId, approvalReference, controllerAlive, log }) {
  if (!controllerAlive()) throw integrity('Live origin requires its controller');
  const { readLiveApproval } = require('./live-approval-four-node.cjs');
  const { audit, credentialPaths, loadRegistry } = require('./production-readiness-four-node.cjs');
  const { openProductionFirebase } = require('./production-firebase-four-node.cjs');
  const { classifyHardwareState } = require('../../../../backend/fault-service.js');
  const { MAX_ENERGY_GAP_MS } = require('../../../../backend/energy-service.js');
  const approval = readLiveApproval(base, runId, approvalReference);
  const readiness = await audit(base, approval.operating ? approval.activeSids : undefined);
  if (!readiness.pass) throw integrity('Four-node Firebase readiness failed before origin startup');
  const releaseFile = path.join(approval.directory, `${runId}.release`);
  const files = credentialPaths(base);
  const noIncumbent = () => {
    for (const source of [path.join(base, 'phase59', 'active-session.json'), path.join(base, 'phase60-stage8', 'origin.lock'),
      path.join(base, 'phase60-stage10', 'origin.lock')]) {
      if (fs.existsSync(source)) throw integrity('An existing runtime owns the production origin');
    }
  };
  noIncumbent();
  const historyRegistry = loadRegistry(files);
  const registry = approval.activeSids.length === AUTHORIZED.length ? historyRegistry : createNodeRegistry(historyRegistry.list()
    .filter(node => approval.activeSids.includes(node.sid))
    .map(node => ({ sid: node.sid, expectedUid: node.expectedUid, hmacKey: node.hmacKey })));
  return startUsing({
    runId, directory: approval.directory, history: approval.history, log, traceHttp: true,
    historyRegistry, limits: approval.limits,
    controllerAlive: () => controllerAlive() && (approval.operating || Date.now() < approval.expires) && !fs.existsSync(releaseFile),
    beforeBind() { noIncumbent(); readLiveApproval(base, runId, approvalReference); },
    limit(node, row, admitted, previous) {
      if (classifyHardwareState(row) !== 'NORMAL') protocol.deny('healthy_night_required', 422);
      if (admitted && protocol.utc(row.timestamp) - previous() > MAX_ENERGY_GAP_MS) protocol.deny('second_sample_gap', 422);
    },
  }, registry, () => openProductionFirebase(files, registry));
}

async function startSecureStaging(registry, directory, runId, { traceHttp = false, log, port = ORIGIN_PORT } = {}) {
  let lock;
  let store;
  try {
    lock = openLock(directory, runId);
    const stagingFile = path.join(directory, `${runId}-staging.sqlite`);
    if (fs.existsSync(stagingFile) && !fs.lstatSync(stagingFile).isFile()) throw integrity('Staging ledger is not a regular file');
    store = new Stage10Store(stagingFile);
    store.provisionNodes(registry);
    const writersBySid = new Map(registry.sids().map(sid => [sid, { dispatch() { throw integrity('Staging cannot dispatch'); } }]));
    const gateway = await startMultiNodeGateway({ registry, store, runId, port, writersBySid, traceHttp, log,
      cutoff: { state: () => ({ closedReason: 'staging' }), close() {} } });
    return { port: gateway.address.port, async close() {
      try { await gateway.close(); }
      finally { store.close(); registry.zeroSecrets(); lock.close(); }
    } };
  } catch (error) {
    store?.close();
    registry.zeroSecrets();
    lock?.close();
    throw error;
  }
}

module.exports = { startStage10, startFourNode: startStage10, watchStage10Origin, archiveExitedLock,
  startLiveStage10, startLiveFourNode: startLiveStage10, startSecureStaging };
