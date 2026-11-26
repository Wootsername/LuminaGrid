'use strict';

// LuminaGrid Phase 59B - Standalone Cold-Start, Dynamic Cloudflare Discovery,
// and One-Click Lifecycle Regression Suite.
// Strictly isolated: ZERO production activation, ZERO Firebase writes, ZERO firmware changes.

const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  discoverCloudflaredReadiness,
  waitForCloudflaredReadiness,
  createCloudflaredMonitor,
} = require('./cloudflared-discovery.cjs');
const { restorePersistentStaging } = require('./pilot-runtime-59.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PHASE59_DIR = __dirname;
const PERSISTENT_NODE = path.join(process.env.LOCALAPPDATA, 'LuminaGrid', 'tools', 'node-24.22.3', 'node.exe');
const LIB_PS1 = path.join(PHASE59_DIR, 'phase59-lib.ps1');

function startMockReadyServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/ready') {
        handler(req, res);
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

function runPs(command, { cwd = REPO_ROOT, timeout = 20_000 } = {}) {
  return spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    cwd,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
}

test('59B-1. Dynamic Cloudflare discovery works across different ports and handles mid-run port/PID rotation', async () => {
  const s1 = await startMockReadyServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 200, readyConnections: 4, connectorId: 'conn-port-a' }));
  });
  const s2 = await startMockReadyServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 200, readyConnections: 2, connectorId: 'conn-port-b' }));
  });
  const s3 = await startMockReadyServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 200, readyConnections: 3, connectorId: 'conn-port-c' }));
  });

  try {
    // Test discovery across 3 distinct dynamic ports
    for (const [idx, srv] of [s1, s2, s3].entries()) {
      const pid = 21000 + idx;
      const res = await discoverCloudflaredReadiness({
        queryServiceListeners: async () => ({
          serviceState: 'Running',
          pid,
          listeners: [{ address: '127.0.0.1', port: srv.port, owningProcess: pid }],
        }),
      });
      assert.equal(res.ok, true);
      assert.equal(res.pid, pid);
      assert.equal(res.port, srv.port);
      assert.ok(res.readyConnections >= 1);
    }

    // Test createCloudflaredMonitor caching + automatic re-discovery on port rotation
    let activePid = 31001;
    let activePort = s1.port;
    let clockMs = 1_000;
    const events = [];
    const monitor = createCloudflaredMonitor({
      now: () => clockMs,
      pidVerifyIntervalMs: 15_000,
      onEvent: evt => events.push(evt),
      queryServiceListeners: async () => ({
        serviceState: 'Running',
        pid: activePid,
        listeners: [{ address: '127.0.0.1', port: activePort, owningProcess: activePid }],
      }),
    });

    const first = await monitor.check();
    assert.equal(first.ok, true);
    assert.equal(first.port, s1.port);
    assert.equal(first.cached, false);
    assert.equal(events.length, 1);

    clockMs += 2_000;
    const fast = await monitor.check();
    assert.equal(fast.ok, true);
    assert.equal(fast.cached, true);
    assert.equal(fast.port, s1.port);

    // Simulate cloudflared restarting onto s2.port with a new PID while old server closes
    await s1.close();
    activePid = 31002;
    activePort = s2.port;
    clockMs += 1_000;
    const rotated = await monitor.check();
    assert.equal(rotated.ok, true);
    assert.equal(rotated.cached, false);
    assert.equal(rotated.pid, 31002);
    assert.equal(rotated.port, s2.port);
    assert.equal(rotated.connectorId, 'conn-port-b');
    assert.equal(events.length, 2);
  } finally {
    await s1.close().catch(() => {});
    await s2.close().catch(() => {});
    await s3.close().catch(() => {});
  }
});

test('59B-2. Delayed Cloudflare startup waits cleanly and fails closed on timeout', async () => {
  let readyNow = false;
  const srv = await startMockReadyServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      status: 200,
      readyConnections: readyNow ? 4 : 0,
      connectorId: 'conn-delayed',
    }));
  });

  try {
    let step = 0;
    let fakeNow = 0;
    const okResult = await waitForCloudflaredReadiness({
      waitMs: 10_000,
      pollMs: 100,
      now: () => fakeNow,
      sleep: async ms => { fakeNow += ms; },
      queryServiceListeners: async () => {
        step += 1;
        if (step === 1) return { serviceState: 'Stopped', pid: 0, listeners: [] };
        if (step === 2) return { serviceState: 'Running', pid: 40001, listeners: [] };
        if (step === 3) {
          readyNow = false;
          return { serviceState: 'Running', pid: 40001, listeners: [{ address: '127.0.0.1', port: srv.port, owningProcess: 40001 }] };
        }
        readyNow = true;
        return { serviceState: 'Running', pid: 40001, listeners: [{ address: '127.0.0.1', port: srv.port, owningProcess: 40001 }] };
      },
    });
    assert.equal(okResult.ok, true);
    assert.equal(okResult.port, srv.port);
    assert.equal(okResult.readyConnections, 4);
    assert.equal(step, 4);

    // Timeout with persistent 0 ready connections fails closed
    readyNow = false;
    let t2 = 0;
    const timeoutRes = await waitForCloudflaredReadiness({
      waitMs: 300,
      pollMs: 100,
      now: () => t2,
      sleep: async ms => { t2 += ms; },
      queryServiceListeners: async () => ({
        serviceState: 'Running',
        pid: 40001,
        listeners: [{ address: '127.0.0.1', port: srv.port, owningProcess: 40001 }],
      }),
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.reason, 'zero_ready_connections');
  } finally {
    await srv.close();
  }
});

test('59B-3. Rejects unrelated spoofed loopback listeners, zero ready connections, and unavailable endpoints', async () => {
  const spoofSrv = await startMockReadyServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 200, readyConnections: 4, connectorId: 'spoofed-not-cloudflared' }));
  });
  const zeroSrv = await startMockReadyServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 200, readyConnections: 0, connectorId: 'conn-zero' }));
  });
  const errSrv = await startMockReadyServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 503, readyConnections: 0 }));
  });

  try {
    // 3a: Unrelated listener owned by PID 99999 while cloudflared service PID is 15492 -> REJECTED!
    const spoofed = await discoverCloudflaredReadiness({
      queryServiceListeners: async () => ({
        serviceState: 'Running',
        pid: 15492,
        listeners: [{ address: '127.0.0.1', port: spoofSrv.port, owningProcess: 99999 }],
      }),
    });
    assert.equal(spoofed.ok, false);
    assert.equal(spoofed.reason, 'no_owned_loopback_listener');

    // 3b: Zero ready connections -> REJECTED!
    const zero = await discoverCloudflaredReadiness({
      queryServiceListeners: async () => ({
        serviceState: 'Running',
        pid: 15492,
        listeners: [{ address: '127.0.0.1', port: zeroSrv.port, owningProcess: 15492 }],
      }),
    });
    assert.equal(zero.ok, false);
    assert.equal(zero.readyConnections, 0);
    assert.equal(zero.reason, 'zero_ready_connections');

    // 3c: HTTP 503 / unavailable endpoint -> REJECTED!
    const bad503 = await discoverCloudflaredReadiness({
      queryServiceListeners: async () => ({
        serviceState: 'Running',
        pid: 15492,
        listeners: [{ address: '127.0.0.1', port: errSrv.port, owningProcess: 15492 }],
      }),
    });
    assert.equal(bad503.ok, false);
    assert.equal(bad503.reason, 'no_valid_ready_endpoint');

    // 3d: Non-loopback listener -> REJECTED!
    const nonLoopback = await discoverCloudflaredReadiness({
      queryServiceListeners: async () => ({
        serviceState: 'Running',
        pid: 15492,
        listeners: [{ address: '0.0.0.0', port: spoofSrv.port, owningProcess: 15492 }],
      }),
    });
    assert.equal(nonLoopback.ok, false);
    assert.equal(nonLoopback.reason, 'no_owned_loopback_listener');

    // 3e: Stopped service -> REJECTED!
    const stopped = await discoverCloudflaredReadiness({
      queryServiceListeners: async () => ({ serviceState: 'Stopped', pid: 0, listeners: [] }),
    });
    assert.equal(stopped.ok, false);
    assert.equal(stopped.reason, 'cloudflared_service_stopped');
  } finally {
    await spoofSrv.close();
    await zeroSrv.close();
    await errSrv.close();
  }
});

test('59B-4. Live host PID-verified Cloudflare readiness discovery matches running cloudflared service', () => {
  const nodeOut = execFileSync(PERSISTENT_NODE, [path.join(PHASE59_DIR, 'cloudflared-discovery.cjs')], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  const nodeRes = JSON.parse(nodeOut.trim());
  assert.equal(nodeRes.ok, true);
  assert.equal(nodeRes.serviceState, 'Running');
  assert.ok(nodeRes.pid > 0);
  assert.ok(nodeRes.port > 0 && nodeRes.port <= 65535);
  assert.ok(nodeRes.readyConnections >= 1);
  assert.ok(nodeRes.connectorId && nodeRes.connectorId.length > 0);

  const psRes = runPs(`. '${LIB_PS1}'; Find-CloudflaredReadiness -WaitSeconds 0 | ConvertTo-Json -Compress`);
  assert.equal(psRes.status, 0, psRes.stderr);
  const psObj = JSON.parse(psRes.stdout.trim());
  assert.equal(psObj.Ok, true);
  assert.equal(psObj.Pid, nodeRes.pid);
  assert.equal(psObj.Port, nodeRes.port);
  assert.equal(psObj.ConnectorId, nodeRes.connectorId);
  assert.ok(psObj.ReadyConnections >= 1);
});

test('59B-5. Persistent Node runtime verification detects valid binary, missing binary, tampered hash, and missing credentials', () => {
  assert.ok(fs.existsSync(PERSISTENT_NODE), 'Persistent Node runtime must exist outside %TEMP%');
  assert.ok(!PERSISTENT_NODE.toLowerCase().includes('\\temp\\'), 'Node path must not be inside %TEMP%');

  const tmpFake = path.join(os.tmpdir(), `p59b-badnode-${Date.now()}.exe`);
  fs.writeFileSync(tmpFake, 'not-a-valid-node-binary', 'utf8');
  const missingPath = path.join(os.tmpdir(), `p59b-missing-${Date.now()}.exe`);
  try {
    const psCmd = [
      `. '${LIB_PS1}'`,
      '$paths = Get-LuminaGridPaths',
      '$good = Test-PinnedNodeRuntime -NodeExe $paths.NodeExe',
      `$missing = Test-PinnedNodeRuntime -NodeExe '${missingPath}'`,
      `$tampered = Test-PinnedNodeRuntime -NodeExe '${tmpFake}'`,
      '$realPrereq = Test-Phase59IntegrityAndCreds -Paths $paths',
      '$badPaths = $paths.PSObject.Copy(); $badPaths.WorkerCredential = "' + missingPath + '"',
      '$missingCred = Test-Phase59IntegrityAndCreds -Paths $badPaths',
      '(@{ good = $good; missing = $missing; tampered = $tampered; realOk = $realPrereq.Ok; missingCredOk = $missingCred.Ok; missingCredIssues = $missingCred.Issues } | ConvertTo-Json -Compress -Depth 6)',
    ].join('; ');
    const out = runPs(psCmd);
    assert.equal(out.status, 0, out.stderr);
    const res = JSON.parse(out.stdout.trim());
    assert.equal(res.good.Ok, true);
    assert.equal(res.good.Version, 'v24.22.3');
    assert.equal(res.missing.Ok, false);
    assert.match(res.missing.Reason, /missing/i);
    assert.equal(res.tampered.Ok, false);
    assert.match(res.tampered.Reason, /SHA-256 mismatch/i);
    assert.equal(res.realOk, true);
    assert.equal(res.missingCredOk, false);
  } finally {
    try { fs.unlinkSync(tmpFake); } catch {}
  }
});

test('59B-6. Hidden WMI staging restoration runs with persistent Node (outside %TEMP%) and enforces HTTP 403', async () => {
  const testPort = 18445;
  let pid = null;
  try {
    pid = await restorePersistentStaging({ nodeExe: PERSISTENT_NODE, port: testPort, workDir: REPO_ROOT });
    assert.ok(Number.isInteger(pid) && pid > 0);
    const preview = await fetch(`http://127.0.0.1:${testPort}/v1/preview/node001`).then(r => r.json());
    assert.equal(preview.firebase_written, false);
    const telem = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: testPort, path: '/v1/device/telemetry', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': 2, 'x-forwarded-proto': 'https' },
      }, res => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(telem.status, 403);
    assert.equal(telem.body.code, 'staging_telemetry_disabled');
  } finally {
    if (pid) { try { process.kill(pid); } catch {} }
  }
});

test('59B-7. Duplicate START is safely blocked from any working directory without creating duplicate processes', async () => {
  const lockDir = path.join(process.env.LOCALAPPDATA, 'LuminaGrid', 'phase59');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, 'activation.lock');

  // Hold activation.lock exclusively via a short-lived PowerShell child (Windows exclusive FileShare.None)
  const holderScript = [
    `$f = [IO.File]::Open('${lockFile}', [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Write, [IO.FileShare]::None)`,
    'Write-Output LOCKED',
    'Start-Sleep -Seconds 20',
    '$f.Dispose()',
  ].join('; ');
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', holderScript], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Lock holder timed out')), 8_000);
      holder.stdout.on('data', chunk => {
        if (String(chunk).includes('LOCKED')) {
          clearTimeout(timer);
          resolve();
        }
      });
      holder.on('exit', code => { clearTimeout(timer); reject(new Error('Lock holder exited early: ' + code)); });
    });

    // Invoke START_LUMINAGRID.cmd from an unrelated working directory (C:\Windows\Temp)
    const startCmd = path.join(REPO_ROOT, 'START_LUMINAGRID.cmd');
    const res = spawnSync('cmd.exe', ['/c', startCmd, '--no-pause'], {
      cwd: 'C:\\Windows\\Temp',
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    assert.equal(res.status, 2, `Expected duplicate-start exit code 2, got ${res.status}: ${res.stdout} ${res.stderr}`);
    assert.match(res.stdout, /\[ALREADY RUNNING\]/);
    assert.match(res.stdout, /Duplicate start prevented safely/);
  } finally {
    try { holder.kill(); } catch {}
    await new Promise(r => setTimeout(r, 300));
  }

  // Verify lock is immediately acquirable after release (immediate subsequent startup readiness)
  const checkFree = runPs(`$f = [IO.File]::Open('${lockFile}', [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Write, [IO.FileShare]::None); $f.Dispose(); Write-Output FREE`);
  assert.equal(checkFree.status, 0, checkFree.stderr);
  assert.match(checkFree.stdout, /FREE/);
});

test('59B-8. STOP_LUMINAGRID.cmd without active session exits 0 cleanly from any working directory', () => {
  const stopCmd = path.join(REPO_ROOT, 'STOP_LUMINAGRID.cmd');
  const res = spawnSync('cmd.exe', ['/c', stopCmd, '--no-pause'], {
    cwd: 'C:\\Windows\\Temp',
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, `Expected exit 0, got ${res.status}: ${res.stdout} ${res.stderr}`);
  assert.match(res.stdout, /\[STOPPED\] LuminaGrid Node 1 is already stopped/);
  assert.match(res.stdout, /Live production workers\s*:\s*0/);
  assert.match(res.stdout, /Unresolved receipts\s*:\s*0/);
});

test('59B-9. CHECK_LUMINAGRID.cmd and check-phase59.ps1 -Json run strictly read-only from any working directory', () => {
  const checkCmd = path.join(REPO_ROOT, 'CHECK_LUMINAGRID.cmd');
  const cmdRes = spawnSync('cmd.exe', ['/c', checkCmd, '--no-pause'], {
    cwd: 'C:\\Windows\\Temp',
    encoding: 'utf8',
    timeout: 25_000,
    windowsHide: true,
  });
  assert.ok([0, 1].includes(cmdRes.status), `Unexpected exit ${cmdRes.status}: ${cmdRes.stderr}`);
  assert.match(cmdRes.stdout, /OVERALL STATUS\s*:\s*(READY|STOPPED|STARTING|ONLINE|RECOVERING|ACTION REQUIRED)/);
  assert.match(cmdRes.stdout, /Cloudflare tunnel\s*:/);
  assert.match(cmdRes.stdout, /Outstanding deliveries\s*:\s*0 unresolved/);

  const jsonRes = runPs(`& '${path.join(PHASE59_DIR, 'check-phase59.ps1')}' -Json`, { cwd: 'C:\\Windows\\Temp', timeout: 25_000 });
  assert.ok([0, 1].includes(jsonRes.status), jsonRes.stderr);
  const report = JSON.parse(jsonRes.stdout.trim());
  assert.equal(report.internet.ok, true);
  assert.ok(report.internet.httpCode >= 200 && report.internet.httpCode < 500);
  assert.equal(report.cloudflare.ok, true);
  assert.ok(report.cloudflare.port > 0);
  assert.ok(report.cloudflare.readyConnections >= 1);
  assert.equal(report.activeSession.active, false);
  assert.equal(report.outstandingDeliveries.unresolvedCount, 0);
  assert.equal(report.runtimeAndCredentials.ok, true);
  assert.equal(report.runtimeAndCredentials.nodeVersion, 'v24.22.3');
  assert.equal(report.overallState, 'READY');

  // Also verify Test-InternetConnectivity fails closed when cloud host is unreachable/offline
  const offlineRes = runPs(`. '${LIB_PS1}'; Test-InternetConnectivity -ProbeHost 'offline.invalid' -ApiHost 'offline.invalid' | ConvertTo-Json -Compress`);
  assert.equal(offlineRes.status, 0, offlineRes.stderr);
  const offlineObj = JSON.parse(offlineRes.stdout.trim());
  assert.equal(offlineObj.Ok, false);
  assert.equal(offlineObj.DnsOk, false);
});

test('59B-10. stop-phase59.ps1 writes atomic operator_stop marker for a mock lease cleanly', () => {
  const mockRunId = 'p59-mockstop' + Date.now().toString(36);
  const mockDir = path.join(process.env.LOCALAPPDATA, 'LuminaGrid', 'phase59', mockRunId);
  fs.mkdirSync(mockDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(mockDir, 'lease.json'), JSON.stringify({ runId: mockRunId }), 'utf8');
    const res = runPs(`& '${path.join(PHASE59_DIR, 'stop-phase59.ps1')}' -RunId '${mockRunId}' -NoWait`);
    assert.equal(res.status, 0, res.stderr);
    const markerPath = path.join(mockDir, 'lease.json.stop');
    assert.ok(fs.existsSync(markerPath), 'lease.json.stop must be created');
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal(marker.reason, 'operator_stop');

    // Calling again is idempotent (does not throw)
    const res2 = runPs(`& '${path.join(PHASE59_DIR, 'stop-phase59.ps1')}' -RunId '${mockRunId}' -NoWait`);
    assert.equal(res2.status, 0, res2.stderr);
  } finally {
    fs.rmSync(mockDir, { recursive: true, force: true });
  }
});

test('59B-11. Zero hardcoded port 20243, zero %TEMP% runtime references, ASCII-only PowerShell, 0 parse errors', () => {
  const psFiles = fs.readdirSync(PHASE59_DIR).filter(f => f.endsWith('.ps1'));
  assert.ok(psFiles.length >= 4);
  for (const name of psFiles) {
    const full = path.join(PHASE59_DIR, name);
    const bytes = fs.readFileSync(full);
    for (let i = 0; i < bytes.length; i++) {
      assert.ok(bytes[i] <= 127, `${name} contains non-ASCII byte ${bytes[i]} at offset ${i}`);
    }
    const check = runPs(`$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${full}',[ref]$t,[ref]$e); if($e.Count -ne 0){$e|ForEach-Object{Write-Error $_.Message}; exit 1}`);
    assert.equal(check.status, 0, `Parse error in ${name}: ${check.stderr}`);
  }

  const runtimeFiles = [
    ...psFiles.map(f => path.join(PHASE59_DIR, f)),
    path.join(PHASE59_DIR, 'pilot-runtime-59.cjs'),
    path.join(PHASE59_DIR, 'cloudflared-discovery.cjs'),
    path.join(PHASE59_DIR, 'recovery-policy.cjs'),
    path.join(PHASE59_DIR, 'check-prehttp-admission.cjs'),
    path.join(REPO_ROOT, 'START_LUMINAGRID.cmd'),
    path.join(REPO_ROOT, 'STOP_LUMINAGRID.cmd'),
    path.join(REPO_ROOT, 'CHECK_LUMINAGRID.cmd'),
  ];
  for (const file of runtimeFiles) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes('20243'), `Hardcoded port 20243 found in ${path.basename(file)}`);
    assert.ok(!text.includes('LuminaGrid-Phase11-Node'), `Legacy %TEMP% Node path found in ${path.basename(file)}`);
  }
});

test('59B-12. COM8 status accurately distinguishes OWNED_BY_SUPERVISOR, OCCUPIED, and AVAILABLE', () => {
  const psCmd = [
    `. '${LIB_PS1}'`,
    '$owned = Get-Com8Status -OwnedByActiveSession $true',
    '$before = Get-Com8Status -OwnedByActiveSession $false',
    '$occ = $null',
    'if ($before.Present -and $before.Available) {',
    "  $sp = [IO.Ports.SerialPort]::new('COM8', 115200, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)",
    '  $sp.DtrEnable = $false; $sp.RtsEnable = $false',
    '  try { $sp.Open(); $occ = Get-Com8Status -OwnedByActiveSession $false } finally { $sp.Dispose() }',
    '}',
    '$after = Get-Com8Status -OwnedByActiveSession $false',
    '(@{ owned = $owned; before = $before; occ = $occ; after = $after } | ConvertTo-Json -Compress -Depth 5)',
  ].join('; ');
  const res = runPs(psCmd);
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout.trim());
  assert.equal(data.before.Present, true);
  assert.equal(data.before.State, 'AVAILABLE');
  assert.equal(data.owned.State, 'OWNED_BY_SUPERVISOR');
  assert.equal(data.owned.OwnedBySupervisor, true);
  assert.equal(data.occ.State, 'OCCUPIED');
  assert.equal(data.occ.Available, false);
  assert.match(data.occ.Reason, /Serial Monitor/i);
  assert.equal(data.after.State, 'AVAILABLE');
});
