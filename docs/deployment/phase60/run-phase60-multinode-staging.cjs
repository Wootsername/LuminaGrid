'use strict';

// LuminaGrid Phase 60 - Dedicated Multi-Node Staging Ingress Runner (Node 1 + Node 2).
//
// Strictly staging-only (ZERO Firebase writes):
//   - Authenticates POST /v1/device/staging-probe for BOTH lg22-node001 (sid=1, k_node001_v1)
//     and lg22-node002 (sid=2, k_node002_v1) using independent per-node HMAC keys.
//   - Rejects cross-node key reuse (401 invalid_signature) and cross-node SID spoofing (403 cross_node_denied).
//   - Explicitly rejects POST /v1/device/telemetry with HTTP 403 staging_telemetry_disabled.
//   - Never modifies frozen Node 1 files, node1-ledger.sqlite, or Firebase RTDB.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '../../..');
const phase7Dir = path.join(repoRoot, 'backend/ingestion-phase7');
const phase22nDir = path.join(repoRoot, 'backend/ingestion-phase22n/src');

const { Ledger } = require(path.join(phase7Dir, 'src/ledger.cjs'));
const { createPhase22nIngressServer } = require(path.join(phase22nDir, 'phase22n-https-ingress.cjs'));

const DEFAULT_RUNTIME_DIR = path.join(
  process.env.LOCALAPPDATA || os.tmpdir(),
  'LuminaGrid',
  'phase22n',
  'runtime',
);
const DEFAULT_PHASE60_DIR = path.join(
  process.env.LOCALAPPDATA || os.tmpdir(),
  'LuminaGrid',
  'phase60',
);

const NODE_BINDINGS = Object.freeze([
  Object.freeze({
    deviceId: 'lg22-node001',
    logicalNode: 'node001',
    sid: '1',
    keyId: 'k_node001_v1',
    version: '1',
  }),
  Object.freeze({
    deviceId: 'lg22-node002',
    logicalNode: 'node002',
    sid: '2',
    keyId: 'k_node002_v1',
    version: '1',
  }),
]);

function loadHexKeyBuffer(filePath, label) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Missing ${label} HMAC key file: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(raw)) {
    throw new Error(`Invalid 64-hex ${label} HMAC key in ${filePath}`);
  }
  return Buffer.from(raw, 'hex');
}

function ensureDeviceBinding(ledger, binding) {
  const byDevice = ledger.device(binding.deviceId);
  const bySid = ledger.db
    .prepare('SELECT device_id, logical_node, sid, key_id, version, active FROM devices WHERE sid=?')
    .get(binding.sid);

  if (bySid && bySid.device_id !== binding.deviceId) {
    throw new Error(`Device slot conflict for sid=${binding.sid}: bound to ${bySid.device_id}`);
  }
  if (byDevice) {
    if (
      byDevice.logical_node !== binding.logicalNode ||
      byDevice.sid !== binding.sid ||
      byDevice.key_id !== binding.keyId ||
      byDevice.version !== binding.version
    ) {
      throw new Error(`Device registration conflict for ${binding.deviceId}`);
    }
    if (byDevice.active !== 1) {
      throw new Error(`Device ${binding.deviceId} is revoked; refusing reactivation`);
    }
    return 'reused';
  }
  ledger.provision(binding);
  return 'provisioned';
}

function parseArgs(argv) {
  const opts = {
    port: 8443,
    node1HmacFile: path.join(DEFAULT_RUNTIME_DIR, 'node1-hmac.hex'),
    node2HmacFile: path.join(DEFAULT_RUNTIME_DIR, 'node2-hmac.hex'),
    ledgerPath: path.join(DEFAULT_PHASE60_DIR, 'phase60-multinode-staging.sqlite'),
    receiptLog: path.join(DEFAULT_PHASE60_DIR, 'phase60-staging-receipts.jsonl'),
    previewStorePath: path.join(DEFAULT_RUNTIME_DIR, 'engineering-preview-node1.json'),
    previewLogPath: path.join(DEFAULT_RUNTIME_DIR, 'engineering-preview-node1.jsonl'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--node1-hmac-file') opts.node1HmacFile = argv[++i];
    else if (a === '--node2-hmac-file') opts.node2HmacFile = argv[++i];
    else if (a === '--ledger-path') opts.ledgerPath = argv[++i];
    else if (a === '--receipt-log') opts.receiptLog = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error(`Invalid --port: ${opts.port}`);
  }
  return opts;
}

function appendJsonLine(filePath, record) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
}

async function startPhase60MultiNodeStaging(opts) {
  fs.mkdirSync(path.dirname(opts.ledgerPath), { recursive: true });
  if (opts.receiptLog) fs.mkdirSync(path.dirname(opts.receiptLog), { recursive: true });

  const key1 = loadHexKeyBuffer(opts.node1HmacFile, 'Node 1');
  const key2 = loadHexKeyBuffer(opts.node2HmacFile, 'Node 2');
  if (crypto.timingSafeEqual(key1, key2)) {
    key1.fill(0);
    key2.fill(0);
    throw new Error('SECURITY_VIOLATION: Node 1 and Node 2 HMAC keys must be distinct');
  }

  const ledger = new Ledger(opts.ledgerPath);
  const registration = {};
  for (const b of NODE_BINDINGS) {
    registration[b.deviceId] = ensureDeviceBinding(ledger, b);
  }

  const secrets = {
    get: (deviceId, keyId, version) => {
      if (deviceId === 'lg22-node001' && keyId === 'k_node001_v1' && version === '1') return key1;
      if (deviceId === 'lg22-node002' && keyId === 'k_node002_v1' && version === '1') return key2;
      return null;
    },
  };

  // Staging-only engine: ALWAYS rejects production telemetry with HTTP 403 (zero Firebase writes).
  const stagingOnlyEngine = {
    async submit() {
      return { status: 403, body: { code: 'staging_telemetry_disabled' } };
    },
    async waitIdle() {},
  };

  const ingress = createPhase22nIngressServer({
    engine: stagingOnlyEngine,
    ledger,
    secrets,
    trustLocalReverseProxy: true,
    previewStorePath: opts.previewStorePath,
    previewHistoryLogPath: opts.previewLogPath,
    logger: entry => {
      const rec = {
        ts: new Date().toISOString(),
        mode: 'phase60-multinode-staging',
        firebaseWritten: false,
        ...entry,
        stagingProbeCommits: ingress.getStagingProbeCommits(),
      };
      appendJsonLine(opts.receiptLog, rec);
      console.log(JSON.stringify(rec));
    },
  });

  const addr = await ingress.listenLoopback(opts.port);
  console.log(JSON.stringify({
    event: 'phase60_multinode_staging_ready',
    mode: 'staging',
    bind: `http://${addr.address}:${addr.port}`,
    nodes: ['lg22-node001 (sid=1)', 'lg22-node002 (sid=2)'],
    registration,
    liveFirebaseWrites: false,
    receiptLog: opts.receiptLog,
  }));

  async function shutdown() {
    await ingress.close();
    ledger.close();
    key1.fill(0);
    key2.fill(0);
  }

  return { ingress, addr, shutdown, ledger };
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  startPhase60MultiNodeStaging(opts)
    .then(rt => {
      const stop = async () => {
        try { await rt.shutdown(); } catch {}
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch(err => {
      console.error(`PHASE60_STAGING_ERROR: ${err && err.message ? err.message : String(err)}`);
      process.exit(1);
    });
}

module.exports = {
  NODE_BINDINGS,
  parseArgs,
  startPhase60MultiNodeStaging,
};
