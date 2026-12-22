'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { assertProtectedDirectory, makeFileReader } = require('../../ingestion-phase12/src/protected-files.cjs');
const { startLab } = require('./origin.cjs');
const { readPrivateFrame } = require('./frame.cjs');
const { labDirectory } = require('./profile.cjs');

function log(event) { process.stdout.write(JSON.stringify(event) + '\n'); }

async function main() {
  const [mode, fixture, extra] = process.argv.slice(2);
  const local = mode === '--loopback-validation';
  if (extra || (local ? !fixture || !path.isAbsolute(fixture) : mode !== '--owner-lab' || fixture))
    throw Error('lab_cli_disabled');
  if (process.stdin.isTTY || (!fs.fstatSync(0).isFIFO() && !local))
    throw Error('lab_requires_private_pipe');
  if (!local && (process.platform !== 'linux' || process.getuid() === 0 || process.getgid() === 0))
    throw Error('lab_service_identity_rejected');
  if (!local) {
    if (['NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS'].some(name => process.env[name]))
      throw Error('lab_environment_rejected');
    assertProtectedDirectory(labDirectory, 0, process.getgid());
  }
  const read = makeFileReader(local ? {} : { linuxPermissions: true, gid: process.getgid() });
  const bytes = await read(local ? fixture : path.join(labDirectory, 'profile.json'), 8192,
    AbortSignal.timeout(5000));
  const profile = JSON.parse(bytes.toString('utf8'));
  if (profile.scope !== (local ? 'loopback-validation' : 'owner-lab')) throw Error('lab_cli_scope_rejected');

  let service, stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    process.stdin.destroy();
    if (service) await service.stop();
    log({ event: 'lab_stopped' });
  }
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
  service = await startLab(profile, { logger: log });
  if (stopping) { await service.stop(); return; }
  log({ event: 'lab_ready', port: service.address.port });
  try {
    const frame = await readPrivateFrame(process.stdin, 240000);
    if (!service.arm(frame)) throw Error('lab_private_input_rejected');
    log({ event: 'lab_armed' });
  } catch {
    if (!stopping) { await stop(); process.exitCode = 2; }
  }
}
if (require.main === module) {
  main().catch(() => { log({ event: 'lab_start_rejected' }); process.exitCode = 2; });
}
