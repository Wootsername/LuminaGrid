'use strict';

// ============================================================
// LuminaGrid — Dynamic Calibration Registry CLI Bridge
// ------------------------------------------------------------
// Invoked by CALIBRATE_LUMINAGRID.cmd, START_LUMINAGRID.cmd,
// operate-nodes.ps1, and START_LUMINAGRID_NODE1_COMPAT.cmd.
// Always prints clean JSON to stdout and exits 0 on pass / 1 on fail.
// ============================================================

const {
  ALLOWED_SIDS,
  APPROVED_TOLERANCE,
  DEFAULT_SENSOR_VARIANT,
  SENSOR_VARIANTS,
  NODE_DIVIDER_TOPOLOGY,
  createCalibrationRegistry,
  getProfileSensorVariant,
  getCoefficientBounds,
  validateCoefficients,
  validateReferenceMeasurements,
  evaluateStability,
  evaluateIndependentVerification,
} = require('./calibration-registry.cjs');
const { runIterativeCalibration } = require('./iterative-calibration.cjs');

function readStdinJson() {
  const fs = require('node:fs');
  const raw = fs.readFileSync(0, 'utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const reg = createCalibrationRegistry();

  if (cmd === 'bootstrap') {
    const { doc } = reg.ensureInitialized();
    const summary = Object.fromEntries(
      ALLOWED_SIDS.map((sid) => {
        const p = reg.getActiveProfile(sid);
        return [
          sid,
          {
            profileId: p.profileId,
            version: p.version,
            sensorVariant: getProfileSensorVariant(p),
            coefficients: p.coefficients,
            calibratedAtUtc: p.calibratedAtUtc,
          },
        ];
      })
    );
    console.log(JSON.stringify({ ok: true, registryFile: reg.registryFile, updatedAtUtc: doc.updatedAtUtc, active: summary }, null, 2));
    return;
  }

  if (cmd === 'variants') {
    const sid = args[0] || null;
    const perVariant = Object.fromEntries(
      Object.keys(SENSOR_VARIANTS).map((v) => [
        v,
        {
          ...SENSOR_VARIANTS[v],
          bounds: sid ? getCoefficientBounds(sid, v) : null,
          dividerTopology: sid ? NODE_DIVIDER_TOPOLOGY[sid] || null : null,
        },
      ])
    );
    console.log(JSON.stringify({ ok: true, defaultVariant: DEFAULT_SENSOR_VARIANT, sid, variants: perVariant }, null, 2));
    return;
  }

  if (cmd === 'active') {
    const sid = args[0];
    if (sid) {
      const p = reg.getActiveProfile(sid);
      console.log(JSON.stringify({ ok: true, profile: p }, null, 2));
    } else {
      const all = Object.fromEntries(ALLOWED_SIDS.map((s) => [s, reg.getActiveProfile(s)]));
      console.log(JSON.stringify({ ok: true, tolerance: APPROVED_TOLERANCE, profiles: all }, null, 2));
    }
    return;
  }

  if (cmd === 'history') {
    const sid = args[0];
    if (sid) {
      console.log(JSON.stringify({ ok: true, sid, history: reg.getHistory(sid) }, null, 2));
    } else {
      const all = Object.fromEntries(ALLOWED_SIDS.map((s) => [s, reg.getHistory(s)]));
      console.log(JSON.stringify({ ok: true, history: all }, null, 2));
    }
    return;
  }

  if (cmd === 'verify-device') {
    const input = readStdinJson();
    const res = reg.verifyDeviceStatus({
      expectedSid: input.sid,
      bannerBefore: input.bannerBefore,
      bannerAfterReload: input.bannerAfterReload || null,
      requireDisarmed: Boolean(input.requireDisarmed),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'validate-ref') {
    const input = readStdinJson();
    const res = validateReferenceMeasurements(input);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'validate-coeffs') {
    const input = readStdinJson();
    const res = validateCoefficients(input.sid, input.coefficients || input, input.sensorVariant);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'record-audit') {
    const input = readStdinJson();
    const entry = reg.recordAuditEvent(input);
    console.log(JSON.stringify({ ok: true, auditLogFile: reg.auditLogFile, entry }, null, 2));
    return;
  }

  if (cmd === 'iterative-analyze') {
    const input = readStdinJson();
    const res = runIterativeCalibration(input);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'check-verification') {
    const input = readStdinJson();
    const stability = evaluateStability(input.samples || []);
    const verification = evaluateIndependentVerification({
      calibrationSampleId: input.calibrationSampleId || 'cal',
      verificationSampleId: input.verificationSampleId || 'verify',
      measuredVoltageV: input.measuredVoltageV,
      sensorVoltageV: Number.isFinite(stability.medianVoltageV) ? stability.medianVoltageV : input.sensorVoltageV,
      measuredCurrentA: input.measuredCurrentA,
      sensorCurrentA: Number.isFinite(stability.medianCurrentA) ? stability.medianCurrentA : input.sensorCurrentA,
      zeroCurrentOffA: input.zeroCurrentOffA ?? 0,
    });
    const ok = stability.ok && verification.ok;
    console.log(JSON.stringify({ ok, stability, verification }, null, 2));
    if (!ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'authorize') {
    const input = readStdinJson();
    const saved = reg.authorizeNewProfile(input);
    console.log(JSON.stringify({ ok: true, profile: saved }, null, 2));
    return;
  }

  if (cmd === 'rollback') {
    const input = readStdinJson();
    const saved = reg.rollbackToVersion(input);
    console.log(JSON.stringify({ ok: true, profile: saved }, null, 2));
    return;
  }

  console.error(JSON.stringify({ ok: false, error: `Unknown command: ${cmd || '(none)'}` }));
  process.exitCode = 2;
}

try {
  main();
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) }));
  process.exitCode = 1;
}
