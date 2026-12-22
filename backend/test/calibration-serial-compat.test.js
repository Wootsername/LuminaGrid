'use strict';

// Regression tests for calibrate-luminagrid.ps1 serial protocol compatibility
// across BOTH installed legacy firmware (SET_FLAG-only, no calLock) and
// phase22n-cal-lock-v2 firmware (with calLock=LOCKED).
// Run: node --test backend/test/calibration-serial-compat.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCalibrationRegistry } = require('../calibration/calibration-registry.cjs');

const PS1 = path.resolve(__dirname, '../calibration/calibrate-luminagrid.ps1');

function runPsTest(scriptBody, envOverrides = {}) {
  const full = `
$ErrorActionPreference = 'Stop'
. '${PS1.replace(/'/g, "''")}' -Mode LoadOnly

class MockSerialPort {
  [string]$PortName = 'COM99'
  [bool]$IsOpen = $true
  [string]$Rx = ''
  [System.Collections.Generic.List[string]]$Sent = [System.Collections.Generic.List[string]]::new()
  [scriptblock]$OnWrite

  [void]DiscardInBuffer() { $this.Rx = '' }
  [string]ReadExisting() { $d = $this.Rx; $this.Rx = ''; return $d }
  [void]WriteLine([string]$line) {
    $this.Sent.Add($line)
    if ($this.OnWrite) { & $this.OnWrite $this $line }
  }
}

${scriptBody}
`;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', full], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, ...envOverrides },
  });
  return { code: res.status, stdout: (res.stdout || '').trim(), stderr: (res.stderr || '').trim() };
}

test('1. Legacy firmware (already disarmed, rejects GPRS DISARM with ERR:UNKNOWN_CMD) passes Ensure-NodeDisarmedForMaintenance cleanly', () => {
  const r = runPsTest(`
$sp = [MockSerialPort]::new()
$sp.Rx = "TATUS: NIGHT - NORMAL\`r\`n" # stale wrapped bytes before port drain
$sp.OnWrite = {
  param($s, $cmd)
  if ($cmd -ceq 'STATUS') {
    $s.Rx += "LDR: 1 | Voltage: 8.74 V | STATUS: NIGHT - NORMAL\`r\`n"
    $s.Rx += "PHASE22D_STATUS:node=node003,sid=3,relayMode=HARDWARE_LDR_CONTROL,gpio26=UNUSED,diag=OFF,sms=DISARMED,smsTo=SET,gprs=DISARMED,hmacKey=SET,endpoint=VALID,benchVerified=true,zeroCal=DONE,vDiv=5.1197,zeroMv=747.61,sensMvA=80.029,diagRaw=OFF,preview=OFF\`r\`n"
  } else {
    $s.Rx += "ERR:UNKNOWN_CMD\`r\`n"
  }
}
$res = Ensure-NodeDisarmedForMaintenance $sp '3'
@{ ok = $true; sent = @($sp.Sent); gprs = $res.fields['gprs']; sms = $res.fields['sms']; hasCalLock = $res.fields.ContainsKey('calLock') } | ConvertTo-Json -Compress
`);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.gprs, 'DISARMED');
  assert.equal(out.sms, 'DISARMED');
  assert.equal(out.hasCalLock, false);
  // Must NOT send unsupported GPRS DISARM / SMS DISARM or unnecessary SET_FLAG when already disarmed
  assert.deepEqual(out.sent, ['STATUS']);
});

test('2. Legacy firmware (initially ARMED) disarms via SET_FLAG SMS 0 & SET_FLAG GPRS 0 and requires fresh post-disarm STATUS', () => {
  const r = runPsTest(`
$sp = [MockSerialPort]::new()
$state = @{ sms = 'ARMED'; gprs = 'ARMED' }
$sp.OnWrite = {
  param($s, $cmd)
  if ($cmd -ceq 'SET_FLAG SMS 0') { $state.sms = 'DISARMED' }
  elseif ($cmd -ceq 'SET_FLAG GPRS 0') { $state.gprs = 'DISARMED' }
  elseif ($cmd -cne 'STATUS') { $s.Rx += "ERR:UNKNOWN_CMD\`r\`n"; return }
  $s.Rx += "PHASE22D_STATUS:node=node004,sid=4,sms=$($state.sms),gprs=$($state.gprs),benchVerified=true,zeroCal=DONE,vDiv=5.6996,zeroMv=727.71,sensMvA=28.967\`r\`n"
}
$res = Ensure-NodeDisarmedForMaintenance $sp '4'
@{ sent = @($sp.Sent); gprs = $res.fields['gprs']; sms = $res.fields['sms'] } | ConvertTo-Json -Compress
`);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.sent, ['STATUS', 'SET_FLAG SMS 0', 'SET_FLAG GPRS 0', 'STATUS']);
  assert.equal(out.gprs, 'DISARMED');
  assert.equal(out.sms, 'DISARMED');
});

test('3. New phase22n-cal-lock-v2 firmware (with calLock=LOCKED) passes disarm verification and detects calLock field', () => {
  const r = runPsTest(`
$sp = [MockSerialPort]::new()
$sp.OnWrite = {
  param($s, $cmd)
  if ($cmd -ceq 'STATUS') {
    $s.Rx += "PHASE22D_STATUS:node=node001,sid=1,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=5.1959,zeroMv=1619.27,sensMvA=142.720,calLock=LOCKED\`r\`n"
  }
}
$res = Ensure-NodeDisarmedForMaintenance $sp '1'
@{ gprs = $res.fields['gprs']; sms = $res.fields['sms']; calLock = $res.fields['calLock'] } | ConvertTo-Json -Compress
`);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.calLock, 'LOCKED');
  assert.equal(out.gprs, 'DISARMED');
});

test('4. Safety enforcement: rejects persistent ARMED state, wrong node identity, and case-mismatch gprs=disarmed', () => {
  // Refuses to proceed if device stays ARMED after SET_FLAG
  const stillArmed = runPsTest(`
$sp = [MockSerialPort]::new()
$sp.OnWrite = {
  param($s, $cmd)
  $s.Rx += "PHASE22D_STATUS:node=node003,sid=3,sms=DISARMED,gprs=ARMED,benchVerified=true,zeroCal=DONE\`r\`n"
}
Ensure-NodeDisarmedForMaintenance $sp '3'
`);
  assert.notEqual(stillArmed.code, 0);
  assert.match(stillArmed.stderr, /Could not confirm gprs=DISARMED and sms=DISARMED/);

  // Rejects wrong node identity on COM port
  const wrongId = runPsTest(`
$sp = [MockSerialPort]::new()
$sp.OnWrite = {
  param($s, $cmd)
  $s.Rx += "PHASE22D_STATUS:node=node002,sid=2,sms=DISARMED,gprs=DISARMED\`r\`n"
}
Ensure-NodeDisarmedForMaintenance $sp '3'
`);
  assert.notEqual(wrongId.code, 0);
  assert.match(wrongId.stderr, /Device identity mismatch/);

  // Rejects lowercase gprs=disarmed (strict case-sensitive parsing!)
  const wrongCase = runPsTest(`
$sp = [MockSerialPort]::new()
$sp.OnWrite = {
  param($s, $cmd)
  $s.Rx += "PHASE22D_STATUS:node=node003,sid=3,sms=DISARMED,gprs=disarmed\`r\`n"
}
Ensure-NodeDisarmedForMaintenance $sp '3'
`);
  assert.notEqual(wrongCase.code, 0);
});

test('5. Pre-SAVE coefficient gate blocks invalid Node 4 candidate BEFORE SAVE_CAL, restores pre-session NVS via RELOAD_CFG, and logs audit', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-presave-test-'));
  try {
    const r = runPsTest(`
$null = Invoke-CalCli 'bootstrap'
$active = (Invoke-CalCli 'active' '4').json.profile
$sp = [MockSerialPort]::new()
$sp.OnWrite = {
  param($s, $cmd)
  if ($cmd -ceq 'CAL_LOCK') { $s.Rx += "OK:CAL_LOCK=LOCKED\`r\`n" }
  elseif ($cmd -ceq 'RELOAD_CFG') {
    $s.Rx += "PHASE22D_STATUS:node=node004,sid=4,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=5.6996,zeroMv=727.71,sensMvA=28.967,calLock=LOCKED\`r\`n"
  }
}
$cand = Parse-CandidateCoefficients 'OK:ZERO_CAL_DONE_MV=485.20' 'OK:CAL_VOLT_RATIO=7.7040' 'OK:CAL_CURR_SENS_MVA=202.104'
$preNvs = @{ vDiv = 5.6996; zeroMv = 727.71; sensMvA = 28.967 }
$gate = Invoke-PreSaveCoefficientGate $sp '4' $cand $active $preNvs $true
@{
  ok = $gate.ok
  error = $gate.error
  hintCount = $gate.hints.Count
  sent = @($sp.Sent)
  postReloadBanner = $gate.postReloadBanner
} | ConvertTo-Json -Compress
`, { LUMINAGRID_CALIBRATION_DIR: tmpDir });

    assert.equal(r.code, 0, r.stderr || r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    assert.match(out.error, /vDiv=7\.704/);
    assert.match(out.error, /zeroMv=485\.2/);
    assert.match(out.error, /sensMvA=202\.104/);
    assert.equal(out.hintCount, 3);
    // CRITICAL: SAVE_CAL must NEVER have been sent; CAL_LOCK + RELOAD_CFG must restore pre-session NVS!
    assert.equal(out.sent.includes('SAVE_CAL'), false);
    assert.deepEqual(out.sent, ['CAL_LOCK', 'RELOAD_CFG']);
    assert.match(out.postReloadBanner, /vDiv=5\.6996,zeroMv=727\.71,sensMvA=28\.967/);

    // Verify audit log recorded PRE_SAVE_VALIDATION_REJECTED with nvsCommitted=false
    const auditFile = path.join(tmpDir, 'calibration-audit.jsonl');
    const events = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, 'PRE_SAVE_VALIDATION_REJECTED');
    assert.equal(events[0].nvsCommitted, false);
    assert.equal(events[0].authorizedRegistryCoefficients.vDiv, 5.3462);
    assert.equal(events[0].preSessionNvsCoefficients.vDiv, 5.6996);
    assert.equal(events[0].candidateCoefficients.vDiv, 7.704);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. Pre-SAVE coefficient gate passes valid draft-mode responses (e.g. Node 3 cal-node3-v2) without touching serial', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-presave-ok-test-'));
  try {
    const r = runPsTest(`
$null = Invoke-CalCli 'bootstrap'
$active = (Invoke-CalCli 'active' '3').json.profile
$sp = [MockSerialPort]::new()
$cand = Parse-CandidateCoefficients 'OK:ZERO_CAL_DRAFT_DONE_MV=621.25' 'OK:CAL_VOLT_DRAFT_RATIO=6.8647' 'OK:CAL_CURR_DRAFT_SENS_MVA=44.292'
$gate = Invoke-PreSaveCoefficientGate $sp '3' $cand $active $null $true
@{ ok = $gate.ok; sent = @($sp.Sent); vDiv = $gate.normalized.vDiv; zeroMv = $gate.normalized.zeroMv; sensMvA = $gate.normalized.sensMvA } | ConvertTo-Json -Compress
`, { LUMINAGRID_CALIBRATION_DIR: tmpDir });

    assert.equal(r.code, 0, r.stderr || r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
    assert.deepEqual(out.sent, []);
    assert.equal(out.vDiv, 6.8647);
    assert.equal(out.zeroMv, 621.25);
    assert.equal(out.sensMvA, 44.292);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. Post-save verification failure records distinct registry/pre-session/persisted NVS audit state and leaves startup safely blocked', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-postsave-fail-test-'));
  try {
    const r = runPsTest(`
$null = Invoke-CalCli 'bootstrap'
$active = (Invoke-CalCli 'active' '4').json.profile
$sp = [MockSerialPort]::new()
$sp.OnWrite = {
  param($s, $cmd)
  if ($cmd -ceq 'RELOAD_CFG') {
    $s.Rx += "PHASE22D_STATUS:node=node004,sid=4,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=5.8100,zeroMv=715.00,sensMvA=68.500\`r\`n"
  }
}
$preNvs = @{ vDiv = 5.6996; zeroMv = 727.71; sensMvA = 28.967 }
$attempted = @{ vDiv = 5.8100; zeroMv = 715.00; sensMvA = 68.500 }
$rec = Invoke-PostSaveFailureRecovery $sp '4' $active $preNvs $attempted 'Independent post-save verification FAILED (I_err=8.2%)' $false
@{
  nvsCommitted = $rec.nvsCommitted
  persistedVDiv = $rec.currentPersistedCoeffs.vDiv
  auditLogFile = $rec.auditLogFile
  sent = @($sp.Sent)
} | ConvertTo-Json -Compress
`, { LUMINAGRID_CALIBRATION_DIR: tmpDir });

    assert.equal(r.code, 0, r.stderr || r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.nvsCommitted, true);
    assert.equal(out.persistedVDiv, 5.81);
    assert.deepEqual(out.sent, ['RELOAD_CFG']);

    // Verify audit entry distinguishes all 3 states cleanly
    const events = fs.readFileSync(out.auditLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, 'POST_SAVE_VERIFICATION_FAILED');
    assert.equal(events[0].requiresOperatorRecovery, true);
    assert.equal(events[0].authorizedRegistryCoefficients.vDiv, 5.3462);
    assert.equal(events[0].preSessionNvsCoefficients.vDiv, 5.6996);
    assert.equal(events[0].currentPersistedNvsCoefficients.vDiv, 5.81);

    // Verify registry was NOT updated and startup gate still blocks the unauthorized persisted NVS
    const reg = createCalibrationRegistry(tmpDir);
    assert.equal(reg.getActiveProfile('4').profileId, 'cal-node4-v1');
    const persistedBanner = 'PHASE22D_STATUS:node=node004,sid=4,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=5.8100,zeroMv=715.00,sensMvA=68.500';
    const check = reg.verifyDeviceStatus({ expectedSid: '4', bannerBefore: persistedBanner, bannerAfterReload: persistedBanner, requireDisarmed: true });
    assert.equal(check.ok, false);
    assert.equal(check.code, 'UNAUTHORIZED_PERSISTED_CALIBRATION');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. Pre-SAVE coefficient gate supports ACS712_20A on Node 4 (passes 33.4 mV/A, blocks 5A-range 75 mV/A before SAVE_CAL)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-20a-gate-test-'));
  try {
    const r = runPsTest(`
$null = Invoke-CalCli 'bootstrap'
$active = (Invoke-CalCli 'active' '4').json.profile

# 1. Valid ACS712_20A candidate on Node 4 (20k/10k nominal 33.3 mV/A -> [15, 65]) MUST pass
$spOk = [MockSerialPort]::new()
$candOk = Parse-CandidateCoefficients 'OK:ZERO_CAL_DONE_MV=748.50' 'OK:CAL_VOLT_RATIO=5.3200' 'OK:CAL_CURR_SENS_MVA=33.400'
$gateOk = Invoke-PreSaveCoefficientGate $spOk '4' $candOk $active $null $false 'ACS712_20A'

# 2. 5A-level sensitivity (75.0 mV/A) when ACS712_20A is selected MUST be blocked BEFORE SAVE_CAL
$spBad = [MockSerialPort]::new()
$spBad.OnWrite = {
  param($s, $cmd)
  if ($cmd -ceq 'RELOAD_CFG') {
    $s.Rx += "PHASE22D_STATUS:node=node004,sid=4,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=5.3462,zeroMv=708.82,sensMvA=72.136\`r\`n"
  }
}
$candBad = Parse-CandidateCoefficients 'OK:ZERO_CAL_DONE_MV=748.50' 'OK:CAL_VOLT_RATIO=5.3200' 'OK:CAL_CURR_SENS_MVA=75.000'
$gateBad = Invoke-PreSaveCoefficientGate $spBad '4' $candBad $active $null $false 'ACS712_20A'

@{
  okPass = $gateOk.ok
  okVariant = $gateOk.sensorVariant
  okSent = @($spOk.Sent)
  badPass = $gateBad.ok
  badError = $gateBad.error
  badSent = @($spBad.Sent)
} | ConvertTo-Json -Compress
`, { LUMINAGRID_CALIBRATION_DIR: tmpDir });

    assert.equal(r.code, 0, r.stderr || r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.okPass, true);
    assert.equal(out.okVariant, 'ACS712_20A');
    assert.deepEqual(out.okSent, []);
    assert.equal(out.badPass, false);
    assert.match(out.badError, /ACS712_20A.*\[15, 65\]/);
    assert.equal(out.badSent.includes('SAVE_CAL'), false);
    assert.deepEqual(out.badSent, ['RELOAD_CFG']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. Pre-CAL_ZERO raw ADC guard catches shorted/unpowered GPIO35 (iRaw=0, iMv=0.0 mV) immediately instead of hanging 25s in silent TIMEOUT', () => {
  // 1. Unpowered/shorted ACS712 (iRaw=0, iMv=0.0 mV) MUST throw immediately with actionable wiring error
  const bad = runPsTest(`
$sp = [MockSerialPort]::new()
$sp.OnWrite = {
  param($s, $cmd)
  if ($cmd -ceq 'DIAG RAW ON') {
    $s.Rx += "OK:DIAG_RAW=ON,cal=UNVERIFIED,benchVerified=false\`r\`n"
    $s.Rx += "DIAG_RAW:ldr=0(DAYLIGHT),settling=0,vRaw=0,vMv=0.0,vProvV=0.00(DIV7.704_ASSUMED),iRaw=0,iMv=0.0,iProvA=UNZEROED_RAW_ONLY,cal=VERIFIED,benchVerified=true\`r\`n"
  } elseif ($cmd -ceq 'DIAG RAW OFF') {
    $s.Rx += "OK:DIAG_RAW=OFF\`r\`n"
  }
}
Assert-CurrentAdcReadyForZeroCal $sp '4'
`);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /iRaw=0, iMv=0 mV[\s\S]*outside[\s\S]*firmware computeBootZeroMv valid range \[200, 3100\] mV/);
  assert.match(bad.stderr, /Check ACS712 5V VCC power/);

  // 2. Healthy ACS712 20A (iRaw=950, iMv=765.6 mV, ldr=0, settling=0) passes pre-CAL_ZERO check cleanly
  const ok = runPsTest(`
$sp = [MockSerialPort]::new()
$sp.OnWrite = {
  param($s, $cmd)
  if ($cmd -ceq 'DIAG RAW ON') {
    $s.Rx += "OK:DIAG_RAW=ON,cal=UNVERIFIED,benchVerified=false\`r\`n"
    $s.Rx += "DIAG_RAW:ldr=0(DAYLIGHT),settling=0,vRaw=0,vMv=0.0,vProvV=0.00(DIV5.350_ASSUMED),iRaw=950,iMv=765.6,iProvA=UNZEROED_RAW_ONLY,cal=VERIFIED,benchVerified=true\`r\`n"
  } elseif ($cmd -ceq 'DIAG RAW OFF') {
    $s.Rx += "OK:DIAG_RAW=OFF\`r\`n"
  }
}
$snap = Assert-CurrentAdcReadyForZeroCal $sp '4'
@{ ldr = $snap.ldr; iRaw = $snap.iRaw; iMv = $snap.iMv; sent = @($sp.Sent) } | ConvertTo-Json -Compress
`);
  assert.equal(ok.code, 0, ok.stderr || ok.stdout);
  const out = JSON.parse(ok.stdout);
  assert.equal(out.ldr, 0);
  assert.equal(out.iRaw, 950);
  assert.equal(out.iMv, 765.6);
  assert.deepEqual(out.sent, ['DIAG RAW ON', 'DIAG RAW OFF']);
});
