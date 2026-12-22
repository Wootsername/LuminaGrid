#pragma once
// Phase 22D: Calibrated Sensor Acquisition, Human-Confirmed Bulb-OFF Zero Calibration & Bounds Protection.
//
// Sensor math:
// - Voltage: (raw / 4095.0) * 3.3 * VOLTAGE_DIVIDER_RATIO (5.0 provisional)
// - ACS712 zero calibration: average of 1000 samples (human-confirmed bulb OFF) -> zero voltage (mV)
// - ACS712 current read: abs(((avgRaw / 4095.0) * 3.3 * 1000.0 - zeroMv) / sensitivityMvPerA)
//   (Node 1 provisional theoretical reference for physically verified reversed divider:
//    ACS712 5A 185 mV/A * 10k/(20k+10k) = 61.6667 mV/A, nominal zero ~833.333 mV at 5V VCC;
//    benchVerified remains false until physically verified with a multimeter.)
// - light_status: "ON" iff voltage >= 3.00 V && current >= 0.500 A else "OFF"
// Adds bounds/NaN/saturation guards for Phase 7 canonical payload compliance.

#include <stdint.h>
#include <math.h>
#include "NodeProfiles.h"
#include "SigningCore.h"

namespace lg22 {

enum class SensorError : uint8_t {
  OK = 0,
  INVALID_CALIBRATION,
  ADC_OUT_OF_RANGE,
  VOLTAGE_OUT_OF_BOUNDS,
  CURRENT_OUT_OF_BOUNDS,
  POWER_OUT_OF_BOUNDS,
  LDR_INVALID,
  NAN_VALUE,
};

struct RawSensorInput {
  float voltageAdcAvg;   // 0.0 .. adcMaxCounts
  float currentAdcAvg;   // 0.0 .. adcMaxCounts (300-sample average in original sketch)
  uint8_t ldrDigitalRaw; // 0 (LOW) or 1 (HIGH)
};

struct MeasuredTelemetry {
  uint32_t centiVolts;  // 0..3000 (0.00V .. 30.00V)
  uint32_t milliAmps;   // 0..10000 (0.000A .. 10.000A)
  uint32_t centiWatts;  // 0..30000 (0.00W .. 300.00W, instantaneous watts)
  uint8_t ambientLight; // 0 = daylight, 1 = nighttime
  bool lightOn;         // voltage >= voltageFaultThresholdV && current >= currentFaultThresholdA
};

// Preserves original calibrateCurrentSensor() math while rejecting open/shorted ADC pins.
inline bool computeBootZeroMv(
    float avgZeroRaw,
    const CalibrationProfile &cal,
    float &zeroMvOut) {
  if (!isfinite(avgZeroRaw) || cal.adcMaxCounts < 255 ||
      avgZeroRaw < 0.0f || avgZeroRaw > static_cast<float>(cal.adcMaxCounts)) {
    return false;
  }
  const float mv = (avgZeroRaw / static_cast<float>(cal.adcMaxCounts)) * cal.adcReferenceVolts * 1000.0f;
  // Reject shorted-to-GND (<200mV) or shorted-to-3.3V (>3100mV) faulty ACS712 wiring.
  if (!isfinite(mv) || mv < 200.0f || mv > 3100.0f) return false;
  zeroMvOut = mv;
  return true;
}

inline SensorError acquireAndValidate(
    const CalibrationProfile &cal,
    const RawSensorInput &raw,
    MeasuredTelemetry &out) {
  out = MeasuredTelemetry{0, 0, 0, 0, false};

  if (!(cal.adcReferenceVolts > 1.0f && cal.adcReferenceVolts <= 5.0f) ||
      cal.adcMaxCounts < 255 ||
      !(cal.voltageDividerRatio > 0.0f && cal.voltageDividerRatio <= 50.0f) ||
      !(cal.acs712ZeroMv >= 200.0f && cal.acs712ZeroMv <= 3300.0f) ||
      !(cal.acs712SensitivityMvPerA >= 10.0f && cal.acs712SensitivityMvPerA <= 500.0f)) {
    return SensorError::INVALID_CALIBRATION;
  }
  if (!isfinite(raw.voltageAdcAvg) || !isfinite(raw.currentAdcAvg)) {
    return SensorError::NAN_VALUE;
  }
  if (raw.voltageAdcAvg < 0.0f || raw.voltageAdcAvg > static_cast<float>(cal.adcMaxCounts) ||
      raw.currentAdcAvg < 0.0f || raw.currentAdcAvg > static_cast<float>(cal.adcMaxCounts)) {
    return SensorError::ADC_OUT_OF_RANGE;
  }
  if (raw.ldrDigitalRaw > 1) {
    return SensorError::LDR_INVALID;
  }

  // Voltage divider conversion (matches readVoltage() in LuminaGrid_Firebase_Test.ino)
  const float vAdc = (raw.voltageAdcAvg / static_cast<float>(cal.adcMaxCounts)) * cal.adcReferenceVolts;
  const float voltage = (vAdc * cal.voltageDividerRatio) + cal.voltageOffsetVolts;
  if (!isfinite(voltage)) return SensorError::NAN_VALUE;
  if (voltage < -0.25f || voltage > 30.0f) return SensorError::VOLTAGE_OUT_OF_BOUNDS;
  const float clampedVoltage = voltage < 0.0f ? 0.0f : voltage;

  // ACS712 current conversion (matches readCurrent() in LuminaGrid_Firebase_Test.ino)
  const float iAdcMv = (raw.currentAdcAvg / static_cast<float>(cal.adcMaxCounts)) * cal.adcReferenceVolts * 1000.0f;
  float current = fabsf(iAdcMv - cal.acs712ZeroMv) / cal.acs712SensitivityMvPerA;
  if (!isfinite(current)) return SensorError::NAN_VALUE;
  if (current < cal.acs712NoiseFloorAmps) current = 0.0f;
  if (current > 10.0f) return SensorError::CURRENT_OUT_OF_BOUNDS;

  const uint32_t centiVolts = static_cast<uint32_t>(lroundf(clampedVoltage * 100.0f));
  const uint32_t milliAmps = static_cast<uint32_t>(lroundf(current * 1000.0f));
  if (centiVolts > 3000) return SensorError::VOLTAGE_OUT_OF_BOUNDS;
  if (milliAmps > 10000) return SensorError::CURRENT_OUT_OF_BOUNDS;

  // Exact quantized instantaneous power matching Phase 7 protocol.cjs (within 0.10W).
  const uint64_t microWatts = static_cast<uint64_t>(centiVolts) * static_cast<uint64_t>(milliAmps);
  const uint32_t centiWatts = static_cast<uint32_t>((microWatts + 500ULL) / 1000ULL);
  if (centiWatts > 30000) return SensorError::POWER_OUT_OF_BOUNDS;

  const uint8_t ambient = cal.ldrNightIsHigh ? raw.ldrDigitalRaw : static_cast<uint8_t>(1 - raw.ldrDigitalRaw);
  const uint32_t vThreshCv = static_cast<uint32_t>(lroundf(cal.voltageFaultThresholdV * 100.0f));
  const uint32_t iThreshMa = static_cast<uint32_t>(lroundf(cal.currentFaultThresholdA * 1000.0f));

  out.centiVolts = centiVolts;
  out.milliAmps = milliAmps;
  out.centiWatts = centiWatts;
  out.ambientLight = ambient;
  out.lightOn = (centiVolts >= vThreshCv && milliAmps >= iThreshMa);
  return SensorError::OK;
}

// Read-only raw ADC diagnostic snapshot (usable even when benchVerified=false and before CAL_ZERO).
// Computes exact ADC-derived millivolts and clearly-flagged provisional estimates without ever
// setting benchVerified=true, altering NVS, or feeding production fault/energy pipelines.
struct RawAdcDiagnostics {
  uint8_t ambientLight = 0;         // 0 = daylight, 1 = night
  uint16_t voltageAdcRaw = 0;       // 0..4095 (GPIO34)
  uint16_t currentAdcRaw = 0;       // 0..4095 (GPIO35 averaged)
  float voltageAdcMv = 0.0f;        // (vRaw / adcMaxCounts) * adcRef * 1000
  float currentAdcMv = 0.0f;        // (iRaw / adcMaxCounts) * adcRef * 1000
  bool voltageEstimateValid = false;
  float provisionalVoltageV = 0.0f; // Using assumed voltageDividerRatio (UNVERIFIED)
  uint32_t estCentiVolts = 0;
  bool currentEstimateValid = false; // True ONLY when session zero-cal completed and within [0, 10A]
  float provisionalCurrentA = 0.0f;
  uint32_t estMilliAmps = 0;
  float provisionalPowerW = 0.0f;
  uint32_t estCentiWatts = 0;
  float dividerRatioAssumed = 0.0f;
  float zeroMvUsed = 0.0f;
  bool sessionZeroCalibrated = false;
};

inline SensorError computeRawAdcDiagnostics(
    const CalibrationProfile &cal,
    const RawSensorInput &raw,
    bool sessionZeroCalibrated,
    RawAdcDiagnostics &out) {
  out = RawAdcDiagnostics{};
  if (!(cal.adcReferenceVolts > 1.0f && cal.adcReferenceVolts <= 5.0f) ||
      cal.adcMaxCounts < 255 ||
      !(cal.voltageDividerRatio > 0.0f && cal.voltageDividerRatio <= 50.0f) ||
      !(cal.acs712ZeroMv >= 200.0f && cal.acs712ZeroMv <= 3300.0f) ||
      !(cal.acs712SensitivityMvPerA >= 10.0f && cal.acs712SensitivityMvPerA <= 500.0f)) {
    return SensorError::INVALID_CALIBRATION;
  }
  if (!isfinite(raw.voltageAdcAvg) || !isfinite(raw.currentAdcAvg)) {
    return SensorError::NAN_VALUE;
  }
  if (raw.voltageAdcAvg < 0.0f || raw.voltageAdcAvg > static_cast<float>(cal.adcMaxCounts) ||
      raw.currentAdcAvg < 0.0f || raw.currentAdcAvg > static_cast<float>(cal.adcMaxCounts)) {
    return SensorError::ADC_OUT_OF_RANGE;
  }
  if (raw.ldrDigitalRaw > 1) {
    return SensorError::LDR_INVALID;
  }

  const float counts = static_cast<float>(cal.adcMaxCounts);
  const float vMv = (raw.voltageAdcAvg / counts) * cal.adcReferenceVolts * 1000.0f;
  const float iMv = (raw.currentAdcAvg / counts) * cal.adcReferenceVolts * 1000.0f;
  if (!isfinite(vMv) || !isfinite(iMv)) return SensorError::NAN_VALUE;

  out.ambientLight = cal.ldrNightIsHigh ? raw.ldrDigitalRaw : static_cast<uint8_t>(1 - raw.ldrDigitalRaw);
  out.voltageAdcRaw = static_cast<uint16_t>(lroundf(raw.voltageAdcAvg));
  out.currentAdcRaw = static_cast<uint16_t>(lroundf(raw.currentAdcAvg));
  out.voltageAdcMv = vMv;
  out.currentAdcMv = iMv;
  out.dividerRatioAssumed = cal.voltageDividerRatio;
  out.zeroMvUsed = cal.acs712ZeroMv;
  out.sessionZeroCalibrated = sessionZeroCalibrated;

  const float vProv = ((vMv / 1000.0f) * cal.voltageDividerRatio) + cal.voltageOffsetVolts;
  if (isfinite(vProv) && vProv >= -0.25f && vProv <= 30.0f) {
    const float vClamped = vProv < 0.0f ? 0.0f : vProv;
    out.voltageEstimateValid = true;
    out.provisionalVoltageV = vClamped;
    out.estCentiVolts = static_cast<uint32_t>(lroundf(vClamped * 100.0f));
    if (out.estCentiVolts > 3000) out.estCentiVolts = 3000;
  }

  // Only claim provisional amperes if session bulb-OFF zero calibration completed;
  // otherwise keep currentEstimateValid=false so raw ADC counts & mV are reported honestly.
  if (sessionZeroCalibrated) {
    float iProv = fabsf(iMv - cal.acs712ZeroMv) / cal.acs712SensitivityMvPerA;
    if (isfinite(iProv)) {
      if (iProv < cal.acs712NoiseFloorAmps) iProv = 0.0f;
      if (iProv >= 0.0f && iProv <= 10.0f) {
        out.currentEstimateValid = true;
        out.provisionalCurrentA = iProv;
        out.estMilliAmps = static_cast<uint32_t>(lroundf(iProv * 1000.0f));
        if (out.estMilliAmps > 10000) out.estMilliAmps = 10000;
        if (out.voltageEstimateValid) {
          const uint64_t uW = static_cast<uint64_t>(out.estCentiVolts) * static_cast<uint64_t>(out.estMilliAmps);
          out.estCentiWatts = static_cast<uint32_t>((uW + 500ULL) / 1000ULL);
          if (out.estCentiWatts > 30000) out.estCentiWatts = 30000;
          out.provisionalPowerW = static_cast<float>(out.estCentiWatts) / 100.0f;
        }
      }
    }
  }
  return SensorError::OK;
}

inline bool buildPhase7Sample(
    const NodeProfile &profile,
    const MeasuredTelemetry &measured,
    const char *utcTimestamp,
    const char *readingId,
    lg7::Sample &sampleOut) {
  if (validateHardwareProfile(profile) != ProfileStatus::OK) return false;
  sampleOut = lg7::Sample{
    measured.milliAmps,
    measured.centiVolts,
    measured.centiWatts,
    measured.ambientLight,
    utcTimestamp,
    readingId,
    profile.streetlightId,
  };
  char checkBuf[520]{};
  return lg7::payload(sampleOut, checkBuf, sizeof(checkBuf));
}

// Non-blocking incremental ADC accumulator for boot zero-calibration (1000 samples) and
// runtime current reads (300 samples). Eliminates 150ms..2000ms blocking loops so local
// LDR sampling and GPIO26 relay switching remain responsive on every loop slice.
class IncrementalAdcAccumulator {
  uint32_t sum_ = 0;
  uint16_t collected_ = 0;
  uint16_t target_ = 300;
  float lastAverage_ = 0.0f;
  bool hasCompletedWindow_ = false;

public:
  void configure(uint16_t targetSamples) {
    target_ = targetSamples > 0 ? targetSamples : 1;
    reset();
  }

  void reset() {
    sum_ = 0;
    collected_ = 0;
  }

  // Feed one or a small slice of raw 12-bit ADC readings; returns true when a full window completes.
  bool pushSample(uint16_t rawAdc, float &completedAvgOut) {
    sum_ += static_cast<uint32_t>(rawAdc);
    collected_++;
    if (collected_ >= target_) {
      lastAverage_ = static_cast<float>(sum_) / static_cast<float>(collected_);
      hasCompletedWindow_ = true;
      completedAvgOut = lastAverage_;
      sum_ = 0;
      collected_ = 0;
      return true;
    }
    return false;
  }

  bool hasValue() const { return hasCompletedWindow_; }
  float lastAverage() const { return lastAverage_; }
  uint16_t collected() const { return collected_; }
  uint16_t target() const { return target_; }
};

// Lightweight median-of-5 ADC spike rejector for GPIO34 voltage sensing.
// Rejects single-sample ESP32 ADC / SIM800L burst glitches without delaying real fault detection.
inline float median5Adc(const uint16_t raw[5]) {
  uint16_t a[5] = {raw[0], raw[1], raw[2], raw[3], raw[4]};
  for (int i = 1; i < 5; ++i) {
    const uint16_t key = a[i];
    int j = i - 1;
    while (j >= 0 && a[j] > key) {
      a[j + 1] = a[j];
      --j;
    }
    a[j + 1] = key;
  }
  return static_cast<float>(a[2]);
}

// Permanent Maintenance Calibration Lock (default LOCKED on boot).
// Prevents accidental RAM or NVS calibration mutation during normal operation.
// Calibration edits operate strictly on an isolated draft copy inside a bounded
// unlock window (default 180 s, bounded CAL_EXTEND up to 3 extensions / 9 min max),
// requiring both GPRS and SMS to be DISARMED.
// Live calibration is NEVER altered until verified atomic NVS commit succeeds,
// after which the lock automatically re-engages.
class CalibrationMaintenanceSession {
  static constexpr uint32_t DEFAULT_UNLOCK_WINDOW_MS = 180000UL;
  static constexpr uint8_t MAX_EXTENSIONS = 3;
  bool unlocked_ = false;
  uint32_t unlockedAtMs_ = 0;
  uint32_t windowMs_ = DEFAULT_UNLOCK_WINDOW_MS;
  uint8_t extensionsUsed_ = 0;
  CalibrationProfile draft_{};
  bool draftZeroDone_ = false;
  bool draftVoltDone_ = false;
  bool draftCurrDone_ = false;

public:
  bool unlock(uint32_t nowMs, const CalibrationProfile &activeCal, bool gprsArmed, bool smsArmed, uint32_t windowMs = DEFAULT_UNLOCK_WINDOW_MS) {
    if (gprsArmed || smsArmed) return false;
    unlocked_ = true;
    unlockedAtMs_ = nowMs;
    windowMs_ = windowMs > 0 ? windowMs : DEFAULT_UNLOCK_WINDOW_MS;
    extensionsUsed_ = 0;
    draft_ = activeCal;
    draftZeroDone_ = false;
    draftVoltDone_ = false;
    draftCurrDone_ = false;
    return true;
  }

  // Bounded session renewal for multi-step multimeter measurements (max 3 renewals; never indefinite).
  bool extend(uint32_t nowMs) {
    if (!isUnlocked(nowMs)) return false;
    if (extensionsUsed_ >= MAX_EXTENSIONS) return false;
    unlockedAtMs_ = nowMs;
    extensionsUsed_++;
    return true;
  }

  uint8_t extensionsRemaining() const {
    return extensionsUsed_ >= MAX_EXTENSIONS ? 0 : static_cast<uint8_t>(MAX_EXTENSIONS - extensionsUsed_);
  }

  void lock() {
    unlocked_ = false;
    unlockedAtMs_ = 0;
    extensionsUsed_ = 0;
    draftZeroDone_ = false;
    draftVoltDone_ = false;
    draftCurrDone_ = false;
  }

  // Returns true if an active unlock window just expired and auto-relocked.
  bool service(uint32_t nowMs) {
    if (!unlocked_) return false;
    if (uint32_t(nowMs - unlockedAtMs_) >= windowMs_) {
      lock();
      return true;
    }
    return false;
  }

  bool isUnlocked(uint32_t nowMs) {
    service(nowMs);
    return unlocked_;
  }

  bool isUnlockedReadOnly() const { return unlocked_; }

  uint32_t remainingMs(uint32_t nowMs) const {
    if (!unlocked_) return 0;
    const uint32_t elapsed = uint32_t(nowMs - unlockedAtMs_);
    return elapsed >= windowMs_ ? 0 : (windowMs_ - elapsed);
  }

  CalibrationProfile &draft() { return draft_; }
  const CalibrationProfile &draft() const { return draft_; }

  void markZeroDone(float zeroMv) {
    draft_.acs712ZeroMv = zeroMv;
    draftZeroDone_ = true;
  }
  void markVoltDone(float ratio) {
    draft_.voltageDividerRatio = ratio;
    draftVoltDone_ = true;
  }
  void markCurrDone(float sensMvPerA) {
    draft_.acs712SensitivityMvPerA = sensMvPerA;
    draftCurrDone_ = true;
  }

  bool hasDraftZero() const { return draftZeroDone_; }
  bool hasDraftVolt() const { return draftVoltDone_; }
  bool hasDraftCurr() const { return draftCurrDone_; }
  bool isDraftComplete() const { return draftZeroDone_ && draftVoltDone_ && draftCurrDone_; }
};

} // namespace lg22
