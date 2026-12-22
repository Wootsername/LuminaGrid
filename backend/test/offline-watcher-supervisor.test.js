'use strict';

// ============================================================
// LuminaGrid — Opt-In Offline Watcher Supervisor Regression Suite
// ------------------------------------------------------------
// Tests supervision exclusively against a disposable dummy child
// script in os.tmpdir(). Zero production Firebase or Task Scheduler
// side effects.
// ============================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  runOfflineWatcherSupervisor,
  readWatcherStatus,
  validateSids,
} = require('../scripts/offline-watcher-supervisor.cjs');

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-ow-sup-'));
  const logDir = path.join(dir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  return { dir, logDir };
}

test('1. validateSids accepts subsets of 1,2,3,4 and rejects uncommissioned or empty SIDs', () => {
  assert.deepEqual(validateSids('2,3'), ['2', '3']);
  assert.deepEqual(validateSids(['1', '2', '3', '4', '2']), ['1', '2', '3', '4']);
  assert.throws(() => validateSids(''), /Explicit commissioned SIDs required/);
  assert.throws(() => validateSids('1,5'), /Invalid or uncommissioned SID rejected: 5/);
  assert.throws(() => validateSids('abc'), /Invalid or uncommissioned SID rejected: abc/);
});

test('2. Supervisor respects intentional stop marker before spawning', async () => {
  const { dir, logDir } = makeTempEnv();
  const dummy = path.join(dir, 'dummy-watcher.js');
  fs.writeFileSync(dummy, 'setInterval(() => {}, 1000);\n');
  fs.writeFileSync(path.join(logDir, 'offline-watcher.stop'), 'stopped\n');
  try {
    const res = await runOfflineWatcherSupervisor({
      repoRoot: dir,
      logDir,
      watcherScript: dummy,
      sids: ['2', '3'],
      skipCredentialFileCheck: true,
    });
    assert.equal(res.status, 'stopped_by_marker');
    assert.equal(res.exitCode, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Supervisor starts dummy watcher, prevents duplicate instance, reports status, and stops cleanly on .stop marker', async () => {
  const { dir, logDir } = makeTempEnv();
  const dummy = path.join(dir, 'dummy-watcher.js');
  const marker = path.join(dir, 'started.txt');
  fs.writeFileSync(dummy, `
    const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' ') + '\\n');
    console.log('dummy-watcher-ready');
    const t = setInterval(() => {}, 1000);
    process.on('SIGTERM', () => { clearInterval(t); process.exit(0); });
  `);
  try {
    const supPromise = runOfflineWatcherSupervisor({
      repoRoot: dir,
      logDir,
      watcherScript: dummy,
      sids: ['2', '3'],
      intervalMs: 15000,
      stopPollMs: 100,
      backoffMs: [100, 200],
      skipCredentialFileCheck: true,
    });

    // Wait for child startup
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(marker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(marker), 'Dummy watcher must have started');
    const startedArgs = fs.readFileSync(marker, 'utf8').trim();
    assert.match(startedArgs, /--watch --sids=2,3 --interval-ms=15000/);

    // Read-only status reports running
    const status = readWatcherStatus({ repoRoot: dir, logDir, watcherScript: dummy, sids: ['2', '3'] });
    assert.equal(status.running, true);
    assert.equal(status.supervisorAlive, true);
    assert.equal(status.childAlive, true);

    // Same-process reentrancy guard also refuses duplicate invocation safely
    const sameProcDup = await runOfflineWatcherSupervisor({
      repoRoot: dir,
      logDir,
      watcherScript: dummy,
      sids: ['2', '3'],
      skipCredentialFileCheck: true,
    });
    assert.equal(sameProcDup.status, 'duplicate_supervisor');
    assert.equal(sameProcDup.ownerPid, process.pid);
    assert.equal(sameProcDup.exitCode, 0);

    // Duplicate supervisor from a SEPARATE OS process refuses to start a second instance
    const dupScript = path.join(dir, 'run-dup.cjs');
    const supModule = path.resolve(__dirname, '../scripts/offline-watcher-supervisor.cjs');
    fs.writeFileSync(dupScript, `
      const { runOfflineWatcherSupervisor } = require(${JSON.stringify(supModule)});
      runOfflineWatcherSupervisor({
        repoRoot: ${JSON.stringify(dir)},
        logDir: ${JSON.stringify(logDir)},
        watcherScript: ${JSON.stringify(dummy)},
        sids: ['2', '3'],
        skipCredentialFileCheck: true,
      }).then((r) => { console.log(JSON.stringify(r)); process.exit(r.exitCode); });
    `);
    const dupRun = spawnSync(process.execPath, [dupScript], { encoding: 'utf8', timeout: 5000 });
    assert.equal(dupRun.status, 0, `Duplicate child failed: ${dupRun.stderr}`);
    const dup = JSON.parse(dupRun.stdout.trim());
    assert.equal(dup.status, 'duplicate_supervisor');
    assert.equal(dup.ownerPid, process.pid);
    assert.equal(dup.exitCode, 0);

    // Intentional stop marker terminates cleanly
    fs.writeFileSync(path.join(logDir, 'offline-watcher.stop'), 'stop\n');
    const res = await supPromise;
    assert.equal(res.status, 'stopped_cleanly');
    assert.equal(res.exitCode, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Supervisor automatically restarts crashed dummy watcher with bounded backoff', async () => {
  const { dir, logDir } = makeTempEnv();
  const dummy = path.join(dir, 'crash-once.js');
  const counterFile = path.join(dir, 'runs.txt');
  fs.writeFileSync(dummy, `
    const fs = require('node:fs');
    const count = (fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0) + 1;
    fs.writeFileSync(${JSON.stringify(counterFile)}, String(count));
    if (count === 1) process.exit(1);
    const t = setInterval(() => {}, 1000);
    process.on('SIGTERM', () => { clearInterval(t); process.exit(0); });
  `);
  try {
    const supPromise = runOfflineWatcherSupervisor({
      repoRoot: dir,
      logDir,
      watcherScript: dummy,
      sids: ['1', '2', '3', '4'],
      stopPollMs: 100,
      backoffMs: [150, 300],
      skipCredentialFileCheck: true,
    });

    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (fs.existsSync(counterFile) && Number(fs.readFileSync(counterFile, 'utf8')) >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(Number(fs.readFileSync(counterFile, 'utf8')), 2, 'Supervisor must restart crashed watcher automatically');

    fs.writeFileSync(path.join(logDir, 'offline-watcher.stop'), 'stop\n');
    const res = await supPromise;
    assert.equal(res.status, 'stopped_cleanly');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
