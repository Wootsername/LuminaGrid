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

} // namespace lg22
