'use strict';

// LuminaGrid — Phase 22N Reverse-Proxy-Compatible Ingestion Server Wrapper (Option A: Local PC + HTTPS Tunnel).
//
// Preserves 100% of Phase 7 HMAC-SHA256 authentication, replay protection, strict header allowlisting,
// and no-token-in-URL enforcement while supporting:
//   1. POST /v1/device/telemetry     -> existing Phase 7 Engine (writes RTDB only when backend explicitly armed)
//   2. POST /v1/device/staging-probe -> distinct non-production connectivity probe that verifies Phase 7
//      HMAC + UTC + nonce + device binding and returns 200 {"code":"committed","request_id":"..."}
//      WITHOUT EVER calling storage.ensureReading() or storage.ensureHeartbeat() (cannot write RTDB!).
//   3. Audited reverse-proxy header allowlist (strictly opt-in via trustLocalReverseProxy: true) that
//      accepts standard Cloudflare Tunnel headers ONLY from loopback sockets with x-forwarded-proto: https.
//
// Strictly binds to 127.0.0.1. Does NOT start any public tunnel and does NOT weaken TLS or HMAC checks.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const protocol = require(path.join(phase7Dir, 'src/protocol.cjs'));
const { assertNoTokenInUrl } = require('./phase22-ingestion-backend.cjs');

const STAGING_PROBE_PATH = '/v1/device/staging-probe';
const ENGINEERING_PREVIEW_PATH = '/v1/device/engineering-preview';
const LOCAL_PREVIEW_READ_PATH = '/v1/preview/node001';
const PROXY_PRESENCE_HEADERS = Object.freeze([
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'cf-ew-via',
  'cf-warp-tag-id',
  'cf-worker',
  'cdn-loop',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-real-ip',
]);
const ALLOWED_ZERO_MODES = Object.freeze(new Set(['UNZEROED_RAW_ONLY', 'PROVISIONAL_833MV', 'SESSION_BULB_OFF_CAL']));
const LOCAL_HOST_RE = /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i;
const LOCAL_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/i;
const HEADER_MAP = Object.freeze({
  'x-lg-device-id': 'deviceId',
  'x-lg-key-id': 'keyId',
  'x-lg-key-version': 'version',
  'x-lg-timestamp': 'timestamp',
  'x-lg-nonce': 'nonce',
  'x-lg-request-id': 'requestId',
  'x-lg-signature': 'signature',
});

const BASE_ALLOWED_HEADERS = Object.freeze(new Set([
  ...Object.keys(HEADER_MAP),
  'host',
  'content-type',
  'content-length',
  'connection',
  'user-agent',
]));

// Audited header allowlist for Option A local loopback behind Cloudflare Tunnel (cloudflared).
// Never includes authorization, cookie, x-forwarded-user, or arbitrary custom headers.
const REVERSE_PROXY_ALLOWED_HEADERS = Object.freeze(new Set([
  ...BASE_ALLOWED_HEADERS,
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'cf-ew-via',
  'cf-warp-tag-id',
  'cf-worker',
  'cdn-loop',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-real-ip',
  'accept-encoding',
  'accept',
]));

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function createPhase22nIngressServer({
  engine,
  ledger,
  secrets,
  key = null,
  cert = null,
  trustLocalReverseProxy = false,
  clock = Date.now,
  logger = () => {},
  processingTimeoutMs = 15000,
  previewStorePath = null,
  previewHistoryLogPath = null,
}) {
  if (!engine || !ledger || !secrets) {
    throw new Error('engine, ledger, and secrets are required');
  }
  if (!trustLocalReverseProxy && (!key || !cert)) {
    throw new Error('Direct TLS mode requires explicit key and cert');
  }

  const allowedHeaders = trustLocalReverseProxy ? REVERSE_PROXY_ALLOWED_HEADERS : BASE_ALLOWED_HEADERS;
  const rateBuckets = new Map();
  const seenProbeNonces = new Set();
  const seenProbeRequestIds = new Set();
  const seenPreviewNonces = new Set();
  const seenPreviewRequestIds = new Set();
  let stagingProbeCommits = 0;
  let engineeringPreviewCommits = 0;
  let latestPreviewSample = null;
  const previewHistory = [];
  const MAX_PREVIEW_HISTORY = 20;

  // Optionally restore last local preview snapshot on local ingress restart (isolated local file only).
  if (previewStorePath) {
    try {
      if (fs.existsSync(previewStorePath)) {
        const saved = JSON.parse(fs.readFileSync(previewStorePath, 'utf8'));
        if (saved && saved.calibration_status === 'UNCALIBRATED_ESTIMATE' && saved.firebase_written === false) {
          if (saved.latest && typeof saved.latest === 'object') {
            latestPreviewSample = saved.latest;
          }
          if (Array.isArray(saved.history)) {
            for (const item of saved.history.slice(-MAX_PREVIEW_HISTORY)) {
              if (item && typeof item === 'object') previewHistory.push(item);
            }
          }
          if (Number.isInteger(saved.commit_count) && saved.commit_count >= 0) {
            engineeringPreviewCommits = saved.commit_count;
          }
        }
      }
    } catch {}
  }

  function buildPreviewSnapshot() {
    return {
      node_id: 'node001',
      device_id: 'lg22-node001',
      streetlight_id: 1,
      mode: 'ENGINEERING_PREVIEW_LOCAL_ONLY',
      transport: 'SIM800L_GPRS_TLS12_HMAC_SHA256',
      calibration_status: 'UNCALIBRATED_ESTIMATE',
      bench_verified: false,
      firebase_written: false,
      server_now_utc: new Date(clock()).toISOString(),
      commit_count: engineeringPreviewCommits,
      latest: latestPreviewSample,
      history: previewHistory.slice(-MAX_PREVIEW_HISTORY),
    };
  }

  function persistLocalPreview(record) {
    if (previewStorePath) {
      try {
        fs.mkdirSync(path.dirname(previewStorePath), { recursive: true });
        const tmpPath = `${previewStorePath}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(buildPreviewSnapshot(), null, 2) + '\n', 'utf8');
        fs.renameSync(tmpPath, previewStorePath);
      } catch {}
    }
    if (previewHistoryLogPath) {
      try {
        fs.mkdirSync(path.dirname(previewHistoryLogPath), { recursive: true });
        fs.appendFileSync(previewHistoryLogPath, JSON.stringify(record) + '\n', 'utf8');
      } catch {}
    }
  }

  function verifySignedNodeAuth(meta, rawBody) {
    if (!meta.deviceId || !meta.keyId || !meta.version || !meta.timestamp ||
        !meta.nonce || !meta.requestId || !meta.signature) {
      return { ok: false, status: 400, body: { code: 'malformed_headers' } };
    }
    if (!/^[a-f0-9]{32}$/.test(meta.nonce) || !/^[a-f0-9]{32}$/.test(meta.requestId) ||
        !/^[a-f0-9]{64}$/.test(meta.signature)) {
      return { ok: false, status: 400, body: { code: 'malformed_headers' } };
    }
    const tsMs = protocol.utc(meta.timestamp);
    if (!Number.isFinite(tsMs) || Math.abs(clock() - tsMs) > 300_000) {
      return { ok: false, status: 401, body: { code: 'timestamp_out_of_window' } };
    }

    const secret = secrets.get(meta.deviceId, meta.keyId, meta.version);
    if (!secret) {
      return { ok: false, status: 401, body: { code: 'unauthorized' } };
    }
    const expectedSig = protocol.mac(secret, meta, protocol.sha(rawBody));
    if (!timingSafeHexEqual(meta.signature, expectedSig)) {
      return { ok: false, status: 401, body: { code: 'invalid_signature' } };
    }

    const binding = ledger.device(meta.deviceId);
    if (!binding || binding.active !== 1 || binding.key_id !== meta.keyId || binding.version !== meta.version) {
      return { ok: false, status: 401, body: { code: 'unauthorized' } };
    }
    return { ok: true, binding };
  }

  async function handleStagingProbe(meta, rawBody) {
    const auth = verifySignedNodeAuth(meta, rawBody);
    if (!auth.ok) return { status: auth.status, body: auth.body };

    let parsed;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return { status: 400, body: { code: 'invalid_json' } };
    }
    if (!parsed || parsed.probe !== 'phase22n_connectivity' ||
        !Number.isInteger(parsed.streetlight_id) || parsed.streetlight_id < 1 || parsed.streetlight_id > 4 ||
        parsed.timestamp !== meta.timestamp) {
      return { status: 400, body: { code: 'invalid_probe_payload' } };
    }
    if (String(auth.binding.sid) !== String(parsed.streetlight_id)) {
      return { status: 403, body: { code: 'cross_node_denied' } };
    }

    const nonceKey = `${meta.deviceId}:${meta.nonce}`;
    const reqKey = `${meta.deviceId}:${meta.requestId}`;
    if (seenProbeNonces.has(nonceKey) || seenProbeRequestIds.has(reqKey) ||
        seenPreviewNonces.has(nonceKey) || seenPreviewRequestIds.has(reqKey)) {
      return { status: 409, body: { code: 'replay_detected' } };
    }
    if (seenProbeNonces.size > 4096) seenProbeNonces.clear();
    if (seenProbeRequestIds.size > 4096) seenProbeRequestIds.clear();
    seenProbeNonces.add(nonceKey);
    seenProbeRequestIds.add(reqKey);

    // Intentionally NEVER calls storage.ensureReading() or storage.ensureHeartbeat()!
    stagingProbeCommits++;
    return { status: 200, body: { code: 'committed', request_id: meta.requestId } };
  }

  async function handleEngineeringPreview(meta, rawBody) {
    const auth = verifySignedNodeAuth(meta, rawBody);
    if (!auth.ok) return { status: auth.status, body: auth.body };

    // Strictly scoped to Node 1 (lg22-node001 / sid=1).
    if (meta.deviceId !== 'lg22-node001' || String(auth.binding.sid) !== '1') {
      return { status: 403, body: { code: 'node1_preview_only' } };
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return { status: 400, body: { code: 'invalid_json' } };
    }

    const validVoltageEst =
      parsed?.voltage_est_v === null ||
      (typeof parsed?.voltage_est_v === 'number' && Number.isFinite(parsed.voltage_est_v) && parsed.voltage_est_v >= 0 && parsed.voltage_est_v <= 30);
    const validCurrentEst = parsed?.zero_mode === 'UNZEROED_RAW_ONLY'
      ? parsed?.current_est_a === null
      : (typeof parsed?.current_est_a === 'number' && Number.isFinite(parsed.current_est_a) && parsed.current_est_a >= 0 && parsed.current_est_a <= 10);
    const validPowerEst = (parsed?.zero_mode === 'UNZEROED_RAW_ONLY' || parsed?.voltage_est_v === null)
      ? parsed?.power_est_w === null
      : (typeof parsed?.power_est_w === 'number' && Number.isFinite(parsed.power_est_w) && parsed.power_est_w >= 0 && parsed.power_est_w <= 300);
    const validRawMv =
      typeof parsed?.v_adc_mv === 'number' && Number.isFinite(parsed.v_adc_mv) && parsed.v_adc_mv >= 0 && parsed.v_adc_mv <= 3300 &&
      typeof parsed?.i_adc_mv === 'number' && Number.isFinite(parsed.i_adc_mv) && parsed.i_adc_mv >= 0 && parsed.i_adc_mv <= 3300;
    const validNumbers =
      validVoltageEst && validCurrentEst && validPowerEst && validRawMv &&
      Number.isInteger(parsed?.v_adc_raw) && parsed.v_adc_raw >= 0 && parsed.v_adc_raw <= 4095 &&
      Number.isInteger(parsed?.i_adc_raw) && parsed.i_adc_raw >= 0 && parsed.i_adc_raw <= 4095;

    if (!parsed ||
        parsed.preview !== true ||
        parsed.calibration_status !== 'UNCALIBRATED_ESTIMATE' ||
        parsed.bench_verified !== false ||
        parsed.streetlight_id !== 1 ||
        (parsed.ambient_light !== 0 && parsed.ambient_light !== 1) ||
        !ALLOWED_ZERO_MODES.has(parsed.zero_mode) ||
        typeof parsed.settling !== 'boolean' ||
        parsed.timestamp !== meta.timestamp ||
        !validNumbers) {
      return { status: 400, body: { code: 'invalid_preview_payload' } };
    }

    const nonceKey = `${meta.deviceId}:${meta.nonce}`;
    const reqKey = `${meta.deviceId}:${meta.requestId}`;
    if (seenPreviewNonces.has(nonceKey) || seenPreviewRequestIds.has(reqKey) ||
        seenProbeNonces.has(nonceKey) || seenProbeRequestIds.has(reqKey)) {
      return { status: 409, body: { code: 'replay_detected' } };
    }
    if (seenPreviewNonces.size > 4096) seenPreviewNonces.clear();
    if (seenPreviewRequestIds.size > 4096) seenPreviewRequestIds.clear();
    seenPreviewNonces.add(nonceKey);
    seenPreviewRequestIds.add(reqKey);

    // ISOLATION GUARANTEE: NEVER invokes engine.submit(), storage.ensureReading(),
    // storage.ensureHeartbeat(), or any Firebase RTDB client. Stored strictly locally.
    engineeringPreviewCommits++;
    const sampleRecord = {
      node_id: 'node001',
      device_id: meta.deviceId,
      streetlight_id: 1,
      preview: true,
      calibration_status: 'UNCALIBRATED_ESTIMATE',
      bench_verified: false,
      firebase_written: false,
      ambient_light: parsed.ambient_light,
      voltage_est_v: parsed.voltage_est_v === null ? null : Number(parsed.voltage_est_v.toFixed(2)),
      current_est_a: parsed.current_est_a === null ? null : Number(parsed.current_est_a.toFixed(3)),
      power_est_w: parsed.power_est_w === null ? null : Number(parsed.power_est_w.toFixed(2)),
      v_adc_raw: parsed.v_adc_raw,
      v_adc_mv: Number(parsed.v_adc_mv.toFixed(1)),
      i_adc_raw: parsed.i_adc_raw,
      i_adc_mv: Number(parsed.i_adc_mv.toFixed(1)),
      zero_mode: parsed.zero_mode,
      settling: parsed.settling,
      timestamp: parsed.timestamp,
      received_at_utc: new Date(clock()).toISOString(),
      request_id: meta.requestId,
      sequence: engineeringPreviewCommits,
    };
    latestPreviewSample = sampleRecord;
    previewHistory.push(sampleRecord);
    if (previewHistory.length > MAX_PREVIEW_HISTORY) {
      previewHistory.shift();
    }
    persistLocalPreview(sampleRecord);

    return { status: 200, body: { code: 'committed', request_id: meta.requestId } };
  }

  function handleLocalPreviewRead(req, res, remoteAddr, send) {
    // STRICT LOOPBACK-ONLY PROTECTION:
    // Reject any request arriving from non-loopback socket, carrying Cloudflare/reverse-proxy headers,
    // or targeting a non-local Host so the public tunnel can NEVER expose the local preview feed.
    if (!isLoopbackAddress(remoteAddr)) {
      send(403, { code: 'loopback_only' });
      req.resume();
      return;
    }
    for (const h of PROXY_PRESENCE_HEADERS) {
      if (req.headers[h] !== undefined) {
        send(403, { code: 'loopback_only' });
        req.resume();
        return;
      }
    }
    const hostHeader = String(req.headers.host || '').trim();
    if (!LOCAL_HOST_RE.test(hostHeader)) {
      send(403, { code: 'loopback_only' });
      req.resume();
      return;
    }

    const originHeader = req.headers.origin;
    const extraHeaders = {};
    if (originHeader !== undefined) {
      if (originHeader === 'null' || LOCAL_ORIGIN_RE.test(originHeader)) {
        extraHeaders['Access-Control-Allow-Origin'] = originHeader;
        extraHeaders['Vary'] = 'Origin';
        extraHeaders['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
        extraHeaders['Access-Control-Allow-Headers'] = 'Content-Type';
        extraHeaders['Access-Control-Allow-Private-Network'] = 'true';
      } else {
        send(403, { code: 'origin_denied' });
        req.resume();
        return;
      }
    }

    if (req.method === 'OPTIONS') {
      send(204, null, extraHeaders, { suppressLog: true });
      req.resume();
      return;
    }
    send(200, buildPreviewSnapshot(), extraHeaders, { suppressLog: true });
    req.resume();
  }

  const requestListener = async (req, res) => {
    let replied = false;
    let timer;

    function send(status, body, extraHeaders = {}, options = {}) {
      if (replied) return;
      replied = true;
      clearTimeout(timer);
      if (status === 204 && body === null) {
        res.writeHead(204, {
          'Cache-Control': 'no-store',
          'Connection': 'close',
          ...extraHeaders,
        });
        res.end();
        return;
      }
      const encoded = JSON.stringify(body);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(encoded),
        'Cache-Control': 'no-store',
        'Connection': 'close',
        ...extraHeaders,
      });
      res.end(encoded);
      if (!options.suppressLog) {
        try {
          logger({
            event: 'phase22n_ingress_result',
            path: req.url,
            status,
            code: body && body.code ? body.code : null,
            requestId: (body && body.request_id) || req.headers['x-lg-request-id'] || null,
          });
        } catch {}
      }
    }

    timer = setTimeout(() => {
      send(408, { code: 'request_timeout' });
      req.destroy();
    }, 5000);
    timer.unref();

    try {
      // Enforce no query parameters or credentials in URL.
      if (!req.url || req.url.includes('?')) {
        send(400, { code: 'query_forbidden' });
        req.resume();
        return;
      }
      assertNoTokenInUrl(`https://localhost${req.url}`);

      const remoteAddr = req.socket.remoteAddress || '';

      // Loopback-only read endpoint for local dashboard Engineering Preview panel.
      if (req.url === LOCAL_PREVIEW_READ_PATH && (req.method === 'GET' || req.method === 'OPTIONS')) {
        handleLocalPreviewRead(req, res, remoteAddr, send);
        return;
      }

      if (req.method !== 'POST' ||
          (req.url !== protocol.PATH && req.url !== STAGING_PROBE_PATH && req.url !== ENGINEERING_PREVIEW_PATH)) {
        send(404, { code: 'contract_rejected' });
        req.resume();
        return;
      }

      if (trustLocalReverseProxy) {
        if (!isLoopbackAddress(remoteAddr)) {
          send(403, { code: 'non_loopback_proxy_rejected' });
          req.resume();
          return;
        }
        if (String(req.headers['x-forwarded-proto'] || '').toLowerCase() !== 'https') {
          send(403, { code: 'insecure_proxy_proto' });
          req.resume();
          return;
        }
      }

      const now = clock();
      let bucket = rateBuckets.get(remoteAddr || 'local');
      if (!bucket || now - bucket.since > 1000) {
        bucket = { since: now, count: 0 };
        if (rateBuckets.size >= 1024) rateBuckets.delete(rateBuckets.keys().next().value);
        rateBuckets.set(remoteAddr || 'local', bucket);
      }
      if (++bucket.count > 40) {
        send(429, { code: 'rate_limited' });
        req.resume();
        return;
      }

      const names = req.rawHeaders.filter((_, i) => i % 2 === 0).map(n => n.toLowerCase());
      if (new Set(names).size !== names.length) {
        send(400, { code: 'duplicate_header' });
        req.resume();
        return;
      }
      const unknownHeaders = names.filter(n => !allowedHeaders.has(n));
      if (unknownHeaders.length > 0 ||
          req.headers['content-type'] !== 'application/json' ||
          !req.headers['content-length'] ||
          !/^(0|[1-9][0-9]{0,3})$/.test(req.headers['content-length'])) {
        if (unknownHeaders.length > 0) {
          try { logger({ event: 'phase22n_rejected_headers', path: req.url, unknownHeaders }); } catch {}
        }
        send(400, { code: 'malformed_headers' });
        req.resume();
        return;
      }

      const length = Number(req.headers['content-length']);
      if (length > protocol.MAX_BODY) {
        send(413, { code: 'payload_too_large' });
        req.resume();
        return;
      }

      const meta = { method: req.method, path: req.url, audience: protocol.AUDIENCE };
      for (const [hdr, field] of Object.entries(HEADER_MAP)) {
        meta[field] = req.headers[hdr];
      }

      const chunks = [];
      let total = 0;
      let overflow = false;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > protocol.MAX_BODY) {
          overflow = true;
          break;
        }
        chunks.push(chunk);
      }
      if (overflow || total !== length) {
        send(413, { code: 'payload_too_large' });
        return;
      }

      clearTimeout(timer);
      timer = setTimeout(() => send(503, { code: 'commit_not_confirmed' }), processingTimeoutMs);
      timer.unref();

      const rawBody = Buffer.concat(chunks);
      const result = (req.url === STAGING_PROBE_PATH)
        ? await handleStagingProbe(meta, rawBody)
        : (req.url === ENGINEERING_PREVIEW_PATH)
          ? await handleEngineeringPreview(meta, rawBody)
          : await engine.submit(meta, rawBody);
      send(result.status, result.body);
    } catch {
      send(503, { code: 'commit_not_confirmed' });
    }
  };

  const server = (key && cert)
    ? https.createServer({ key, cert, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', maxHeaderSize: 8192 }, requestListener)
    : http.createServer({ maxHeaderSize: 8192 }, requestListener);

  server.requestTimeout = 5000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 1000;

  return Object.freeze({
    server,
    getStagingProbeCommits: () => stagingProbeCommits,
    getEngineeringPreviewCommits: () => engineeringPreviewCommits,
    getLatestEngineeringPreview: () => latestPreviewSample,
    async listenLoopback(port = 0) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      return server.address();
    },
    async close() {
      await new Promise(resolve => server.close(() => resolve()));
    },
  });
}

module.exports = {
  STAGING_PROBE_PATH,
  ENGINEERING_PREVIEW_PATH,
  LOCAL_PREVIEW_READ_PATH,
  BASE_ALLOWED_HEADERS,
  REVERSE_PROXY_ALLOWED_HEADERS,
  createPhase22nIngressServer,
};
