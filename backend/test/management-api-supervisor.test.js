'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const {
  runSupervisor,
  rotateLogIfNeeded,
  acquireSupervisorLock,
  releaseSupervisorLock,
} = require('../scripts/management-api-supervisor.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lg-api-sup-test-'));
}

test('1. Respects intentional stop marker without spawning child process', async () => {
  const dir = makeTempDir();
  const logDir = path.join(dir, 'logs');
  const fakeApi = path.join(dir, 'fake-api.js');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(fakeApi, 'process.exit(0);\n');
  fs.writeFileSync(path.join(logDir, 'management-api.stop'), '{"reason":"test"}\n');

  try {
    const res = await runSupervisor({
      repoRoot: dir,
      logDir,
      apiScript: fakeApi,
      skipCredentialFileCheck: true,
      port: 18787,
    });
    assert.equal(res.status, 'stopped_by_marker');
    assert.equal(res.exitCode, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Fails closed if credentials file is missing', async () => {
  const dir = makeTempDir();
  const logDir = path.join(dir, 'logs');
  const fakeApi = path.join(dir, 'fake-api.js');
  fs.writeFileSync(fakeApi, 'process.exit(0);\n');
  try {
    const res = await runSupervisor({
      repoRoot: dir,
      logDir,
      apiScript: fakeApi,
      credentialsPath: path.join(dir, 'does-not-exist-sa.json'),
      port: 18788,
    });
    assert.equal(res.status, 'missing_credentials');
    assert.equal(res.exitCode, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Prevents duplicate supervisor instance via live PID lockfile and replaces stale locks', () => {
  const dir = makeTempDir();
  const lockFile = path.join(dir, 'management-api.supervisor.lock');
  try {
    // Write a lock owned by a dead PID (999999) — should be replaced cleanly
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, startedUtc: new Date().toISOString() }));
    const a = acquireSupervisorLock(lockFile, { pid: process.pid });
    assert.equal(a.acquired, true);
    assert.equal(a.ownerPid, process.pid);

    // Simulate another live PID owning the lock (use process.ppid which is alive and != process.pid)
    if (process.ppid && process.ppid !== process.pid) {
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid }));
      const b = acquireSupervisorLock(lockFile, { pid: process.pid });
      assert.equal(b.acquired, false);
      assert.equal(b.ownerPid, process.ppid);
      // Restoring our PID before release
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }));
    }
    releaseSupervisorLock(lockFile);
    assert.equal(fs.existsSync(lockFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Bounded log rotation caps file size and archive count', () => {
  const dir = makeTempDir();
  const logFile = path.join(dir, 'test.log');
  try {
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(logFile, 'x'.repeat(200));
      rotateLogIfNeeded(logFile, 100, 3);
    }
    assert.equal(fs.existsSync(`${logFile}.1`), true);
    assert.equal(fs.existsSync(`${logFile}.2`), true);
    assert.equal(fs.existsSync(`${logFile}.3`), true);
    assert.equal(fs.existsSync(`${logFile}.4`), false, 'Must not exceed maxArchives=3');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. Restarts crashed dummy API child with bounded backoff and stops cleanly on .stop marker', async () => {
  const dir = makeTempDir();
  const logDir = path.join(dir, 'logs');
  const markerCountFile = path.join(dir, 'starts.txt');
  const fakeApi = path.join(dir, 'dummy-api.js');
  const stopFile = path.join(logDir, 'management-api.stop');

  // Dummy server crashes once on first start, then stays up serving /api/v1/health on second start
  fs.writeFileSync(fakeApi, `
    const fs = require('node:fs');
    const http = require('node:http');
    const countFile = ${JSON.stringify(markerCountFile)};
    const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) + 1 : 1;
    fs.writeFileSync(countFile, String(n));
    if (n === 1) {
      console.error('simulated_crash_1');
      process.exit(1);
    }
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type':'application/json'});
      res.end(JSON.stringify({ ok: true, service: 'luminagrid-backend-api' }));
    });
    s.listen(Number(process.env.LUMINAGRID_API_PORT), '127.0.0.1', () => {
      console.log('dummy_ready_attempt_' + n);
    });
    process.on('SIGTERM', () => { s.close(() => process.exit(0)); });
  `);

  // Find a free ephemeral port
  const port = await new Promise((resolve) => {
    const tmp = http.createServer();
    tmp.listen(0, '127.0.0.1', () => {
      const p = tmp.address().port;
      tmp.close(() => resolve(p));
    });
  });

  try {
    const supPromise = runSupervisor({
      repoRoot: dir,
      logDir,
      apiScript: fakeApi,
      skipCredentialFileCheck: true,
      port,
      backoffMs: [150, 300],
      stopPollMs: 100,
    });

    // Wait until dummy server starts second time and answers HTTP 200
    const deadline = Date.now() + 5000;
    let healthy = false;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 100));
      const ok = await new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/api/v1/health' }, (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        });
        req.on('error', () => resolve(false));
      });
      if (ok) { healthy = true; break; }
    }
    assert.equal(healthy, true, 'Supervisor must recover dummy server after first crash');
    assert.equal(Number(fs.readFileSync(markerCountFile, 'utf8')), 2);

    // Trigger intentional shutdown via stop marker
    fs.writeFileSync(stopFile, '{"reason":"test_stop"}\n');
    const supRes = await supPromise;
    assert.equal(supRes.status, 'stopped_cleanly');
    assert.equal(supRes.exitCode, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
