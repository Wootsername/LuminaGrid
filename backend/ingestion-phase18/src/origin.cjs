'use strict';
const https = require('node:https');
const tls = require('node:tls');
const { constants } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { createIngestionServer } = require('../../ingestion-phase7/src/https-service.cjs');
const { createReceiptEvaluator } = require('../../ingestion-phase10/src/receipt.cjs');
const { decisionLog } = require('../../ingestion-phase10/src/logging.cjs');
const { validateProfile, tlsMaterial, frameBinding } = require('./profile.cjs');
const { readGrant } = require('./frame.cjs');

const host = '127.0.0.1';
const defaults = Object.freeze({ lifetimeMs: 300000, armMs: 60000, socketMs: 18000, handshakeMs: 6500,
  requestMs: 2500, shutdownMs: 750, maxConnections: 8 });
const forbiddenEnv = ['GOOGLE_APPLICATION_CREDENTIALS', 'FIREBASE_SERVICE_ACCOUNT', 'FIREBASE_DATABASE_URL',
  'FIREBASE_TOKEN', 'SSLKEYLOGFILE', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE'];

async function startLab(profile, { logger = () => {}, testLimits } = {}) {
  const config = validateProfile(profile);
  if (forbiddenEnv.some(name => process.env[name])) throw Error('lab_environment_rejected');
  if (testLimits && config.scope !== 'loopback-validation') throw Error('lab_limits_rejected');
  const limits = { ...defaults, ...testLimits };
  const binding = frameBinding(config);
  const { key: tlsKey, cert } = tlsMaterial(config);
  const tlsOptions = { key: tlsKey, cert, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
    secureOptions: constants.SSL_OP_NO_TICKET, maxHeaderSize: 8192,
    ALPNProtocols: ['http/1.1'] };
  const secureContext = tls.createSecureContext(tlsOptions);
  const started = performance.now();
  const ends = Date.now() + limits.lifetimeMs;
  const reference = { ...config.identity, reference: 'volatile-single-receipt' };
  const node1 = Object.freeze({ device_id: reference.deviceId, key_id: reference.keyId, version: reference.version,
    logical_node: 'node001', sid: '1', active: 1 });

  let state = 'disarmed', grant = null, armTimer, lifeTimer, armMono, armWall, busy = false, stopPromise;
  const sockets = new Set();

  function retire(next = 'retired') {
    state = next;
    grant?.key.fill(0);
    grant = null;
    clearTimeout(armTimer);
  }
  function withinLife() {
    return performance.now() - started < limits.lifetimeMs && Date.now() < ends;
  }
  function isArmed() {
    if (state === 'armed' && (!withinLife() || performance.now() >= armMono || Date.now() >= armWall)) retire();
    return state === 'armed';
  }
  const store = Object.freeze({
    lookupDevice: deviceId => isArmed() && deviceId === node1.device_id ? node1 : null,
    lookupReceipt: () => null,
  });
  const provider = Object.freeze({
    readKey(_ref, { signal }) {
      if (signal.aborted || !isArmed()) return { state: 'revoked' };
      const lease = Buffer.from(grant.key);
      setImmediate(() => lease.fill(0));
      return { ...reference, state: 'active', key: lease };
    },
  });
  const evaluator = createReceiptEvaluator({
    store, provider, keyReferences: [reference], scope: 'staging-review', providerMs: 500,
  });
  function denied(status, code, decision) {
    decisionLog(logger, decision, status);
    return { status, body: { code } };
  }
  const facade = Object.freeze({
    async submit(meta, raw) {
      if (state === 'consumed') return denied(409, 'attempt_consumed', 'invalid_operation');
      if (!isArmed() || meta.requestId !== grant.requestId)
        return denied(401, 'authentication_failed', 'invalid_signature');
      if (busy) return denied(429, 'concurrency_limited', 'concurrency_limited');
      busy = true;
      try {
        const result = await evaluator.evaluate(meta, raw);
        if (!isArmed()) return denied(401, 'authentication_failed', 'revoked_key');
        if (result.decision === 'authenticated_receipt_not_found') retire('consumed');
        decisionLog(logger, result.decision, result.status);
        return result;
      } finally { busy = false; }
    },
  });

  // Reuse the original parser, not its writer. This unattached server never listens.
  const parserSource = createIngestionServer({
    key: tlsKey, cert, engine: facade, processingTimeoutMs: limits.requestMs,
  });
  const [parse] = parserSource.listeners('request');
  parserSource.removeAllListeners('request');
  let server;
  try {
    server = https.createServer({
      ...tlsOptions, handshakeTimeout: limits.handshakeMs,
      SNICallback(name, callback) {
        if (name !== config.hostname) callback(Error('lab_tls_identity_rejected'));
        else callback(null, secureContext);
      },
    }, (req, res) => {
      if (req.socket.servername !== config.hostname) { req.socket.destroy(); return; }
      if (!withinLife()) { req.socket.destroy(); void stop(); return; }
      if (req.headers.host !== config.hostname) {
        const response = denied(421, 'host_not_allowed', 'http_host_rejected');
        const body = JSON.stringify(response.body);
        res.writeHead(421, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store', Connection: 'close' });
        res.end(body);
        req.resume();
        return;
      }
      void parse(req, res);
    });
  } finally { tlsKey.fill(0); }

  server.maxConnections = limits.maxConnections;
  server.requestTimeout = 12000;
  server.headersTimeout = 12000;
  server.keepAliveTimeout = 1000;
  server.on('connection', socket => {
    sockets.add(socket);
    const timer = setTimeout(() => socket.destroy(), limits.socketMs);
    timer.unref();
    socket.once('close', () => { clearTimeout(timer); sockets.delete(socket); });
  });
  server.on('secureConnection', socket => {
    if (socket.servername !== config.hostname) socket.destroy();
  });
  server.on('clientError', (_error, socket) => socket.destroy());

  function stop() {
    if (stopPromise) return stopPromise;
    retire();
    clearTimeout(lifeTimer);
    stopPromise = new Promise(resolve => {
      const timer = setTimeout(() => { for (const socket of sockets) socket.destroy(); }, limits.shutdownMs);
      server.close(() => { clearTimeout(timer); resolve(); });
    });
    return stopPromise;
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port: config.port, exclusive: true }, resolve);
  });
  const port = server.address().port;
  lifeTimer = setTimeout(() => void stop(), Math.max(0, ends - Date.now()));
  lifeTimer.unref();
  return Object.freeze({
    address: Object.freeze({ host, port }),
    policy: Object.freeze({ scope: config.scope, node: 'node001', sid: '1', database: false,
      firebase: false, telemetry: false, heartbeat: false, nonceAdmission: false, recovery: false }),
    arm(frame) {
      try {
        if (state !== 'disarmed' || !withinLife()) return false;
        grant = readGrant(frame, binding);
        if (!grant) { retire(); return false; }
        state = 'armed';
        armMono = performance.now() + limits.armMs;
        armWall = Date.now() + limits.armMs;
        armTimer = setTimeout(() => retire(), limits.armMs);
        armTimer.unref();
        return true;
      } finally { if (Buffer.isBuffer(frame)) frame.fill(0); }
    },
    retire: () => retire(),
    stop,
  });
}

module.exports = { startLab };
