'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, timingSafeEqual } = require('node:crypto');

function fail() {
  throw new Error('unapproved_ledger_snapshot');
}

// Only a closed single-file snapshot in rollback-journal mode is eligible.
// The caller keeps the ledger path and directory immutable to the reader.
function fingerprintSnapshot(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail();
  try {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (fs.existsSync(file + suffix)) fail();
    }
    const location = fs.lstatSync(file);
    if (!location.isFile() || location.isSymbolicLink()) fail();
    const descriptor = fs.openSync(file, 'r');
    try {
      const before = fs.fstatSync(descriptor);
      if (before.ino !== location.ino || before.dev !== location.dev) fail();
      const header = Buffer.alloc(100);
      if (fs.readSync(descriptor, header, 0, header.length, 0) !== 100 ||
          header.subarray(0, 16).toString('ascii') !== 'SQLite format 3\0' ||
          header[18] !== 1 || header[19] !== 1) fail();
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let count;
      while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
        hash.update(buffer.subarray(0, count));
      }
      const after = fs.fstatSync(descriptor);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) fail();
      return hash.digest('hex');
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {
    fail();
  }
}

// The digest must come from the independently retained current approval.
// A digest stored inside or restored alongside the ledger is not a rollback fence.
function assertApprovedSnapshot(file, trustedCurrentDigest) {
  if (typeof trustedCurrentDigest !== 'string' || !/^[a-f0-9]{64}$/.test(trustedCurrentDigest)) fail();
  const actual = fingerprintSnapshot(file);
  if (!timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(trustedCurrentDigest, 'hex'))) fail();
}

module.exports = { assertApprovedSnapshot, fingerprintSnapshot };
