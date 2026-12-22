'use strict';

// LuminaGrid — Phase 22N Local Loopback HTTPS-Tunnel Ingress Runner (Node 1 Only).
//
// Modes:
//   --mode staging     (default) : Binds 127.0.0.1:8443 behind local reverse proxy (cloudflared).
//                                  Authenticates POST /v1/device/staging-probe (ZERO Firebase writes).
//                                  Explicitly REJECTS POST /v1/device/telemetry (403 staging_telemetry_disabled).
//   --mode live-node1            : Restricted exclusively to Node 1 (lg22-node001 / sid=1).
//                                  Requires explicit --allow-live-production-writes AND
//                                  LUMINAGRID_ALLOW_LIVE_NODE1_WRITES=1 (or --emulator-port for testing).
//
// SECRET HANDLING:
//   - NEVER accepts HMAC keys or Firebase passwords on command-line arguments.
//   - NEVER prints secrets or tokens to stdout/stderr/log files.
//   - Reads Node 1 HMAC key from user-ACL-protected file (--hmac-file, default
//     %LOCALAPPDATA%\LuminaGrid\phase22n\runtime\node1-hmac.hex) or env LUMINAGRID_NODE1_HMAC_HEX.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const { Ledger } = require(path.join(phase7Dir, 'src/ledger.cjs'));
const { Engine } = require(path.join(phase7Dir, 'src/engine.cjs'));
const { createPhase22nIngressServer } = require('./phase22n-https-ingress.cjs');
const { createProductionNode1DeviceAuthzWriter } = require('./production-node1-wss-writer.cjs');
const { claimTelemetryWindow } = require('./bounded-telemetry-window.cjs');

const DEFAULT_RUNTIME_DIR = path.join(
  process.env.LOCALAPPDATA || os.tmpdir(),
  'LuminaGrid',
  'phase22n',
  'runtime',
);
const DEFAULT_HMAC_FILE = path.join(DEFAULT_RUNTIME_DIR, 'node1-hmac.hex');
const DEFAULT_FIREBASE_AUTH_FILE = path.join(DEFAULT_RUNTIME_DIR, 'node1-firebase-auth.json');
const DEFAULT_RECEIPT_LOG = path.join(DEFAULT_RUNTIME_DIR, 'ingress-receipts.jsonl');
const DEFAULT_LEDGER_PATH = path.join(DEFAULT_RUNTIME_DIR, 'node1-ledger.sqlite');
const DEFAULT_PREVIEW_STORE = path.join(DEFAULT_RUNTIME_DIR, 'engineering-preview-node1.json');
const DEFAULT_PREVIEW_LOG = path.join(DEFAULT_RUNTIME_DIR, 'engineering-preview-node1.jsonl');

function parseArgs(argv) {
  const opts = {
    mode: 'staging',
    port: 8443,
    hmacFile: DEFAULT_HMAC_FILE,
    firebaseAuthFile: DEFAULT_FIREBASE_AUTH_FILE,
    receiptLog: DEFAULT_RECEIPT_LOG,
    ledgerPath: DEFAULT_LEDGER_PATH,
    previewStorePath: DEFAULT_PREVIEW_STORE,
    previewLogPath: DEFAULT_PREVIEW_LOG,
    allowLiveProductionWrites: false,
    emulatorPort: null,
    emulatorProjectId: 'demo-luminagrid-phase22n-node1',
    boundedWindowFile: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--hmac-file') opts.hmacFile = argv[++i];
    else if (a === '--firebase-auth-file') opts.firebaseAuthFile = argv[++i];
    else if (a === '--receipt-log') opts.receiptLog = argv[++i];
    else if (a === '--ledger-path') opts.ledgerPath = argv[++i];
    else if (a === '--preview-store') opts.previewStorePath = argv[++i];
    else if (a === '--preview-log') opts.previewLogPath = argv[++i];
    else if (a === '--allow-live-production-writes') opts.allowLiveProductionWrites = true;
    else if (a === '--emulator-port') opts.emulatorPort = Number(argv[++i]);
    else if (a === '--emulator-project') opts.emulatorProjectId = argv[++i];
    else if (a === '--bounded-window-file') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Missing bounded window file');
      opts.boundedWindowFile = argv[++i];
    }
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node run-phase22n-ingress.cjs [--mode staging|live-node1] [--port 8443] [--hmac-file <path>] [--receipt-log <path>] [--ledger-path <path>] [--allow-live-production-writes]');
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${a}`);
    }
  }
  if (opts.mode !== 'staging' && opts.mode !== 'live-node1') {
    throw new Error(`Unsupported --mode: ${opts.mode} (expected staging or live-node1)`);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error(`Invalid --port: ${opts.port}`);
  }
  return opts;
}

function loadNode1HmacKeyBuffer(hmacFile) {
  let rawHex = process.env.LUMINAGRID_NODE1_HMAC_HEX || '';
  if (!rawHex && hmacFile && fs.existsSync(hmacFile)) {
    rawHex = fs.readFileSync(hmacFile, 'utf8').trim();
  }
  rawHex = rawHex.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(rawHex)) {
    throw new Error(
      `Missing or invalid 64-hex Node 1 HMAC secret (checked LUMINAGRID_NODE1_HMAC_HEX and ${hmacFile})`,
    );
  }
  return Buffer.from(rawHex, 'hex');
}

function loadNode1FirebaseAuth(authFile) {
  let fileCfg = {};
  if (authFile && fs.existsSync(authFile)) {
    fileCfg = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  }
  return {
    apiKey: process.env.LUMINAGRID_FIREBASE_API_KEY || fileCfg.apiKey || null,
    expectedUid: process.env.LUMINAGRID_NODE1_FIREBASE_UID || fileCfg.expectedUid || null,
    deviceEmail: process.env.LUMINAGRID_NODE1_FIREBASE_EMAIL || fileCfg.deviceEmail || null,
    devicePassword: process.env.LUMINAGRID_NODE1_FIREBASE_PASSWORD || fileCfg.devicePassword || null,
  };
}

function appendJsonLine(filePath, record) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
}

const NODE1_DEVICE_BINDING = Object.freeze({
  deviceId: 'lg22-node001',
  logicalNode: 'node001',
  sid: '1',
  keyId: 'k_node001_v1',
  version: '1',
});

// Idempotent, conflict-rejecting startup binding check for Node 1.
// Reuses an identical active registration on restart (preserving WAL, receipts, and replay records)
// while failing closed on any genuine device_id, slot (sid), key_id, version, or revocation conflict.
function ensureNode1DeviceBinding(ledger, binding = NODE1_DEVICE_BINDING) {
  const byDevice = ledger.device(binding.deviceId);
  const bySid = ledger.db
    .prepare('SELECT device_id, logical_node, sid, key_id, version, active FROM devices WHERE sid=?')
    .get(binding.sid);

  if (bySid && bySid.device_id !== binding.deviceId) {
    throw new Error(
      `Device slot conflict for sid=${binding.sid}: already bound to device_id=${bySid.device_id}`,
    );
  }

  if (byDevice) {
    if (byDevice.logical_node !== binding.logicalNode ||
        byDevice.sid !== binding.sid ||
        byDevice.key_id !== binding.keyId ||
        byDevice.version !== binding.version) {
      throw new Error(
        `Device registration conflict for device_id=${binding.deviceId}: ` +
        `existing(logical_node=${byDevice.logical_node},sid=${byDevice.sid},key_id=${byDevice.key_id},version=${byDevice.version}) ` +
        `!= expected(logical_node=${binding.logicalNode},sid=${binding.sid},key_id=${binding.keyId},version=${binding.version})`,
      );
    }
    if (byDevice.active !== 1) {
      throw new Error(
        `Device registration for device_id=${binding.deviceId} is revoked (active=${byDevice.active}); refusing silent reactivation`,
      );
    }
    return 'reused';
  }

  ledger.provision(binding);
  return 'provisioned';
}

async function startPhase22nIngressRuntime(opts) {
  fs.mkdirSync(path.dirname(opts.ledgerPath), { recursive: true });
  if (opts.receiptLog) fs.mkdirSync(path.dirname(opts.receiptLog), { recursive: true });

  const keyBuf = loadNode1HmacKeyBuffer(opts.hmacFile);
  const ledger = new Ledger(opts.ledgerPath);
  // Node 1 ONLY binding (idempotent across restarts; fails closed on genuine conflicts)
  const deviceRegistrationStatus = ensureNode1DeviceBinding(ledger, NODE1_DEVICE_BINDING);

  const secrets = {
    get: (deviceId, keyId, version) =>
      (deviceId === 'lg22-node001' && keyId === 'k_node001_v1' && version === '1')
        ? keyBuf
        : null,
  };

  let writer = null;
  let bounded = null;
  let boundedTimer;
  let engine;

  if (opts.mode === 'staging') {
    // Public staging ingress MUST reject production telemetry writes!
    engine = {
      async submit() {
        return { status: 403, body: { code: 'staging_telemetry_disabled' } };
      },
      async waitIdle() {},
    };
  } else {
    if (opts.boundedWindowFile) {
      bounded = claimTelemetryWindow(opts.boundedWindowFile, event => {
        console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
        if (event.event === 'bounded_writer_closed') {
          delete process.env.LUMINAGRID_ALLOW_LIVE_NODE1_WRITES;
          if (writer) void writer.close().catch(() => {});
        }
      });
    }
    const assertLeafWrite = bounded?.assertLeafWrite;
    const isEmulator = Number.isInteger(opts.emulatorPort) && opts.emulatorPort > 0;
    if (isEmulator) {
      const uid = process.env.LUMINAGRID_NODE1_FIREBASE_UID || 'device-node001';
      writer = createProductionNode1DeviceAuthzWriter({
        projectId: opts.emulatorProjectId,
        databaseHost: '127.0.0.1',
        emulatorPort: opts.emulatorPort,
        expectedUid: uid,
        assertLeafWrite,
        emulatorRefreshTokenProvider: () => {
          const nowSec = Math.floor(Date.now() / 1000);
          const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
          const c = Buffer.from(JSON.stringify({
            aud: opts.emulatorProjectId,
            iss: `https://securetoken.google.com/${opts.emulatorProjectId}`,
            sub: uid,
            user_id: uid,
            iat: nowSec,
            exp: nowSec + 3600,
          })).toString('base64url');
          return `${h}.${c}.`;
        },
      });
    } else {
      const fbAuth = loadNode1FirebaseAuth(opts.firebaseAuthFile);
      writer = createProductionNode1DeviceAuthzWriter({
        allowLiveProductionWrites: opts.allowLiveProductionWrites,
        apiKey: fbAuth.apiKey,
        expectedUid: fbAuth.expectedUid,
        deviceEmail: fbAuth.deviceEmail,
        devicePassword: fbAuth.devicePassword,
        assertLeafWrite,
      });
    }

    const innerEngine = new Engine({
      ledger,
      secrets,
      storage: writer,
      clock: Date.now,
      admitDelivery: bounded ? record => bounded.admit(record) : undefined,
    });
    engine = {
      async submit(meta, rawBody) {
        if (!meta || meta.deviceId !== 'lg22-node001') {
          return { status: 403, body: { code: 'node1_only_restricted' } };
        }
        if (bounded && !bounded.canAdmit()) {
          return { status: 403, body: { code: 'staging_telemetry_disabled' } };
        }
        const res = await innerEngine.submit(meta, rawBody);
        appendJsonLine(opts.receiptLog, {
          ts: new Date().toISOString(),
          mode: opts.mode,
          path: '/v1/device/telemetry',
          deviceId: meta.deviceId,
          requestId: meta.requestId,
          status: res.status,
          code: res.body && res.body.code,
        });
        return res;
      },
      waitIdle: () => innerEngine.waitIdle(),
    };
    if (bounded) {
      boundedTimer = setInterval(bounded.refresh, 100);
      boundedTimer.unref();
    }
  }

  const ingress = createPhase22nIngressServer({
    engine,
    ledger,
    secrets,
    trustLocalReverseProxy: true,
    previewStorePath: opts.previewStorePath || DEFAULT_PREVIEW_STORE,
    previewHistoryLogPath: opts.previewLogPath || DEFAULT_PREVIEW_LOG,
    logger: entry => {
      const rec = {
        ts: new Date().toISOString(),
        mode: opts.mode,
        ...entry,
        stagingProbeCommits: ingress.getStagingProbeCommits(),
        engineeringPreviewCommits: ingress.getEngineeringPreviewCommits(),
      };
      appendJsonLine(opts.receiptLog, rec);
      console.log(JSON.stringify(rec));
    },
  });

  const addr = await ingress.listenLoopback(opts.port);
  console.log(JSON.stringify({
    event: 'phase22n_ingress_ready',
    mode: opts.mode,
    bind: `http://${addr.address}:${addr.port}`,
    nodeScope: 'lg22-node001 (sid=1 ONLY)',
    deviceRegistration: deviceRegistrationStatus,
    liveFirebaseWrites: opts.mode === 'live-node1' && !(Number.isInteger(opts.emulatorPort) && opts.emulatorPort > 0),
    ...(bounded ? { boundedWindow: bounded.state() } : {}),
    previewIngestEndpoint: '/v1/device/engineering-preview',
    previewReadEndpoint: `http://${addr.address}:${addr.port}/v1/preview/node001`,
    previewStore: opts.previewStorePath || DEFAULT_PREVIEW_STORE,
    receiptLog: opts.receiptLog,
  }));

  async function shutdown() {
    clearInterval(boundedTimer);
    if (bounded) bounded.close('writer_shutdown');
    await ingress.close();
    await engine.waitIdle();
    if (writer) await writer.close();
    ledger.close();
    keyBuf.fill(0);
  }

  return { ingress, addr, shutdown, writer };
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  startPhase22nIngressRuntime(opts)
    .then(rt => {
      const stop = async () => {
        try { await rt.shutdown(); } catch {}
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch(err => {
      console.error(`INGRESS_STARTUP_ERROR: ${err && err.message ? err.message : String(err)}`);
      process.exit(1);
    });
}

module.exports = {
  DEFAULT_RUNTIME_DIR,
  DEFAULT_HMAC_FILE,
  DEFAULT_FIREBASE_AUTH_FILE,
  DEFAULT_RECEIPT_LOG,
  DEFAULT_LEDGER_PATH,
  parseArgs,
  NODE1_DEVICE_BINDING,
  ensureNode1DeviceBinding,
  loadNode1HmacKeyBuffer,
  startPhase22nIngressRuntime,
};
