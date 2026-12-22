'use strict';
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const [mode, file, worker] = process.argv.slice(2);
const db = new DatabaseSync(file, { readOnly: mode === 'reader', allowExtension: false });
db.exec('PRAGMA busy_timeout=5000');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

try {
  if (mode === 'reader') {
    db.exec('PRAGMA query_only=ON; BEGIN');
    const count = db.prepare('SELECT count(*) AS n FROM samples');
    assert.equal(count.get().n, 1);
    process.on('message', () => {
      assert.equal(count.get().n, 1);
      db.exec('COMMIT');
      assert.ok(count.get().n > 1);
      db.close();
      process.disconnect();
    });
    process.send('snapshot');
  } else {
    db.exec('PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0');
    if (mode === 'writer') {
      const add = db.prepare('INSERT INTO samples VALUES(?, ?)');
      for (let i = 1; i <= 80; i++) {
        db.exec('BEGIN IMMEDIATE');
        add.run(Number(worker) * 1000 + i, 'worker-' + worker + '-' + i);
        db.exec('COMMIT');
        if (i % 5 === 0) sleep(2);
      }
      db.close();
    } else if (mode === 'checkpoint' || mode === 'restart-checkpoint') {
      for (let i = 0; i < 80; i++) {
        const command = mode === 'checkpoint' ? 'PASSIVE' : 'RESTART';
        db.prepare('PRAGMA wal_checkpoint(' + command + ')').get();
        sleep(2);
      }
      db.close();
    } else if (mode === 'crash') {
      db.exec("BEGIN IMMEDIATE; INSERT INTO samples VALUES(1,'committed'); COMMIT");
      db.exec("BEGIN IMMEDIATE; INSERT INTO samples VALUES(2,'uncommitted')");
      process.send('crash-checkpoint');
      setInterval(() => {}, 1000);
    } else {
      throw Error('unknown lab mode');
    }
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  if (process.connected) process.disconnect();
}
