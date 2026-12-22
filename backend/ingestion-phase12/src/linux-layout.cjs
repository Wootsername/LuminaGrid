'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { assertProtectedDirectory, assertProtectedFile, makeFileReader } = require('./protected-files.cjs');

const executable = '/opt/luminagrid-runtime/bin/node';
const configDirectory = '/etc/luminagrid-receipt';
const snapshotDirectory = '/srv/luminagrid-receipt';
const approvalDirectory = '/srv/luminagrid-receipt-authority';

async function loadLinuxLayout() {
  if (process.platform !== 'linux' || process.getuid() === 0 || process.getgid() === 0) {
    throw Error('linux_service_identity_required');
  }
  const gid = process.getgid();
  const approvedSnapshot = assertProtectedDirectory(snapshotDirectory, 0, gid);
  const currentAuthority = assertProtectedDirectory(approvalDirectory, 0, gid);
  if (approvedSnapshot.dev === currentAuthority.dev ||
      fs.statfsSync(snapshotDirectory).type !== 0xef53 ||
      fs.statfsSync(approvalDirectory).type !== 0xef53) {
    throw Error('independent_local_volumes_required');
  }
  const keyDirectory = path.join(configDirectory, 'keys');
  const tlsDirectory = path.join(configDirectory, 'tls');
  for (const directory of [configDirectory, keyDirectory, tlsDirectory]) {
    assertProtectedDirectory(directory, 0, gid);
  }

  const readFile = makeFileReader({ linuxPermissions: true, gid });
  const bytes = await readFile(path.join(configDirectory, 'profile.json'), 16384, AbortSignal.timeout(5000));
  const config = JSON.parse(bytes.toString('utf8'));
  if (config.enabled !== true || config.scope !== 'staging-review' ||
      typeof config.hostname !== 'string' || /(^|\.)example\.(com|net|org)$/.test(config.hostname) ||
      config.ledgerPath !== path.join(snapshotDirectory, 'ledger.sqlite') ||
      config.tls?.certPath !== path.join(tlsDirectory, 'chain.pem') ||
      config.tls?.keyPath !== path.join(tlsDirectory, 'key.pem') ||
      config.tls?.rootPath !== path.join(tlsDirectory, 'root.pem')) throw Error('linux_profile_rejected');
  for (const file of [config.ledgerPath, config.tls.certPath, config.tls.keyPath, config.tls.rootPath]) {
    assertProtectedFile(fs.lstatSync(file), 0, gid);
  }

  return { executable, config, fileSource: Object.freeze({
    scope: 'staging-review', readFile, keyDirectory, packageDirectory: snapshotDirectory,
    signerPath: path.join(configDirectory, 'approval-signer.pem'),
    headPath: path.join(approvalDirectory, 'current.json'),
  }) };
}

module.exports = { executable, loadLinuxLayout };
