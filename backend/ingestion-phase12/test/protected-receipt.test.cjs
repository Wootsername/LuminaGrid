'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generateKeyPairSync, randomBytes } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { h, fixture } = require('./fixtures.cjs');
const { createApprovalSource } = require('../src/approval.cjs');
const { createProtectedProvider } = require('../src/provider.cjs');
const { preflight, assertSQLiteFloor } = require('../src/runtime.cjs');
const { assertProtectedFile, makeFileReader } = require('../src/protected-files.cjs');
const { fingerprintSnapshot } = require('../../ingestion-phase11/src/snapshot-guard.cjs');

const keyFile = (f, index = 0) => path.join(f.locations.keyDirectory, f.devices[index].reference + '.key');
const read = (session, f, index = 0, sid) => h.send(session, f.request(index, sid));

async function rejectsStartup(f, error) {
  await assert.rejects(async () => {
    const session = await f.start();
    await session.service.stop();
  }, error);
  assert.equal(fs.existsSync(f.config.lockPath), false);
}

test('runtime pin verifies the running executable and refuses a replaced path or old SQLite', () => {
  const f = fixture();
  assert.equal(preflight(process.execPath).sqlite, '3.54.1');
  const fake = path.join(f.directory, 'node.exe');
  fs.writeFileSync(fake, 'different binary');
  assert.throws(() => preflight(fake), /runtime_preflight_rejected/);
  assert.throws(() => preflight('node'), /runtime_preflight_rejected/);
  for (const version of ['3.51.2', '3.50.7', '2.99.0', 'unknown']) {
    assert.throws(() => assertSQLiteFloor(version), /runtime_sqlite_rejected/);
  }
});

test('approved snapshot authenticates isolated Node 1 and Node 3 over actual TLS with no ledger write', async () => {
  const f = fixture();
  const before = h.state(f.config.ledgerPath);
  const fingerprint = fingerprintSnapshot(f.config.ledgerPath);
  const session = await f.start();
  try {
    for (const index of [0, 1, 0]) {
      const response = await read(session, f, index);
      assert.equal(response.status, 404);
      assert.equal(response.body.code, 'receipt_not_found');
    }
    assert.deepEqual(Object.keys(session.service).sort(), ['address', 'policy', 'stop']);
    assert.equal(f.logs.filter(e => e.decision === 'authenticated_receipt_not_found').length, 3);
  } finally { await session.service.stop(); }
  assert.deepEqual(h.state(f.config.ledgerPath), before);
  assert.equal(fingerprintSnapshot(f.config.ledgerPath), fingerprint);
});

test('wrong key, wrong version, and both cross-node requests are denied', async () => {
  const f = fixture();
  const session = await f.start();
  try {
    assert.equal((await read(session, f, 0, 3)).status, 403);
    assert.equal((await read(session, f, 1, 1)).status, 403);
    const wrong = h.request({ device: { ...f.devices[0], key: randomBytes(32) } });
    assert.equal((await h.send(session, wrong)).status, 401);
    const version = h.request({ device: { ...f.devices[0], version: '2' } });
    assert.equal((await h.send(session, version)).status, 401);
    assert.equal(f.logs.filter(e => e.decision === 'authenticated_receipt_not_found').length, 0);
  } finally { await session.service.stop(); }
});

test('missing head, wrong head digest and generation, bad signature, or expired approval fail before locking', async () => {
  for (const condition of ['missing', 'digest', 'generation', 'signature', 'private-anchor', 'expired', 'hostname']) {
    const f = fixture();
    const head = f.publish();
    if (condition === 'missing') fs.unlinkSync(f.locations.headPath);
    if (condition === 'digest') fs.writeFileSync(f.locations.headPath, JSON.stringify({ ...head, approvalSha256: '0'.repeat(64) }));
    if (condition === 'generation') fs.writeFileSync(f.locations.headPath, JSON.stringify({ ...head, generation: 3 }));
    if (condition === 'signature') f.publish(f.approved, generateKeyPairSync('ed25519').privateKey);
    if (condition === 'private-anchor') fs.writeFileSync(f.locations.signerPath,
      f.signer.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    if (condition === 'expired') f.publish({ ...f.approved, expiresAt: h.NOW });
    if (condition === 'hostname') f.publish({ ...f.approved, hostname: 'different.test' });
    await rejectsStartup(f, /approval_rejected/);
  }
});

test('signed authority must match the SQLite registry identity and revoked state', async () => {
  const f = fixture();
  const devices = f.approved.devices.map((entry, i) => i === 1 ?
    { ...entry, active: false, keySha256: null } : entry);
  f.publish({ ...f.approved, devices });
  await rejectsStartup(f, /snapshot_binding_rejected/);
  const db = new DatabaseSync(f.config.ledgerPath);
  try { db.prepare('UPDATE devices SET active=0 WHERE sid=?').run('3'); }
  finally { db.close(); }
  const current = { ...f.approved, generation: 3, devices,
    snapshotSha256: fingerprintSnapshot(f.config.ledgerPath) };
  f.publish(current);
  const session = await f.start();
  try {
    assert.equal((await read(session, f, 1)).status, 401);
    assert.equal((await read(session, f)).status, 404);
  } finally { await session.service.stop(); }
});

test('independent current head blocks an older schema-valid backup and its signed approval', async () => {
  const f = fixture();
  const oldDatabase = fs.readFileSync(f.config.ledgerPath);
  const oldApproval = fs.readFileSync(f.approvalPath);
  const oldSignature = fs.readFileSync(f.signaturePath);
  const db = new DatabaseSync(f.config.ledgerPath);
  try { db.prepare("UPDATE devices SET active=0 WHERE sid='3'").run(); }
  finally { db.close(); }
  f.publish({ ...f.approved, generation: 3,
    snapshotSha256: fingerprintSnapshot(f.config.ledgerPath),
    devices: f.approved.devices.map((entry, i) => i ? { ...entry, active: false, keySha256: null } : entry) });
  fs.writeFileSync(f.config.ledgerPath, oldDatabase);
  await rejectsStartup(f, /unapproved_ledger_snapshot/);
  fs.writeFileSync(f.approvalPath, oldApproval);
  fs.writeFileSync(f.signaturePath, oldSignature);
  await rejectsStartup(f, /approval_rejected/);
});

test('missing snapshot and unsafe sidecars are refused without implicit creation', async () => {
  const f = fixture();
  fs.writeFileSync(f.config.ledgerPath + '-wal', '');
  await rejectsStartup(f, /snapshot_sidecar_rejected/);
  fs.unlinkSync(f.config.ledgerPath + '-wal');
  fs.unlinkSync(f.config.ledgerPath);
  await rejectsStartup(f);
  assert.equal(fs.existsSync(f.config.ledgerPath), false);
});

test('missing, oversized, substituted or public fixture key cannot start the service', async () => {
  for (const mode of ['missing', 'oversized', 'substituted', 'public']) {
    const f = fixture();
    if (mode === 'missing') fs.unlinkSync(keyFile(f));
    else if (mode === 'public') {
      const key = Buffer.alloc(32, 0x11);
      fs.writeFileSync(keyFile(f), key);
      f.publish({ ...f.approved, devices: f.approved.devices.map((entry, idx) => idx ?
        entry : { ...entry, keySha256: require('../src/approval.cjs').digest(key) }) });
    } else fs.writeFileSync(keyFile(f), randomBytes(mode === 'oversized' ? 33 : 32));
    await rejectsStartup(f, /protected_key_unavailable/);
  }
});

test('provider recovers after a key source restart and never serves cached key material', async () => {
  const f = fixture();
  const session = await f.start();
  try {
    fs.unlinkSync(keyFile(f));
    assert.equal((await read(session, f)).status, 401);
    fs.writeFileSync(keyFile(f), randomBytes(32));
    assert.equal((await read(session, f)).status, 503);
    fs.writeFileSync(keyFile(f), f.devices[0].key);
    assert.equal((await read(session, f)).status, 404);
  } finally { await session.service.stop(); }
});

test('issued key leases are wiped after the evaluator turn and retain no reusable cache', async () => {
  const f = fixture();
  const source = createApprovalSource({ ...f.fileSource, config: f.config, clock: () => h.NOW });
  const approved = await source.load();
  const provider = createProtectedProvider({ ...f.fileSource, approved, localTest: true,
    assertSnapshot() {} });
  const ref = f.config.keyReferences[0];
  const first = await provider.readKey(ref);
  assert.deepEqual(first.key, f.devices[0].key);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(first.key, Buffer.alloc(32));
  const second = await provider.readKey(ref);
  assert.deepEqual(second.key, f.devices[0].key);
  assert.notEqual(second.key, first.key);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(second.key, Buffer.alloc(32));
});

test('provider timeout cancels a read and never authorizes the timed-out request', async () => {
  const f = fixture();
  let pause = false, cancelled = false;
  const source = { ...f.fileSource, async readFile(file, limit, signal) {
    if (pause && file === keyFile(f)) {
      return new Promise((_, reject) => signal.addEventListener('abort', () => {
        cancelled = true;
        reject(Error('private provider error should not appear'));
      }, { once: true }));
    }
    return f.fileSource.readFile(file, limit, signal);
  } };
  const session = await f.start({ source });
  pause = true;
  try {
    assert.equal((await read(session, f)).status, 503);
    assert.equal(cancelled, true);
    assert.ok(!JSON.stringify(f.logs).includes('private provider error'));
    assert.ok(f.logs.every(event => event.decision !== 'authenticated_receipt_not_found'));
  } finally { await session.service.stop(); }
});

test('concurrent rotation invalidates an in-flight key lease and a stale head cannot reopen it', async () => {
  const f = fixture();
  const oldHead = fs.readFileSync(f.locations.headPath);
  let pause = false, entered, resume;
  const reading = new Promise(resolve => { entered = resolve; });
  const block = new Promise(resolve => { resume = resolve; });
  const source = { ...f.fileSource, async readFile(file, limit, signal) {
    const data = await f.fileSource.readFile(file, limit, signal);
    if (pause && file === keyFile(f)) { entered(); await block; }
    return data;
  } };
  f.config.limits.providerMs = 500;
  const session = await f.start({ source });
  pause = true;
  try {
    const inFlight = read(session, f);
    await reading;
    f.publish({ ...f.approved, generation: 3 });
    resume();
    assert.equal((await inFlight).status, 503);
    fs.writeFileSync(f.locations.headPath, oldHead);
    assert.equal((await read(session, f)).status, 503);
  } finally { resume(); await session.service.stop(); }
});

test('missing current authority or expired lease stops authentication after startup', async () => {
  const f = fixture();
  let now = h.NOW;
  const originalHead = fs.readFileSync(f.locations.headPath);
  const session = await f.start({ clock: () => now });
  try {
    fs.unlinkSync(f.locations.headPath);
    assert.equal((await read(session, f)).status, 503);
    fs.writeFileSync(f.locations.headPath, originalHead);
    assert.equal((await read(session, f)).status, 404);
    now = f.approved.expiresAt;
    assert.equal((await read(session, f)).status, 503);
    now = h.NOW;
    assert.equal((await read(session, f)).status, 503);
  } finally { await session.service.stop(); }
});

test('protected file policy rejects broad modes, wrong owners, hard links and oversized reads', async () => {
  const f = fixture();
  const stat = fs.statSync(keyFile(f));
  if (process.platform === 'linux') {
    fs.chmodSync(keyFile(f), 0o440);
    await makeFileReader({ linuxPermissions: true, uid: stat.uid, gid: stat.gid })(keyFile(f), 32);
    assert.throws(() => assertProtectedFile(fs.statSync(keyFile(f)), stat.uid + 1, stat.gid));
    fs.chmodSync(keyFile(f), 0o644);
    await assert.rejects(() => makeFileReader({ linuxPermissions: true, uid: stat.uid, gid: stat.gid })(keyFile(f), 32));
  }
  fs.linkSync(keyFile(f), path.join(f.directory, 'hardlink'));
  await assert.rejects(() => makeFileReader()(keyFile(f), 32));
  await assert.rejects(() => makeFileReader()(f.approvalPath, 16));
});

test('production profile and public listener are refused in fixture scope', async () => {
  const f = fixture();
  f.config.enabled = false;
  await rejectsStartup(f, /service_disabled/);
  f.config.enabled = true;
  f.config.bindHost = '0.0.0.0';
  await rejectsStartup(f, /receipt_policy_invalid/);
  f.config.bindHost = '127.0.0.1';
  f.config.hostname = f.config.allowedHostname = 'luminagrid-cf8c4.firebaseio.com';
  await rejectsStartup(f, /endpoint_rejected/);
  const cli = path.join(__dirname, '../src/cli.cjs');
  for (const args of [[], ['--synthetic-local'], ['--start-approved']]) {
    const processResult = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 5000 });
    assert.equal(processResult.status, 2);
    assert.match(processResult.stdout, /receipt_host_start_rejected/);
  }
});

function childFixture(f) {
  const file = path.join(f.directory, 'child-profile.json');
  fs.writeFileSync(file, JSON.stringify({ config: f.config, locations: f.locations, now: h.NOW }));
  const child = spawn(process.execPath, [path.join(__dirname, 'receipt-child.cjs'), file],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const reports = [];
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.resume();
  const ready = new Promise((resolve, reject) => {
    child.on('message', message => { reports.push(message); resolve(message); });
    child.once('error', reject);
    child.once('exit', () => reject(Error('child_exited_before_ready')));
  });
  const done = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  return { child, ready, done, reports, output: () => output };
}

test('fresh process is capability restricted, refuses a concurrent launch, and stops and restarts cleanly', { timeout: 20000 }, async () => {
  const f = fixture();
  const digest = fingerprintSnapshot(f.config.ledgerPath);
  for (let round = 0; round < 2; round++) {
    const c = childFixture(f);
    try {
      const ready = await c.ready;
      assert.equal(ready.ready, true);
      assert.equal(ready.forbidden, false);
      const session = { cfg: f.config, service: { address: () => ({ port: ready.port }) } };
      const req = f.request();
      assert.equal((await h.send(session, req)).status, 404);
      const second = childFixture(f);
      try {
        assert.deepEqual(await second.ready, { rejected: true });
        assert.equal((await second.done).code, 2);
      } finally { if (second.child.exitCode === null) second.child.kill(); }
      if (process.platform === 'linux') c.child.kill('SIGTERM');
      else c.child.send('stop');
      assert.equal((await c.done).code, 0);
      assert.deepEqual(c.reports.at(-1), { stopped: true, outbound: 0 });
      assert.ok(c.output().includes('authenticated_receipt_not_found'));
      for (const value of [req.meta.deviceId, req.meta.nonce, req.meta.requestId,
        req.meta.signature, f.devices[0].key.toString('hex'), f.locations.headPath]) {
        assert.ok(!c.output().includes(value));
      }
    } finally { if (c.child.exitCode === null && c.child.signalCode === null) c.child.kill(); }
    assert.equal(fs.existsSync(f.config.lockPath), false);
  }
  assert.equal(fingerprintSnapshot(f.config.ledgerPath), digest);
});

test('an abruptly terminated process preserves the snapshot and leaves a stale lock for review', { timeout: 20000 }, async () => {
  const f = fixture();
  const digest = fingerprintSnapshot(f.config.ledgerPath);
  const c = childFixture(f);
  try {
    assert.equal((await c.ready).ready, true);
    assert.equal(c.child.kill('SIGKILL'), true);
    const result = await c.done;
    assert.ok(result.signal || result.code !== 0);
    await assert.rejects(() => f.start(), /instance_lock_unavailable/);
    assert.equal(fingerprintSnapshot(f.config.ledgerPath), digest);
    // The child is proved dead by close and this is its own disposable lock.
    fs.unlinkSync(f.config.lockPath);
    const recovered = await f.start();
    try { assert.equal((await read(recovered, f)).status, 404); }
    finally { await recovered.service.stop(); }
  } finally { if (c.child.exitCode === null && c.child.signalCode === null) c.child.kill(); }
});
