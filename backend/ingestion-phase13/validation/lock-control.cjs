'use strict';
// Deliberate startup lock against one disposable copy. No network or real data.
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { spawnSync } = require('node:child_process');
const { make } = require('../../ingestion-phase7/test/helpers.cjs');
const fixture = make();
fixture.close();
const lock = new DatabaseSync(path.join(fixture.dir, 'ledger.sqlite'));
let child;
try {
  // Force the caller to attempt a journal mode change while startup is locked.
  lock.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
  child = spawnSync(process.execPath, [path.resolve(__dirname, '../../ingestion-phase7/test/accept-worker.cjs'),
    fixture.dir], { encoding: 'utf8', timeout: 10000 });
} finally {
  lock.exec('ROLLBACK');
  lock.close();
}
const rerun = spawnSync(process.execPath, [path.resolve(__dirname, '../../ingestion-phase7/test/accept-worker.cjs'),
  fixture.dir], { encoding: 'utf8', timeout: 10000 });
const marker = 'PHASE13_ADMISSION ';
const events = (child.stderr || '').split(/\r?\n/).filter(line => line.startsWith(marker))
  .map(line => JSON.parse(line.slice(marker.length)));
console.log(JSON.stringify({ experiment: 'artificial_exclusive_ledger_lock', exit: child.status,
  signal: child.signal, events, releasedExit: rerun.status, releasedAccepted: rerun.stdout === '202' }));
