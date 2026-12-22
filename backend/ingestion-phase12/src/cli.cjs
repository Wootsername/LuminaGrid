'use strict';
const { startProtectedReceipt } = require('./service.cjs');
const { loadLinuxLayout } = require('./linux-layout.cjs');

function log(event) {
  process.stdout.write(JSON.stringify(event) + '\n');
}

async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--start-approved') throw Error();
  if (['NODE_OPTIONS', 'NODE_PATH', 'GOOGLE_APPLICATION_CREDENTIALS',
    'FIREBASE_SERVICE_ACCOUNT', 'FIREBASE_DATABASE_URL', 'FIREBASE_TOKEN'].some(k => process.env[k])) throw Error();
  const settings = await loadLinuxLayout();
  // Startup may allocate a listener only after the Linux layout, runtime and
  // approval checks. Signal paths use the same drained Phase 10 stop.
  let service;
  let stopping = false;
  async function stop() {
    stopping = true;
    if (!service) return;
    try {
      await service.stop();
      log({ event: 'receipt_host_stopped' });
    } catch {
      process.exitCode = 1;
      log({ event: 'receipt_host_shutdown_failed' });
    }
  }
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
  service = await startProtectedReceipt({ ...settings, logger: log });
  if (stopping) await stop();
  else log({ event: 'receipt_host_ready' });
}

if (require.main === module) {
  main().catch(() => {
    log({ event: 'receipt_host_start_rejected' });
    process.exitCode = 2;
  });
}
