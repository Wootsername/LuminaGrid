'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, generateKeyPairSync, sign } = require('node:crypto');
const h = require('../../ingestion-phase10/test/helpers.cjs');
const { Ledger } = require('../../ingestion-phase7/src/ledger.cjs');
const { expectedInstanceLockPath } = require('../../ingestion-phase10/src/instance-lock.cjs');
const { fingerprintSnapshot } = require('../../ingestion-phase11/src/snapshot-guard.cjs');
const { startProtectedReceipt } = require('../src/service.cjs');
const { digest } = require('../src/approval.cjs');
const { makeFileReader } = require('../src/protected-files.cjs');

function fixture() {
  const directory = h.directory();
  const locations = { scope: 'local-test', headPath: path.join(directory, 'authority', 'head.json'),
    signerPath: path.join(directory, 'trust-anchor', 'signer.pem'),
    packageDirectory: path.join(directory, 'snapshot'), keyDirectory: path.join(directory, 'keys') };
  for (const folder of [path.dirname(locations.headPath), path.dirname(locations.signerPath),
    locations.packageDirectory, locations.keyDirectory]) fs.mkdirSync(folder, { mode: 0o700 });
  const signer = generateKeyPairSync('ed25519');
  fs.writeFileSync(locations.signerPath, signer.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 });
  const devices = ['1', '3'].map(sid => ({
    sid, deviceId: 'synthetic-lab-' + sid, logicalNode: 'node00' + sid, keyId: 'synthetic-key-' + sid,
    version: '1', reference: 'offline-key-' + sid, key: randomBytes(32),
  }));
  const config = h.config(directory);
  config.ledgerPath = path.join(locations.packageDirectory, 'ledger.sqlite');
  config.keyReferences = devices.map(({ deviceId, keyId, version, reference }) =>
    ({ deviceId, keyId, version, reference }));
  const ledger = new Ledger(config.ledgerPath);
  try {
    for (const device of devices) {
      ledger.provision(device);
      fs.writeFileSync(path.join(locations.keyDirectory, device.reference + '.key'), device.key, { mode: 0o600 });
    }
    ledger.db.prepare('PRAGMA journal_mode=DELETE').get();
  } finally { ledger.close(); }
  config.lockPath = expectedInstanceLockPath(config.ledgerPath);
  const approved = { schema: 1, generation: 2, hostname: config.hostname, audience: config.audience,
    snapshotSha256: fingerprintSnapshot(config.ledgerPath), issuedAt: h.NOW - 1000,
    expiresAt: h.NOW + 3600000,
    devices: devices.map(({ key, ...binding }) => ({ ...binding, active: true, keySha256: digest(key) })),
  };
  const fileSource = { ...locations, readFile: makeFileReader() };
  const approvalPath = path.join(locations.packageDirectory, 'approval.json');
  const signaturePath = path.join(locations.packageDirectory, 'approval.sig');
  function publish(body = approved, signingKey = signer.privateKey) {
    const data = Buffer.from(JSON.stringify(body));
    fs.writeFileSync(approvalPath, data, { mode: 0o600 });
    fs.writeFileSync(signaturePath, sign(null, data, signingKey), { mode: 0o600 });
    const head = { schema: 1, generation: body.generation, approvalSha256: digest(data) };
    fs.writeFileSync(locations.headPath, JSON.stringify(head), { mode: 0o600 });
    return head;
  }
  publish();
  const logs = [];
  const request = (index = 0, sid = Number(devices[index].sid)) =>
    h.request({ device: devices[index], sample: h.row(sid) });
  async function start({ clock = () => h.NOW, source = fileSource, executable = process.execPath } = {}) {
    const service = await startProtectedReceipt({ config, executable, fileSource: source,
      logger: event => logs.push(event), clock });
    return { config, cfg: config, service };
  }
  return { directory, devices, config, locations, fileSource, approved, approvalPath,
    signaturePath, publish, signer, start, request, logs };
}

module.exports = { fixture, h };
