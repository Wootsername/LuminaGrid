'use strict';
// Disposable test origin and raw local relay, both inside Ubuntu WSL.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const { X509Certificate } = require('node:crypto');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { startLab } = require('../src/origin.cjs');
const { readPrivateFrame } = require('../src/frame.cjs');
const { directory, hostname } = require(process.env.PHASE18_TLS_FIXTURE);

const local = '127.0.0.1';
const root = path.join(directory, 'ca.pem');
const pem = fs.readFileSync(root, 'ascii');
const rootSha256 = new X509Certificate(pem).fingerprint256.replaceAll(':', '').toLowerCase();
const profile = {
  scope: 'loopback-validation', approved: true, hostname, port: 0,
  identity: { deviceId: 'offline-wsl-node1', keyId: 'offline-wsl-key', version: '1' },
  tls: { certPath: path.join(directory, 'leaf.pem'), keyPath: path.join(directory, 'leaf.key'),
    rootPath: root, rootSha256 },
};
const log = value => process.stdout.write(JSON.stringify(value) + '\n');

function refused(port) {
  return new Promise(resolve => {
    const socket = net.connect(port, local);
    socket.once('error', error => resolve(error.code === 'ECONNREFUSED'));
    socket.once('connect', () => { socket.destroy(); resolve(false); });
  });
}

async function gracefulCli() {
  const profilePath = path.join(directory, 'wsl-profile.json');
  fs.writeFileSync(profilePath, JSON.stringify(profile), { mode: 0o600 });
  const child = spawn(process.execPath, [path.resolve(__dirname, '../src/cli.cjs'),
    '--loopback-validation', profilePath], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  let stdout = '';
  const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
  const exited = once(child, 'exit');
  let port;
  child.stdout.on('data', chunk => {
    stdout += chunk;
    if (!port && stdout.includes('\n')) {
      const message = JSON.parse(stdout.split('\n')[0]);
      assert.equal(message.event, 'lab_ready');
      port = message.port;
      child.kill('SIGTERM');
    }
  });
  try {
    assert.deepEqual(await exited, [0, null]);
    assert.match(stdout, /"event":"lab_stopped"/);
    assert.equal(await refused(port), true);
  } finally { clearTimeout(deadline); child.stdin.destroy(); }
}

async function main() {
  // Validate the real CLI SIGTERM path while it is still waiting for a frame.
  await gracefulCli();
  let accepted = 0, done;
  const decision = new Promise(resolve => { done = resolve; });
  const origin = await startLab(profile, { logger(event) {
    if (event.decision === 'authenticated_receipt_not_found') { accepted++; done(); }
  } });
  const sockets = new Set();
  const relay = net.createServer(incoming => {
    const outgoing = net.connect(origin.address.port, local);
    for (const sock of [incoming, outgoing]) {
      sockets.add(sock);
      sock.on('error', () => { incoming.destroy(); outgoing.destroy(); });
      sock.on('close', () => sockets.delete(sock));
    }
    incoming.pipe(outgoing).pipe(incoming);
  });
  relay.listen(0, local);
  await once(relay, 'listening');
  const port = relay.address().port;
  let timer;
  try {
    log({ ready: true, port, hostname, pem, rootSha256, identity: profile.identity });
    const privateFrame = await readPrivateFrame(process.stdin, 10000);
    assert.ok(origin.arm(privateFrame));
    log({ armed: true });
    await Promise.race([decision, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('fixture_request_deadline')), 12000);
    })]);
    await new Promise(resolve => setTimeout(resolve, 600)); // let the reply reach Windows
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => relay.close(resolve));
    await origin.stop();
  }
  assert.equal(await refused(port), true);
  assert.equal(await refused(origin.address.port), true);
  assert.equal(accepted, 1);
  log({ accepted, originAndRelayClosed: true, cliGracefulStop: true });
}
main().catch(() => { log({ failure: 'wsl_lab_fixture_failed' }); process.exitCode = 1; });
