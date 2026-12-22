'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { Engine } = require('../../../../backend/ingestion-phase7/src/engine.cjs');
const { Ledger } = require('../../../../backend/ingestion-phase7/src/ledger.cjs');
const { createPhase22nIngressServer } = require('../../../../backend/ingestion-phase22n/src/phase22n-https-ingress.cjs');
const { classifyHardwareState } = require('../../../../backend/fault-service.js');
const { MAX_ENERGY_GAP_MS } = require('../../../../backend/energy-service.js');
const { createNodeRegistry } = require('../multi-node-registry.cjs');
const { prepareNodeUpdate } = require('../multi-node-write-guard.cjs');
const { QualificationStore, SID, DEVICE, WINDOW_MS, DRAIN_MS, LIMITS } = require('./qualification-store.cjs');
const { integrity, openTrustedFirebase, openDeviceWriter, readQualificationSnapshot } = require('./qualification-firebase.cjs');
const { processReceipt, recoverWorkerProof } = require('./qualification-workers.cjs');

const DISABLED = Object.freeze({ status: 403, body: { code: 'staging_telemetry_disabled' } });
const UNCONFIRMED = Object.freeze({ status: 503, body: { code: 'commit_not_confirmed' } });
const STARTUP_MS = 30_000;
const RECONCILE_MS = 20_000;
const ORIGIN_PORT = 8443;

function createSession({ store, registry, run, writer, db, reader, readControl = () => null, clock = Date.now,
  monotonic = () => performance.now(), checkpoint = async () => {}, report = () => {}, healthyOnly = false }) {
  const node = registry.bySid(SID);
  if (!node || node.deviceId !== DEVICE || registry.list().length !== 1) throw integrity('Qualification admits only Node 2');
  const binding = store.device(DEVICE);
  if (!binding || binding.active !== 1 || binding.sid !== SID || binding.logical_node !== node.logicalNode ||
      binding.key_id !== node.keyId || binding.version !== node.version) throw integrity('Invalid Node 2 ledger binding');
  const engine = new Engine({ ledger: store, secrets: registry.secretLookup(), clock });
  const deadline = monotonic() + (run.ends_at - clock());
  const abort = new AbortController();
  let draining;
  let stopped;
  let writerTask;
  let workerTask;
  let finalTask;

  function close(reason, emergency = false) {
    if (!draining) {
      const remaining = Math.max(0, Math.min(run.ends_at - clock(), deadline - monotonic()));
      draining = { reason, wall: clock() + DRAIN_MS, mono: monotonic() + DRAIN_MS,
        lastWall: clock() + remaining + DRAIN_MS, lastMono: deadline + DRAIN_MS };
      report({ event: 'admission_closed', reason });
    }
    if (emergency && !stopped) {
      stopped = reason;
      abort.abort();
      db.goOffline?.();
      report({ event: 'emergency_cutoff', reason });
    }
  }

  function refresh() {
    const control = readControl();
    if (control) close(control, control !== 'operator_drain');
    if (clock() >= run.ends_at || monotonic() >= deadline) close('deadline');
    if (draining && (clock() >= Math.min(draining.wall, draining.lastWall) ||
        monotonic() >= Math.min(draining.mono, draining.lastMono))) close('drain_timeout', true);
  }

  function canAdmit() { refresh(); return !draining && !stopped; }

  async function handle(meta, raw) {
    try {
      if (meta.deviceId !== DEVICE) return { status: 403, body: { code: 'node_not_authorized' } };
      const identity = await engine.authenticate(meta, raw);
      const payload = protocol.parseBody(raw);
      if (String(payload.row.streetlight_id) !== SID) protocol.deny('cross_node_denied', 403);
      if (healthyOnly && classifyHardwareState(payload.row) !== 'NORMAL') protocol.deny('healthy_night_required', 422);
      const existing = store.request(DEVICE, meta.requestId);
      if (existing) {
        if (existing.digest !== payload.digest) protocol.deny('idempotency_conflict', 409);
        if (existing.state === 'COMPLETE') return engine.status(existing, true);
        protocol.deny('node_unsettled', 503);
      }
      if (!canAdmit()) return DISABLED;
      if (writerTask || store.unfinishedForDevice(DEVICE).length) protocol.deny('node_busy', 503);
      const operation = async () => {
        try {
          const heartbeat = await reader.heartbeat(SID);
          const previous = protocol.utc(heartbeat);
          const timestamp = protocol.utc(payload.row.timestamp);
          const floor = store.confirmedFloor(DEVICE);
          if (!Number.isFinite(previous) || previous < floor) throw integrity('Authoritative heartbeat regressed or is unavailable');
          if (healthyOnly && store.admissionCount(run.id) > 0 && previous !== floor) throw integrity('Unexpected SID 2 heartbeat writer');
          if (timestamp <= previous) protocol.deny('non_monotonic_timestamp', 422);
          if (healthyOnly && store.admissionCount(run.id) > 0 && timestamp - previous > MAX_ENERGY_GAP_MS) {
            close('second_sample_gap');
            return { status: 422, body: { code: 'second_sample_gap' } };
          }
          if (!canAdmit()) return DISABLED;
          if (store.admissionCount(run.id) >= LIMITS.telemetry) {
            close('slot_limit');
            return DISABLED;
          }
          const changes = prepareNodeUpdate(SID, payload.row, heartbeat);
          const { record } = store.admit(node, meta, payload, identity, clock(), run.id, () => undefined);
          const entry = store.getReceipt(DEVICE, meta.requestId);
          await checkpoint('telemetry-intent', SID);
          await writer.dispatch(SID, changes, () => {
            if (!canAdmit()) throw new Error('Admission is closed');
            store.reserveOperation(entry, 'telemetry', 'PATCH /');
          }, abort.signal);
          await checkpoint('telemetry-ack', SID);
          store.confirm(record);
          report({ event: 'receipt_confirmed', requestId: entry.request_id, readingId: payload.row.reading_id, sid: SID });
          if (store.admissionCount(run.id) === LIMITS.telemetry) close('slot_limit');
          return engine.status(store.request(DEVICE, meta.requestId));
        } catch (error) {
          if (error instanceof protocol.Rejection) return { status: error.status, body: { code: error.code } };
          close(error.code === 'GLOBAL_SECURITY_VIOLATION' ? 'shared_integrity' : 'telemetry_unconfirmed', true);
          return UNCONFIRMED;
        }
      };
      writerTask = operation();
      try { return await writerTask; } finally { writerTask = null; }
    } catch (error) {
      if (error instanceof protocol.Rejection) return { status: error.status, body: { code: error.code } };
      close('shared_integrity', true);
      return UNCONFIRMED;
    }
  }

  function workerGate(entry) {
    function check() {
      refresh();
      if (stopped) throw new Error('Worker writes closed');
    }
    return {
      check,
      reserve(path) { check(); store.reserveOperation(entry, 'worker', path); },
      disconnect() { close('worker_operation_timeout', true); },
    };
  }

  async function pump() {
    refresh();
    if (stopped || writerTask || workerTask) return;
    const entry = store.workerCandidate(run.id);
    if (!entry) return;
    workerTask = (async () => {
      try {
        await processReceipt({ db, reader, store, entry, clock, gate: workerGate(entry), checkpoint });
        report({ event: 'worker_verified', requestId: entry.request_id, readingId: entry.row.reading_id, sid: SID });
      } catch (error) {
        await checkpoint('worker-error', error);
        report({ event: 'worker_failed', requestId: entry.request_id, code: error.code || error.name,
          ...(error.code === 'GLOBAL_SECURITY_VIOLATION' ? { check: error.message } : {}) });
        close(error.code === 'GLOBAL_SECURITY_VIOLATION' || error.code === 'NODE_WRITE_SCOPE_VIOLATION' ?
          'shared_integrity' : 'worker_unconfirmed', true);
      }
    })();
    try { await workerTask; } finally { workerTask = null; }
  }

  function snapshot() {
    refresh();
    return { runId: run.id, sid: SID, deadlineUtc: new Date(run.ends_at).toISOString(),
      admission: draining ? 'closed' : 'open', reason: stopped || draining?.reason || null,
      writerInFlight: Boolean(writerTask), workerInFlight: Boolean(workerTask), ...store.summary(run.id) };
  }

  function done() {
    refresh();
    return Boolean(draining && !writerTask && !workerTask && (stopped || !store.workerCandidate(run.id)));
  }

  async function finalize() {
    if (!finalTask) finalTask = (async () => {
      if (!draining) close('operator_drain');
      await Promise.all([writerTask, workerTask]);
      await store.reconcileDevice(node, reader.pair);
      const entry = store.workerCandidate(run.id);
      if (entry) {
        try { await recoverWorkerProof({ store, reader, entry }); }
        catch (error) {
          if (error.code === 'GLOBAL_SECURITY_VIOLATION') close('shared_integrity', true);
          report({ event: 'worker_proof_unverified', requestId: entry.request_id });
        }
      }
      return snapshot();
    })();
    return finalTask;
  }

  return { handle, pump, snapshot, canAdmit, done, close, finalize };
}

async function listenStaging({ port, node, secrets, ledger, onward = async () => DISABLED, log = () => {} }) {
  const ingress = createPhase22nIngressServer({ engine: { submit: onward }, ledger, secrets,
    trustLocalReverseProxy: true, processingTimeoutMs: 14_000,
    logger: ({ event, path, status, code, requestId }) => {
      log({ event, path, status, code, requestId, sid: node.sid,
        ...(path === '/v1/device/staging-probe' || code === DISABLED.body.code ? { firebaseWritten: false } : {}) });
    } });
  const address = await ingress.listenLoopback(port);
  return { address, async close() { ingress.server.closeIdleConnections(); await ingress.close(); } };
}

function makeRouter() {
  let destination;
  return {
    activate(send) { if (destination) throw integrity('Production route already active'); destination = send; },
    restore() { destination = null; },
    handle(meta, raw) { return destination ? destination(meta, raw) : Promise.resolve(DISABLED); },
    active() { return Boolean(destination); },
  };
}

async function verifyLoopbackStaging(port = ORIGIN_PORT) {
  const response = await new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, path: protocol.PATH,
      method: 'POST', signal: AbortSignal.timeout(4_000),
      headers: { 'Content-Type': 'application/json', 'Content-Length': '2', 'X-Forwarded-Proto': 'https',
        'X-LG-Device-Id': 'local-phase60-cutoff-check', 'X-LG-Key-Id': 'none', 'X-LG-Key-Version': '1',
        'X-LG-Timestamp': new Date().toISOString(), 'X-LG-Nonce': '0'.repeat(32),
        'X-LG-Request-Id': '0'.repeat(32), 'X-LG-Signature': '0'.repeat(64) },
    }, async res => {
      try {
        let body = '';
        for await (const chunk of res) {
          body += chunk;
          if (body.length > 2048) throw integrity('Unexpected staging response');
        }
        resolve({ status: res.statusCode, body: JSON.parse(body) });
      } catch (error) { reject(error); }
    });
    request.on('error', reject);
    request.end('{}');
  });
  if (response.status !== 403 || response.body.code !== DISABLED.body.code) {
    throw integrity('Loopback staging cutoff was not verified');
  }
  return { httpStatus: 403, code: DISABLED.body.code };
}

function writeStatus(file, data) {
  const scratch = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(scratch, `${JSON.stringify(data, null, 2)}\n`);
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(scratch, file); return; }
    catch (error) {
      if (attempt === 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      // Concurrent PowerShell readers on Windows can hold a sharing lock briefly.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function configuration(mode, runId, approval) {
  if (!['staging', 'production'].includes(mode) || !/^[a-z0-9-]{8,48}$/.test(runId || '')) throw new Error('Invalid Phase 60 invocation');
  if (mode === 'production' && (process.env.LUMINAGRID_PHASE60_STAGE8_APPROVED !== '1' || !/^[A-Za-z0-9._-]{5,96}$/.test(approval || ''))) {
    throw new Error('Explicit Stage 8 approval is required');
  }
  if (process.env.FIREBASE_DATABASE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIREBASE_DATABASE_URL ||
      process.env.FIREBASE_SERVICE_ACCOUNT) throw integrity('Conflicting Firebase environment override');
  if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is required');
  const base = path.join(process.env.LOCALAPPDATA, 'LuminaGrid');
  const appRuntime = path.join(base, 'phase22n', 'runtime');
  const directory = path.join(base, 'phase60-stage8');
  const runDirectory = path.join(directory, 'runs', runId);
  return {
    mode, runId, approval, directory, runDirectory,
    owner: path.join(directory, 'origin.lock'), status: path.join(runDirectory, 'status.json'),
    drain: path.join(runDirectory, 'stop.request'), emergency: path.join(runDirectory, 'emergency.request'),
    node1Session: path.join(base, 'phase59', 'active-session.json'),
    ledger: path.join(directory, 'node2-qualification.sqlite'), stagingLedger: path.join(directory, 'node2-staging.sqlite'),
    hmac: path.join(appRuntime, 'node2-hmac.hex'), firebaseAuth: path.join(appRuntime, 'node2-firebase-auth.json'),
    workerCredential: path.join(base, 'credentials', 'luminagrid-workers-sa.json'),
  };
}

function registryFrom(config) {
  const value = fs.readFileSync(config.hmac, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/i.test(value)) throw integrity('Invalid existing Node 2 HMAC key');
  const key = Buffer.from(value, 'hex');
  try { return createNodeRegistry([{ sid: SID, hmacKey: key }]); }
  finally { key.fill(0); }
}

function control(config) {
  if (fs.existsSync(config.emergency)) return 'operator_emergency';
  if (fs.existsSync(config.node1Session)) return 'node1_fallback_detected';
  if (fs.existsSync(config.drain)) return 'operator_drain';
  return null;
}

async function runChild(config, { openTrusted = openTrustedFirebase, openWriter = openDeviceWriter } = {}) {
  if (!process.send || config.mode !== 'production') throw integrity('Production worker requires a controller');
  const registry = registryFrom(config);
  const store = new QualificationStore(config.ledger);
  let trusted;
  let workers;
  let writer;
  let session;
  const send = message => { if (process.connected) process.send(message, () => {}); };
  const report = event => send({ type: 'audit', event });
  try {
    store.provisionNodes(registry);
    if (config.recovery) {
      const run = store.run(config.runId);
      if (!run) return;
      trusted = openTrusted(config.workerCredential);
      const node = registry.bySid(SID);
      await store.reconcileDevice(node, trusted.reader.pair);
      const receipt = store.workerCandidate(run.id);
      if (receipt) await recoverWorkerProof({ store, reader: trusted.reader, entry: receipt });
      send({ type: 'reconciled', status: store.summary(run.id) });
      return;
    }
    if (control(config) || !process.connected) throw new Error('Preparation cancelled');
    if (store.unfinishedAll().length) throw new Error('Previous Phase 60 receipt remains unresolved');
    trusted = openTrusted(config.workerCredential);
    writer = await openWriter(config.firebaseAuth, trusted);
    workers = openTrusted(config.workerCredential);
    const [node, faultState] = await Promise.all([trusted.reader.read(`streetlight/${SID}`),
      trusted.reader.read(`backend_state/fault/nodes/${SID}`)]);
    if (node?.streetlight_id !== 2 || node.pole_number !== 'P-002' || !Number.isFinite(protocol.utc(node.last_seen)) ||
        faultState?.phase === 'pending' || control(config) || !process.connected) throw integrity('SID 2 production preflight failed');
    const run = store.begin(config.runId, Date.now());
    session = createSession({ store, registry, run, writer, db: workers.db, reader: trusted.reader, report, healthyOnly: true,
      readControl: () => process.connected ? control(config) : 'controller_lost' });
    process.on('message', message => {
      if (message.type === 'submit') void session.handle(message.meta, Buffer.from(message.body, 'base64'))
        .then(result => send({ type: 'reply', id: message.id, result }));
    });
    send({ type: 'ready', status: session.snapshot() });
    let running;
    while (!session.done()) {
      if (!running) running = session.pump().finally(() => { running = null; });
      send({ type: 'status', status: session.snapshot() });
      await delay(200);
    }
    await running;
    send({ type: 'finished', status: await session.finalize() });
  } finally {
    await Promise.allSettled([writer?.close(), workers?.close(), trusted?.close()]);
    store.close();
    registry.zeroSecrets();
  }
}

function spawnRuntimeChild(command, config) {
  return fork(__filename, [command, config.mode, config.runId, config.approval],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
}

async function runOrigin(config, { port = ORIGIN_PORT, spawnChild = spawnRuntimeChild, signal, ready = () => {} } = {}) {
  if (fs.existsSync(config.node1Session)) throw integrity('Phase 59B session exists');
  fs.mkdirSync(config.directory, { recursive: true });
  const owner = fs.openSync(config.owner, 'wx');
  let ingress;
  let staging;
  let registry;
  let child;
  let recovery;
  let monitor;
  let recoveryTimer;
  let registered;
  const router = makeRouter();
  const requests = new Map();
  let counter = 0;
  let status = { mode: 'starting', runId: config.runId, sid: SID, originPid: process.pid };
  const save = value => { status = { ...status, ...value }; writeStatus(config.status, status); };
  const log = event => fs.appendFileSync(path.join(config.runDirectory, 'audit.jsonl'),
    `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`);
  const restore = () => { router.restore(); save({ mode: 'staging' }); };
  let onStop;
  const done = new Promise(resolve => { onStop = resolve; });
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);
  if (signal?.aborted) onStop();
  else signal?.addEventListener('abort', onStop, { once: true });

  function emergency(reason) {
    try { fs.writeFileSync(config.emergency, `${reason}\n`, { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }

  function ask(meta, raw) {
    if (control(config)) { router.restore(); return Promise.resolve(DISABLED); }
    if (!child?.connected || requests.size >= 8) return Promise.resolve(UNCONFIRMED);
    return new Promise(resolve => {
      const id = ++counter;
      const finish = result => { clearTimeout(timer); requests.delete(id); resolve(result); };
      const timer = setTimeout(() => finish(UNCONFIRMED), 13_500);
      requests.set(id, finish);
      child.send({ type: 'submit', id, meta, body: raw.toString('base64') }, error => { if (error) finish(UNCONFIRMED); });
    });
  }

  try {
    fs.mkdirSync(path.dirname(config.runDirectory), { recursive: true });
    fs.mkdirSync(config.runDirectory);
    fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, runId: config.runId }));
    registry = registryFrom(config);
    const node = registry.bySid(SID);
    staging = new Ledger(config.stagingLedger);
    if (!staging.device(node.deviceId)) staging.provision(node);
    const bound = staging.device(node.deviceId);
    if (bound.active !== 1 || bound.sid !== SID || bound.key_id !== node.keyId || bound.version !== node.version ||
        bound.logical_node !== node.logicalNode) throw integrity('Invalid staging ledger binding');
    ingress = await listenStaging({ port, node, secrets: registry.secretLookup(), ledger: staging,
      onward: router.handle, log });
    registered = true;
    restore();

    if (config.mode === 'production') {
      if (control(config)) throw new Error('Phase 60 cancelled before startup');
      save({ mode: 'starting', approval: config.approval });
      child = spawnChild('worker', config);
      const started = performance.now();
      let finished = false;
      let activatedAt;
      child.on('message', message => {
        if (message.type === 'reply') requests.get(message.id)?.(message.result);
        if (message.type === 'ready' && !control(config) && performance.now() - started < STARTUP_MS) {
          router.activate(ask);
          activatedAt = performance.now();
          save({ mode: 'production', qualification: message.status });
        }
        if (message.type === 'status') {
          if (message.status.admission === 'closed') router.restore();
          save({ qualification: message.status, mode: router.active() ? 'production' : status.mode === 'starting' ? 'starting' : 'draining' });
        }
        if (message.type === 'audit') {
          if (message.event.event === 'admission_closed') router.restore();
          log(message.event);
        }
        if (message.type === 'finished') {
          finished = true;
          save({ qualification: message.status });
          restore();
        }
      });
      child.once('error', () => { restore(); save({ blocker: 'worker_process_error' }); clearInterval(monitor); });
      child.once('exit', () => {
        for (const finish of requests.values()) finish(UNCONFIRMED);
        restore();
        clearInterval(monitor);
        if (!finished) {
          emergency('worker_exit');
          save({ blocker: 'worker_exit_unconfirmed' });
          recovery = spawnChild('reconcile', config);
          let reconciled = false;
          recovery.on('message', message => {
            if (message.type === 'reconciled') { reconciled = true; save({ reconciliation: message.status }); }
          });
          recovery.on('error', () => save({ blocker: 'read_only_reconciliation_unavailable' }));
          recovery.once('exit', () => {
            clearTimeout(recoveryTimer);
            if (!reconciled) save({ blocker: 'read_only_reconciliation_unavailable' });
          });
          recoveryTimer = setTimeout(() => { if (recovery.connected) recovery.kill(); }, RECONCILE_MS);
        }
      });
      monitor = setInterval(() => {
        const action = control(config);
        if (action) router.restore();
        if (status.mode === 'starting' && performance.now() - started >= STARTUP_MS) {
          router.restore();
          emergency('startup_timeout');
          save({ mode: 'draining', blocker: 'startup_timeout' });
        }
        const elapsed = performance.now();
        if (child.connected && (activatedAt ? elapsed - activatedAt > WINDOW_MS + DRAIN_MS + RECONCILE_MS :
          elapsed - started > STARTUP_MS + RECONCILE_MS)) child.kill();
      }, 100);
    }
    ready(ingress.address);
    await done;
  } finally {
    router.restore();
    clearInterval(monitor);
    if (child?.connected) {
      emergency('origin_exit');
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(DRAIN_MS, undefined, { ref: false })]);
      if (child.connected) child.kill();
    }
    clearTimeout(recoveryTimer);
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
    signal?.removeEventListener('abort', onStop);
    if (recovery?.connected) {
      await Promise.race([new Promise(resolve => recovery.once('exit', resolve)), delay(DRAIN_MS, undefined, { ref: false })]);
      if (recovery.connected) recovery.kill();
    }
    if (registered) save({ mode: 'stopped' });
    await ingress?.close();
    staging?.close();
    registry?.zeroSecrets();
    fs.closeSync(owner);
    fs.unlinkSync(config.owner);
  }
}

if (require.main === module) {
  const [command, mode, runId, approval] = process.argv.slice(2);
  Promise.resolve().then(async () => {
    const config = configuration(mode, runId, approval);
    if (command === 'snapshot' && mode === 'staging') return console.log(JSON.stringify(await readQualificationSnapshot(config.workerCredential)));
    if (command === 'verify-staging' && mode === 'staging') return console.log(JSON.stringify(await verifyLoopbackStaging()));
    if (command === 'worker' || command === 'reconcile') return runChild({ ...config, recovery: command === 'reconcile' });
    if (command === 'origin') return runOrigin(config);
    throw new Error('Unknown Phase 60 command');
  }).catch(error => {
    console.error(JSON.stringify({ event: 'phase60_failed', code: error.code || error.name }));
    process.exitCode = 1;
  }).finally(() => { if (process.connected) process.disconnect(); });
}

module.exports = { createSession, configuration, makeRouter, listenStaging, runOrigin, runChild, verifyLoopbackStaging };
