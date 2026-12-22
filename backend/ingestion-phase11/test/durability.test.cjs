'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { DatabaseSync, backup } = require('node:sqlite');
const { verifyRuntime } = require('../src/runtime-probe.cjs');
const { assertApprovedSnapshot, fingerprintSnapshot } = require('../src/snapshot-guard.cjs');
const { Ledger } = require('../../ingestion-phase7/src/ledger.cjs');
const protocol = require('../../ingestion-phase7/src/protocol.cjs');
const fixtures = require('../../ingestion-phase7/test/helpers.cjs');
const { openReadOnlyLedger } = require('../../ingestion-phase10/src/read-only-ledger.cjs');
const { createReceiptEvaluator } = require('../../ingestion-phase10/src/receipt.cjs');
const { createSyntheticProvider, descriptors } = require('../../ingestion-phase10/fixtures/synthetic-provider.cjs');

function directory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'LuminaGrid-Phase11-'));
}

function startChild(mode, file, worker = '') {
  const child = spawn(process.execPath, [path.join(__dirname, 'ledger-child.cjs'), mode, file, worker],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  const done = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal, diagnostic })));
  function ready(expected) {
    return Promise.race([
      new Promise(resolve => child.once('message', m => { assert.equal(m, expected); resolve(); })),
      done.then(() => { throw new Error('Child exited before ' + expected); })
    ]);
  }
  return { child, done, ready };
}

function makeWal(file) {
  const db = new DatabaseSync(file, { allowExtension: false });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; CREATE TABLE samples(id INTEGER PRIMARY KEY, value TEXT NOT NULL UNIQUE)');
  return db;
}

function snapshotRows(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return ['devices', 'requests', 'nonces'].map(
      table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
  } finally { db.close(); }
}

async function makeSnapshot(ledger, target) {
  assert.equal(fs.existsSync(target), false);
  await backup(ledger.db, target);
  // Change journal mode on the disposable offline COPY only, never the source.
  const copy = new DatabaseSync(target);
  try { assert.equal(copy.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete'); }
  finally { copy.close(); }
  return fingerprintSnapshot(target);
}

test('candidate reports pinned SQLite, source ID, statement binding and constraint behavior', () => {
  assert.equal(verifyRuntime().sqlite, '3.54.1');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE values_test(id INTEGER PRIMARY KEY, text_value TEXT UNIQUE, payload BLOB)');
    const insert = db.prepare('INSERT INTO values_test VALUES(?, ?, ?)');
    assert.equal(insert.run(1, "literal' --", Buffer.from([0, 255])).changes, 1);
    const row = db.prepare('SELECT * FROM values_test WHERE id=$id').get({ $id: 1 });
    assert.equal(row.text_value, "literal' --");
    assert.deepEqual(Buffer.from(row.payload), Buffer.from([0, 255]));
    assert.throws(() => insert.run(2, row.text_value, null), /UNIQUE/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM values_test').get().n, 1);
  } finally { db.close(); }
});

test('independent WAL/FULL writers and checkpoints preserve an isolated read snapshot and every committed row', { timeout: 30000 }, async () => {
  const file = path.join(directory(), 'concurrent.sqlite');
  const db = makeWal(file);
  const children = [];
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2);
    db.exec("INSERT INTO samples VALUES(0,'baseline')");
    const reader = startChild('reader', file); children.push(reader);
    await reader.ready('snapshot');
    const workers = [startChild('writer', file, '1'), startChild('writer', file, '2'), startChild('checkpoint', file)];
    children.push(...workers);
    for (const worker of workers) {
      const result = await worker.done;
      assert.equal(result.code, 0, result.diagnostic);
    }
    // The reader's transaction prevents a full reset while its snapshot is pinned.
    const held = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    assert.ok(held.log > held.checkpointed);
    reader.child.send('release');
    const result = await reader.done;
    assert.equal(result.code, 0, result.diagnostic);
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    assert.deepEqual({ ...checkpoint }, { busy: 0, log: 0, checkpointed: 0 });
    assert.equal(fs.statSync(file + '-wal').size, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM samples').get().n, 161);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    db.close();
  }
});

test('writers can cycle a fully checkpointed WAL while another process requests RESTART', { timeout: 30000 }, async () => {
  const file = path.join(directory(), 'restart-checkpoint.sqlite');
  const db = makeWal(file);
  const workers = [startChild('writer', file, '1'), startChild('writer', file, '2'),
    startChild('restart-checkpoint', file)];
  try {
    for (const worker of workers) {
      const result = await worker.done;
      assert.equal(result.code, 0, result.diagnostic);
    }
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM samples').get().n, 160);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    for (const { child } of workers) if (child.exitCode === null && child.signalCode === null) child.kill();
    db.close();
  }
});

test('a killed process leaves committed WAL frames recoverable and rolls back its open transaction', { timeout: 15000 }, async () => {
  const file = path.join(directory(), 'kill.sqlite');
  const db = makeWal(file); db.close();
  const worker = startChild('crash', file);
  try {
    await worker.ready('crash-checkpoint');
    assert.ok(fs.statSync(file + '-wal').size > 0);
    assert.equal(worker.child.kill('SIGKILL'), true);
    const result = await worker.done;
    assert.ok(result.signal || result.code !== 0);
    const reopened = new DatabaseSync(file);
    try {
      assert.deepEqual(reopened.prepare('SELECT id FROM samples ORDER BY id').all().map(r => r.id), [1]);
      assert.equal(reopened.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(reopened.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    } finally { reopened.close(); }
  } finally {
    if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill();
  }
});

test('SQLITE_FULL rolls back Phase 7 admission and preserves the last successful durable state', () => {
  const dir = directory();
  const ledger = new Ledger(path.join(dir, 'full.sqlite'));
  try {
    fixtures.fixture.provision(ledger);
    const { meta, raw } = fixtures.request();
    const identity = ledger.device(meta.deviceId);
    const pageCount = ledger.db.prepare('PRAGMA page_count').get().page_count;
    // Fill the requests b-tree in one transaction, withholding additional pages.
    ledger.db.exec('PRAGMA max_page_count=' + pageCount);
    let last = null;
    for (let i = 0; i < 64; i++) {
      const r = i === 0 ? { meta, raw } : fixtures.request();
      try {
        ledger.accept(r.meta, protocol.parseBody(r.raw), identity, fixtures.NOW);
      } catch (error) {
        assert.equal(error.errcode, 13);
        assert.equal(ledger.request(r.meta.deviceId, r.meta.requestId), undefined);
        assert.equal(ledger.db.prepare('SELECT 1 FROM nonces WHERE nonce=?').get(r.meta.nonce), undefined);
        last = r;
        break;
      }
    }
    assert.ok(last, 'page ceiling must cause SQLITE_FULL');
    const count = ledger.db.prepare('SELECT count(*) AS n FROM requests').get().n;
    assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM nonces').get().n, count);
    assert.equal(ledger.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    ledger.db.exec('PRAGMA max_page_count=100000');
    assert.equal(ledger.accept(last.meta, protocol.parseBody(last.raw), identity, fixtures.NOW).state, 'PENDING');
  } finally { ledger.close(); }
});

test('consistent backup preserves pending/complete receipts and rejects an older valid ledger via the external pin', { timeout: 15000 }, async () => {
  const dir = directory();
  const source = path.join(dir, 'ledger.sqlite');
  const older = path.join(dir, 'older.sqlite');
  const latest = path.join(dir, 'latest.sqlite');
  const restore = path.join(dir, 'restored.sqlite');
  const ledger = new Ledger(source);
  const complete = fixtures.request({ device: fixtures.fixture.devices[0] });
  const pending = fixtures.request({ device: fixtures.fixture.devices[0] });
  let currentPin;
  let expected;
  try {
    fixtures.fixture.provision(ledger);
    await makeSnapshot(ledger, older);
    for (const request of [complete, pending]) {
      ledger.accept(request.meta, protocol.parseBody(request.raw),
        ledger.device(request.meta.deviceId), fixtures.NOW);
    }
    ledger.complete(ledger.claim(complete.meta.deviceId, complete.meta.requestId, fixtures.NOW));
    ledger.revoke(fixtures.fixture.devices[1].deviceId);
    assert.ok(fs.statSync(source + '-wal').size > 0);
    expected = ['devices', 'requests', 'nonces'].map(
      table => ledger.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
    currentPin = await makeSnapshot(ledger, latest);
    assert.equal(ledger.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  } finally { ledger.close(); }

  // Demonstrate that schema/integrity alone cannot detect rollback.
  const old = openReadOnlyLedger(older, { scope: 'staging-review' });
  try { assert.equal(old.lookupDevice(fixtures.fixture.devices[1].deviceId).active, 1); }
  finally { old.close(); }
  assert.throws(() => assertApprovedSnapshot(older, currentPin), /unapproved_ledger_snapshot/);
  assert.throws(() => assertApprovedSnapshot(latest, undefined), /unapproved_ledger_snapshot/);
  assert.throws(() => assertApprovedSnapshot(path.join(dir, 'missing.sqlite'), currentPin), /unapproved_ledger_snapshot/);
  fs.copyFileSync(latest, restore, fs.constants.COPYFILE_EXCL);
  assertApprovedSnapshot(restore, currentPin);
  assert.deepEqual(snapshotRows(restore), expected);

  const store = openReadOnlyLedger(restore, { scope: 'staging-review' });
  try {
    const { provider } = createSyntheticProvider();
    const reader = createReceiptEvaluator({ store, provider, keyReferences: descriptors.map(({ byte, ...reference }) => reference),
      scope: 'local-test', providerMs: 100, clock: () => fixtures.NOW });
    assert.equal((await reader.evaluate(complete.meta, complete.raw)).status, 200);
    assert.equal((await reader.evaluate(pending.meta, pending.raw)).status, 202);
    const revoked = fixtures.request({ device: fixtures.fixture.devices[1] });
    assert.equal((await reader.evaluate(revoked.meta, revoked.raw)).status, 401);
  } finally { store.close(); }
  assertApprovedSnapshot(restore, currentPin);
  assert.deepEqual(snapshotRows(restore), expected);
});

test('snapshot approval requires a quiescent single-file image and rejects stray sidecars', async () => {
  const dir = directory();
  const file = path.join(dir, 'ledger.sqlite');
  const snap = path.join(dir, 'snapshot.sqlite');
  const ledger = new Ledger(file);
  try {
    fixtures.fixture.provision(ledger);
    assert.throws(() => fingerprintSnapshot(file), /unapproved_ledger_snapshot/);
    const current = await makeSnapshot(ledger, snap);
    fs.writeFileSync(snap + '-wal', '');
    assert.throws(() => assertApprovedSnapshot(snap, current), /unapproved_ledger_snapshot/);
  } finally { ledger.close(); }
});
