'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync, backup } = require('node:sqlite');
const { verifyRuntime } = require('../src/runtime-probe.cjs');
const { fingerprintSnapshot, assertApprovedSnapshot } = require('../src/snapshot-guard.cjs');
const { Ledger } = require('../../ingestion-phase7/src/ledger.cjs');
const fixtures = require('../../ingestion-phase7/fixtures/synthetic.cjs');
const { openReadOnlyLedger } = require('../../ingestion-phase10/src/read-only-ledger.cjs');

async function permissions(dir) {
  assert.notEqual(process.getuid(), 0);
  const source = new Ledger(path.join(dir, 'source.sqlite'));
  const restricted = fs.mkdtempSync(path.join(dir, 'restricted-'));
  const snapshot = path.join(restricted, 'snapshot.sqlite');
  try {
    fixtures.provision(source);
    await backup(source.db, snapshot);
  } finally { source.close(); }
  const snapshotDb = new DatabaseSync(snapshot);
  try { assert.equal(snapshotDb.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete'); }
  finally { snapshotDb.close(); }
  const approved = fingerprintSnapshot(snapshot);
  fs.chmodSync(snapshot, 0o440);
  fs.chmodSync(restricted, 0o550);
  try {
    assert.throws(() => fs.openSync(snapshot, 'r+'), { code: 'EACCES' });
    assert.throws(() => fs.openSync(path.join(restricted, 'denied'), 'wx'), { code: 'EACCES' });
    assertApprovedSnapshot(snapshot, approved);
    const view = openReadOnlyLedger(snapshot, { scope: 'staging-review' });
    try { assert.equal(view.lookupDevice(fixtures.devices[0].deviceId).sid, '1'); }
    finally { view.close(); }
    assertApprovedSnapshot(snapshot, approved);
    console.log(JSON.stringify({ check: 'non-root read-only snapshot', result: 'PASS', mode: '0440 / 0550' }));
  } finally {
    fs.chmodSync(restricted, 0o750);
    fs.chmodSync(snapshot, 0o640);
  }
}

function enospc(dir) {
  const db = new DatabaseSync(path.join(dir, 'limited.sqlite'));
  const filler = path.join(dir, 'filler');
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; CREATE TABLE samples(id INTEGER PRIMARY KEY, payload BLOB); INSERT INTO samples VALUES(1, x'01')");
    const space = fs.statfsSync(dir);
    assert.ok(space.bsize * space.blocks <= 1024 * 1024);
    const fillerFd = fs.openSync(filler, 'wx');
    try {
      const content = Buffer.alloc(4096);
      for (;;) {
        try { fs.writeSync(fillerFd, content); }
        catch (error) { assert.equal(error.code, 'ENOSPC'); break; }
      }
    } finally { fs.closeSync(fillerFd); }
    assert.equal(fs.statfsSync(dir).bavail, 0);
    const pending = db.prepare('INSERT INTO samples VALUES(?, ?)');
    assert.throws(() => pending.run(2, Buffer.alloc(256 * 1024)), error => {
      assert.equal(error.errcode, 13); // SQLITE_FULL from real filesystem ENOSPC.
      return true;
    });
    assert.deepEqual(db.prepare('SELECT id FROM samples').all().map(row => row.id), [1]);
    fs.unlinkSync(filler);
    assert.equal(pending.run(2, Buffer.alloc(256 * 1024)).changes, 1);
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { db.close(); }
  console.log(JSON.stringify({ check: 'OS ENOSPC on isolated 1 MiB tmpfs', result: 'PASS', sqliteError: 'SQLITE_FULL' }));
}

async function main() {
  verifyRuntime();
  const [mode, dir] = process.argv.slice(2);
  assert.ok(path.isAbsolute(dir));
  if (mode === 'permissions') await permissions(dir);
  else if (mode === 'enospc') enospc(dir);
  else throw Error('unknown filesystem test mode');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
