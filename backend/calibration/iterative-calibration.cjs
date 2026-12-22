'use strict';

// ============================================================
// LuminaGrid — Offline / RAM-Only Iterative Calibration &
// Signal-Integrity Diagnostic Engine
// ------------------------------------------------------------
// Performs statistically robust raw ADC analysis, outlier
// rejection, multi-window iterative coefficient estimation,
// convergence detection, independent holdout verification,
// hardware-specific bounds validation, and electrical fault
// detection (ADC saturation/clipping, supply-dependent VCC
// distortion, KVL ground-shift detection, and cross-window drift).
//
// Strictly read-only / offline: NEVER writes ESP32 NVS and
// NEVER auto-authorizes or widens hardware bounds.
// ============================================================

const {
  APPROVED_TOLERANCE,
  validateCoefficients,
  validateReferenceMeasurements,
  evaluateStability,
  evaluateIndependentVerification,
} = require('./calibration-registry.cjs');

const DEFAULT_MAX_ITERATIONS = 5;

const ANOMALY_LIMITS = Object.freeze({
  adcFloorWarnMv: 200.0,         // ESP32 ADC_11db non-linear knee begins around ~150 mV
  adcFloorWarnRaw: 250,          // Raw 12-bit count corresponding to ~201 mV linear
  adcHighSatRaw: 3950,           // Near 4095 upper rail clipping
  maxVccShiftV: 0.15,            // Max acceptable 5 V sensor rail shift between Bulb OFF and ON
  maxGroundShiftMv: 40.0,        // Max acceptable unexplained KVL ground-lift on GPIO35 under load
  maxCrossWindowZeroDriftMv: 15.0,
  maxCrossWindowLoadDriftMv: 12.0,
  maxCvPct: 2.5,
});

function median(arr) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function quantile(sorted, q) {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function mean(arr) {
  if (!arr.length) return NaN;
  return arr.reduce((acc, v) => acc + v, 0) / arr.length;
}

function stdDev(arr) {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  const variance = arr.reduce((acc, v) => acc + (v - m) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(variance);
}

function computeRobustStats(values) {
  const nums = (values || []).map(Number).filter(Number.isFinite);
  if (nums.length === 0) {
    return {
      ok: false,
      n: 0,
      kept: [],
      outliers: [],
      mean: NaN,
      median: NaN,
      stdDev: NaN,
      mad: NaN,
      iqr: NaN,
      min: NaN,
      max: NaN,
      spread: NaN,
      cvPct: NaN,
    };
  }
  const sorted = [...nums].sort((a, b) => a - b);
  const med = median(sorted);
  const absDevs = sorted.map((v) => Math.abs(v - med));
  const mad = median(absDevs);
  const q1 = quantile(sorted, 0.25);
  const q3 = quantile(sorted, 0.75);
  const iqr = q3 - q1;

  // Combined Modified-Z + IQR outlier fence (never drops everything on constant series)
  const kept = [];
  const outliers = [];
  for (const v of nums) {
    let isOutlier = false;
    if (mad > 1e-9) {
      const modZ = (0.6745 * Math.abs(v - med)) / mad;
      if (modZ > 3.5) isOutlier = true;
    } else if (iqr > 1e-9) {
      if (v < q1 - 1.5 * iqr || v > q3 + 1.5 * iqr) isOutlier = true;
    } else if (nums.length >= 4 && Math.abs(v - med) > Math.max(5.0, Math.abs(med) * 0.15)) {
      // Catches sudden hard-clipping spikes (e.g., iRaw=0) even when 80% of samples are identical
      isOutlier = true;
    }
    if (isOutlier) outliers.push(v);
    else kept.push(v);
  }
  const clean = kept.length >= 2 ? kept : nums;
  const cleanMean = mean(clean);
  const cleanStd = stdDev(clean);
  const cleanMin = Math.min(...clean);
  const cleanMax = Math.max(...clean);
  const cvPct = Math.abs(cleanMean) > 1e-9 ? (cleanStd / Math.abs(cleanMean)) * 100 : 0;

  return {
    ok: true,
    n: nums.length,
    keptCount: clean.length,
    outlierCount: outliers.length,
    kept: clean,
    outliers,
    mean: Number(cleanMean.toFixed(4)),
    median: Number(median(clean).toFixed(4)),
    stdDev: Number(cleanStd.toFixed(4)),
    mad: Number(mad.toFixed(4)),
    iqr: Number(iqr.toFixed(4)),
    min: Number(cleanMin.toFixed(4)),
    max: Number(cleanMax.toFixed(4)),
    spread: Number((cleanMax - cleanMin).toFixed(4)),
    cvPct: Number(cvPct.toFixed(3)),
  };
}

function detectElectricalAnomalies({
  sid,
  offSamples = [],
  onSamples = [],
  multimeterDiagnostics = null,
  historicalWindows = [],
} = {}) {
  const findings = [];

  // 1. ADC Hard Clipping & Non-Linear Floor / Rail Saturation Detection
  const allOnIRaw = onSamples.map((s) => Number(s.iRaw)).filter(Number.isFinite);
  const allOnIMv = onSamples.map((s) => Number(s.iMv)).filter(Number.isFinite);
  const allOnVRaw = onSamples.map((s) => Number(s.vRaw)).filter(Number.isFinite);

  if (allOnIRaw.some((r) => r === 0) || allOnIMv.some((m) => m === 0)) {
    findings.push({
      code: 'ADC_HARD_CLIPPING_ZERO',
      severity: 'BLOCKING',
      message: `Current ADC channel (GPIO35) clipped to literal 0 counts (0.0 mV) during load operation.`,
    });
  }
  if (allOnIRaw.length > 0 && Math.min(...allOnIRaw) > 0 && Math.min(...allOnIRaw) < ANOMALY_LIMITS.adcFloorWarnRaw) {
    const minMv = allOnIMv.length ? Math.min(...allOnIMv) : (Math.min(...allOnIRaw) / 4095) * 3300;
    findings.push({
      code: 'ADC_NEAR_NONLINEAR_FLOOR',
      severity: 'WARNING',
      message: `GPIO35 active current reading (${minMv.toFixed(1)} mV, raw=${Math.min(...allOnIRaw)}) is dangerously close to ESP32 ADC_11db ~150 mV non-linear floor; higher load or transient current will clip.`,
    });
  }
  if (allOnVRaw.length > 0 && Math.max(...allOnVRaw) > ANOMALY_LIMITS.adcHighSatRaw) {
    findings.push({
      code: 'ADC_HIGH_RAIL_SATURATION',
      severity: 'BLOCKING',
      message: `Voltage ADC channel (GPIO34) approached full-scale saturation (max vRaw=${Math.max(...allOnVRaw)}).`,
    });
  }

  // 2. Supply-Dependent VCC Shift & KVL Ground-Shift Distortion Detection (using physical multimeter evidence)
  let kvlAnalysis = null;
  if (multimeterDiagnostics && typeof multimeterDiagnostics === 'object') {
    const { acsVccOffV, acsVccOnV, acsOutOffV, acsOutOnV, gpio35OffV, gpio35OnV } = multimeterDiagnostics;
    if ([acsVccOffV, acsVccOnV].every(Number.isFinite)) {
      const vccShiftV = Number((acsVccOnV - acsVccOffV).toFixed(4));
      if (Math.abs(vccShiftV) > ANOMALY_LIMITS.maxVccShiftV) {
        findings.push({
          code: 'SUPPLY_DEPENDENT_VCC_SHIFT',
          severity: 'BLOCKING',
          message: `ACS712 5 V supply shifted by ${vccShiftV >= 0 ? '+' : ''}${vccShiftV} V between bulb OFF (${acsVccOffV} V) and bulb ON (${acsVccOnV} V), exceeding +-0.15 V stability limit.`,
        });
      }
    }
    if ([acsOutOffV, acsOutOnV, gpio35OffV, gpio35OnV].every(Number.isFinite) && acsOutOffV > 0) {
      const dividerRatioOff = gpio35OffV / acsOutOffV;
      const expectedGpio35OnV = acsOutOnV * dividerRatioOff;
      const expectedDeltaMv = (gpio35OffV - expectedGpio35OnV) * 1000;
      const measuredDeltaMv = (gpio35OffV - gpio35OnV) * 1000;
      const unexplainedGroundShiftMv = (expectedGpio35OnV - gpio35OnV) * 1000;
      kvlAnalysis = {
        dividerRatioOff: Number(dividerRatioOff.toFixed(4)),
        expectedGpio35OnV: Number(expectedGpio35OnV.toFixed(4)),
        measuredGpio35OnV: Number(gpio35OnV.toFixed(4)),
        expectedSignalDeltaMv: Number(expectedDeltaMv.toFixed(1)),
        measuredTotalDeltaMv: Number(measuredDeltaMv.toFixed(1)),
        unexplainedGroundShiftMv: Number(unexplainedGroundShiftMv.toFixed(1)),
        distortionToSignalRatio:
          Math.abs(expectedDeltaMv) > 0.1
            ? Number((Math.abs(unexplainedGroundShiftMv) / Math.abs(expectedDeltaMv)).toFixed(2))
            : null,
      };
      if (Math.abs(unexplainedGroundShiftMv) > ANOMALY_LIMITS.maxGroundShiftMv) {
        findings.push({
          code: 'UNSTABLE_GROUND_LIFT_DISTORTION',
          severity: 'BLOCKING',
          message: `KVL ground-shift distortion detected on Node ${sid}: ACS712 OUT drop implies only ${expectedDeltaMv.toFixed(1)} mV change at GPIO35, but GPIO35-to-ESP32-GND shifted ${measuredDeltaMv.toFixed(1)} mV (${unexplainedGroundShiftMv.toFixed(1)} mV unexplained ground shift, ${kvlAnalysis.distortionToSignalRatio}x larger than true sensor signal).`,
        });
      }
    }
  }

  // 3. Cross-Window Medium-Term Non-Stationary Drift Detection
  const zeroObs = (historicalWindows || []).map((w) => Number(w.zeroMv)).filter(Number.isFinite);
  if (offSamples.length > 0) {
    const offMed = computeRobustStats(offSamples.map((s) => s.iMv)).median;
    if (Number.isFinite(offMed)) zeroObs.push(offMed);
  }
  if (zeroObs.length >= 2) {
    const zeroDriftMv = Math.max(...zeroObs) - Math.min(...zeroObs);
    if (zeroDriftMv > ANOMALY_LIMITS.maxCrossWindowZeroDriftMv) {
      findings.push({
        code: 'NON_STATIONARY_ZERO_DRIFT',
        severity: 'BLOCKING',
        message: `Bulb-OFF zeroMv drifted by ${zeroDriftMv.toFixed(1)} mV across captures (${Math.min(...zeroObs).toFixed(1)}..${Math.max(...zeroObs).toFixed(1)} mV, limit ${ANOMALY_LIMITS.maxCrossWindowZeroDriftMv} mV).`,
      });
    }
  }
  const loadObs = (historicalWindows || []).map((w) => Number(w.iMv)).filter(Number.isFinite);
  if (onSamples.length > 0) {
    const onMed = computeRobustStats(onSamples.filter((s) => Number(s.iRaw) > 0).map((s) => s.iMv)).median;
    if (Number.isFinite(onMed)) loadObs.push(onMed);
  }
  if (loadObs.length >= 2) {
    const loadDriftMv = Math.max(...loadObs) - Math.min(...loadObs);
    if (loadDriftMv > ANOMALY_LIMITS.maxCrossWindowLoadDriftMv) {
      findings.push({
        code: 'NON_STATIONARY_LOAD_DRIFT',
        severity: 'BLOCKING',
        message: `Steady-state bulb-ON iMv drifted by ${loadDriftMv.toFixed(1)} mV across captures (${Math.min(...loadObs).toFixed(1)}..${Math.max(...loadObs).toFixed(1)} mV, limit ${ANOMALY_LIMITS.maxCrossWindowLoadDriftMv} mV).`,
      });
    }
  }

  const blocking = findings.filter((f) => f.severity === 'BLOCKING');
  return {
    ok: blocking.length === 0,
    blockingCount: blocking.length,
    findings,
    kvlAnalysis,
  };
}

function estimateSingleWindowCoefficients({ zeroMv, windowSamples, reference }) {
  const vStats = computeRobustStats(windowSamples.map((s) => s.vMv));
  const iStats = computeRobustStats(windowSamples.map((s) => s.iMv));
  if (!vStats.ok || !iStats.ok || vStats.median <= 0) {
    throw new Error('Insufficient valid raw ADC samples to estimate calibration coefficients.');
  }
  const deltaIMv = Math.abs(zeroMv - iStats.median);
  if (deltaIMv < 5.0) {
    throw new Error(`Insufficient current ADC delta (${deltaIMv.toFixed(2)} mV) between bulb OFF and ON.`);
  }
  const vDiv = reference.voltageV / (vStats.median / 1000.0);
  const sensMvA = deltaIMv / reference.currentA;
  return {
    vStats,
    iStats,
    coefficients: {
      vDiv: Number(vDiv.toFixed(4)),
      zeroMv: Number(zeroMv.toFixed(2)),
      sensMvA: Number(sensMvA.toFixed(3)),
    },
  };
}

function evaluateWindowWithCoefficients(windowSamples, coeffs) {
  return windowSamples.map((s) => {
    const voltage = (Number(s.vMv) / 1000.0) * coeffs.vDiv;
    const current = Math.abs(Number(s.iMv) - coeffs.zeroMv) / coeffs.sensMvA;
    return {
      voltage: Number(voltage.toFixed(3)),
      current: Number(current.toFixed(3)),
    };
  });
}

function runIterativeCalibration({
  sid,
  sensorVariant = 'ACS712_5A',
  reference,
  offSamples,
  onWindows,
  independentReference = null,
  multimeterDiagnostics = null,
  historicalWindows = [],
  maxIterations = DEFAULT_MAX_ITERATIONS,
} = {}) {
  const refCheck = validateReferenceMeasurements(reference);
  if (!refCheck.ok) {
    return {
      ok: false,
      status: 'INVALID_REFERENCE_MEASUREMENTS',
      canAuthorize: false,
      errors: refCheck.errors,
    };
  }
  if (!Array.isArray(offSamples) || offSamples.length < 3) {
    return {
      ok: false,
      status: 'INSUFFICIENT_BULB_OFF_SAMPLES',
      canAuthorize: false,
      errors: ['At least 3 bulb-OFF raw ADC samples are required for zero-current offset estimation.'],
    };
  }
  if (!Array.isArray(onWindows) || onWindows.length < 2) {
    return {
      ok: false,
      status: 'INSUFFICIENT_WINDOWS',
      canAuthorize: false,
      errors: ['At least 2 separate bulb-ON sample windows are required (training + independent verification holdout).'],
    };
  }

  // Reserve last window strictly for independent verification (never reused during training!)
  const holdoutWindow = onWindows[onWindows.length - 1];
  const trainWindows = onWindows.slice(0, Math.min(onWindows.length - 1, Math.max(1, maxIterations)));

  const offStats = computeRobustStats(offSamples.map((s) => s.iMv));
  const zeroMv = Number(offStats.median.toFixed(2));

  const iterations = [];
  let running = null;
  let converged = false;

  for (let i = 0; i < trainWindows.length; i++) {
    const est = estimateSingleWindowCoefficients({
      zeroMv,
      windowSamples: trainWindows[i],
      reference: refCheck.values,
    });

    // Damped iterative update (converges cleanly without overfitting single-window jitter)
    const alpha = i === 0 ? 1.0 : 1.0 / (i + 1);
    const next = running
      ? {
          vDiv: Number((running.vDiv * (1 - alpha) + est.coefficients.vDiv * alpha).toFixed(4)),
          zeroMv,
          sensMvA: Number((running.sensMvA * (1 - alpha) + est.coefficients.sensMvA * alpha).toFixed(3)),
        }
      : est.coefficients;

    const deltaVDiv = running ? Number(Math.abs(next.vDiv - running.vDiv).toFixed(4)) : null;
    const deltaSensMvA = running ? Number(Math.abs(next.sensMvA - running.sensMvA).toFixed(3)) : null;

    // Residual against current window
    const predictedV = (est.vStats.median / 1000.0) * next.vDiv;
    const predictedI = Math.abs(est.iStats.median - next.zeroMv) / next.sensMvA;
    const residualVPct = Number(((Math.abs(predictedV - refCheck.values.voltageV) / refCheck.values.voltageV) * 100).toFixed(2));
    const residualIPct = Number(((Math.abs(predictedI - refCheck.values.currentA) / refCheck.values.currentA) * 100).toFixed(2));

    const iterConverged =
      i >= 1 &&
      deltaVDiv <= 0.03 &&
      deltaSensMvA <= 1.5 &&
      residualVPct <= 1.5 &&
      residualIPct <= 1.5;

    iterations.push({
      iteration: i + 1,
      windowSampleCount: trainWindows[i].length,
      vOutliersRemoved: est.vStats.outlierCount,
      iOutliersRemoved: est.iStats.outlierCount,
      windowEstimate: est.coefficients,
      refinedCandidate: next,
      deltaVDiv,
      deltaSensMvA,
      residualVPct,
      residualIPct,
      converged: iterConverged,
    });

    running = next;
    if (iterConverged) {
      converged = true;
      break;
    }
  }

  // Independent verification on strictly held-out window
  const holdoutRef = independentReference || refCheck.values;
  const holdoutReadings = evaluateWindowWithCoefficients(holdoutWindow, running);
  const stability = evaluateStability(holdoutReadings);
  const verification = evaluateIndependentVerification({
    calibrationSampleId: `iterative-train-${iterations.length}`,
    verificationSampleId: 'independent-holdout-window',
    measuredVoltageV: holdoutRef.voltageV,
    sensorVoltageV: stability.ok ? stability.medianVoltageV : NaN,
    measuredCurrentA: holdoutRef.currentA,
    sensorCurrentA: stability.ok ? stability.medianCurrentA : NaN,
    zeroCurrentOffA: 0,
    tolerance: APPROVED_TOLERANCE,
  });

  // Strict hardware bounds validation & physical anomaly detection
  const boundsCheck = validateCoefficients(sid, running, sensorVariant);
  const allOnSamples = onWindows.flat();
  const anomalyReport = detectElectricalAnomalies({
    sid,
    offSamples,
    onSamples: allOnSamples,
    multimeterDiagnostics,
    historicalWindows,
  });

  const mathematicallyConverged = converged || (iterations.length === 1 && verification.ok);
  const physicallyValid = boundsCheck.ok && anomalyReport.ok;
  const canAuthorize = mathematicallyConverged && stability.ok && verification.ok && physicallyValid;

  let status = 'CONVERGED_AND_VALID';
  if (!physicallyValid) {
    status = 'REJECTED_HARDWARE_BOUNDS_OR_ELECTRICAL_FAULT';
  } else if (!mathematicallyConverged) {
    status = 'DID_NOT_CONVERGE_WITHIN_ITERATION_BUDGET';
  } else if (!stability.ok || !verification.ok) {
    status = 'FAILED_INDEPENDENT_VERIFICATION';
  }

  return {
    ok: canAuthorize,
    status,
    canAuthorize,
    sid: String(sid),
    nvsWritten: false,
    maxIterations,
    iterationsExecuted: iterations.length,
    mathematicallyConverged,
    offStats,
    candidateCoefficients: running,
    iterations,
    independentVerification: {
      stability,
      verification,
    },
    boundsCheck,
    anomalyReport,
  };
}

module.exports = {
  DEFAULT_MAX_ITERATIONS,
  ANOMALY_LIMITS,
  computeRobustStats,
  detectElectricalAnomalies,
  estimateSingleWindowCoefficients,
  runIterativeCalibration,
};
