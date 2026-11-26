'use strict';

// LuminaGrid Phase 59 — Isolated Offline Validation Suite (All 10 Scenarios).
// Zero production writes, zero COM8 access, zero firmware changes.

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { PilotStore, binding } = require('../phase58b/pilot-store.cjs');
const {
  evaluateModemCheck,
  evaluateNtpResult,
  PilotRecoveryMonitor,
} = require('./recovery-policy.cjs');
const { checkPreHttpAdmission } = require('./check-prehttp-admission.cjs');

// Helper: build clean pre-HTTP TLS timeout sequence
function feedTlsTimeout(mon, startSec, reqId, rid, extChecks = { admitted: false, unresolvedCount: 0, servicesHealthy: true, authorizationValid: true }) {
  assert.equal(mon.onLine('TELEM_STAGE:stage=NTP,ok=YES,ms=0,budgetMs=29500,err=NONE,code=32,detail=CACHED_VERIFIED_UTC', startSec).action, 'ATTEMPT_STARTED');
  assert.equal(mon.onLine('TELEM_STAGE:stage=GPRS,ok=YES,ms=1300,budgetMs=61500,err=NONE,code=0,detail=IP_STATUS_READY', startSec + 1.3).action, 'STAGE_OK');
  assert.equal(mon.onLine('TELEM_STAGE:stage=DNS,ok=YES,ms=120,budgetMs=15000,err=NONE,code=1,detail=CDNSGIP_OK', startSec + 1.5).action, 'STAGE_OK');
  assert.equal(mon.onLine('TELEM_STAGE:stage=TCP,ok=YES,ms=400,budgetMs=30000,err=NONE,code=0,detail=CIPSTART_CONNECT_OK', startSec + 1.9).action, 'STAGE_OK');
  assert.equal(mon.onLine('TELEM_TLS_EXIT:ok=NO,ms=60011,tx=305,rx=3661,urc=1,parseErr=0,parseDetail=NONE,tcpClosed=NO,tcpUpAtTimeout=YES,sslErr=0,writeErr=0,tcpConnected=NO,timedOut=YES,detail=TLS_TIMEOUT_TCP_UP_ERR_0', startSec + 61.9).action, 'TLS_EXIT_RECORDED');
  assert.equal(mon.onLine('TELEM_STAGE:stage=TLS,ok=NO,ms=60035,budgetMs=60000,err=TLS_VERIFY_FAILED,code=-10005,detail=TLS_TIMEOUT_TCP_UP_ERR_0', startSec + 61.95).action, 'STAGE_DEFERRED_FOR_CLEANUP');
  assert.equal(mon.onLine('TELEM_STAGE:stage=CLEANUP,ok=YES,ms=3100,budgetMs=6000,err=NONE,code=0,detail=CIPSHUT_OK', startSec + 65.1).action, 'CLEANUP_OK');
  return mon.onLine(
    `TELEM_AUTO:utc=OK,tls=FAIL,http=-1,receipt=FAIL,err=TLS_VERIFY_FAILED,rid=${rid},ts=UNAVAILABLE,reqId=${reqId},ldr=1,v=11.35,i=1.400,w=15.89,light=ON,gprs=ARMED`,
    startSec + 65.15,
    extChecks
  );
}

function feedCommittedAttempt(mon, startSec, reqId, rid, ts) {
  assert.equal(mon.onLine('TELEM_STAGE:stage=NTP,ok=YES,ms=0,budgetMs=29500,err=NONE,code=32,detail=CACHED_VERIFIED_UTC', startSec).action, 'ATTEMPT_STARTED');
  assert.equal(mon.onLine('TELEM_STAGE:stage=GPRS,ok=YES,ms=1300,budgetMs=61500,err=NONE,code=0,detail=IP_STATUS_READY', startSec + 1.3).action, 'STAGE_OK');
  assert.equal(mon.onLine('TELEM_STAGE:stage=DNS,ok=YES,ms=120,budgetMs=15000,err=NONE,code=1,detail=CDNSGIP_OK', startSec + 1.5).action, 'STAGE_OK');
  assert.equal(mon.onLine('TELEM_STAGE:stage=TCP,ok=YES,ms=400,budgetMs=30000,err=NONE,code=0,detail=CIPSTART_CONNECT_OK', startSec + 1.9).action, 'STAGE_OK');
  assert.equal(mon.onLine('TELEM_TLS_EXIT:ok=YES,ms=11600,tx=305,rx=3705,urc=2,sslErr=0,writeErr=0,timedOut=NO,detail=BEARSSL_TLS12_VERIFIED', startSec + 13.5).action, 'TLS_EXIT_RECORDED');
  assert.equal(mon.onLine('TELEM_STAGE:stage=TLS,ok=YES,ms=11620,budgetMs=60000,err=NONE,code=0,detail=BEARSSL_TLS12_VERIFIED', startSec + 13.55).action, 'STAGE_OK');
  assert.equal(mon.onLine('TELEM_STAGE:stage=HTTP,ok=YES,ms=3500,budgetMs=20000,err=NONE,code=200,detail=RECEIPT_COMMITTED', startSec + 17.1).action, 'STAGE_OK');
  assert.equal(mon.onLine('TELEM_STAGE:stage=CLEANUP,ok=YES,ms=2600,budgetMs=6000,err=NONE,code=0,detail=CIPSHUT_OK', startSec + 19.7).action, 'CLEANUP_OK');
  return mon.onLine(
    `TELEM_AUTO:utc=OK,tls=VERIFIED,http=200,receipt=VERIFIED,err=NONE,rid=${rid},ts=${ts},reqId=${reqId},ldr=1,v=11.30,i=1.500,w=16.95,light=ON,gprs=ARMED`,
    startSec + 19.75
  );
}

test('1. Cold startup without cached UTC accepts CLOCK_UNAVAILABLE and succeeds after verified NTP_TEST', () => {
  const cold = evaluateModemCheck(
    'MODEM_CHECK:uart=OK,at=OK,sim=READY,creg=REGISTERED,csq=20,cclk=INVALID_EPOCH,utc=UNAVAILABLE,err=CLOCK_UNAVAILABLE,cops=SMART_Gold,cgreg=REGISTERED,cgatt=ATTACHED,apn=internet'
  );
  assert.equal(cold.ok, true);
  assert.equal(cold.coldStartClockUnavailable, true);
  assert.equal(cold.csq, 20);

  // Non-clock modem errors still fail closed
  const badSim = evaluateModemCheck(
    'MODEM_CHECK:uart=OK,at=OK,sim=NOT_READY,creg=NOT_REGISTERED,csq=20,err=SIM_NOT_READY'
  );
  assert.equal(badSim.ok, false);
  const badCsq = evaluateModemCheck(
    'MODEM_CHECK:uart=OK,at=OK,sim=READY,creg=REGISTERED,csq=99,err=CLOCK_UNAVAILABLE'
  );
  assert.equal(badCsq.ok, false);

  const nowMs = Date.parse('2026-11-24T21:25:46.000Z');
  const ntpOk = evaluateNtpResult({
    syncLine: 'NTP_TEST:uart=OK,sim=READY,creg=REGISTERED,csq=25,apn=internet,policyTz=32,utcSynced=YES,utc=2026-11-24T21:25:45.000Z,err=NONE',
    sapbrClosed: true,
    nowMs,
  });
  assert.equal(ntpOk.ok, true);
});

test('2. NTP failure, unclosed SAPBR, or clock skew fails closed before activation', () => {
  const nowMs = Date.parse('2026-11-24T21:25:46.000Z');
  assert.equal(evaluateNtpResult({
    syncLine: 'NTP_TEST:uart=OK,sim=READY,creg=REGISTERED,csq=25,utcSynced=NO,utc=UNAVAILABLE,err=NTP_FAILED',
    sapbrClosed: true, nowMs,
  }).ok, false);
  assert.equal(evaluateNtpResult({
    syncLine: 'NTP_TEST:uart=OK,sim=READY,creg=REGISTERED,csq=25,utcSynced=YES,utc=2026-11-24T21:25:45.000Z,err=NONE',
    sapbrClosed: false, nowMs,
  }).ok, false);
  assert.equal(evaluateNtpResult({
    syncLine: 'NTP_TEST:uart=OK,sim=READY,creg=REGISTERED,csq=25,utcSynced=YES,utc=2026-11-24T21:20:00.000Z,err=NONE',
    sapbrClosed: true, nowMs,
  }).ok, false);
});

test('3. Recoverable pre-HTTP TLS timeout continues with verified cleanup and zero SQLite admission', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p59-ledger-'));
  const ledgerPath = path.join(tmpDir, 'ledger.sqlite');
  const store = new PilotStore(ledgerPath);
  try {
    store.provision(binding);
    const adm = checkPreHttpAdmission(ledgerPath, 'p59-testrun1', 'aaa11111111111111111111111111111', 'r_1001_deadbeef');
    assert.deepEqual(adm, { admitted: false, unresolvedCount: 0 });

    const mon = new PilotRecoveryMonitor({ maxConsecutiveFailures: 3 });
    const res = feedTlsTimeout(mon, 0.2, 'aaa11111111111111111111111111111', 'r_1001_deadbeef', {
      ...adm, servicesHealthy: true, authorizationValid: true,
    });
    assert.equal(res.action, 'RECOVERABLE_TRANSPORT_FAILURE');
    assert.equal(res.consecutiveFailures, 1);
    assert.equal(res.expectedFirmwareBackoffSec, 20);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Successful telemetry following a pre-HTTP timeout resets consecutive failure counter', () => {
  const mon = new PilotRecoveryMonitor({ maxConsecutiveFailures: 3 });
  const r1 = feedTlsTimeout(mon, 0.2, 'aaa11111111111111111111111111111', 'r_1001_deadbeef');
  assert.equal(r1.action, 'RECOVERABLE_TRANSPORT_FAILURE');
  assert.equal(mon.snapshot().consecutiveTransportFailures, 1);

  // Wait >= 20 s post-cleanup (65.3 + 20.5 = 85.8 s)
  const r2 = feedCommittedAttempt(mon, 86.0, 'bbb22222222222222222222222222222', 'r_1002_cafebabe', '2026-11-24T21:27:45.000Z');
  assert.equal(r2.action, 'COMMITTED');
  assert.equal(r2.resetFromFailures, 1);
  assert.equal(mon.snapshot().consecutiveTransportFailures, 0);
  assert.equal(mon.snapshot().totalCommits, 1);
  assert.equal(mon.snapshot().totalRecoverableFailures, 1);
});

test('5. Repeated transport failures fail closed at bounded consecutive limit (3)', () => {
  const mon = new PilotRecoveryMonitor({ maxConsecutiveFailures: 3 });
  const f1 = feedTlsTimeout(mon, 0.2, '11111111111111111111111111111111', 'r_2001_00000001');
  assert.equal(f1.action, 'RECOVERABLE_TRANSPORT_FAILURE');
  assert.equal(f1.expectedFirmwareBackoffSec, 20);

  const f2 = feedTlsTimeout(mon, 86.0, '22222222222222222222222222222222', 'r_2002_00000002');
  assert.equal(f2.action, 'RECOVERABLE_TRANSPORT_FAILURE');
  assert.equal(f2.expectedFirmwareBackoffSec, 40);

  const f3 = feedTlsTimeout(mon, 192.0, '33333333333333333333333333333333', 'r_2003_00000003');
  assert.equal(f3.action, 'FAIL_CLOSED');
  assert.match(f3.reason, /consecutive_transport_failure_limit_3_of_3/);
});

test('6. Ambiguous HTTP delivery or admitted/unresolved SQLite ledger fails closed immediately', () => {
  // 6a: HTTP stage read timeout (post-TLS ambiguous delivery)
  const mon1 = new PilotRecoveryMonitor();
  mon1.onLine('TELEM_STAGE:stage=NTP,ok=YES,ms=0,budgetMs=29500,err=NONE,code=32,detail=CACHED_VERIFIED_UTC', 0.2);
  mon1.onLine('TELEM_STAGE:stage=TLS,ok=YES,ms=11500,budgetMs=60000,err=NONE,code=0,detail=BEARSSL_TLS12_VERIFIED', 13.0);
  const httpTimeout = mon1.onLine('TELEM_STAGE:stage=HTTP,ok=NO,ms=20001,budgetMs=20000,err=HTTP_READ_TIMEOUT,code=-1,detail=HTTP_READ_TIMEOUT_0B', 33.1);
  assert.equal(httpTimeout.action, 'FAIL_CLOSED');
  assert.match(httpTimeout.reason, /http_stage_ambiguous_or_failed/);

  // 6b: SQLite ledger contains an unsettled INTENT receipt -> checkPreHttpAdmission blocks recovery
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p59-ambig-'));
  const ledgerPath = path.join(tmpDir, 'ledger.sqlite');
  const store = new PilotStore(ledgerPath);
  try {
    store.provision(binding);
    const reqId = '44444444444444444444444444444444';
    const rid = 'r_3001_aaaaaaaa';
    store.db.prepare("INSERT INTO phase58b_receipts(run_id,request_id,outcome) VALUES(?,?,'INTENT')")
      .run('p59-testrun2', reqId);
    const adm = checkPreHttpAdmission(ledgerPath, 'p59-testrun2', reqId, rid);
    assert.equal(adm.admitted, true);
    assert.equal(adm.unresolvedCount, 1);

    const mon2 = new PilotRecoveryMonitor();
    const res = feedTlsTimeout(mon2, 0.2, reqId, rid, { ...adm, servicesHealthy: true, authorizationValid: true });
    assert.equal(res.action, 'FAIL_CLOSED');
    assert.equal(res.reason, 'ambiguous_admission_or_unresolved_receipt');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. Certificate validation failures and HTTP 401/403 auth rejections fail closed immediately', () => {
  // 7a: BearSSL X.509 certificate error (positive BearSSL code 42 / BEARSSL_ERR_42)
  const monCert = new PilotRecoveryMonitor();
  monCert.onLine('TELEM_STAGE:stage=NTP,ok=YES,ms=0,budgetMs=29500,err=NONE,code=32,detail=CACHED_VERIFIED_UTC', 0.2);
  monCert.onLine('TELEM_TLS_EXIT:ok=NO,ms=8200,tx=305,rx=3705,urc=2,sslErr=42,writeErr=0,timedOut=NO,detail=BEARSSL_ERR_42', 10.0);
  const certFail = monCert.onLine('TELEM_STAGE:stage=TLS,ok=NO,ms=8220,budgetMs=60000,err=TLS_VERIFY_FAILED,code=42,detail=BEARSSL_ERR_42', 10.05);
  assert.equal(certFail.action, 'FAIL_CLOSED');
  assert.match(certFail.reason, /tls_certificate_or_protocol_error_42/);

  // 7b: Trust anchor config failure (-10001)
  const monTa = new PilotRecoveryMonitor();
  monTa.onLine('TELEM_STAGE:stage=NTP,ok=YES,ms=0,budgetMs=29500,err=NONE,code=32,detail=CACHED_VERIFIED_UTC', 0.2);
  const taFail = monTa.onLine('TELEM_STAGE:stage=TLS,ok=NO,ms=10,budgetMs=60000,err=TLS_VERIFY_FAILED,code=-10001,detail=TRUST_ANCHOR_INIT_FAILED', 1.0);
  assert.equal(taFail.action, 'FAIL_CLOSED');

  // 7c: HTTP 401 HMAC authentication rejection
  const monAuth = new PilotRecoveryMonitor();
  monAuth.onLine('TELEM_STAGE:stage=NTP,ok=YES,ms=0,budgetMs=29500,err=NONE,code=32,detail=CACHED_VERIFIED_UTC', 0.2);
  monAuth.onLine('TELEM_STAGE:stage=TLS,ok=YES,ms=11500,budgetMs=60000,err=NONE,code=0,detail=BEARSSL_TLS12_VERIFIED', 13.0);
  const authFail = monAuth.onLine('TELEM_STAGE:stage=HTTP,ok=NO,ms=1200,budgetMs=20000,err=HTTP_NON_200,code=401,detail=HTTP_STATUS_401', 14.5);
  assert.equal(authFail.action, 'FAIL_CLOSED');
  assert.equal(authFail.reason, 'http_auth_or_authorization_rejected_401');
});

test('8. Dashboard evidence collection is strictly optional (core monitoring runs with Chrome closed)', () => {
  const psSrc = fs.readFileSync(path.join(__dirname, 'activate-phase59.ps1'), 'utf8');
  assert.match(psSrc, /\[switch\]\$CollectDashboardEvidence/);
  // Preflight capture and per-commit capture must both be gated behind if ($CollectDashboardEvidence)
  assert.match(psSrc, /if \(\$CollectDashboardEvidence\)\s*\{\s*&\s*\$node \$capture \$dir/);
  assert.match(psSrc, /if \(\$CollectDashboardEvidence\)\s*\{\s*\$job = Start-Process/);
  assert.match(psSrc, /coreMonitoringIndependentOfChrome=YES/);
});

test('9. SMS and GPRS coexistence enforces >= 20s post-SMS quiet and fails closed on overlap', () => {
  const mon = new PilotRecoveryMonitor();
  // Commit 1 at t=0..19.75
  assert.equal(feedCommittedAttempt(mon, 0.2, 'aaaa0000000000000000000000000001', 'r_4001_00000001', '2026-11-24T21:00:15.000Z').action, 'COMMITTED');
  // Automatic SMS fires cleanly while GPRS is idle at t=25.0
  const sms1 = mon.onLine('SMS_ALERT:ok=YES,mr=114,daily=1/10,err=NONE', 25.0);
  assert.equal(sms1.action, 'SMS_EVENT');
  assert.equal(sms1.smsEvent.overlap, false);
  // Rate-limited SMS does not block or corrupt quiet tracking
  const smsRl = mon.onLine('SMS_ALERT:ok=NO,mr=-1,daily=1/10,err=SMS_RATE_LIMITED', 30.0);
  assert.equal(smsRl.action, 'SMS_EVENT');
  // Next GPRS starts at t=45.2 (20.2 s after real SMS TX at 25.0) -> PASS!
  assert.equal(feedCommittedAttempt(mon, 45.2, 'aaaa0000000000000000000000000002', 'r_4002_00000002', '2026-11-24T21:01:00.000Z').action, 'COMMITTED');
  assert.equal(mon.snapshot().modemOverlapCount, 0);

  // Overlapping SMS during active GPRS -> FAIL CLOSED!
  const monOv = new PilotRecoveryMonitor();
  assert.equal(monOv.onLine('TELEM_STAGE:stage=NTP,ok=YES,ms=0,budgetMs=29500,err=NONE,code=32,detail=CACHED_VERIFIED_UTC', 0.2).action, 'ATTEMPT_STARTED');
  const ov = monOv.onLine('SMS_ALERT:ok=YES,mr=115,daily=2/10,err=NONE', 5.0);
  assert.equal(ov.action, 'FAIL_CLOSED');
  assert.equal(ov.reason, 'modem_overlap_detected');
});

test('10. Stream RPC parity, emergency stop marker, and hidden WMI staging survival after Job Object kill', async () => {
  // 10a: Verify --stream NDJSON RPC matches module behavior
  const rpcInput = [
    JSON.stringify({ cmd: 'modem_check', line: 'MODEM_CHECK:uart=OK,at=OK,sim=READY,creg=REGISTERED,csq=22,err=CLOCK_UNAVAILABLE,cgreg=REGISTERED,cgatt=ATTACHED' }),
    JSON.stringify({ cmd: 'snapshot' }),
  ].join('\n') + '\n';
  const rpc = spawnSync(process.execPath, [path.join(__dirname, 'recovery-policy.cjs'), '--stream'], {
    input: rpcInput, encoding: 'utf8',
  });
  assert.equal(rpc.status, 0);
  const rpcLines = rpc.stdout.trim().split(/\r?\n/).map(l => JSON.parse(l));
  assert.equal(rpcLines[0].ok, true);
  assert.equal(rpcLines[0].coldStartClockUnavailable, true);
  assert.equal(rpcLines[1].maxConsecutiveFailures, 3);

  // 10b: Verify WMI hidden staging restoration survives TerminateJobObject on isolated ephemeral port 18444
  const testPort = 18444;
  const runtimePath = path.join(__dirname, 'pilot-runtime-59.cjs');
  const nodeExe = process.execPath;
  const tag = Date.now() + '-' + process.pid;
  const childScript = path.join(os.tmpdir(), `p59-jobchild-${tag}.cjs`);
  const pidFile = path.join(os.tmpdir(), `p59-jobpid-${tag}.txt`);
  fs.writeFileSync(childScript, [
    "const fs = require('node:fs');",
    `const { restorePersistentStaging } = require(${JSON.stringify(runtimePath)});`,
    `restorePersistentStaging({ port: ${testPort} }).then(pid => {`,
    `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(pid));`,
    '  setInterval(() => {}, 10000);',
    '}).catch(err => { console.error(err); process.exit(1); });',
  ].join('\n'), 'utf8');

  const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class P59JobTest {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll")]
  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
  [DllImport("kernel32.dll")]
  public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);
  [DllImport("kernel32.dll")]
  public static extern bool CloseHandle(IntPtr hObject);
}
"@
$job = [P59JobTest]::CreateJobObject([IntPtr]::Zero, $null)
$child = Start-Process -FilePath '${nodeExe}' -ArgumentList @('${childScript}') -WindowStyle Hidden -PassThru
$null = $child.Handle
if (-not [P59JobTest]::AssignProcessToJobObject($job, $child.Handle)) { throw 'AssignProcessToJobObject failed' }
$sw = [Diagnostics.Stopwatch]::StartNew()
while (-not (Test-Path -LiteralPath '${pidFile}') -and $sw.ElapsedMilliseconds -lt 15000) {
  if ($child.HasExited) { throw ('Child exited prematurely: ' + $child.ExitCode) }
  Start-Sleep -Milliseconds 100
}
$stagingPid = (Get-Content -LiteralPath '${pidFile}' -Raw).Trim()
if (-not [P59JobTest]::TerminateJobObject($job, 1)) { throw 'TerminateJobObject failed' }
[void][P59JobTest]::CloseHandle($job)
$childDead = $child.WaitForExit(5000)
Write-Output ("RESULT childDead=" + $childDead + " stagingPid=" + $stagingPid)
`;

  let stagingPid = null;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8', timeout: 25_000, windowsHide: true,
    });
    const m = out.match(/RESULT childDead=True stagingPid=(\d+)/);
    assert.ok(m, 'Expected killed job child and valid staging PID, got: ' + out);
    stagingPid = Number(m[1]);

    await new Promise(r => setTimeout(r, 800));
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
    if (stagingPid) { try { process.kill(stagingPid); } catch {} }
    try { fs.unlinkSync(childScript); } catch {}
    try { fs.unlinkSync(pidFile); } catch {}
  }
});

test('11. Pre-HTTP recovery is scoped to the failed attempt after prior commits and decides well inside 20s backoff', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p59-scoped-'));
  const ledgerPath = path.join(tmpDir, 'ledger.sqlite');
  const store = new PilotStore(ledgerPath);
  const runId = 'p59-scopedrun1';
  try {
    store.provision(binding);
    // Insert two earlier COMPLETED commits in the SAME session (runId)
    for (let i = 1; i <= 2; i++) {
      const reqId = `cc00000000000000000000000000000${i}`;
      const rid = `r_900${i}_1111111${i}`;
      const body = JSON.stringify({ reading_id: rid, timestamp: `2026-11-24T21:3${i}:00.000Z` });
      store.db.prepare(
        "INSERT INTO requests(device_id,request_id,sid,reading_id,key_id,version,digest,body,state) VALUES(?,?,'1',?,?,'1',?,?,'COMPLETE')"
      ).run(binding.deviceId, reqId, rid, binding.keyId, `dig${i}`, body);
      store.db.prepare(
        "INSERT INTO phase58b_receipts(run_id,request_id,outcome,worker) VALUES(?,?,'CONFIRMED','DONE')"
      ).run(runId, reqId);
    }

    // Measure full end-to-end decision latency for Attempt #3 (failed pre-HTTP TLS timeout)
    const failedReqId = 'dd000000000000000000000000000003';
    const failedRid = 'r_9003_22222223';
    const t0 = Date.now();
    const cliOut = execFileSync(process.execPath, [
      path.join(__dirname, 'check-prehttp-admission.cjs'),
      ledgerPath, runId, failedReqId, failedRid,
    ], { encoding: 'utf8' });
    const adm = JSON.parse(cliOut);
    assert.deepEqual(adm, { admitted: false, unresolvedCount: 0 });

    const mon = new PilotRecoveryMonitor({ maxConsecutiveFailures: 3 });
    assert.equal(feedCommittedAttempt(mon, 0.2, 'cc000000000000000000000000000001', 'r_9001_11111111', '2026-11-24T21:31:00.000Z').action, 'COMMITTED');
    assert.equal(feedCommittedAttempt(mon, 45.3, 'cc000000000000000000000000000002', 'r_9002_11111112', '2026-11-24T21:32:00.000Z').action, 'COMMITTED');
    const dec = feedTlsTimeout(mon, 90.4, failedReqId, failedRid, {
      ...adm, servicesHealthy: true, authorizationValid: true,
    });
    const decisionMs = Date.now() - t0;
    assert.equal(dec.action, 'RECOVERABLE_TRANSPORT_FAILURE');
    assert.equal(dec.consecutiveFailures, 1);
    assert.ok(decisionMs < 2000, `Expected decision << 20000 ms firmware backoff, got ${decisionMs} ms`);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
