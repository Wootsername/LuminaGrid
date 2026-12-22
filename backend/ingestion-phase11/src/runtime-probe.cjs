'use strict';
const assert = require('node:assert/strict');
const { DatabaseSync, backup, constants } = require('node:sqlite');
const pin = require('../runtime-pin.json');

function verifyRuntime() {
  const database = new DatabaseSync(':memory:', { allowExtension: false });
  try {
    const embedded = database.prepare(
      'SELECT sqlite_version() AS sqlite, sqlite_source_id() AS sqliteSourceId'
    ).get();
    assert.equal(process.versions.node, pin.node);
    assert.equal(process.arch, 'x64');
    assert.equal(embedded.sqlite, pin.sqlite);
    assert.equal(embedded.sqliteSourceId, pin.sqliteSourceId);
    assert.equal(typeof database.setAuthorizer, 'function');
    assert.equal(typeof backup, 'function');
    assert.equal(typeof constants.SQLITE_DENY, 'number');
    return { node: process.versions.node, platform: process.platform, arch: process.arch,
      ...embedded, databaseSync: true, authorizer: true, backup: true };
  } finally {
    database.close();
  }
}

if (require.main === module) console.log(JSON.stringify(verifyRuntime()));
module.exports = { verifyRuntime };
