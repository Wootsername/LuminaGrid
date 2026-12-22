'use strict';
const fs = require('node:fs');
const path = require('node:path');

function assertProtectedDirectory(directory, owner, group) {
  if (!path.isAbsolute(directory)) throw Error('protected_path_rejected');
  const target = fs.lstatSync(directory);
  if (!target.isDirectory() || target.uid !== owner || target.gid !== group ||
      (target.mode & 0o7777) !== 0o750) throw Error('protected_directory_rejected');
  for (let parent = path.dirname(directory); ; parent = path.dirname(parent)) {
    const stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || stat.uid !== owner || (stat.mode & 0o022)) {
      throw Error('protected_directory_rejected');
    }
    if (path.dirname(parent) === parent) return target;
  }
}

function assertProtectedFile(stat, owner, group) {
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== owner || stat.gid !== group ||
      (stat.mode & 0o7777) !== 0o440) throw Error('protected_file_rejected');
}

// The hosting layout verifies all ancestors before creating this file reader.
// The O_NONBLOCK flag prevents a substituted FIFO from blocking open.
function makeFileReader({ linuxPermissions = false, uid = 0, gid } = {}) {
  return async function readFile(file, limit, signal) {
    signal?.throwIfAborted();
    const entry = await fs.promises.lstat(file);
    if (!entry.isFile() || entry.nlink !== 1) throw Error('protected_file_rejected');
    if (linuxPermissions) assertProtectedFile(entry, uid, gid);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    const handle = await fs.promises.open(file, flags);
    const data = Buffer.alloc(limit + 1);
    try {
      const start = await handle.stat();
      if (start.dev !== entry.dev || start.ino !== entry.ino || !start.isFile() ||
          start.size < 1 || start.size > limit || start.nlink !== 1) throw Error('protected_file_rejected');
      if (linuxPermissions) assertProtectedFile(start, uid, gid);
      let offset = 0;
      while (offset < data.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const end = await handle.stat();
      const current = await fs.promises.lstat(file);
      signal?.throwIfAborted();
      if (!current.isFile() || current.dev !== end.dev || current.ino !== end.ino ||
          current.size !== end.size || current.mtimeMs !== end.mtimeMs ||
          current.ctimeMs !== end.ctimeMs || offset !== start.size || end.size !== start.size ||
          start.mtimeMs !== end.mtimeMs || start.ctimeMs !== end.ctimeMs) {
        throw Error('protected_file_changed');
      }
      return Buffer.from(data.subarray(0, offset));
    } finally {
      data.fill(0);
      await handle.close();
    }
  };
}

module.exports = { assertProtectedDirectory, assertProtectedFile, makeFileReader };
