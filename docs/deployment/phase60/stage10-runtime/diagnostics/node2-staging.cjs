'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { Ledger } = require('../../../../../backend/ingestion-phase7/src/ledger.cjs');
const { createPhase22nIngressServer } = require('../../../../../backend/ingestion-phase22n/src/phase22n-https-ingress.cjs');
const { openAudit } = require('./persistent-audit.cjs');

async function startNode2Staging({ directory, runId, key, port = 8443, deadlineMs = 600_000 }) {
  if (!path.isAbsolute(directory) || !Buffer.isBuffer(key) || key.length !== 32 || !fs.statSync(directory).isDirectory()) {
    throw new Error('Isolated directory and Node 2 key are required');
  }
  if (deadlineMs !== 600_000) throw new Error('Staging session is bounded to ten minutes');
  const lockFile = path.join(directory, 'origin.lock');
  const owner = JSON.stringify({ pid: process.pid, runId, token: randomUUID() });
  const lock = fs.openSync(lockFile, 'wx');
  fs.writeFileSync(lock, owner);
  fs.closeSync(lock);
  let audit;
  let ledger;
  let ingress;
  let timer;
  let closing;
  let attempts = 0;
  let accepted = 0;
  let halted = false;
  const secret = Buffer.from(key);
  const context = new AsyncLocalStorage();
  const statusFile = path.join(directory, 'staging-status.json');
  function status() {
    const value = { pid: process.pid, runId, mode: 'staging', sid: '2', attempts, accepted, halted, firebaseWritten: false };
    const temporary = `${statusFile}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value));
    fs.renameSync(temporary, statusFile);
    return value;
  }
  function record(event) {
    try { audit.record({ ...context.getStore(), ...event }); }
    catch (error) {
      halted = true;
      ingress?.server.closeAllConnections();
      void shutdown().catch(() => {});
      throw error;
    }
  }
  function shutdown() {
    if (closing) return closing;
    halted = true;
    closing = (async () => {
      clearTimeout(timer);
      if (ingress?.server.listening) {
        ingress.server.closeIdleConnections();
        await ingress.close();
      }
      try { audit?.close({ admitted: accepted }); }
      finally {
        ledger?.close();
        secret.fill(0);
        if (fs.readFileSync(lockFile, 'utf8') !== owner) throw new Error('Origin lock ownership changed');
        fs.unlinkSync(lockFile);
        status();
      }
    })();
    return closing;
  }
  try {
    audit = openAudit(path.join(directory, 'ingress.jsonl'), runId);
    const ledgerFile = path.join(directory, 'node2-diagnostic.sqlite');
    if (fs.existsSync(ledgerFile)) throw new Error('A new diagnostic ledger is required');
    ledger = new Ledger(ledgerFile);
    ledger.provision({ deviceId: 'lg22-node002', logicalNode: 'node002', sid: '2', keyId: 'k_node002_v1', version: '1' });
    const deviceLedger = {
      device(id) {
        const value = ledger.device(id);
        const ctx = context.getStore();
        if (value && ctx?.path === '/v1/device/staging-probe') record({ kind: 'authentication_passed', sid: '2' });
        return value;
      },
    };
    ingress = createPhase22nIngressServer({
      ledger: deviceLedger,
      secrets: { get: (id, keyId, version) => id === 'lg22-node002' && keyId === 'k_node002_v1' && version === '1' ? secret : null },
      engine: { submit: async () => ({ status: 403, body: { code: 'staging_telemetry_disabled' } }) },
      trustLocalReverseProxy: true,
      processingTimeoutMs: 14000,
      logger(event) {
        if (event.event !== 'phase22n_ingress_result') return;
        record({ kind: 'gateway', ...event });
        if (event.path === '/v1/device/staging-probe' && event.status === 200) accepted++;
        if (event.path === '/v1/device/staging-probe' && event.status !== 200) {
          if (event.status === 401) record({ kind: 'authentication_rejected', status: event.status, code: event.code });
          halted = true;
        }
        status();
      },
    });
    const handlers = ingress.server.listeners('request');
    ingress.server.removeAllListeners('request');
    ingress.server.on('request', (req, res) => {
      const ctx = { requestId: req.headers['x-lg-request-id'], deviceId: req.headers['x-lg-device-id'],
        path: req.url, cfRay: req.headers['cf-ray'] };
      context.run(ctx, () => {
        try {
          record({ kind: 'request_received' });
          res.once('finish', () => {
            record({ ...ctx, kind: 'response_finished', status: res.statusCode });
          });
          req.once('aborted', () => {
            halted = true;
            record({ ...ctx, kind: 'request_aborted' });
            status();
          });
          if (!['/v1/device/staging-probe','/v1/device/telemetry'].includes(req.url)) {
            res.writeHead(403, { 'Content-Type': 'application/json', Connection: 'close' });
            res.end(JSON.stringify({ code: 'contract_rejected' }));
            record({ kind: 'request_rejected', status: 403, code: 'contract_rejected' });
            req.resume();
            return;
          }
          if (req.url === '/v1/device/staging-probe') {
            if (halted || attempts >= 3) {
              res.writeHead(403, { 'Content-Type': 'application/json', Connection: 'close' });
              res.end(JSON.stringify({ code: 'probe_limit' }));
              record({ kind: 'request_rejected', status: 403, code: 'probe_limit' });
              req.resume();
              return;
            }
            attempts++;
            status();
          }
          for (const handler of handlers) void Promise.resolve(handler(req, res)).catch(() => {
            halted = true;
            ingress.server.closeAllConnections();
            void shutdown().catch(() => {});
          });
        } catch {
          halted = true;
          res.destroy();
          void shutdown().catch(() => {});
        }
      });
    });
    const address = await ingress.listenLoopback(port);
    status();
    timer = setTimeout(() => {
      halted = true;
      record({ kind: 'staging_restored', reason: 'session_deadline' });
      void shutdown();
    }, deadlineMs);
    return { address, status, shutdown };
  } catch (error) {
    await shutdown();
    throw error;
  }
}

if (require.main === module) {
  (async () => {
    const [directory, runId] = process.argv.slice(2);
    const base = path.join(process.env.LOCALAPPDATA, 'LuminaGrid');
    if (process.argv.length !== 4 || !/^stage10-node2-final-\d{8}-\d{6}$/.test(runId || '') ||
        path.dirname(directory || '') !== path.join(base, 'phase60-stage10') || path.basename(directory) !== runId) {
      throw new Error('Explicit isolated Node 2 diagnostic destination required');
    }
    for (const marker of ['phase59/active-session.json','phase60-stage8/origin.lock','phase60-stage10/origin.lock']) {
      if (fs.existsSync(path.join(base, marker))) throw new Error('Existing runtime owner blocks staging');
    }
    const raw = fs.readFileSync(path.join(base, 'phase22n/runtime/node2-hmac.hex'), 'ascii').trim();
    if (!/^[a-f0-9]{64}$/i.test(raw)) throw new Error('Invalid Node 2 credential format');
    const key = Buffer.from(raw, 'hex');
    const runtime = await startNode2Staging({ directory, runId, key });
    key.fill(0);
    console.log(JSON.stringify({ ready: true, sid: '2', mode: 'staging', firebaseWritten: false }));
    const stop = () => { void runtime.shutdown().then(() => process.exit(0)).catch(() => process.exit(1)); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    const control = setInterval(() => {
      if (fs.existsSync(path.join(directory, 'stop'))) { clearInterval(control); stop(); }
    }, 200);
    control.unref();
  })().catch(() => { console.error('Node 2 isolated staging gate failed'); process.exitCode = 1; });
}

module.exports = { startNode2Staging };
