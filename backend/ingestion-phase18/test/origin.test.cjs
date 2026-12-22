'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const https = require('node:https');
const { randomBytes, X509Certificate } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { PassThrough } = require('node:stream');
const p = require('../../ingestion-phase7/src/protocol.cjs');
const { headerMap } = require('../../ingestion-phase7/src/https-service.cjs');
const { startLab } = require('../src/origin.cjs');
const { validateProfile, frameBinding } = require('../src/profile.cjs');
const { readPrivateFrame } = require('../src/frame.cjs');

const materials = require(process.env.PHASE18_TLS_FIXTURE);
const binary = require('../validation/native-build-results.json').binary;
const local = '127.0.0.1';
const at = file => path.join(materials.directory, file);

function profile(ecdsa = false) {
  return { scope: 'loopback-validation', approved: true, hostname: materials.hostname, port: 0,
    identity: { deviceId: 'offline-phase18-node1', keyId: 'offline-phase18-key1', version: '7' },
    tls: { certPath: at(ecdsa ? 'ec-chain.pem' : 'leaf.pem'),
      keyPath: at(ecdsa ? 'ec-leaf.key' : 'leaf.key'), rootPath: at('ca.pem'),
      rootSha256: new X509Certificate(fs.readFileSync(at('ca.pem'))).fingerprint256.replaceAll(':', '').toLowerCase() } };
}

function disposable(config) {
  const requestId = randomBytes(16);
  const key = randomBytes(32);
  const nonce = randomBytes(16).toString('hex');
  const frame = (p = config) => Buffer.concat([Buffer.from('LG18'), requestId, key,
    frameBinding(validateProfile(p))]);
  function signed({ patch = {}, sid = 1, when = Date.now(), signingKey = key, mutate } = {}) {
    const timestamp = new Date(when).toISOString();
    const meta = { method: 'POST', path: p.PATH, audience: p.AUDIENCE, ...config.identity,
      requestId: requestId.toString('hex'), nonce, timestamp, ...patch };
    const raw = Buffer.from(p.canonicalPayload({
      current: 1.8, voltage: 12, ambient_light: 1, power_consumption: 21.6, light_status: 'ON',
      timestamp, reading_id: 'r_18_abcd', streetlight_id: sid,
    }));
    meta.signature = p.mac(signingKey, meta, p.sha(raw));
    return { meta, raw: mutate ? mutate(raw) : raw };
  }
  return { requestId, key, nonce, frame, signed };
}

async function origin(t, { ecdsa, testLimits } = {}) {
  const config = profile(ecdsa), credentials = disposable(config), events = [];
  const service = await startLab(config, { testLimits, logger: event => events.push(event) });
  t.after(async () => { credentials.key.fill(0); await service.stop(); });
  return { ...credentials, config, events, service,
    arm() { const frame = credentials.frame(); assert.ok(service.arm(frame)); assert.ok(frame.every(byte => !byte)); } };
}

function send(origin, request, opts = {}) {
  const { meta, raw } = request;
  const hostname = origin.config.hostname;
  const headers = { Host: opts.host ?? hostname, 'Content-Type': 'application/json',
    'Content-Length': opts.length ?? raw.length, Connection: 'close', ...opts.headers };
  for (const [name, property] of Object.entries(headerMap)) headers[name] = meta[property];
  return new Promise(resolve => {
    const client = https.request({ host: local, port: origin.service.address.port, path: opts.path ?? p.PATH,
      method: opts.method ?? 'POST', servername: opts.sni ?? hostname, ca: opts.ca ?? fs.readFileSync(at('ca.pem')),
      rejectUnauthorized: true, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
      agent: false, timeout: 3500, headers }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    });
    client.once('error', error => resolve({ error: error.code }));
    client.once('timeout', () => client.destroy(Error('test_client_timeout')));
    client.end(raw);
  });
}

async function relay(t, upstream) {
  const sockets = new Set();
  const server = net.createServer(inbound => {
    const outbound = net.connect(upstream, local);
    for (const socket of [inbound, outbound]) {
      sockets.add(socket);
      socket.on('error', () => { inbound.destroy(); outbound.destroy(); });
      socket.on('close', () => sockets.delete(socket));
    }
    inbound.pipe(outbound).pipe(inbound);
  });
  server.listen(0, local);
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

function native(origin, port, { hostname = origin.config.hostname, der = 'ca.der', mode = 'valid' } = {}) {
  const chosen = { ...origin.config, hostname,
    tls: { ...origin.config.tls, rootSha256: new X509Certificate(fs.readFileSync(at(der)))
      .fingerprint256.replaceAll(':', '').toLowerCase() } };
  const payload = origin.frame(chosen);
  const identity = origin.config.identity;
  const input = [identity.deviceId, identity.keyId, identity.version, new Date().toISOString(), origin.nonce,
    payload.toString('hex')].join('\n') + '\n';
  payload.fill(0);
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [String(port), hostname, at(der), mode]);
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(Error('native_client_deadline')); }, 8500);
    child.stdin.on('error', reject);
    child.stderr.resume();
    child.on('error', reject);
    child.stdout.on('data', chunk => { output += chunk; if (output.length > 512) child.kill(); });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        if (code !== 0) throw Error('native_client_exit_' + code);
        resolve(JSON.parse(output));
      } catch (error) { reject(error); }
    });
    child.stdin.end(input);
  });
}

test('native frame parser accepts exactly one bound frame and refuses public, partial, extra, zero-ID and wrong-scope input', () => {
  assert.deepEqual(JSON.parse(execFileSync(binary, ['--self-test'], { timeout: 3000 })), { passed: true });
});

for (const ecdsa of [false, true]) {
  test('native firmware signing and pinned BearSSL over raw relay authenticate a miss with ' +
       (ecdsa ? 'ECDSA and intermediate' : 'RSA'), async t => {
    const f = await origin(t, { ecdsa });
    assert.equal(f.service.address.host, local);
    assert.equal(f.service.policy.database, false);
    assert.equal(f.service.policy.firebase, false);
    f.arm();
    const port = await relay(t, f.service.address.port);
    assert.deepEqual(await native(f, port),
      { sent: true, tlsError: 0, status: 404, outcome: 0, complete: true });
    assert.deepEqual(f.events, [{ event: 'receipt_decision', decision: 'authenticated_receipt_not_found', status: 404 }]);
  });
}

test('private frame input rejects truncation, trailing bytes and timeout', async () => {
  for (const length of [83, 85]) {
    const pipe = new PassThrough();
    const result = readPrivateFrame(pipe, 100);
    pipe.end(Buffer.alloc(length));
    await assert.rejects(result, /lab_private_input_rejected/);
  }
  const pipe = new PassThrough();
  await assert.rejects(readPrivateFrame(pipe, 20), /lab_private_input_rejected/);
  pipe.destroy();
});

test('missing key, wrong scope and public fixture key fail closed', async t => {
  const f = await origin(t);
  assert.equal((await send(f, f.signed())).status, 401);
  const wrongFrame = f.frame();
  wrongFrame[83] ^= 1;
  assert.equal(f.service.arm(wrongFrame), false);
  assert.ok(wrongFrame.every(byte => !byte));
  assert.equal(f.service.arm(f.frame()), false);
  const g = await origin(t);
  const publicFrame = g.frame();
  publicFrame.fill(0x33, 20, 52);
  assert.equal(g.service.arm(publicFrame), false);
  assert.equal((await send(g, g.signed())).status, 401);
});

test('invalid HMAC, expired timestamp, wrong device, wrong key version and wrong SID are denied', async t => {
  const f = await origin(t);
  f.arm();
  for (const [options, status, decision] of [
    [{ signingKey: Buffer.alloc(32, 92) }, 401, 'invalid_signature'],
    [{ when: Date.now() - 121000 }, 422, 'invalid_operation'],
    [{ patch: { deviceId: 'offline-other-device' } }, 401, 'unknown_device'],
    [{ patch: { version: '8' } }, 401, 'wrong_key_version'],
    [{ sid: 3 }, 403, 'wrong_streetlight'],
  ]) {
    assert.equal((await send(f, f.signed(options))).status, status);
    assert.equal(f.events.at(-1).decision, decision);
  }
});

test('generic route 404, wrong Host, forwarding header and oversized or modified body cannot authenticate', async t => {
  const f = await origin(t);
  f.arm();
  const r = f.signed();
  assert.deepEqual(await send(f, r, { path: '/' }), { status: 404, body: { code: 'contract_rejected' } });
  assert.equal((await send(f, r, { host: 'different.test' })).status, 421);
  assert.equal((await send(f, r, { headers: { 'X-Forwarded-For': local } })).status, 400);
  assert.equal((await send(f, { ...r, raw: Buffer.alloc(513) })).status, 413);
  assert.equal((await send(f, f.signed({ mutate: raw => Buffer.concat([raw, Buffer.from(' ')] ) }))).status, 401);
  assert.ok(!f.events.some(event => event.decision === 'authenticated_receipt_not_found'));
});

test('wrong CA and wrong origin SNI reject TLS before signed HTTP', async t => {
  const f = await origin(t);
  f.arm();
  const port = await relay(t, f.service.address.port);
  for (const opts of [{ der: 'wrong.der' }, { hostname: 'different.test' }]) {
    const result = await native(f, port, opts);
    assert.equal(result.sent, false);
    assert.notEqual(result.tlsError, 0);
  }
  assert.equal(f.events.length, 0);
});

test('concurrent signed attempts produce one successful miss and a replay is explicitly rejected', async t => {
  const f = await origin(t);
  f.arm();
  const r = f.signed();
  const pair = await Promise.all([send(f, r), send(f, r)]);
  assert.deepEqual(pair.map(x => x.status).sort(), [404, 409]);
  assert.deepEqual(await send(f, r), { status: 409, body: { code: 'attempt_consumed' } });
  assert.equal(f.service.arm(f.frame()), false);
  assert.equal(f.events.filter(e => e.decision === 'authenticated_receipt_not_found').length, 1);
});

test('expiry and explicit retirement deny the previously valid request', async t => {
  const old = await origin(t, { testLimits: { armMs: 25 } });
  old.arm();
  await delay(60);
  assert.equal((await send(old, old.signed())).status, 401);
  const f = await origin(t);
  f.arm();
  const r = f.signed();
  f.service.retire();
  assert.equal((await send(f, r)).status, 401);
  assert.equal(f.service.arm(f.frame()), false);
});

async function syntheticTls(t, action) {
  const sockets = new Set();
  const server = tls.createServer({
    cert: fs.readFileSync(at('leaf.pem')), key: fs.readFileSync(at('leaf.key')),
    minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
  }, socket => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    socket.once('data', () => action(socket));
  });
  server.listen(0, local);
  await once(server, 'listening');
  t.after(async () => { for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}

test('native BearSSL verifies hostname independently when a TLS server accepts arbitrary SNI', async t => {
  const f = await origin(t);
  const port = await syntheticTls(t, socket => socket.destroy());
  const result = await native(f, port, { hostname: 'different.test' });
  assert.equal(result.sent, false);
  assert.equal(result.tlsError, 56);
});

for (const [mode, action] of [
  ['truncated response', socket => socket.end('HTTP/1.1 404 Test\r\nContent-Type: application/json\r\nContent-Length: 80\r\n\r\n{"code":')],
  ['timeout', () => {}],
  ['connection loss', socket => socket.destroy()],
]) {
  test('native firmware observes ' + mode + ' as ambiguous and does not classify a receipt miss', async t => {
    const f = await origin(t);
    const port = await syntheticTls(t, action);
    const response = await native(f, port);
    assert.equal(response.sent, true);
    assert.equal(response.complete, false);
    assert.equal(response.outcome, 2);
  });
}

function refused(port) {
  return new Promise(resolve => {
    const socket = net.connect(port, local);
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', error => resolve(error.code === 'ECONNREFUSED'));
  });
}
test('graceful stop is idempotent, drains an incomplete socket and releases the listener', async t => {
  const f = await origin(t, { testLimits: { shutdownMs: 100 } });
  const stalled = net.connect(f.service.address.port, local);
  stalled.on('error', () => {});
  await once(stalled, 'connect');
  const first = f.service.stop();
  assert.equal(f.service.stop(), first);
  await first;
  assert.equal(await refused(f.service.address.port), true);
});
test('short overall lifetime shuts down even while disarmed', async t => {
  const f = await origin(t, { testLimits: { lifetimeMs: 110 } });
  await delay(180);
  assert.equal(await refused(f.service.address.port), true);
});

test('abrupt child shutdown loses the grant, releases loopback and starts the next process disarmed', async () => {
  const config = profile();
  const secrets = disposable(config);
  const arg = at('cli.json');
  fs.writeFileSync(arg, JSON.stringify(config));
  const processes = [];
  async function launch() {
    const child = spawn(process.execPath, [path.join(__dirname, '../src/cli.cjs'), '--loopback-validation', arg]);
    processes.push(child);
    child.stderr.resume();
    const readline = require('node:readline').createInterface({ input: child.stdout, terminal: false });
    const queue = [];
    readline.on('line', line => queue.push(JSON.parse(line)));
    async function event(name) {
      for (let attempts = 0; attempts < 200; attempts++) {
        const result = queue.find(item => item.event === name);
        if (result) return result;
        await delay(10);
      }
      throw Error('missing_child_event_' + name);
    }
    const { port } = await event('lab_ready');
    return { child, event, config, service: { address: { port } } };
  }
  try {
    const first = await launch();
    first.child.stdin.end(secrets.frame());
    await first.event('lab_armed');
    const closed = once(first.child, 'exit');
    first.child.kill('SIGKILL');
    await closed;
    assert.equal(await refused(first.service.address.port), true);
    const next = await launch();
    assert.equal((await send(next, secrets.signed())).status, 401);
  } finally {
    for (const child of processes) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    secrets.key.fill(0);
  }
});

test('profile rejects absent certificates, unsafe scopes, nonlocal fixture hostname and Firebase destination', async () => {
  const config = profile();
  await assert.rejects(startLab({ ...config, tls: {} }), /lab_tls_profile_rejected/);
  await assert.rejects(startLab({ ...config, approved: false }), /lab_profile_rejected/);
  await assert.rejects(startLab({ ...config, hostname: 'firebaseio.com.receipt.phase15.test' }), /lab_hostname_rejected/);
  await assert.rejects(startLab({ ...config, scope: 'owner-lab' }), /lab_hostname_rejected/);
  await assert.rejects(startLab({ ...config, tls: { ...config.tls, rootPath: at('wrong.pem') } }), /tls_identity_invalid/);
});
