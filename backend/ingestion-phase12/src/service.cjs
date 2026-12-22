'use strict';
const fs = require('node:fs');
const { validateConfig } = require('../../ingestion-phase10/src/config.cjs');
const { startReceiptOnly } = require('../../ingestion-phase10/src/bootstrap.cjs');
const { openReadOnlyLedger } = require('../../ingestion-phase10/src/read-only-ledger.cjs');
const { assertApprovedSnapshot } = require('../../ingestion-phase11/src/snapshot-guard.cjs');
const { preflight } = require('./runtime.cjs');
const { createApprovalSource } = require('./approval.cjs');
const { createProtectedProvider } = require('./provider.cjs');

function snapshotStamp(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { fs.lstatSync(file + suffix); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw Error('snapshot_sidecar_rejected');
  }
  const stamp = fs.lstatSync(file, { bigint: true });
  if (!stamp.isFile() || stamp.nlink !== 1n) throw Error('snapshot_file_rejected');
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(key => stamp[key]).join(':');
}

function verifyBindings(file, approval) {
  const ledger = openReadOnlyLedger(file, { scope: 'staging-review' });
  try {
    for (const binding of approval.devices) {
      const row = ledger.lookupDevice(binding.deviceId);
      if (!row || row.device_id !== binding.deviceId ||
          row.key_id !== binding.keyId || row.version !== binding.version ||
          row.sid !== binding.sid || row.logical_node !== binding.logicalNode ||
          row.active !== Number(binding.active)) throw Error('snapshot_binding_rejected');
    }
  } finally { ledger.close(); }
}

// Trusted launcher composition. The CLI selects hosting policy and offers no
// local test switch. Tests call this function with an independent mock source.
async function startProtectedReceipt({ config, executable, fileSource, logger, clock = Date.now }) {
  const checked = validateConfig(config);
  const localTest = checked.scope === 'local-test';
  if (fileSource.scope !== checked.scope) throw Error('file_source_scope_rejected');
  preflight(executable, { hosting: !localTest });
  const { readFile, headPath, signerPath, packageDirectory, keyDirectory } = fileSource;
  const source = createApprovalSource({ readFile, headPath, signerPath, packageDirectory,
    config: checked, clock });
  const startupSignal = AbortSignal.timeout(5000);
  const approved = await source.load(startupSignal);
  const stamp = snapshotStamp(checked.ledgerPath);
  const assertSnapshot = () => {
    if (snapshotStamp(checked.ledgerPath) !== stamp) throw Error('snapshot_changed');
  };
  assertApprovedSnapshot(checked.ledgerPath, approved.approval.snapshotSha256);
  verifyBindings(checked.ledgerPath, approved.approval);
  assertSnapshot();

  const provider = createProtectedProvider({ approved, readFile, keyDirectory, assertSnapshot, localTest });
  // Preflight active keys so invalid filesystem permissions or substituted bytes
  // cannot open a listener. The key leases are immediately wiped in this check.
  for (const { deviceId, keyId, version, reference, active } of approved.approval.devices) {
    if (!active) continue;
    const lease = await provider.readKey({ deviceId, keyId, version, reference }, { signal: startupSignal });
    if (lease.state !== 'active') throw Error('protected_key_unavailable');
    lease.key.fill(0);
  }
  await approved.assertCurrent(startupSignal);
  assertSnapshot();
  const service = await startReceiptOnly({ config: checked, provider, logger, clock });
  try {
    await approved.assertCurrent(startupSignal);
    assertSnapshot();
    return service;
  } catch (error) {
    await service.stop();
    throw error;
  }
}

module.exports = { startProtectedReceipt };
