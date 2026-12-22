'use strict';

// ============================================================
// LuminaGrid — Dynamic Per-Node Calibration Registry & Validator
// ------------------------------------------------------------
// Replaces hardcoded source-code calibration constants with a
// secure, atomic, HMAC-authenticated, versioned per-node registry
// stored under %LOCALAPPDATA%\LuminaGrid\calibration\registry.json.
//
// Security guarantees:
// - Never trusts benchVerified=true alone from a serial banner.
// - Protects every authorized profile with both canonical SHA-256
//   integrityDigest AND an operator-local HMAC-SHA256 authMac.
// - Enforces hardware-specific coefficient bounds, sample stability,
//   and independent post-save multimeter accuracy within +-5.0%.
// - Preserves immutable version history & explicit rollback without
//   ever modifying historical telemetry or SQLite replay ledgers.
// ============================================================

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = 1;
const ALLOWED_SIDS = Object.freeze(['1', '2', '3', '4']);

// Documented project tolerance (CAPSTONE-REQUIREMENTS-AUDIT-20261129.md §Commissioning):
// Paired multimeter accuracy band = +-5.0%, bulb-OFF residual current floor <= 0.05 A.
const APPROVED_TOLERANCE = Object.freeze({
  voltagePct: 5.0,
  currentPct: 5.0,
  zeroOffMaxA: 0.05,
  basis: 'Capstone paired-multimeter +-5.0% accuracy band (CAPSTONE-REQUIREMENTS-AUDIT-20261129.md) with 0.05 A bulb-OFF zero-current floor',
});

// Supported ACS712 Hall-effect current sensor module variants.
const DEFAULT_SENSOR_VARIANT = 'ACS712_5A';
const SENSOR_VARIANTS = Object.freeze({
  ACS712_5A: Object.freeze({
    id: 'ACS712_5A',
    label: 'ACS712 5A (185 mV/A nominal)',
    nominalSensitivityMvPerA: 185.0,
    maxCurrentA: 5.0,
  }),
  ACS712_20A: Object.freeze({
    id: 'ACS712_20A',
    label: 'ACS712 20A (100 mV/A nominal)',
    nominalSensitivityMvPerA: 100.0,
    maxCurrentA: 20.0,
  }),
});

const NODE_DIVIDER_TOPOLOGY = Object.freeze({
  '1': Object.freeze({ label: '10k/20k (2/3)', factor: 2 / 3 }),
  '2': Object.freeze({ label: '10k/20k (2/3)', factor: 2 / 3 }),
  '3': Object.freeze({ label: '20k/10k (1/3)', factor: 1 / 3 }),
  '4': Object.freeze({ label: '20k/10k (1/3)', factor: 1 / 3 }),
});

function normalizeSensorVariant(variant, { allowDefault = false } = {}) {
  if (variant === undefined || variant === null || String(variant).trim() === '') {
    return allowDefault ? DEFAULT_SENSOR_VARIANT : null;
  }
  const raw = String(variant).trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (raw === 'ACS712_5A' || raw === 'ACS712_05A' || raw === '5A' || raw === '05A') return 'ACS712_5A';
  if (raw === 'ACS712_20A' || raw === '20A') return 'ACS712_20A';
  return null;
}

function getProfileSensorVariant(profile) {
  return normalizeSensorVariant(profile?.sensorVariant, { allowDefault: true }) || DEFAULT_SENSOR_VARIANT;
}

// Hardware-specific physical bounds for ESP32 + 5:1 voltage divider + ACS712-05A / ACS712-20A boards.
// Basis:
// - vDiv [3.5, 7.5]: Nominal 5:1 voltage divider (30k/7.5k = 5.0) with allowance for resistor
//   tolerance and ESP32 ADC attenuation gain variance. Above 7.5 (>50% attenuation loss) indicates
//   a divider wiring/resistor/ground fault rather than normal tolerance.
// - zeroMv [500, 2200]: Nominal ACS712 quiescent output (VCC/2 ~2500 mV for both 5A & 20A) through
//   20k/10k divider (~833 mV) or 10k/20k divider (~1667 mV). Below 500 mV pushes active current
//   readings near the ESP32 ADC ~150 mV non-linear floor and indicates VCC brownout/ground shift.
// - sensMvA (per divider topology & ACS712 variant):
//   * ACS712_5A  (185 mV/A raw): 10k/20k (2/3) nominal 123.3 mV/A -> [60, 195];
//                                20k/10k (1/3) nominal  61.7 mV/A -> [20, 120].
//   * ACS712_20A (100 mV/A raw): 10k/20k (2/3) nominal  66.7 mV/A -> [30, 110];
//                                20k/10k (1/3) nominal  33.3 mV/A -> [15,  65]
//                                (lower bound 15.0 mV/A aligns with firmware PrivateConfigStore.h floor).
const COEFFICIENT_BOUNDS = Object.freeze({
  vDiv: { min: 3.5, max: 7.5 },
  zeroMv: { min: 500.0, max: 2200.0 },
  sensMvA: { min: 15.0, max: 250.0 },
});

const NODE_COEFFICIENT_BOUNDS = Object.freeze({
  '1': Object.freeze({ vDiv: COEFFICIENT_BOUNDS.vDiv, zeroMv: COEFFICIENT_BOUNDS.zeroMv, sensMvA: { min: 60.0, max: 195.0 } }),
  '2': Object.freeze({ vDiv: COEFFICIENT_BOUNDS.vDiv, zeroMv: COEFFICIENT_BOUNDS.zeroMv, sensMvA: { min: 60.0, max: 195.0 } }),
  '3': Object.freeze({ vDiv: COEFFICIENT_BOUNDS.vDiv, zeroMv: COEFFICIENT_BOUNDS.zeroMv, sensMvA: { min: 20.0, max: 120.0 } }),
  '4': Object.freeze({ vDiv: COEFFICIENT_BOUNDS.vDiv, zeroMv: COEFFICIENT_BOUNDS.zeroMv, sensMvA: { min: 20.0, max: 120.0 } }),
});

const VARIANT_NODE_COEFFICIENT_BOUNDS = Object.freeze({
  ACS712_5A: NODE_COEFFICIENT_BOUNDS,
  ACS712_20A: Object.freeze({
    '1': Object.freeze({ vDiv: COEFFICIENT_BOUNDS.vDiv, zeroMv: COEFFICIENT_BOUNDS.zeroMv, sensMvA: { min: 30.0, max: 110.0 } }),
    '2': Object.freeze({ vDiv: COEFFICIENT_BOUNDS.vDiv, zeroMv: COEFFICIENT_BOUNDS.zeroMv, sensMvA: { min: 30.0, max: 110.0 } }),
    '3': Object.freeze({ vDiv: COEFFICIENT_BOUNDS.vDiv, zeroMv: COEFFICIENT_BOUNDS.zeroMv, sensMvA: { min: 15.0, max: 65.0 } }),
    '4': Object.freeze({ vDiv: COEFFICIENT_BOUNDS.vDiv, zeroMv: COEFFICIENT_BOUNDS.zeroMv, sensMvA: { min: 15.0, max: 65.0 } }),
  }),
});

function getCoefficientBounds(sid, sensorVariant = DEFAULT_SENSOR_VARIANT) {
  const s = String(sid || '').trim();
  const variant = normalizeSensorVariant(sensorVariant, { allowDefault: true });
  if (!variant || !VARIANT_NODE_COEFFICIENT_BOUNDS[variant]) return null;
  return VARIANT_NODE_COEFFICIENT_BOUNDS[variant][s] || COEFFICIENT_BOUNDS;
}

const STABILITY_LIMITS = Object.freeze({
  maxVoltageSpreadV: 0.25,
  maxCurrentSpreadA: 0.10,
  minSamples: 3,
});

const NODE_HARDWARE_METADATA = Object.freeze({
  '1': { nodeIdentity: 'node001', poleNumber: 'P-001', hardwareProfile: 'ESP32-D0WD-V3 rev 3.1 (4 MiB) + SIM800L 9600 + ACS712', firmwareCompatibility: 'phase22n-node1' },
  '2': { nodeIdentity: 'node002', poleNumber: 'P-002', hardwareProfile: 'Node 2 ESP32 + SIM800L 115200 + ACS712 (10k/20k)', firmwareCompatibility: 'phase60f-node2' },
  '3': { nodeIdentity: 'node003', poleNumber: 'P-003', hardwareProfile: 'ESP32-D0WDQ6 rev 1.0 (MAC 30:ae:a4:5c:31:a4) + SIM800L 9600 + ACS712 (20k/10k)', firmwareCompatibility: 'phase60-node3' },
  '4': { nodeIdentity: 'node004', poleNumber: 'P-004', hardwareProfile: 'Node 4 ESP32 (MAC 20:50:0d:4e:21:18) + SIM800L 9600 + ACS712 (20k/10k)', firmwareCompatibility: 'phase60-node4' },
});

// Independently qualified historical baseline profiles (seeded ONLY when initializing a fresh registry).
const HISTORICAL_QUALIFIED_BASELINES = Object.freeze({
  '1': {
    profileAlias: 'bench-20261201-node1',
    coefficients: { vDiv: 5.1959, zeroMv: 1619.27, sensMvA: 142.720 },
    calibratedAtUtc: '2026-12-01T00:00:00.000Z',
    sourceEvidence: 'Phase 59 bench-20261201-node1 authorized standalone qualification',
  },
  '2': {
    profileAlias: 'phase60f-stage10-node2',
    coefficients: { vDiv: 5.1135, zeroMv: 1649.22, sensMvA: 90.986 },
    calibratedAtUtc: '2026-11-28T00:00:00.000Z',
    sourceEvidence: 'Phase 60F / Stage 10 frozen Node 2 qualification',
  },
  '3': {
    profileAlias: 'phase60-20261130-node3',
    coefficients: { vDiv: 5.2495, zeroMv: 792.14, sensMvA: 39.689 },
    calibratedAtUtc: '2026-11-30T00:00:00.000Z',
    sourceEvidence: 'Phase 60 Nov 30 qualified Node 3 baseline (daily-node34.ps1)',
  },
  '4': {
    profileAlias: 'phase60-20261130-node4',
    coefficients: { vDiv: 5.3462, zeroMv: 708.82, sensMvA: 72.136 },
    calibratedAtUtc: '2026-11-30T00:00:00.000Z',
    sourceEvidence: 'Phase 60 Nov 30 qualified Node 4 baseline (daily-node34.ps1)',
  },
});

function defaultRegistryDir() {
  if (process.env.LUMINAGRID_CALIBRATION_DIR) return process.env.LUMINAGRID_CALIBRATION_DIR;
  if (process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'LuminaGrid', 'calibration');
  return path.join(process.cwd(), '.calibration-local');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function hmacHex(keyBuf, str) {
  return crypto.createHmac('sha256', keyBuf).update(str, 'utf8').digest('hex');
}

function normalizeCoefficients(c) {
  return {
    vDiv: Number(Number(c.vDiv).toFixed(4)),
    zeroMv: Number(Number(c.zeroMv).toFixed(2)),
    sensMvA: Number(Number(c.sensMvA).toFixed(3)),
  };
}

function validateCoefficients(sid, coeffs, sensorVariant = DEFAULT_SENSOR_VARIANT) {
  const s = String(sid || '').trim();
  if (!ALLOWED_SIDS.includes(s)) return { ok: false, errors: [`Unsupported physical SID: ${s}`], bounds: null };
  const variant = normalizeSensorVariant(sensorVariant, { allowDefault: true });
  if (!variant) {
    return {
      ok: false,
      errors: [`Unsupported ACS712 sensor variant: ${sensorVariant}. Supported variants: ACS712_5A, ACS712_20A`],
      bounds: null,
      sensorVariant: null,
    };
  }
  const bounds = getCoefficientBounds(s, variant);
  const divider = NODE_DIVIDER_TOPOLOGY[s];
  const spec = SENSOR_VARIANTS[variant];
  const expectedNominalSensMvA = divider && spec ? Number((spec.nominalSensitivityMvPerA * divider.factor).toFixed(2)) : null;

  if (!coeffs || typeof coeffs !== 'object') {
    return {
      ok: false,
      errors: ['Missing calibration coefficients'],
      bounds,
      sensorVariant: variant,
      dividerTopology: divider?.label || null,
      expectedNominalSensMvA,
    };
  }

  const errors = [];
  for (const [field, range] of Object.entries(bounds)) {
    const val = Number(coeffs[field]);
    if (!Number.isFinite(val)) errors.push(`${field} must be a finite number`);
    else if (val < range.min || val > range.max) {
      errors.push(`${field}=${val} is outside Node ${s} (${variant}, ${divider?.label || 'divider'}) hardware bounds [${range.min}, ${range.max}]`);
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    bounds,
    sensorVariant: variant,
    sensorNominalMvPerA: spec.nominalSensitivityMvPerA,
    dividerTopology: divider?.label || null,
    expectedNominalSensMvA,
    normalized: errors.length === 0 ? normalizeCoefficients(coeffs) : null,
  };
}

function validateReferenceMeasurements({ voltageV, currentA, zeroAmps = 0 } = {}) {
  const errors = [];
  const v = Number(voltageV);
  const a = Number(currentA);
  const z = Number(zeroAmps);
  if (!Number.isFinite(v) || v < 3.5 || v > 28.0) {
    errors.push(`Reference voltage (${voltageV} V) must be between 3.5 V and 28.0 V (actual multimeter reading across load)`);
  }
  if (!Number.isFinite(a) || a < 0.50 || a > 9.5) {
    errors.push(`Reference load current (${currentA} A) must be between 0.50 A and 9.50 A (actual series multimeter reading with bulb ON)`);
  }
  if (!Number.isFinite(z) || Math.abs(z) > 0.05) {
    errors.push(`Bulb-OFF zero reference current (${zeroAmps} A) must be <= 0.05 A`);
  }
  return { ok: errors.length === 0, errors, values: { voltageV: v, currentA: a, zeroAmps: z } };
}

function evaluateStability(samples) {
  if (!Array.isArray(samples) || samples.length < STABILITY_LIMITS.minSamples) {
    return { ok: false, reason: `At least ${STABILITY_LIMITS.minSamples} sequential samples are required for stability verification` };
  }
  const vs = samples.map((s) => Number(s.voltage)).filter(Number.isFinite);
  const is = samples.map((s) => Number(s.current)).filter(Number.isFinite);
  if (vs.length !== samples.length || is.length !== samples.length) {
    return { ok: false, reason: 'Non-numeric sample encountered during stability check' };
  }
  const spreadV = Math.max(...vs) - Math.min(...vs);
  const spreadA = Math.max(...is) - Math.min(...is);
  const median = (arr) => {
    const sorted = [...arr].sort((x, y) => x - y);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const ok = spreadV <= STABILITY_LIMITS.maxVoltageSpreadV && spreadA <= STABILITY_LIMITS.maxCurrentSpreadA;
  return {
    ok,
    spreadV: Number(spreadV.toFixed(4)),
    spreadA: Number(spreadA.toFixed(4)),
    medianVoltageV: Number(median(vs).toFixed(3)),
    medianCurrentA: Number(median(is).toFixed(3)),
    reason: ok ? 'STABLE' : `Unstable readings: V spread=${spreadV.toFixed(3)}V (max ${STABILITY_LIMITS.maxVoltageSpreadV}V), I spread=${spreadA.toFixed(3)}A (max ${STABILITY_LIMITS.maxCurrentSpreadA}A)`,
  };
}

function evaluateIndependentVerification({
  calibrationSampleId = null,
  verificationSampleId = null,
  measuredVoltageV,
  sensorVoltageV,
  measuredCurrentA,
  sensorCurrentA,
  zeroCurrentOffA = 0,
  tolerance = APPROVED_TOLERANCE,
} = {}) {
  if (calibrationSampleId && verificationSampleId && calibrationSampleId === verificationSampleId) {
    return { ok: false, reason: 'Independent verification cannot reuse the same sample used to compute calibration coefficients' };
  }
  const mv = Number(measuredVoltageV);
  const sv = Number(sensorVoltageV);
  const ma = Number(measuredCurrentA);
  const sa = Number(sensorCurrentA);
  const zoff = Number(zeroCurrentOffA);
  if (![mv, sv, ma, sa, zoff].every(Number.isFinite) || mv <= 0 || ma <= 0) {
    return { ok: false, reason: 'All independent verification readings must be valid finite numbers (reference V and A > 0)' };
  }
  const voltageErrorPct = Number(((Math.abs(sv - mv) / mv) * 100).toFixed(2));
  const currentErrorPct = Number(((Math.abs(sa - ma) / ma) * 100).toFixed(2));
  const zeroOk = Math.abs(zoff) <= tolerance.zeroOffMaxA;
  const vOk = voltageErrorPct <= tolerance.voltagePct;
  const iOk = currentErrorPct <= tolerance.currentPct;
  const ok = vOk && iOk && zeroOk;
  return {
    ok,
    measuredVoltageV: mv,
    sensorVoltageV: sv,
    voltageErrorPct,
    measuredCurrentA: ma,
    sensorCurrentA: sa,
    currentErrorPct,
    zeroCurrentOffA: zoff,
    reason: ok
      ? 'WITHIN_TOLERANCE'
      : `Out of tolerance: V err=${voltageErrorPct}% (max ${tolerance.voltagePct}%), I err=${currentErrorPct}% (max ${tolerance.currentPct}%), zeroOff=${zoff}A (max ${tolerance.zeroOffMaxA}A)`,
  };
}

function parseStatusBanner(banner) {
  const str = String(banner || '').trim();
  const match = /PHASE22D_STATUS:([^\r\n]+)/.exec(str);
  if (!match) return null;
  const fields = {};
  for (const part of match[1].split(',')) {
    const idx = part.indexOf('=');
    if (idx > 0) fields[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  if (!fields.node || !fields.sid) return null;
  return {
    raw: match[0],
    node: fields.node,
    sid: fields.sid,
    relayMode: fields.relayMode || null,
    sms: fields.sms || null,
    smsTo: fields.smsTo || null,
    gprs: fields.gprs || null,
    hmacKey: fields.hmacKey || null,
    endpoint: fields.endpoint || null,
    benchVerified: fields.benchVerified === 'true',
    zeroCal: fields.zeroCal || null,
    vDiv: fields.vDiv !== undefined ? Number(fields.vDiv) : NaN,
    zeroMv: fields.zeroMv !== undefined ? Number(fields.zeroMv) : NaN,
    sensMvA: fields.sensMvA !== undefined ? Number(fields.sensMvA) : NaN,
    calLock: fields.calLock || 'LEGACY_UNSUPPORTED',
  };
}

function coefficientsEqual(a, b) {
  if (!a || !b) return false;
  return (
    Math.abs(Number(a.vDiv) - Number(b.vDiv)) <= 0.00015 &&
    Math.abs(Number(a.zeroMv) - Number(b.zeroMv)) <= 0.015 &&
    Math.abs(Number(a.sensMvA) - Number(b.sensMvA)) <= 0.0015
  );
}

function loadOrCreateHmacKey(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const keyFile = path.join(dir, 'registry-hmac.key');
  if (fs.existsSync(keyFile)) {
    const hex = fs.readFileSync(keyFile, 'ascii').trim();
    if (!/^[a-f0-9]{64}$/i.test(hex)) throw new Error('Corrupted calibration registry signing key');
    return Buffer.from(hex, 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  return key;
}

function signProfileRecord(profileBody, keyBuf) {
  const canonical = stableStringify(profileBody);
  const integrityDigest = sha256Hex(canonical);
  const authMac = hmacHex(keyBuf, `LUMINAGRID-CAL-V1\n${integrityDigest}`);
  return { ...profileBody, integrityDigest, authMac };
}

function verifyProfileSignature(record, keyBuf) {
  if (!record || typeof record !== 'object' || !record.integrityDigest || !record.authMac) return false;
  const { integrityDigest, authMac, ...body } = record;
  const expectedDigest = sha256Hex(stableStringify(body));
  if (expectedDigest !== integrityDigest) return false;
  const expectedMac = hmacHex(keyBuf, `LUMINAGRID-CAL-V1\n${expectedDigest}`);
  try {
    return crypto.timingSafeEqual(Buffer.from(authMac, 'hex'), Buffer.from(expectedMac, 'hex'));
  } catch (_) {
    return false;
  }
}

function createCalibrationRegistry(dir = defaultRegistryDir()) {
  const registryFile = path.join(dir, 'registry.json');
  const backupFile = path.join(dir, 'registry.prev.json');
  const auditLogFile = path.join(dir, 'calibration-audit.jsonl');

  function recordAuditEvent(event) {
    fs.mkdirSync(dir, { recursive: true });
    const entry = {
      timestampUtc: new Date().toISOString(),
      ...event,
    };
    fs.appendFileSync(auditLogFile, JSON.stringify(entry) + '\n', 'utf8');
    return entry;
  }

  function readRaw() {
    if (!fs.existsSync(registryFile)) return null;
    return JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  }

  function writeAtomic(doc) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `registry.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    if (fs.existsSync(registryFile)) {
      fs.copyFileSync(registryFile, backupFile);
    }
    fs.renameSync(tmp, registryFile);
  }

  function ensureInitialized() {
    const key = loadOrCreateHmacKey(dir);
    const existing = readRaw();
    if (existing) return { doc: existing, key };

    const nodes = {};
    for (const sid of ALLOWED_SIDS) {
      const meta = NODE_HARDWARE_METADATA[sid];
      const base = HISTORICAL_QUALIFIED_BASELINES[sid];
      const body = {
        profileId: `cal-node${sid}-v1`,
        profileAlias: base.profileAlias,
        version: 1,
        sid,
        nodeIdentity: meta.nodeIdentity,
        poleNumber: meta.poleNumber,
        hardwareProfile: meta.hardwareProfile,
        firmwareCompatibility: meta.firmwareCompatibility,
        sensorVariant: DEFAULT_SENSOR_VARIANT,
        sensorNominalMvPerA: SENSOR_VARIANTS[DEFAULT_SENSOR_VARIANT].nominalSensitivityMvPerA,
        coefficients: normalizeCoefficients(base.coefficients),
        calibratedAtUtc: base.calibratedAtUtc,
        referenceMeasurements: null,
        independentVerification: {
          passed: true,
          sourceEvidence: base.sourceEvidence,
        },
        appliedTolerance: APPROVED_TOLERANCE,
        operatorAuthorization: {
          authorizedBy: 'historical-baseline-bootstrap',
          authorizedAtUtc: base.calibratedAtUtc,
          method: 'QUALIFIED_BASELINE_SEED',
          confirmationText: base.sourceEvidence,
        },
        verificationStatus: 'QUALIFIED',
        previousProfileId: null,
        previousCoefficients: null,
        rollbackTargetVersion: null,
      };
      const signed = signProfileRecord(body, key);
      nodes[sid] = { activeVersion: 1, active: signed, history: [signed] };
    }

    const doc = {
      schemaVersion: SCHEMA_VERSION,
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      nodes,
    };
    writeAtomic(doc);
    return { doc, key };
  }

  function getActiveProfile(sid) {
    const s = String(sid || '').trim();
    if (!ALLOWED_SIDS.includes(s)) throw new Error(`Unsupported SID: ${s}`);
    const { doc, key } = ensureInitialized();
    const entry = doc.nodes && doc.nodes[s];
    if (!entry || !entry.active) return null;
    if (!verifyProfileSignature(entry.active, key)) {
      throw new Error(`Calibration registry integrity/MAC verification FAILED for Node ${s}! Refusing unauthorized or tampered profile.`);
    }
    return entry.active;
  }

  function getHistory(sid) {
    const s = String(sid || '').trim();
    const { doc, key } = ensureInitialized();
    const entry = doc.nodes && doc.nodes[s];
    if (!entry) return [];
    return (entry.history || []).map((rec) => ({
      ...rec,
      signatureValid: verifyProfileSignature(rec, key),
    }));
  }

  function authorizeNewProfile({
    sid,
    coefficients,
    sensorVariant = DEFAULT_SENSOR_VARIANT,
    freshZeroCal = true,
    freshCurrentCal = true,
    referenceMeasurements,
    independentVerification,
    stabilityReport,
    operatorName,
    confirmationText,
    firmwareCompatibility,
  }) {
    const s = String(sid || '').trim();
    const { doc, key } = ensureInitialized();
    const variant = normalizeSensorVariant(sensorVariant, { allowDefault: true });
    if (!variant) {
      throw new Error(`Unsupported ACS712 sensor variant: ${sensorVariant}. Supported variants: ACS712_5A, ACS712_20A`);
    }
    const coeffCheck = validateCoefficients(s, coefficients, variant);
    if (!coeffCheck.ok) {
      throw new Error(`Invalid calibration coefficients: ${coeffCheck.errors.join('; ')}`);
    }
    const refCheck = validateReferenceMeasurements(referenceMeasurements);
    if (!refCheck.ok) {
      throw new Error(`Invalid reference measurements: ${refCheck.errors.join('; ')}`);
    }
    if (!stabilityReport || !stabilityReport.ok) {
      throw new Error(`Measurement stability check failed: ${stabilityReport?.reason || 'missing stability check'}`);
    }
    if (!independentVerification || !independentVerification.ok) {
      throw new Error(`Independent verification check failed: ${independentVerification?.reason || 'independent verification required'}`);
    }
    if (!operatorName || !String(operatorName).trim() || !confirmationText || !String(confirmationText).trim()) {
      throw new Error('Explicit operator authorization and confirmation are required to register a new calibration profile.');
    }

    const entry = doc.nodes[s];
    const prevActive = entry?.active || null;
    if (prevActive && !verifyProfileSignature(prevActive, key)) {
      throw new Error(`Existing registry profile for Node ${s} failed integrity check; aborting update.`);
    }
    const prevVariant = prevActive ? getProfileSensorVariant(prevActive) : null;
    const variantChanged = Boolean(prevActive && prevVariant !== variant);
    if (variantChanged) {
      if (freshZeroCal !== true || freshCurrentCal !== true) {
        throw new Error(
          `Changing Node ${s} sensor variant (${prevVariant} -> ${variant}) requires fresh bulb-OFF zero-current (CAL_ZERO CONFIRM_OFF) and measured-current (CAL_CURR) calibration.`
        );
      }
      const prevC = prevActive.coefficients;
      const newC = coeffCheck.normalized;
      if (
        prevC &&
        Math.abs(Number(prevC.zeroMv) - Number(newC.zeroMv)) <= 0.015 &&
        Math.abs(Number(prevC.sensMvA) - Number(newC.sensMvA)) <= 0.0015
      ) {
        throw new Error(
          `Refusing sensor variant change (${prevVariant} -> ${variant}) on Node ${s}: zeroMv and sensMvA are identical to the previous sensor profile and cannot be reused.`
        );
      }
    }

    const nextVersion = (entry?.activeVersion || 0) + 1;
    const nowUtc = new Date().toISOString();
    const meta = NODE_HARDWARE_METADATA[s];
    const spec = SENSOR_VARIANTS[variant];
    const body = {
      profileId: `cal-node${s}-v${nextVersion}`,
      profileAlias: `operator-cal-${nowUtc.slice(0, 10).replace(/-/g, '')}-node${s}-v${nextVersion}`,
      version: nextVersion,
      sid: s,
      nodeIdentity: meta.nodeIdentity,
      poleNumber: meta.poleNumber,
      hardwareProfile: meta.hardwareProfile,
      firmwareCompatibility: firmwareCompatibility || meta.firmwareCompatibility,
      sensorVariant: variant,
      sensorNominalMvPerA: spec.nominalSensitivityMvPerA,
      previousSensorVariant: prevVariant,
      variantChanged,
      coefficients: coeffCheck.normalized,
      calibratedAtUtc: nowUtc,
      referenceMeasurements: refCheck.values,
      independentVerification,
      stabilityReport,
      appliedTolerance: APPROVED_TOLERANCE,
      operatorAuthorization: {
        authorizedBy: String(operatorName).trim(),
        authorizedAtUtc: nowUtc,
        method: 'GUIDED_MANUAL_MULTIMETER',
        confirmationText: String(confirmationText).trim(),
      },
      verificationStatus: 'QUALIFIED',
      previousProfileId: prevActive ? prevActive.profileId : null,
      previousCoefficients: prevActive ? prevActive.coefficients : null,
      rollbackTargetVersion: prevActive ? prevActive.version : null,
    };
    const signed = signProfileRecord(body, key);
    const updatedHistory = (entry?.history || []).concat([signed]);
    doc.nodes[s] = {
      activeVersion: nextVersion,
      active: signed,
      history: updatedHistory,
    };
    doc.updatedAtUtc = nowUtc;
    writeAtomic(doc);
    return signed;
  }

  function rollbackToVersion({ sid, targetVersion, operatorName, confirmationText }) {
    const s = String(sid || '').trim();
    const ver = Number(targetVersion);
    const { doc, key } = ensureInitialized();
    if (!operatorName || !confirmationText) {
      throw new Error('Explicit operator confirmation is required for calibration rollback.');
    }
    const entry = doc.nodes[s];
    if (!entry) throw new Error(`No calibration registry entry for Node ${s}`);
    const target = (entry.history || []).find((h) => h.version === ver);
    if (!target) throw new Error(`Historical calibration version v${ver} not found for Node ${s}`);
    if (!verifyProfileSignature(target, key)) {
      throw new Error(`Target historical calibration v${ver} failed integrity/MAC verification; refusing rollback.`);
    }

    const prevActive = entry.active;
    const targetVariant = getProfileSensorVariant(target);
    const prevVariant = getProfileSensorVariant(prevActive);
    const nextVersion = entry.activeVersion + 1;
    const nowUtc = new Date().toISOString();
    const body = {
      profileId: `cal-node${s}-v${nextVersion}`,
      profileAlias: `rollback-to-v${ver}-node${s}-v${nextVersion}`,
      version: nextVersion,
      sid: s,
      nodeIdentity: target.nodeIdentity,
      poleNumber: target.poleNumber,
      hardwareProfile: target.hardwareProfile,
      firmwareCompatibility: target.firmwareCompatibility,
      sensorVariant: targetVariant,
      sensorNominalMvPerA: SENSOR_VARIANTS[targetVariant].nominalSensitivityMvPerA,
      previousSensorVariant: prevVariant,
      variantChanged: prevVariant !== targetVariant,
      coefficients: target.coefficients,
      calibratedAtUtc: nowUtc,
      referenceMeasurements: target.referenceMeasurements,
      independentVerification: target.independentVerification,
      appliedTolerance: APPROVED_TOLERANCE,
      operatorAuthorization: {
        authorizedBy: String(operatorName).trim(),
        authorizedAtUtc: nowUtc,
        method: 'AUTHORIZED_ROLLBACK',
        confirmationText: String(confirmationText).trim(),
      },
      verificationStatus: 'QUALIFIED',
      previousProfileId: prevActive ? prevActive.profileId : null,
      previousCoefficients: prevActive ? prevActive.coefficients : null,
      rollbackTargetVersion: ver,
    };
    const signed = signProfileRecord(body, key);
    doc.nodes[s] = {
      activeVersion: nextVersion,
      active: signed,
      history: entry.history.concat([signed]),
    };
    doc.updatedAtUtc = nowUtc;
    writeAtomic(doc);
    return signed;
  }

  function verifyDeviceStatus({ expectedSid, bannerBefore, bannerAfterReload = null, requireDisarmed = false }) {
    const s = String(expectedSid || '').trim();
    const before = parseStatusBanner(bannerBefore);
    if (!before) {
      return { ok: false, code: 'INVALID_BANNER', message: 'Could not parse PHASE22D_STATUS banner from device.' };
    }
    const meta = NODE_HARDWARE_METADATA[s];
    if (!meta || before.sid !== s || before.node !== meta.nodeIdentity) {
      return {
        ok: false,
        code: 'IDENTITY_MISMATCH',
        message: `Expected ${meta?.nodeIdentity || '?'} (SID ${s}), but device reported ${before.node} (SID ${before.sid}).`,
        observed: before,
      };
    }
    if (before.calLock === 'UNLOCKED') {
      return {
        ok: false,
        code: 'CALIBRATION_UNLOCKED',
        message: `Node ${s} is currently in unlocked calibration maintenance mode (calLock=UNLOCKED). Run CAL_LOCK before production.`,
        observed: before,
      };
    }
    if (!before.benchVerified || before.zeroCal !== 'DONE') {
      return {
        ok: false,
        code: 'UNVERIFIED_DEVICE_FLAGS',
        message: `Node ${s} lacks benchVerified=true and zeroCal=DONE.`,
        observed: before,
      };
    }
    if (requireDisarmed && (before.gprs !== 'DISARMED' || before.sms !== 'DISARMED')) {
      return {
        ok: false,
        code: 'DEVICE_NOT_DISARMED',
        message: `Node ${s} must have gprs=DISARMED and sms=DISARMED (observed gprs=${before.gprs}, sms=${before.sms}).`,
        observed: before,
      };
    }

    const activeProfile = getActiveProfile(s);
    if (!activeProfile) {
      return { ok: false, code: 'NO_AUTHORIZED_PROFILE', message: `No authorized calibration profile found for Node ${s}.` };
    }
    const activeVariant = getProfileSensorVariant(activeProfile);
    const expected = activeProfile.coefficients;
    const beforeMatch = coefficientsEqual(before, expected);

    if (bannerAfterReload) {
      const after = parseStatusBanner(bannerAfterReload);
      if (!after || after.sid !== s || after.node !== meta.nodeIdentity) {
        return { ok: false, code: 'RELOAD_IDENTITY_ERROR', message: `Post-RELOAD_CFG banner invalid for Node ${s}.` };
      }
      if (after.calLock === 'UNLOCKED') {
        return { ok: false, code: 'CALIBRATION_UNLOCKED', message: `Node ${s} remains unlocked after RELOAD_CFG.` };
      }
      const afterMatch = coefficientsEqual(after, expected);
      if (afterMatch && !beforeMatch) {
        return {
          ok: true,
          code: 'RAM_ONLY_DRIFT_RECOVERED',
          sensorVariant: activeVariant,
          message: `Temporary RAM-only calibration drift on Node ${s} (${activeVariant}) was cleanly restored from persisted NVS via RELOAD_CFG.`,
          profile: activeProfile,
          observedBefore: before,
          observedAfter: after,
        };
      }
      if (!afterMatch) {
        return {
          ok: false,
          code: 'UNAUTHORIZED_PERSISTED_CALIBRATION',
          sensorVariant: activeVariant,
          message: `Persisted NVS calibration on Node ${s} (vDiv=${after.vDiv}, zeroMv=${after.zeroMv}, sensMvA=${after.sensMvA}) does NOT match authorized profile ${activeProfile.profileId} [${activeVariant}] (vDiv=${expected.vDiv}, zeroMv=${expected.zeroMv}, sensMvA=${expected.sensMvA}). Run CALIBRATE_LUMINAGRID.cmd to verify with a multimeter or authorize/restore calibration.`,
          profile: activeProfile,
          observedBefore: before,
          observedAfter: after,
        };
      }
      return {
        ok: true,
        code: 'MATCH_AUTHORIZED',
        sensorVariant: activeVariant,
        message: `Node ${s} matches authorized persisted profile ${activeProfile.profileId} (v${activeProfile.version}, ${activeVariant}).`,
        profile: activeProfile,
        observedBefore: before,
        observedAfter: after,
      };
    }

    if (!beforeMatch) {
      return {
        ok: false,
        code: 'CALIBRATION_MISMATCH_NEEDS_RELOAD_CHECK',
        sensorVariant: activeVariant,
        message: `Active calibration on Node ${s} (vDiv=${before.vDiv}, zeroMv=${before.zeroMv}, sensMvA=${before.sensMvA}) differs from authorized profile ${activeProfile.profileId} [${activeVariant}] (vDiv=${expected.vDiv}, zeroMv=${expected.zeroMv}, sensMvA=${expected.sensMvA}).`,
        profile: activeProfile,
        observed: before,
      };
    }
    return {
      ok: true,
      code: 'MATCH_AUTHORIZED',
      sensorVariant: activeVariant,
      message: `Node ${s} matches authorized profile ${activeProfile.profileId} (v${activeProfile.version}, ${activeVariant}).`,
      profile: activeProfile,
      observed: before,
    };
  }

  return {
    dir,
    registryFile,
    auditLogFile,
    ensureInitialized,
    getActiveProfile,
    getHistory,
    authorizeNewProfile,
    rollbackToVersion,
    verifyDeviceStatus,
    recordAuditEvent,
  };
}

module.exports = {
  SCHEMA_VERSION,
  ALLOWED_SIDS,
  APPROVED_TOLERANCE,
  DEFAULT_SENSOR_VARIANT,
  SENSOR_VARIANTS,
  NODE_DIVIDER_TOPOLOGY,
  COEFFICIENT_BOUNDS,
  NODE_COEFFICIENT_BOUNDS,
  VARIANT_NODE_COEFFICIENT_BOUNDS,
  STABILITY_LIMITS,
  NODE_HARDWARE_METADATA,
  HISTORICAL_QUALIFIED_BASELINES,
  defaultRegistryDir,
  normalizeSensorVariant,
  getProfileSensorVariant,
  getCoefficientBounds,
  validateCoefficients,
  validateReferenceMeasurements,
  evaluateStability,
  evaluateIndependentVerification,
  parseStatusBanner,
  coefficientsEqual,
  createCalibrationRegistry,
};
