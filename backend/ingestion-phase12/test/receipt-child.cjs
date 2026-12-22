'use strict';
const fs = require('node:fs');
let outbound = 0;
const denied = () => { outbound++; throw Error('outbound_denied_in_receipt_test'); };
global.fetch = denied;
require('node:net').connect = denied;
require('node:net').createConnection = denied;
require('node:tls').connect = denied;
require('node:http').request = denied;
require('node:https').request = denied;
const { startProtectedReceipt } = require('../src/service.cjs');
const { makeFileReader } = require('../src/protected-files.cjs');
const { config, locations, now } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));

startProtectedReceipt({
  config, fileSource: { ...locations, readFile: makeFileReader() }, executable: process.execPath,
  clock: () => now, logger: event => process.stdout.write(JSON.stringify(event) + '\n'),
}).then(service => {
  const forbidden = Object.keys(require.cache).some(file => /firebase-adapter|firebase-admin|firebase-tools|ingestion-phase7[\\/]src[\\/](engine|ledger)\.cjs/.test(file));
  process.send({ ready: true, port: service.address().port, forbidden });
  async function stop() {
    await service.stop();
    process.send({ stopped: true, outbound });
    process.disconnect();
  }
  process.once('SIGTERM', () => void stop());
  process.once('message', message => { if (message === 'stop') void stop(); });
}).catch(() => {
  process.send({ rejected: true });
  process.disconnect();
  process.exitCode = 2;
});
