'use strict';

// Tests for Offline / RAM-Only Iterative Calibration & Electrical Fault Detection Engine
// Run: node --test backend/test/iterative-calibration.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  computeRobustStats,
  detectElectricalAnomalies,
  runIterativeCalibration,
} = require('../calibration/iterative-calibration.cjs');

test('1. Robust statistics reject transient spikes (e.g. ADC hard-clipping 0) while preserving stable median', () => {
  const stats = computeRobustStats([214.1, 214.0, 213.6, 0.0, 214.3, 214.2, 213.9]);
  assert.equal(stats.ok, true);
  assert.equal(stats.outlierCount, 1);
  assert.deepEqual(stats.outliers, [0.0]);
  assert.ok(Math.abs(stats.median - 214.05) < 0.2);
  assert.ok(stats.stdDev < 0.5);
});

test('2. Clean healthy Node 3/4 dataset converges within bounded iterations and passes independent verification + physics bounds', () => {
  const offSamples = [
    { vRaw: 0, vMv: 0, iRaw: 982, iMv: 791.3 },
    { vRaw: 0, vMv: 0, iRaw: 983, iMv: 792.1 },
    { vRaw: 0, vMv: 0, iRaw: 984, iMv: 792.9 },
    { vRaw: 0, vMv: 0, iRaw: 983, iMv: 792.1 },
  ];
  // Healthy 5:1 divider (vMv ~ 2255 mV @ 11.85 V -> vDiv ~ 5.255) & 20k/10k ACS712 (delta ~ 80 mV @ 1.30 A -> sens ~ 61.5 mV/A)
  const makeWin = (vBase, iBase) => [
    { vRaw: 2798, vMv: vBase - 2, iRaw: 883, iMv: iBase - 0.5 },
    { vRaw: 2800, vMv: vBase, iRaw: 884, iMv: iBase },
    { vRaw: 2802, vMv: vBase + 2, iRaw: 884, iMv: iBase + 0.4 },
    { vRaw: 2799, vMv: vBase - 1, iRaw: 883, iMv: iBase - 0.2 },
    { vRaw: 2801, vMv: vBase + 1, iRaw: 884, iMv: iBase + 0.3 },
  ];
  const res = runIterativeCalibration({
    sid: '4',
    reference: { voltageV: 11.85, currentA: 1.30, zeroAmps: 0 },
    independentReference: { voltageV: 11.87, currentA: 1.31, zeroAmps: 0 },
    offSamples,
    onWindows: [
      makeWin(2255, 712.0),
      makeWin(2256, 712.2),
      makeWin(2254, 711.9),
      makeWin(2258, 711.4), // independent holdout
    ],
    multimeterDiagnostics: {
      acsVccOffV: 5.02,
      acsVccOnV: 5.00,
      acsOutOffV: 2.51,
      acsOutOnV: 2.27,
      gpio35OffV: 0.837,
      gpio35OnV: 0.757, // exact 1/3 divider match (0 mV ground shift!)
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 'CONVERGED_AND_VALID');
  assert.equal(res.canAuthorize, true);
  assert.equal(res.nvsWritten, false);
  assert.equal(res.mathematicallyConverged, true);
  assert.equal(res.boundsCheck.ok, true);
  assert.equal(res.anomalyReport.ok, true);
  assert.ok(res.independentVerification.verification.voltageErrorPct < 1.0);
  assert.ok(res.independentVerification.verification.currentErrorPct < 1.5);
});

test('3. Real Node 4 electrical fault dataset: even when single-load fit converges, rejects due to KVL ground-lift, VCC jump, ADC clipping, drift & hardware bounds', () => {
  const offSamples = [
    { vRaw: 0, vMv: 0, iRaw: 573, iMv: 461.6 },
    { vRaw: 0, vMv: 0, iRaw: 572, iMv: 461.2 },
    { vRaw: 0, vMv: 0, iRaw: 572, iMv: 460.9 },
    { vRaw: 0, vMv: 0, iRaw: 573, iMv: 461.7 },
    { vRaw: 0, vMv: 0, iRaw: 571, iMv: 460.4 },
  ];
  const onWindows = [
    [
      { vRaw: 1929, vMv: 1554.5, iRaw: 265, iMv: 213.6 },
      { vRaw: 1941, vMv: 1564.2, iRaw: 266, iMv: 214.0 },
      { vRaw: 1929, vMv: 1554.5, iRaw: 266, iMv: 214.1 },
      { vRaw: 1927, vMv: 1552.9, iRaw: 266, iMv: 214.7 },
      { vRaw: 1923, vMv: 1549.7, iRaw: 264, iMv: 212.9 },
    ],
    [
      { vRaw: 1920, vMv: 1547.3, iRaw: 266, iMv: 214.3 },
      { vRaw: 1921, vMv: 1548.1, iRaw: 264, iMv: 213.0 },
      { vRaw: 1925, vMv: 1551.3, iRaw: 266, iMv: 214.4 },
      { vRaw: 1919, vMv: 1546.4, iRaw: 266, iMv: 214.6 },
      { vRaw: 1927, vMv: 1552.9, iRaw: 265, iMv: 213.5 },
    ],
    // Holdout window including observed inrush clipping sample
    [
      { vRaw: 1457, vMv: 1174.1, iRaw: 0, iMv: 0.0 },
      { vRaw: 1958, vMv: 1577.9, iRaw: 267, iMv: 215.3 },
      { vRaw: 1963, vMv: 1581.9, iRaw: 266, iMv: 214.6 },
      { vRaw: 1936, vMv: 1560.1, iRaw: 266, iMv: 214.2 },
    ],
  ];

  const res = runIterativeCalibration({
    sid: '4',
    reference: { voltageV: 11.89, currentA: 1.30, zeroAmps: 0 },
    offSamples,
    onWindows,
    multimeterDiagnostics: {
      acsVccOffV: 5.025,
      acsVccOnV: 5.487,
      acsOutOffV: 2.589,
      acsOutOnV: 2.488,
      gpio35OffV: 0.900,
      gpio35OnV: 0.597,
    },
    historicalWindows: [
      { label: '04:40', zeroMv: 485.20, iMv: 219.5 },
      { label: '05:19', zeroMv: 474.47, iMv: 231.8 },
    ],
  });

  assert.equal(res.ok, false);
  assert.equal(res.canAuthorize, false);
  assert.equal(res.status, 'REJECTED_HARDWARE_BOUNDS_OR_ELECTRICAL_FAULT');
  assert.equal(res.nvsWritten, false);
  assert.equal(res.boundsCheck.ok, false);
  assert.equal(res.anomalyReport.ok, false);

  const codes = res.anomalyReport.findings.map((f) => f.code);
  assert.ok(codes.includes('ADC_HARD_CLIPPING_ZERO'));
  assert.ok(codes.includes('SUPPLY_DEPENDENT_VCC_SHIFT'));
  assert.ok(codes.includes('UNSTABLE_GROUND_LIFT_DISTORTION'));
  assert.ok(codes.includes('NON_STATIONARY_ZERO_DRIFT'));
  assert.ok(codes.includes('NON_STATIONARY_LOAD_DRIFT'));
  assert.ok(Math.abs(res.anomalyReport.kvlAnalysis.unexplainedGroundShiftMv - 267.9) < 2.0);
});

test('4. Bounded iteration cap terminates automatically when unstable readings cannot converge', () => {
  const offSamples = [
    { vRaw: 0, vMv: 0, iRaw: 980, iMv: 790 },
    { vRaw: 0, vMv: 0, iRaw: 980, iMv: 790 },
    { vRaw: 0, vMv: 0, iRaw: 980, iMv: 790 },
  ];
  const makeJump = (v, i) => [
    { vRaw: 2500, vMv: v, iRaw: 880, iMv: i },
    { vRaw: 2500, vMv: v, iRaw: 880, iMv: i },
    { vRaw: 2500, vMv: v, iRaw: 880, iMv: i },
  ];
  const res = runIterativeCalibration({
    sid: '4',
    maxIterations: 3,
    reference: { voltageV: 12.0, currentA: 1.30, zeroAmps: 0 },
    offSamples,
    onWindows: [
      makeJump(2100, 720),
      makeJump(2400, 680),
      makeJump(1900, 740),
      makeJump(2500, 660), // would be iter 4, capped at 3
      makeJump(2200, 700), // holdout
    ],
  });

  assert.equal(res.ok, false);
  assert.equal(res.canAuthorize, false);
  assert.equal(res.iterationsExecuted, 3);
  assert.equal(res.mathematicallyConverged, false);
  assert.equal(res.status, 'DID_NOT_CONVERGE_WITHIN_ITERATION_BUDGET');
});
