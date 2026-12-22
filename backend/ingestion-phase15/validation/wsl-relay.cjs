'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fixture, h } = require('../../ingestion-phase12/test/fixtures.cjs');
const { preflight } = require('../../ingestion-phase12/src/runtime.cjs');
const { fingerprintSnapshot } = require('../../ingestion-phase11/src/snapshot-guard.cjs');
const { validateConfig } = require('../../ingestion-phase10/src/config.cjs');

const loopback = '127.0.0.1';
const snapshotPath = '/srv/luminagrid-receipt';
const authorityPath = '/srv/luminagrid-receipt-authority';
const summary = value => process.stdout.write(JSON.stringify(value) + '\n');

function mountStatus(target, scope) {
  const result = spawnSync('findmnt', ['-n', '-o', 'FSTYPE', scope, target], { encoding: 'utf8' });
  return { exists: fs.existsSync(target), filesystem: result.status === 0 ? result.stdout.trim() : null };
}

function hostFacts() {
  const snapshot = mountStatus(snapshotPath, '-M');
  const authority = mountStatus(authorityPath, '-M');
  return {
    snapshot, authority,
    distinctDevices: snapshot.filesystem && authority.filesystem
      ? fs.statSync(snapshotPath).dev !== fs.statSync(authorityPath).dev : null,
    tmpFilesystem: mountStatus(process.env.TMPDIR, '-T').filesystem,
    windowsDriveFilesystem: mountStatus('/mnt/c', '-T').filesystem,
    nonRoot: process.getuid() !== 0 && process.getgid() !== 0,
    init: fs.readFileSync('/proc/1/comm', 'utf8').trim(),
    tunDevice: fs.statSync('/dev/net/tun', { throwIfNoEntry: false })?.isCharacterDevice() ?? false,
    tailscaleCli: spawnSync('/bin/sh', ['-c', 'command -v tailscale >/dev/null']).status === 0,
  };
}

async function rawTcpRelay(originPort) {
  const open = new Set();
  const server = net.createServer(inbound => {
    const outbound = net.connect({ host: loopback, port: originPort });
    for (const socket of [inbound, outbound]) {
      open.add(socket);
      socket.on('error', () => { inbound.destroy(); outbound.destroy(); });
      socket.on('close', () => open.delete(socket));
    }
    inbound.pipe(outbound).pipe(inbound);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, resolve);
  });
  return {
    address: server.address(),
    async stop() {
      for (const socket of open) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function waitForWindows() {
  return new Promise(resolve => {
    const stop = () => {
      clearTimeout(timer);
      process.stdin.removeListener('data', stop);
      process.stdin.removeListener('end', stop);
      process.stdin.pause();
      resolve();
    };
    const timer = setTimeout(stop, 15000);
    process.stdin.once('data', stop);
    process.stdin.once('end', stop);
    process.stdin.resume();
  });
}

function expectClosed(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: loopback, port });
    socket.once('connect', () => { socket.destroy(); reject(Error('listener_still_open')); });
    socket.once('error', error => {
      if (error.code === 'ECONNREFUSED') resolve();
      else reject(Error('listener_status_indeterminate'));
    });
    socket.setTimeout(2000, () => { socket.destroy(); reject(Error('listener_check_timeout')); });
  });
}

async function main() {
  const runtime = preflight(process.execPath);
  const host = hostFacts();
  const f = fixture();
  const before = fingerprintSnapshot(f.config.ledgerPath);
  const initialRows = h.state(f.config.ledgerPath);
  const origin = await f.start();
  let relay;
  const verified = [];
  const verify = async (name, run) => {
    await run();
    verified.push(name);
  };

  const originAddress = origin.service.address();
  try {
    relay = await rawTcpRelay(originAddress.port);
    await verify('origin_and_relay_loopback_only', () => {
      assert.equal(originAddress.host, loopback);
      assert.equal(relay.address.address, loopback);
      assert.equal(host.tmpFilesystem, 'ext4');
      assert.equal(host.nonRoot, true);
    });
    await verify('receipt_only_policy', () => {
      assert.deepEqual(origin.service.policy, {
        mode: 'receipt-only', firebase: false, admission: false, dispatch: false,
        recovery: false, provisioning: false,
      });
    });
    await verify('invalid_destination_profile', () => {
      // Configuration parsing only; this host is never resolved or contacted.
      const invalid = 'unused-phase15-default-rtdb.firebaseio.com';
      assert.throws(() => validateConfig({ ...f.config, hostname: invalid, allowedHostname: invalid }), {
        code: 'endpoint_rejected',
      });
    });

    const throughRelay = { cfg: f.config, service: { address: () => relay.address } };
    const request = f.request();
    await verify('signed_tls12_receipt_through_wsl_raw_relay', async () => {
      const response = await h.send(throughRelay, request);
      assert.equal(response.status, 404);
      assert.equal(response.protocol, 'TLSv1.2');
      assert.deepEqual(response.body, { code: 'receipt_not_found', request_id: request.meta.requestId });
      assert.equal(f.logs.filter(event => event.decision === 'authenticated_receipt_not_found').length, 1);
    });
    await verify('strict_host_and_header_framing', async () => {
      assert.equal((await h.send(throughRelay, request, { host: 'different.test' })).status, 421);
      assert.equal((await h.send(throughRelay, request, { extra: { 'X-Forwarded-For': loopback } })).status, 400);
      assert.equal(f.logs.filter(event => event.decision === 'authenticated_receipt_not_found').length, 1);
    });

    summary({
      ready: true, relayPort: relay.address.port, originPort: originAddress.port,
      hostname: f.config.hostname, ca: fs.readFileSync(f.config.tls.rootPath, 'ascii'),
    });
    await waitForWindows();
  } finally {
    if (relay) await relay.stop();
    await origin.service.stop();
  }

  await verify('safe_shutdown_closes_relay_and_origin', async () => {
    await Promise.all([expectClosed(relay.address.port), expectClosed(originAddress.port)]);
  });
  await verify('snapshot_hash_and_rows_unchanged', () => {
    assert.equal(fingerprintSnapshot(f.config.ledgerPath), before);
    assert.deepEqual(h.state(f.config.ledgerPath), initialRows);
  });
  summary({ verified, runtime, host, certificate: 'disposable intermediate chain; OpenSSL verification passed' });
}

main().catch(error => {
  summary({ ready: false, failure: error.code ?? error.name, line: error.stack?.split('\n')[1]?.match(/:(\d+):\d+\)/)?.[1] });
  process.exitCode = 1;
});
