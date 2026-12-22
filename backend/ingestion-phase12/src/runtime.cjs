'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const pin = require('../../ingestion-phase11/runtime-pin.json');
const { verifyRuntime } = require('../../ingestion-phase11/src/runtime-probe.cjs');

// SHA-256 of bin/node extracted from the verified Phase 11 Linux x64 archive.
const linuxExecutable = 'a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01';
const minimumSQLite = [3, 51, 3];

function assertSQLiteFloor(version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw Error('runtime_sqlite_rejected');
  }
  const numbers = version.split('.').map(Number);
  for (let index = 0; index < numbers.length; index++) {
    if (numbers[index] > minimumSQLite[index]) return;
    if (numbers[index] < minimumSQLite[index]) throw Error('runtime_sqlite_rejected');
  }
}

function preflight(executable, { hosting = false } = {}) {
  const platform = process.platform;
  try {
    if (!path.isAbsolute(executable) || process.arch !== 'x64' ||
        !['win32', 'linux'].includes(platform) || (hosting && platform !== 'linux')) throw Error();
    const supplied = fs.lstatSync(executable);
    if (!supplied.isFile() || supplied.isSymbolicLink() ||
        fs.realpathSync(executable) !== fs.realpathSync(process.execPath)) throw Error();
    const runningPath = platform === 'linux' ? '/proc/self/exe' : process.execPath;
    const handle = fs.openSync(runningPath, 'r');
    let digest;
    try {
      const running = fs.fstatSync(handle);
      if (running.dev !== supplied.dev || running.ino !== supplied.ino) throw Error();
      const hash = createHash('sha256');
      const block = Buffer.alloc(128 * 1024);
      let count;
      while ((count = fs.readSync(handle, block, 0, block.length, null))) {
        hash.update(block.subarray(0, count));
      }
      digest = hash.digest('hex');
    } finally { fs.closeSync(handle); }
    if (digest !== (platform === 'linux' ? linuxExecutable : pin.windows_x64.sha256)) throw Error();
    const identity = verifyRuntime();
    assertSQLiteFloor(identity.sqlite);
    const { DatabaseSync } = require('node:sqlite');
    const probe = new DatabaseSync(':memory:');
    try {
      for (const method of ['exec', 'prepare', 'setAuthorizer', 'close']) {
        if (typeof probe[method] !== 'function') throw Error();
      }
      const statement = probe.prepare('SELECT ? AS sample');
      if (statement.get(12).sample !== 12 ||
          typeof statement.all !== 'function' || typeof statement.run !== 'function') throw Error();
    } finally { probe.close(); }
    return Object.freeze({ ...identity, executableSha256: digest });
  } catch {
    throw Error('runtime_preflight_rejected');
  }
}

module.exports = { preflight, assertSQLiteFloor };
