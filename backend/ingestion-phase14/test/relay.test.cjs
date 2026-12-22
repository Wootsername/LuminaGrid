'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const { spawn } = require('node:child_process');
const { fixture, h } = require('../../ingestion-phase12/test/fixtures.cjs');
const { fingerprintSnapshot } = require('../../ingestion-phase11/src/snapshot-guard.cjs');
const materials = require(process.env.PHASE12_TLS_FIXTURE);
const binary = require('./../validation/native-build-results.json').binary;

async function tcpRelay(origin) {
  const sockets = new Set();
  const bind = net.createServer(incoming => {
    const outgoing = net.connect({ host: '127.0.0.1', port: origin });
    for (const socket of [incoming, outgoing]) {
      sockets.add(socket);
      socket.on('error', () => { incoming.destroy(); outgoing.destroy(); });
      socket.on('close', () => sockets.delete(socket));
    }
    incoming.pipe(outgoing).pipe(incoming);
  });
  await new Promise((resolve, reject) => {
    bind.once('error', reject);
    bind.listen(0, '127.0.0.1', resolve);
  });
  return { port: bind.address().port, async close() {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => bind.close(resolve));
  } };
}

function runClient(fixture, port, { mode = 'valid', root = 'ca.der', host = fixture.config.hostname } = {}) {
  const identity = fixture.devices[0], request = fixture.request();
  const input = [identity.deviceId, identity.keyId, identity.version, identity.key.toString('hex'),
    request.meta.timestamp, request.meta.requestId, request.meta.nonce].join('\n') + '\n';
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [String(port), host, path.join(materials.directory, root), mode]);
    let output = '';
    child.stderr.resume();
    child.stdin.on('error', reject);
    child.on('error', reject);
    const limit = setTimeout(() => { child.kill(); reject(Error('native_client_timeout')); }, 10000);
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 512) child.kill();
    });
    child.on('close', code => {
      clearTimeout(limit);
      if (code !== 0) { reject(Error('native_client_failed_' + code)); return; }
      try { resolve(JSON.parse(output)); }
      catch { reject(Error('native_client_invalid_summary')); }
    });
    child.stdin.end(input);
  });
}

async function protectedOrigin({ ecdsa = false } = {}) {
  const f = fixture();
  if (ecdsa) {
    f.config.tls.certPath = path.join(materials.directory, 'ec-chain.pem');
    f.config.tls.keyPath = path.join(materials.directory, 'ec-leaf.key');
  }
  const before = fingerprintSnapshot(f.config.ledgerPath);
  const rows = h.state(f.config.ledgerPath);
  const origin = await f.start();
  const relay = await tcpRelay(origin.service.address().port);
  return { f, relay, async close() {
    await relay.close();
    await origin.service.stop();
    assert.equal(fingerprintSnapshot(f.config.ledgerPath), before);
    assert.deepEqual(h.state(f.config.ledgerPath), rows);
  } };
}

for (const scheme of ['RSA', 'ECDSA with intermediate']) {
  test('native pinned BearSSL and Phase14 HMAC interoperate across raw TCP using ' + scheme, async () => {
    const origin = await protectedOrigin({ ecdsa: scheme !== 'RSA' });
    try {
      const result = await runClient(origin.f, origin.relay.port);
      assert.deepEqual(result, { sent: true, tlsError: 0, status: 404, outcome: 0, journalPending: true });
      assert.equal(origin.f.logs.filter(event => event.decision === 'authenticated_receipt_not_found').length, 1);
    } finally { await origin.close(); }
  });
}

test('transparent relay keeps backend strict Host, header and HMAC rejection intact', async () => {
  const origin = await protectedOrigin();
  try {
    for (const [mode, status] of [['wrong-host', 421], ['forwarded-header', 400], ['wrong-key', 401]]) {
      const result = await runClient(origin.f, origin.relay.port, { mode });
      assert.equal(result.sent, true);
      assert.equal(result.status, status);
      assert.notEqual(result.outcome, 0);
      assert.equal(result.journalPending, true);
    }
    assert.equal(origin.f.logs.filter(event => event.decision === 'authenticated_receipt_not_found').length, 0);
  } finally { await origin.close(); }
});

test('native BearSSL rejects wrong root and does not send signed HTTP', async () => {
  const origin = await protectedOrigin();
  try {
    const result = await runClient(origin.f, origin.relay.port, { root: 'wrong.der' });
    assert.equal(result.sent, false);
    assert.equal(result.status, -1);
    assert.notEqual(result.tlsError, 0);
    assert.ok(!origin.f.logs.some(e => e.decision === 'authenticated_receipt_not_found'));
  } finally { await origin.close(); }
});

test('native BearSSL checks certificate hostname independently of SNI server routing', async () => {
  const f = fixture();
  // This disposable server deliberately returns its valid lab certificate for
  // any SNI. A hostname mismatch must be caught by the native validator.
  const server = tls.createServer({
    key: fs.readFileSync(f.config.tls.keyPath), cert: fs.readFileSync(f.config.tls.certPath),
    minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
  }, socket => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const result = await runClient(f, server.address().port, { host: 'wrong.test' });
    assert.equal(result.sent, false);
    assert.equal(result.status, -1);
    assert.equal(result.tlsError, 56); // BR_ERR_X509_BAD_SERVER_NAME
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('receipt client preserves its journal after generic, mismatched or incomplete 404 and unexpected 200', async () => {
  const f = fixture();
  let alternative;
  const server = tls.createServer({
    key: fs.readFileSync(f.config.tls.keyPath), cert: fs.readFileSync(f.config.tls.certPath),
    minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
  }, socket => {
    socket.on('error', () => socket.destroy());
    let data = '';
    socket.on('data', chunk => {
      data += chunk.toString('utf8');
      const parts = data.split('\r\n\r\n', 2);
      if (parts.length < 2) return;
      const length = Number(parts[0].match(/\r\nContent-Length: (\d+)\r\n/)?.[1]);
      if (!Number.isInteger(length) || parts[1].length < length) return;
      const id = parts[0].match(/\r\nX-LG-Request-Id: ([0-9a-f]{32})\r\n/)[1];
      const { status, body, declared } = alternative(id);
      socket.end('HTTP/1.1 ' + status + ' Test\r\nContent-Type: application/json\r\nContent-Length: ' +
        (declared ?? body.length) + '\r\nConnection: close\r\n\r\n' + body);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const miss = id => JSON.stringify({ code: 'receipt_not_found', request_id: id });
  try {
    const cases = [
      [() => ({ status: 404, body: '{"code":"not_found"}' }), 1],
      [() => ({ status: 404, body: miss('0'.repeat(32)) }), 1],
      [id => ({ status: 404, body: miss(id).slice(0, -1), declared: miss(id).length }), 2],
      [id => ({ status: 404, body: JSON.stringify({ code: 'receipt_not_found', request_id: id, replay: false }) }), 1],
      [id => ({ status: 200, body: JSON.stringify({ code: 'committed', request_id: id }) }), 3],
    ];
    for (const [reply, outcome] of cases) {
      alternative = reply;
      const result = await runClient(f, server.address().port);
      assert.equal(result.sent, true);
      assert.equal(result.outcome, outcome);
      assert.equal(result.journalPending, true);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});
