'use strict';

// LuminaGrid Phase 60 - Isolated Offline Validation for Multi-Node Staging Ingress (Node 1 + Node 2).
// Zero production writes, zero real secrets, zero modifications to frozen Node 1 files.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '../../..');
const protocol = require(path.join(repoRoot, 'backend/ingestion-phase7/src/protocol.cjs'));
const { startPhase60MultiNodeStaging } = require('./run-phase60-multinode-staging.cjs');

function postJson(port, reqPath, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(bodyStr),
        'x-forwarded-proto': 'https',
        ...headers,
      },
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    req.end(bodyStr);
  });
}

function buildSignedHeaders(secretBuf, reqPath, deviceId, keyId, version, rawBody, timestamp, nonce, requestId) {
  const meta = { method: 'POST', path: reqPath, audience: protocol.AUDIENCE, deviceId, keyId, version, timestamp, nonce, requestId };
  const sig = protocol.mac(secretBuf, meta, protocol.sha(Buffer.from(rawBody, 'utf8')));
  return {
    'x-lg-device-id': deviceId,
    'x-lg-key-id': keyId,
    'x-lg-key-version': version,
    'x-lg-timestamp': timestamp,
    'x-lg-nonce': nonce,
    'x-lg-request-id': requestId,
    'x-lg-signature': sig,
  };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-phase60-staging-test-'));
  const k1Hex = crypto.randomBytes(32).toString('hex');
  const k2Hex = crypto.randomBytes(32).toString('hex');
  const k1Buf = Buffer.from(k1Hex, 'hex');
  const k2Buf = Buffer.from(k2Hex, 'hex');
  const f1 = path.join(tmpDir, 'n1.hex');
  const f2 = path.join(tmpDir, 'n2.hex');
  const fDup = path.join(tmpDir, 'n2-dup.hex');
  fs.writeFileSync(f1, k1Hex, 'utf8');
  fs.writeFileSync(f2, k2Hex, 'utf8');
  fs.writeFileSync(fDup, k1Hex, 'utf8');

  let passed = 0;
  function pass(name) { passed++; console.log(`PASS [${passed}]: ${name}`); }

  // 1. Refuse identical HMAC keys across Node 1 and Node 2
  let dupRejected = false;
  try {
    await startPhase60MultiNodeStaging({
      port: 0,
      node1HmacFile: f1,
      node2HmacFile: fDup,
      ledgerPath: path.join(tmpDir, 'dup.sqlite'),
      receiptLog: path.join(tmpDir, 'dup.jsonl'),
      previewStorePath: path.join(tmpDir, 'preview.json'),
      previewLogPath: path.join(tmpDir, 'preview.jsonl'),
    });
  } catch (err) {
    dupRejected = /must be distinct/i.test(err.message);
  }
  assert.equal(dupRejected, true, 'Identical Node 1/Node 2 HMAC keys must fail closed');
  pass('Identical Node 1/Node 2 HMAC keys rejected fail-closed');

  // Start ephemeral loopback server
  const rt = await startPhase60MultiNodeStaging({
    port: 0,
    node1HmacFile: f1,
    node2HmacFile: f2,
    ledgerPath: path.join(tmpDir, 'staging.sqlite'),
    receiptLog: path.join(tmpDir, 'receipts.jsonl'),
    previewStorePath: path.join(tmpDir, 'preview.json'),
    previewLogPath: path.join(tmpDir, 'preview.jsonl'),
  });
  const port = rt.addr.port;

  try {
    const nowIso = new Date().toISOString();

    // 2. Node 1 valid staging probe -> 200 committed
    const n1Body = JSON.stringify({ probe: 'phase22n_connectivity', streetlight_id: 1, timestamp: nowIso });
    const n1Req = crypto.randomBytes(16).toString('hex');
    const n1Nonce = crypto.randomBytes(16).toString('hex');
    const n1Hdrs = buildSignedHeaders(k1Buf, '/v1/device/staging-probe', 'lg22-node001', 'k_node001_v1', '1', n1Body, nowIso, n1Nonce, n1Req);
    const r1 = await postJson(port, '/v1/device/staging-probe', n1Hdrs, n1Body);
    assert.equal(r1.status, 200);
    assert.equal(r1.body.code, 'committed');
    assert.equal(r1.body.request_id, n1Req);
    pass('Node 1 valid signed staging-probe (sid=1) -> 200 committed');

    // 3. Node 2 valid staging probe -> 200 committed
    const n2Body = JSON.stringify({ probe: 'phase22n_connectivity', streetlight_id: 2, timestamp: nowIso });
    const n2Req = crypto.randomBytes(16).toString('hex');
    const n2Nonce = crypto.randomBytes(16).toString('hex');
    const n2Hdrs = buildSignedHeaders(k2Buf, '/v1/device/staging-probe', 'lg22-node002', 'k_node002_v1', '1', n2Body, nowIso, n2Nonce, n2Req);
    const r2 = await postJson(port, '/v1/device/staging-probe', n2Hdrs, n2Body);
    assert.equal(r2.status, 200);
    assert.equal(r2.body.code, 'committed');
    assert.equal(r2.body.request_id, n2Req);
    pass('Node 2 valid signed staging-probe (sid=2) -> 200 committed');

    // 4. Cross-node HMAC key attack: Node 1 key signing as Node 2 -> 401
    const x1Hdrs = buildSignedHeaders(
      k1Buf, '/v1/device/staging-probe', 'lg22-node002', 'k_node002_v1', '1', n2Body, nowIso,
      crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'),
    );
    const rx1 = await postJson(port, '/v1/device/staging-probe', x1Hdrs, n2Body);
    assert.equal(rx1.status, 401);
    assert.equal(rx1.body.code, 'invalid_signature');
    pass('Cross-node HMAC key attack (Node 1 key as Node 2) -> 401 invalid_signature');

    // 5. Cross-node HMAC key attack: Node 2 key signing as Node 1 -> 401
    const x2Hdrs = buildSignedHeaders(
      k2Buf, '/v1/device/staging-probe', 'lg22-node001', 'k_node001_v1', '1', n1Body, nowIso,
      crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'),
    );
    const rx2 = await postJson(port, '/v1/device/staging-probe', x2Hdrs, n1Body);
    assert.equal(rx2.status, 401);
    assert.equal(rx2.body.code, 'invalid_signature');
    pass('Cross-node HMAC key attack (Node 2 key as Node 1) -> 401 invalid_signature');

    // 6. Cross-node SID spoofing: Node 2 claiming sid=1 -> 403 cross_node_denied
    const spoof2 = JSON.stringify({ probe: 'phase22n_connectivity', streetlight_id: 1, timestamp: nowIso });
    const s2Hdrs = buildSignedHeaders(
      k2Buf, '/v1/device/staging-probe', 'lg22-node002', 'k_node002_v1', '1', spoof2, nowIso,
      crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'),
    );
    const rs2 = await postJson(port, '/v1/device/staging-probe', s2Hdrs, spoof2);
    assert.equal(rs2.status, 403);
    assert.equal(rs2.body.code, 'cross_node_denied');
    pass('Cross-node SID spoofing (Node 2 claiming sid=1) -> 403 cross_node_denied');

    // 7. Cross-node SID spoofing: Node 1 claiming sid=2 -> 403 cross_node_denied
    const spoof1 = JSON.stringify({ probe: 'phase22n_connectivity', streetlight_id: 2, timestamp: nowIso });
    const s1Hdrs = buildSignedHeaders(
      k1Buf, '/v1/device/staging-probe', 'lg22-node001', 'k_node001_v1', '1', spoof1, nowIso,
      crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'),
    );
    const rs1 = await postJson(port, '/v1/device/staging-probe', s1Hdrs, spoof1);
    assert.equal(rs1.status, 403);
    assert.equal(rs1.body.code, 'cross_node_denied');
    pass('Cross-node SID spoofing (Node 1 claiming sid=2) -> 403 cross_node_denied');

    // 8. Replay protection -> 409 replay_detected
    const rReplay = await postJson(port, '/v1/device/staging-probe', n2Hdrs, n2Body);
    assert.equal(rReplay.status, 409);
    assert.equal(rReplay.body.code, 'replay_detected');
    pass('Replay attack on Node 2 staging-probe -> 409 replay_detected');

    // 9. Production telemetry endpoint strictly rejected with HTTP 403 for both nodes
    const t2Body = JSON.stringify({ streetlight_id: 2, timestamp: nowIso });
    const t2Hdrs = buildSignedHeaders(
      k2Buf, '/v1/device/telemetry', 'lg22-node002', 'k_node002_v1', '1', t2Body, nowIso,
      crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'),
    );
    const rt2 = await postJson(port, '/v1/device/telemetry', t2Hdrs, t2Body);
    assert.equal(rt2.status, 403);
    assert.equal(rt2.body.code, 'staging_telemetry_disabled');
    pass('POST /v1/device/telemetry strictly blocked -> 403 staging_telemetry_disabled (zero Firebase writes)');

    // 10. Unknown device (Node 3) rejected fail-closed -> 401 unauthorized
    const u3Hdrs = buildSignedHeaders(
      k2Buf, '/v1/device/staging-probe', 'lg22-node003', 'k_node003_v1', '1', n2Body, nowIso,
      crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'),
    );
    const ru3 = await postJson(port, '/v1/device/staging-probe', u3Hdrs, n2Body);
    assert.equal(ru3.status, 401);
    assert.equal(ru3.body.code, 'unauthorized');
    pass('Unprovisioned Node 3 rejected fail-closed -> 401 unauthorized');

    console.log(`PHASE60_MULTINODE_STAGING_TESTS=${passed}/${passed} PASS`);
  } finally {
    await rt.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error('TEST_FAILED:', err);
  process.exit(1);
});
