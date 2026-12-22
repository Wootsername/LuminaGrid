'use strict';

// Comprehensive Dynamic Calibration Registry & Lifecycle Tests (Req #13)
// Run: node --test backend/test/calibration-registry.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  APPROVED_TOLERANCE,
  DEFAULT_SENSOR_VARIANT,
  SENSOR_VARIANTS,
  normalizeSensorVariant,
  getProfileSensorVariant,
  validateCoefficients,
  validateReferenceMeasurements,
  evaluateStability,
  evaluateIndependentVerification,
  parseStatusBanner,
  createCalibrationRegistry,
} = require('../calibration/calibration-registry.cjs');

let tmpDir;
let reg;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-cal-reg-test-'));
  reg = createCalibrationRegistry(tmpDir);
  reg.ensureInitialized();
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('1. Initial baseline bootstrap creates signed MAC-protected profiles for all 4 nodes', () => {
  for (const sid of ['1', '2', '3', '4']) {
    const p = reg.getActiveProfile(sid);
    assert.equal(p.sid, sid);
    assert.equal(p.version, 1);
    assert.equal(p.verificationStatus, 'QUALIFIED');
    assert.equal(p.appliedTolerance.voltagePct, APPROVED_TOLERANCE.voltagePct);
    assert.match(p.integrityDigest, /^[a-f0-9]{64}$/);
    assert.match(p.authMac, /^[a-f0-9]{64}$/);
  }
});

test('2. Device identity & calibration verification: matches valid, rejects wrong node, rejects calLock=UNLOCKED', () => {
  const n1Banner = 'PHASE22D_STATUS:node=node001,sid=1,relayMode=HARDWARE_LDR_CONTROL,sms=DISARMED,gprs=DISARMED,hmacKey=SET,endpoint=VALID,benchVerified=true,zeroCal=DONE,vDiv=5.1959,zeroMv=1619.27,sensMvA=142.720,calLock=LOCKED';
  assert.equal(reg.verifyDeviceStatus({ expectedSid: '1', bannerBefore: n1Banner, bannerAfterReload: n1Banner, requireDisarmed: true }).code, 'MATCH_AUTHORIZED');

  // Wrong node identity on COM port
  const wrong = reg.verifyDeviceStatus({ expectedSid: '2', bannerBefore: n1Banner });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'IDENTITY_MISMATCH');

  // Unlocked calibration maintenance mode blocks production startup!
  const unlocked = n1Banner.replace('calLock=LOCKED', 'calLock=UNLOCKED');
  const uRes = reg.verifyDeviceStatus({ expectedSid: '1', bannerBefore: unlocked });
  assert.equal(uRes.ok, false);
  assert.equal(uRes.code, 'CALIBRATION_UNLOCKED');

  // Armed device rejected when requireDisarmed=true
  const armed = n1Banner.replace('gprs=DISARMED', 'gprs=ARMED');
  assert.equal(reg.verifyDeviceStatus({ expectedSid: '1', bannerBefore: armed, requireDisarmed: true }).code, 'DEVICE_NOT_DISARMED');
});

test('3. Distinguishes RAM-only drift (RELOAD_CFG recovery) from unauthorized persisted calibration (blocked even if benchVerified=true)', () => {
  const ramDrift = 'PHASE22D_STATUS:node=node001,sid=1,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=5.1959,zeroMv=1476.43,sensMvA=142.720,calLock=LOCKED';
  const persistedOk = 'PHASE22D_STATUS:node=node001,sid=1,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=5.1959,zeroMv=1619.27,sensMvA=142.720,calLock=LOCKED';

  const rec = reg.verifyDeviceStatus({ expectedSid: '1', bannerBefore: ramDrift, bannerAfterReload: persistedOk });
  assert.equal(rec.ok, true);
  assert.equal(rec.code, 'RAM_ONLY_DRIFT_RECOVERED');

  // Persisted unauthorized values (benchVerified=true alone MUST NOT authorize!)
  const unauthPersisted = 'PHASE22D_STATUS:node=node003,sid=3,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=5.1197,zeroMv=747.61,sensMvA=80.029,calLock=LOCKED';
  const blocked = reg.verifyDeviceStatus({ expectedSid: '3', bannerBefore: unauthPersisted, bannerAfterReload: unauthPersisted });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'UNAUTHORIZED_PERSISTED_CALIBRATION');
});

test('4. Rejects invalid references, out-of-range coefficients, unstable samples, reused cal sample, and out-of-tolerance verification', () => {
  assert.equal(validateCoefficients('1', { vDiv: 1.2, zeroMv: 1600, sensMvA: 140 }).ok, false);
  assert.equal(validateCoefficients('1', { vDiv: 5.2, zeroMv: 100, sensMvA: 140 }).ok, false);
  assert.equal(validateCoefficients('1', { vDiv: 5.2, zeroMv: 1600, sensMvA: 900 }).ok, false);

  assert.equal(validateReferenceMeasurements({ voltageV: 0, currentA: 1.2 }).ok, false);
  assert.equal(validateReferenceMeasurements({ voltageV: 12.1, currentA: 0.1 }).ok, false);

  const unstable = evaluateStability([
    { voltage: 12.0, current: 1.20 },
    { voltage: 12.8, current: 1.55 },
    { voltage: 11.4, current: 0.90 },
  ]);
  assert.equal(unstable.ok, false);

  const reused = evaluateIndependentVerification({
    calibrationSampleId: 's1',
    verificationSampleId: 's1',
    measuredVoltageV: 12.0, sensorVoltageV: 12.0,
    measuredCurrentA: 1.5, sensorCurrentA: 1.5,
  });
  assert.equal(reused.ok, false);

  const outOfTol = evaluateIndependentVerification({
    calibrationSampleId: 'cal-1',
    verificationSampleId: 'ver-2',
    measuredVoltageV: 12.0, sensorVoltageV: 12.9, // 7.5% > 5%
    measuredCurrentA: 1.5, sensorCurrentA: 1.51,
  });
  assert.equal(outOfTol.ok, false);
});

test('5. Legitimate operator calibration update, history preservation, startup recognition, rollback, and tamper detection', () => {
  const stability = evaluateStability([
    { voltage: 12.11, current: 1.44 },
    { voltage: 12.14, current: 1.45 },
    { voltage: 12.12, current: 1.44 },
  ]);
  assert.equal(stability.ok, true);

  const verification = evaluateIndependentVerification({
    calibrationSampleId: 'cal-node3',
    verificationSampleId: 'ver-node3',
    measuredVoltageV: 12.15,
    sensorVoltageV: stability.medianVoltageV,
    measuredCurrentA: 1.45,
    sensorCurrentA: stability.medianCurrentA,
    zeroCurrentOffA: 0.01,
  });
  assert.equal(verification.ok, true);

  // Missing operator authorization must fail
  assert.throws(() => reg.authorizeNewProfile({
    sid: '3',
    coefficients: { vDiv: 5.1197, zeroMv: 747.61, sensMvA: 80.029 },
    referenceMeasurements: { voltageV: 12.15, currentA: 1.45, zeroAmps: 0 },
    independentVerification: verification,
    stabilityReport: stability,
    operatorName: '',
    confirmationText: '',
  }));

  // Authorized update succeeds -> v2 active, v1 preserved in history
  const v2 = reg.authorizeNewProfile({
    sid: '3',
    coefficients: { vDiv: 5.1197, zeroMv: 747.61, sensMvA: 80.029 },
    referenceMeasurements: { voltageV: 12.15, currentA: 1.45, zeroAmps: 0 },
    independentVerification: verification,
    stabilityReport: stability,
    operatorName: 'operator-test',
    confirmationText: 'OPERATOR_VERIFIED_SAVE_NODE_3',
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.previousProfileId, 'cal-node3-v1');
  assert.equal(reg.getHistory('3').length, 2);

  // Device now passes startup verification without editing ANY source file!
  const n3Banner = 'PHASE22D_STATUS:node=node003,sid=3,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=5.1197,zeroMv=747.61,sensMvA=80.029,calLock=LOCKED';
  assert.equal(reg.verifyDeviceStatus({ expectedSid: '3', bannerBefore: n3Banner, bannerAfterReload: n3Banner }).code, 'MATCH_AUTHORIZED');

  // Rollback to v1 creates v3 with v1 coefficients and preserves full history (3 entries)
  const v3 = reg.rollbackToVersion({ sid: '3', targetVersion: 1, operatorName: 'operator-test', confirmationText: 'RESTORE_V1' });
  assert.equal(v3.version, 3);
  assert.equal(v3.coefficients.vDiv, 5.2495);
  assert.equal(reg.getHistory('3').length, 3);

  // Tamper test: mutating registry.json without local HMAC key MUST throw!
  const rawDoc = JSON.parse(fs.readFileSync(reg.registryFile, 'utf8'));
  rawDoc.nodes['1'].active.coefficients.vDiv = 9.9999;
  fs.writeFileSync(reg.registryFile, JSON.stringify(rawDoc, null, 2));
  assert.throws(() => reg.getActiveProfile('1'), /integrity\/MAC verification FAILED/);
});

test('6. Per-node hardware bounds accept all valid node profiles (including cal-node3-v2) and reject Node 4 fault candidate on all 3 bounds', () => {
  // All legitimate profiles across Nodes 1-4 MUST pass
  assert.equal(validateCoefficients('1', { vDiv: 5.1959, zeroMv: 1619.27, sensMvA: 142.720 }).ok, true);
  assert.equal(validateCoefficients('2', { vDiv: 5.1135, zeroMv: 1649.22, sensMvA: 90.986 }).ok, true);
  assert.equal(validateCoefficients('3', { vDiv: 6.8647, zeroMv: 621.25, sensMvA: 44.292 }).ok, true); // cal-node3-v2
  assert.equal(validateCoefficients('4', { vDiv: 5.3462, zeroMv: 708.82, sensMvA: 72.136 }).ok, true); // cal-node4-v1

  // Exact Node 4 rejected candidate MUST fail on vDiv (>7.5), zeroMv (<500), AND 20k/10k sensMvA (>120)
  const n4Bad = validateCoefficients('4', { vDiv: 7.7040, zeroMv: 485.20, sensMvA: 202.104 });
  assert.equal(n4Bad.ok, false);
  assert.equal(n4Bad.errors.length, 3);
  assert.match(n4Bad.errors.join(' | '), /vDiv=7\.704/);
  assert.match(n4Bad.errors.join(' | '), /zeroMv=485\.2/);
  assert.match(n4Bad.errors.join(' | '), /sensMvA=202\.104.*\[20, 120\]/);
});

test('7. Audit event log records failed post-save transactions without mutating active registry or accepting unverified NVS', () => {
  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-cal-audit-test-'));
  try {
    const isoReg = createCalibrationRegistry(isoDir);
    isoReg.ensureInitialized();
    const activeBefore = isoReg.getActiveProfile('4');

    const entry = isoReg.recordAuditEvent({
      eventType: 'POST_SAVE_VERIFICATION_FAILED',
      sid: '4',
      nvsCommitted: true,
      requiresOperatorRecovery: true,
      authorizedRegistryProfileId: activeBefore.profileId,
      authorizedRegistryCoefficients: activeBefore.coefficients,
      preSessionNvsCoefficients: { vDiv: 5.6996, zeroMv: 727.71, sensMvA: 28.967 },
      currentPersistedNvsCoefficients: { vDiv: 7.7040, zeroMv: 485.20, sensMvA: 202.104 },
      reason: 'Post-save independent verification failed',
    });
    assert.ok(entry.timestampUtc);
    const lines = fs.readFileSync(isoReg.auditLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].nvsCommitted, true);
    assert.equal(lines[0].authorizedRegistryCoefficients.vDiv, 5.3462);
    assert.equal(lines[0].preSessionNvsCoefficients.vDiv, 5.6996);
    assert.equal(lines[0].currentPersistedNvsCoefficients.vDiv, 7.704);

    // Registry profile remains untouched and startup check MUST still block the unverified NVS
    const activeAfter = isoReg.getActiveProfile('4');
    assert.equal(activeAfter.profileId, 'cal-node4-v1');
    const badBanner = 'PHASE22D_STATUS:node=node004,sid=4,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=7.7040,zeroMv=485.20,sensMvA=202.104';
    const check = isoReg.verifyDeviceStatus({ expectedSid: '4', bannerBefore: badBanner, bannerAfterReload: badBanner, requireDisarmed: true });
    assert.equal(check.ok, false);
    assert.equal(check.code, 'UNAUTHORIZED_PERSISTED_CALIBRATION');
  } finally {
    fs.rmSync(isoDir, { recursive: true, force: true });
  }
});

test('8. Dynamic ACS712 5A vs 20A variant-specific bounds, divider topology, and strict variant rejection', () => {
  assert.equal(SENSOR_VARIANTS.ACS712_5A.nominalSensitivityMvPerA, 185);
  assert.equal(SENSOR_VARIANTS.ACS712_20A.nominalSensitivityMvPerA, 100);
  assert.equal(normalizeSensorVariant('5A'), 'ACS712_5A');
  assert.equal(normalizeSensorVariant('ACS712-20A'), 'ACS712_20A');
  assert.equal(normalizeSensorVariant('ACS712_30A'), null);

  // Node 4 (20k/10k, 1/3 divider): 20A nominal = 33.33 mV/A -> bounds [15, 65]
  const n4_20a_ok = validateCoefficients('4', { vDiv: 5.32, zeroMv: 745.0, sensMvA: 33.4 }, 'ACS712_20A');
  assert.equal(n4_20a_ok.ok, true);
  assert.equal(n4_20a_ok.sensorVariant, 'ACS712_20A');
  assert.equal(n4_20a_ok.expectedNominalSensMvA, 33.33);

  // 18.5 mV/A is valid for 20A on 20k/10k ([15, 65]) but rejected for 5A ([20, 120])
  assert.equal(validateCoefficients('4', { vDiv: 5.3, zeroMv: 740.0, sensMvA: 18.5 }, 'ACS712_20A').ok, true);
  assert.equal(validateCoefficients('4', { vDiv: 5.3, zeroMv: 740.0, sensMvA: 18.5 }, 'ACS712_5A').ok, false);

  // Old 5A sensitivity (72.136 mV/A) MUST fail under ACS712_20A on 20k/10k (> 65 mV/A)
  const n4_old5a_as_20a = validateCoefficients('4', { vDiv: 5.3462, zeroMv: 708.82, sensMvA: 72.136 }, 'ACS712_20A');
  assert.equal(n4_old5a_as_20a.ok, false);
  assert.match(n4_old5a_as_20a.errors[0], /ACS712_20A.*\[15, 65\]/);

  // Below firmware 15 mV/A floor MUST fail even for 20A
  assert.equal(validateCoefficients('4', { vDiv: 5.3, zeroMv: 740.0, sensMvA: 12.0 }, 'ACS712_20A').ok, false);

  // Node 1/2 (10k/20k, 2/3 divider): 20A nominal = 66.67 mV/A -> bounds [30, 110]
  assert.equal(validateCoefficients('1', { vDiv: 5.2, zeroMv: 1620.0, sensMvA: 66.8 }, 'ACS712_20A').ok, true);
  assert.equal(validateCoefficients('1', { vDiv: 5.2, zeroMv: 1620.0, sensMvA: 45.0 }, 'ACS712_20A').ok, true);
  assert.equal(validateCoefficients('1', { vDiv: 5.2, zeroMv: 1620.0, sensMvA: 45.0 }, 'ACS712_5A').ok, false);
  assert.equal(validateCoefficients('1', { vDiv: 5.2, zeroMv: 1620.0, sensMvA: 142.72 }, 'ACS712_20A').ok, false);

  // Unknown variant rejected fail-closed
  assert.equal(validateCoefficients('4', { vDiv: 5.3, zeroMv: 740.0, sensMvA: 33.0 }, 'ACS712_30A').ok, false);
});

test('9. Per-node ACS712 5A -> 20A transition enforces fresh calibration, preserves other nodes, supports rollback & legacy MAC compatibility', () => {
  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-cal-variant-test-'));
  try {
    const isoReg = createCalibrationRegistry(isoDir);
    isoReg.ensureInitialized();

    const stability = evaluateStability([
      { voltage: 11.90, current: 1.35 },
      { voltage: 11.92, current: 1.36 },
      { voltage: 11.91, current: 1.35 },
    ]);
    const verification = evaluateIndependentVerification({
      calibrationSampleId: 'cal-20a',
      verificationSampleId: 'ver-20a',
      measuredVoltageV: 11.92,
      sensorVoltageV: stability.medianVoltageV,
      measuredCurrentA: 1.35,
      sensorCurrentA: stability.medianCurrentA,
      zeroCurrentOffA: 0.01,
    });

    // 1. Variant change WITHOUT fresh zero/current calibration MUST fail
    assert.throws(() => isoReg.authorizeNewProfile({
      sid: '4',
      sensorVariant: 'ACS712_20A',
      freshZeroCal: false,
      freshCurrentCal: true,
      coefficients: { vDiv: 5.32, zeroMv: 748.5, sensMvA: 33.4 },
      referenceMeasurements: { voltageV: 11.92, currentA: 1.35, zeroAmps: 0 },
      independentVerification: verification,
      stabilityReport: stability,
      operatorName: 'operator-test',
      confirmationText: 'SWITCH_20A',
    }), /requires fresh bulb-OFF zero-current/);

    // 2. First authorize a 5A profile whose sensMvA happens to be in the overlap zone (55.0 mV/A),
    //    then prove switching to 20A while reusing the exact same zeroMv & sensMvA is REJECTED!
    isoReg.authorizeNewProfile({
      sid: '4',
      sensorVariant: 'ACS712_5A',
      coefficients: { vDiv: 5.35, zeroMv: 730.0, sensMvA: 55.0 },
      referenceMeasurements: { voltageV: 11.92, currentA: 1.35, zeroAmps: 0 },
      independentVerification: verification,
      stabilityReport: stability,
      operatorName: 'operator-test',
      confirmationText: 'NODE4_5A_V2',
    });
    assert.throws(() => isoReg.authorizeNewProfile({
      sid: '4',
      sensorVariant: 'ACS712_20A',
      freshZeroCal: true,
      freshCurrentCal: true,
      coefficients: { vDiv: 5.35, zeroMv: 730.0, sensMvA: 55.0 },
      referenceMeasurements: { voltageV: 11.92, currentA: 1.35, zeroAmps: 0 },
      independentVerification: verification,
      stabilityReport: stability,
      operatorName: 'operator-test',
      confirmationText: 'REUSE_REJECTED',
    }), /cannot be reused/);

    // 3. Fresh ACS712_20A calibration succeeds on Node 4 ONLY; Nodes 1, 2, 3 remain ACS712_5A untouched!
    const v3 = isoReg.authorizeNewProfile({
      sid: '4',
      sensorVariant: 'ACS712_20A',
      freshZeroCal: true,
      freshCurrentCal: true,
      coefficients: { vDiv: 5.32, zeroMv: 748.5, sensMvA: 33.8 },
      referenceMeasurements: { voltageV: 11.92, currentA: 1.35, zeroAmps: 0 },
      independentVerification: verification,
      stabilityReport: stability,
      operatorName: 'operator-test',
      confirmationText: 'OPERATOR_VERIFIED_SAVE_NODE_4_ACS712_20A',
    });
    assert.equal(v3.sensorVariant, 'ACS712_20A');
    assert.equal(v3.sensorNominalMvPerA, 100);
    assert.equal(v3.previousSensorVariant, 'ACS712_5A');
    assert.equal(v3.variantChanged, true);
    assert.equal(getProfileSensorVariant(isoReg.getActiveProfile('1')), DEFAULT_SENSOR_VARIANT);
    assert.equal(getProfileSensorVariant(isoReg.getActiveProfile('2')), DEFAULT_SENSOR_VARIANT);
    assert.equal(getProfileSensorVariant(isoReg.getActiveProfile('3')), DEFAULT_SENSOR_VARIANT);

    // Device status verification matches new ACS712_20A profile cleanly
    const n4Banner = 'PHASE22D_STATUS:node=node004,sid=4,sms=DISARMED,gprs=DISARMED,benchVerified=true,zeroCal=DONE,vDiv=5.3200,zeroMv=748.50,sensMvA=33.800';
    const ver = isoReg.verifyDeviceStatus({ expectedSid: '4', bannerBefore: n4Banner, bannerAfterReload: n4Banner, requireDisarmed: true });
    assert.equal(ver.ok, true);
    assert.equal(ver.sensorVariant, 'ACS712_20A');

    // Rollback to v1 restores ACS712_5A variant metadata and coefficients cleanly
    const rolled = isoReg.rollbackToVersion({ sid: '4', targetVersion: 1, operatorName: 'operator-test', confirmationText: 'ROLLBACK_5A' });
    assert.equal(rolled.sensorVariant, 'ACS712_5A');
    assert.equal(rolled.coefficients.sensMvA, 72.136);
    assert.equal(rolled.previousSensorVariant, 'ACS712_20A');

    // Backward compatibility: legacy profile without sensorVariant field resolves to ACS712_5A
    assert.equal(getProfileSensorVariant({ profileId: 'legacy-v1', coefficients: { vDiv: 5.2, zeroMv: 1619, sensMvA: 142.7 } }), 'ACS712_5A');
  } finally {
    fs.rmSync(isoDir, { recursive: true, force: true });
  }
});

test('10. CLI check-verification fails on unstable voltage spread (0.310V > 0.25V) without emitting misleading NaN error', () => {
  const { spawnSync } = require('node:child_process');
  const cliPath = path.resolve(__dirname, '../calibration/calibration-cli.cjs');
  const payload = JSON.stringify({
    calibrationSampleId: 'step2-3-cal',
    verificationSampleId: 'post-save-test',
    measuredVoltageV: 12.2,
    measuredCurrentA: 1.4,
    zeroCurrentOffA: 0,
    samples: [
      { voltage: 12.10, current: 1.40 },
      { voltage: 12.26, current: 1.41 },
      { voltage: 12.41, current: 1.39 },
    ],
  });
  const res = spawnSync(process.execPath, [cliPath, 'check-verification'], { input: payload, encoding: 'utf8' });
  assert.equal(res.status, 1);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.stability.ok, false);
  assert.equal(out.stability.spreadV, 0.31);
  assert.equal(out.verification.ok, true);
  assert.equal(out.verification.sensorVoltageV, 12.26);
  assert.equal(out.verification.sensorCurrentA, 1.4);
  assert.doesNotMatch(out.verification.reason, /valid finite numbers/);
});
