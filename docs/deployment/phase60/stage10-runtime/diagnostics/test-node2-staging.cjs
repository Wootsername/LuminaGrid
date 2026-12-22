'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');
const test = require('node:test');
const protocol = require('../../../../../backend/ingestion-phase7/src/protocol.cjs');
const { startNode2Staging } = require('./node2-staging.cjs');

function packet({ sid = 2, key = Buffer.alloc(32, 32), signature, device = 'lg22-node002', timestamp = new Date().toISOString() } = {}) {
  const body = Buffer.from(JSON.stringify({ probe: 'phase22n_connectivity', streetlight_id: sid, timestamp }));
  const meta = { method: 'POST', path: '/v1/device/staging-probe', audience: protocol.AUDIENCE,
    deviceId: device, keyId: 'k_node002_v1', version: '1', timestamp, nonce: randomBytes(16).toString('hex'),
    requestId: randomBytes(16).toString('hex') };
  meta.signature = signature || protocol.mac(key, meta, protocol.sha(body));
  return { body, meta };
}

function send(port, packet, route = packet.meta.path) {
  const { meta, body } = packet;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': body.length, 'x-forwarded-proto': 'https',
        'x-lg-device-id': meta.deviceId, 'x-lg-key-id': meta.keyId, 'x-lg-key-version': meta.version,
        'x-lg-timestamp': meta.timestamp, 'x-lg-nonce': meta.nonce, 'x-lg-request-id': meta.requestId, 'x-lg-signature': meta.signature },
    }, res => {
      const chunks = [];
      res.on('data', data => chunks.push(data));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stage10-node2-staging-test-'));
  const runtime = await startNode2Staging({ directory, runId: 'stage10-node2-fixture', key: Buffer.alloc(32, 32), port: 0 });
  t.after(async () => {
    await runtime.shutdown();
    assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(directory), /^stage10-node2-staging-test-[a-zA-Z0-9]+$/);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { runtime, directory, port: runtime.address.port };
}

test('only three staging probes succeed, with durable arrival/auth/response diagnostics and telemetry 403', async t => {
  const f = await fixture(t);
  assert.equal((await send(f.port, packet(), '/v1/device/telemetry')).status, 403);
  for (let i = 0; i < 3; i++) assert.equal((await send(f.port, packet())).status, 200);
  assert.equal((await send(f.port, packet())).status, 403);
  const rows = fs.readFileSync(path.join(f.directory, 'ingress.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(row => row.kind === 'authentication_passed').length, 3);
  assert.equal(rows.filter(row => row.kind === 'request_completed' && row.http === 200).length, 3);
  assert.equal(rows.filter(row => row.kind === 'response_finished' && row.http === 200).length, 3);
  assert.equal(f.runtime.status().attempts, 3);
  assert.equal(f.runtime.status().firebaseWritten, false);
  assert.equal(fs.existsSync(path.join(f.directory, 'node1-ledger.sqlite')), false);
});

for (const [name, invalid, status] of [
  ['wrong HMAC', { signature: '0'.repeat(64) }, 401],
  ['spoofed SID', { sid: 1 }, 403],
  ['wrong device', { device: 'lg22-node001' }, 401],
  ['stale timestamp', { timestamp: '2020-01-01T00:00:00.000Z' }, 401],
]) {
  test(name + ' halts further probes', async t => {
    const f = await fixture(t);
    assert.equal((await send(f.port, packet(invalid))).status, status);
    assert.equal((await send(f.port, packet())).status, 403);
    assert.equal(f.runtime.status().halted, true);
  });
}

test('replay is rejected and shutdown releases the owned origin', async t => {
  const f = await fixture(t);
  const signed = packet();
  assert.equal((await send(f.port, signed)).status, 200);
  assert.equal((await send(f.port, signed)).body.code, 'replay_detected');
  await f.runtime.shutdown();
  assert.equal(fs.existsSync(path.join(f.directory, 'origin.lock')), false);
  await assert.rejects(send(f.port, packet()), { code: 'ECONNREFUSED' });
});

test('duplicate ownership and occupied ports reject startup with no stale diagnostic lock', async t => {
  const first = await fixture(t);
  await assert.rejects(startNode2Staging({ directory: first.directory, runId: 'stage10-other-fixture',
    key: Buffer.alloc(32, 32), port: 0 }), { code: 'EEXIST' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stage10-node2-staging-test-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await assert.rejects(startNode2Staging({ directory, runId: 'stage10-other-fixture',
    key: Buffer.alloc(32, 32), port: first.port }), { code: 'EADDRINUSE' });
  assert.equal(fs.existsSync(path.join(directory, 'origin.lock')), false);
  assert.equal((await send(first.port, packet())).status, 200);
});
