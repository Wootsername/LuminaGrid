'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { validateConfig } = require('../../ingestion-phase10/src/config.cjs');
const disabled = require('../../ingestion-phase12/deployment/profile.disabled.json');
const pin = require('../../ingestion-phase11/runtime-pin.json');
const firmware = require('../../ingestion-phase14/validation/compile-results.json');

const checks = [];
function check(name, test) {
  test();
  checks.push(name);
}

check('fixed_runtime_and_memory_only_sqlite', () => {
  assert.equal(process.versions.node, pin.node);
  const database = new DatabaseSync(':memory:');
  try {
    assert.equal(database.prepare('SELECT sqlite_version() AS version').get().version, pin.sqlite);
    assert.equal(database.prepare('SELECT sqlite_source_id() AS source').get().source, pin.sqliteSourceId);
  } finally {
    database.close();
  }
});

check('phase12_disabled_without_real_review_profile', () => {
  assert.throws(() => validateConfig(disabled), { code: 'service_disabled' });
  assert.throws(() => validateConfig({ ...disabled, enabled: true }), { code: 'endpoint_rejected' });
});

check('phase12_rejects_nonloopback_bind', () => {
  assert.throws(() => validateConfig({ ...disabled, enabled: true, bindHost: '0.0.0.0' }), {
    code: 'receipt_policy_invalid',
  });
});

check('phase12_rejects_firebase_hostname_before_io', () => {
  // Existing reserved .test namespace. Configuration parsing only.
  const hostname = 'firebaseio.com.receipt.phase15.test';
  assert.throws(() => validateConfig({ ...disabled, enabled: true, hostname, allowedHostname: hostname }), {
    code: 'endpoint_rejected',
  });
});

const buildPresent = fs.existsSync(firmware.application_binary);
check('phase14_compile_record_is_disabled_stock_build', () => {
  assert.equal(firmware.exit_code, 0);
  assert.equal(firmware.board, 'esp32:esp32:esp32');
  assert.equal(firmware.upload_performed, false);
  const staticChecks = require('../../ingestion-phase14/validation/static-checks.json');
  assert.equal(staticChecks.stock_sdk_secure_boot_and_flash_encryption_disabled, true);
});

if (buildPresent) {
  check('phase14_retained_binary_matches_compile_hash', () => {
    assert.equal(createHash('sha256').update(fs.readFileSync(firmware.application_binary)).digest('hex'),
      firmware.application_sha256);
  });
}
process.stdout.write(JSON.stringify({
  result: 'PASS',
  validations: checks,
  node: pin.node,
  sqlite: pin.sqlite,
  phase14_binary_rechecked: buildPresent,
  scope: 'Offline config parsing and compile evidence; no listener or real credentials',
}, null, 2) + '\n');
