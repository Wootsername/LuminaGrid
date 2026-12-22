#pragma once
// Phase 22E: eFuse-Calibrated Millivolt Sensor Acquisition, Human-Confirmed Bulb-OFF Zero Calibration,
// and Saturation / Bounds Protection.
//
// Calibrated ADC conversion (ESP32-D0WD-V3 Arduino core 3.3.12 analogReadMilliVolts() / ESP-IDF line fitting):
// - Zero pseudo-millivolt (raw / 4095.0 * 3300.0) conversion anywhere in Phase 22E.
// - Voltage (GPIO34): (voltagePinMv / 1000.0) * voltageDividerRatio + voltageOffsetVolts
//   (0.0 mV remains valid so 0 V power loss triggers FAULT_LOW_VOLTAGE; >= 3100 mV rejected as ADC_SATURATED.)
// - ACS712 zero calibration (GPIO35): 1000-sample average of calibrated pin mV (human-confirmed bulb OFF)
//   (Node 1 provisional theoretical reference for ACS712 5A + 10k OUT->GPIO35 / 20k GPIO35->GND divider:
//    divider = 2/3, sensitivity = 185 * 2/3 = 123.333 mV/A, nominal zero = 1666.67 mV at 5.00 V VCC;
//    benchVerified remains false until physically verified with a multimeter.)
// - ACS712 current read (GPIO35): abs(currentPinMv - acs712ZeroMv) / acs712SensitivityMvPerA
//   (< 200 mV or >= 3100 mV rejected as ADC_SATURATED to catch shorted/open/saturated sensor or ADC read failure.)
// - light_status: "ON" iff voltage >= 3.00 V && current >= 0.500 A else "OFF"
// Adds bounds/NaN/saturation guards for Phase 7 canonical payload compliance.

#include <stdint.h>
#include <math.h>
#include "NodeProfiles.h"
#include "SigningCore.h"

namespace lg22 {

constexpr float ADC_MAX_VALID_MV = 3300.0f;
constexpr float ADC_SATURATION_MV = 3100.0f;       // ESP32 ADC_11db clips/saturates near ~3100..3150 mV
constexpr float ACS712_MIN_VALID_PIN_MV = 200.0f;  // <200 mV indicates open/shorted-to-GND pin or ADC read error

enum class SensorError : uint8_t {
  OK = 0,
  INVALID_CALIBRATION,
  ADC_OUT_OF_RANGE,
  ADC_SATURATED,
  VOLTAGE_OUT_OF_BOUNDS,
  CURRENT_OUT_OF_BOUNDS,
  POWER_OUT_OF_BOUNDS,
  LDR_INVALID,
  NAN_VALUE,
};

struct RawSensorInput {
  float voltagePinMv;    // Calibrated GPIO34 pin voltage in mV (0.0 .. < 3100.0 mV)
  float currentPinMv;    // Calibrated GPIO35 pin voltage in mV (200.0 .. < 3100.0 mV, 300-sample average)
  uint8_t ldrDigitalRaw; // 0 (LOW) or 1 (HIGH)
};

struct MeasuredTelemetry {
  uint32_t centiVolts;  // 0..3000 (0.00V .. 30.00V)
  uint32_t milliAmps;   // 0..10000 (0.000A .. 10.000A)
  uint32_t centiWatts;  // 0..30000 (0.00W .. 300.00W, instantaneous watts)
  uint8_t ambientLight; // 0 = daylight, 1 = nighttime
  bool lightOn;         // voltage >= voltageFaultThresholdV && current >= currentFaultThresholdA
};

// Validates a 1000-sample averaged calibrated GPIO35 zero reading (already in calibrated physical mV).
// Rejects NaN, out-of-range, shorted-to-GND (<200 mV), or saturated/shorted-to-3.3V (>=3100 mV) readings.
inline bool computeBootZeroMv(
    float avgZeroPinMv,
    const CalibrationProfile &cal,
    float &zeroMvOut) {
  (void)cal;
  if (!isfinite(avgZeroPinMv) ||
      avgZeroPinMv < ACS712_MIN_VALID_PIN_MV ||
      avgZeroPinMv >= ADC_SATURATION_MV) {
    return false;
  }
  zeroMvOut = avgZeroPinMv;
  return true;
}

inline SensorError acquireAndValidate(
    const CalibrationProfile &cal,
    const RawSensorInput &raw,
    MeasuredTelemetry &out) {
  out = MeasuredTelemetry{0, 0, 0, 0, false};

  if (!(cal.voltageDividerRatio > 0.0f && cal.voltageDividerRatio <= 50.0f) ||
      !(cal.acs712ZeroMv >= ACS712_MIN_VALID_PIN_MV && cal.acs712ZeroMv < ADC_SATURATION_MV) ||
      !(cal.acs712SensitivityMvPerA >= 10.0f && cal.acs712SensitivityMvPerA <= 500.0f)) {
    return SensorError::INVALID_CALIBRATION;
  }
  if (!isfinite(raw.voltagePinMv) || !isfinite(raw.currentPinMv)) {
    return SensorError::NAN_VALUE;
  }
  if (raw.voltagePinMv < 0.0f || raw.voltagePinMv > ADC_MAX_VALID_MV ||
      raw.currentPinMv < 0.0f || raw.currentPinMv > ADC_MAX_VALID_MV) {
    return SensorError::ADC_OUT_OF_RANGE;
  }
  // Saturation / open-short checks:
  // - GPIO34 voltagePinMv == 0.0 mV is intentionally allowed (0 V supply loss -> FAULT_LOW_VOLTAGE),
  //   but >= 3100 mV indicates ESP32 ADC_11db saturation.
  // - GPIO35 currentPinMv < 200 mV (shorted/open or analogReadMilliVolts() error=0) or >= 3100 mV
  //   (saturated/shorted to 3.3V) is rejected fail-closed.
  if (raw.voltagePinMv >= ADC_SATURATION_MV ||
      raw.currentPinMv < ACS712_MIN_VALID_PIN_MV ||
      raw.currentPinMv >= ADC_SATURATION_MV) {
    return SensorError::ADC_SATURATED;
  }
  if (raw.ldrDigitalRaw > 1) {
    return SensorError::LDR_INVALID;
  }

  // Voltage divider conversion in calibrated physical volts (mV / 1000.0)
  const float vPinVolts = raw.voltagePinMv / 1000.0f;
  const float voltage = (vPinVolts * cal.voltageDividerRatio) + cal.voltageOffsetVolts;
  if (!isfinite(voltage)) return SensorError::NAN_VALUE;
  if (voltage < -0.25f || voltage > 30.0f) return SensorError::VOLTAGE_OUT_OF_BOUNDS;
  const float clampedVoltage = voltage < 0.0f ? 0.0f : voltage;

  // ACS712 current conversion in calibrated physical millivolts
  float current = fabsf(raw.currentPinMv - cal.acs712ZeroMv) / cal.acs712SensitivityMvPerA;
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

// Non-blocking incremental calibrated-millivolt accumulator for boot zero-calibration (1000 samples),
// runtime current reads (300 samples), and synchronized runtime voltage reads (15 samples).
// Eliminates blocking loops so local LDR sampling remains responsive on every loop slice.
class IncrementalAdcAccumulator {
  uint64_t sum_ = 0;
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

  // Feed one calibrated millivolt reading (from analogReadMilliVolts); returns true when window completes.
  bool pushSample(uint32_t sampleMv, float &completedAvgOut) {
    sum_ += static_cast<uint64_t>(sampleMv);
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
