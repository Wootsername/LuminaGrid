#pragma once
// Phase 22B: Standalone Local LDR Debounce, Post-Transition Electrical Settling Guard,
// 4-State Fault Detector, SMS Transition Rules, and HARDWARE_LDR_CONTROL Relay Tracker.
//
// OWNER HARDWARE CONFIRMATION (November 21, 2026):
// 1. Node 1's relay IN terminal is directly wired to the LDR DO terminal in hardware
//    (RelayControlMode::HARDWARE_LDR_CONTROL).
// 2. GPIO26 is left completely UNUSED (zero pinMode/digitalWrite operations).
// 3. ESP32 monitors the LDR DO signal on GPIO27.
// 4. After an LDR transition completes its 2000 ms optical debounce, an additional
//    post-transition electrical settling window (electricalSettlingMs = 1500 ms default)
//    allows the hardware relay contacts, 12V lamp filament inrush, and 300-sample ACS712
//    current averaging window to settle before classifying POWER_FAULT or BULB_FAULT.

#include <stdint.h>
#include <stdio.h>
#include "NodeProfiles.h"
#include "SensorCalibration.h"

namespace lg22 {

enum class StreetlightStatus : uint8_t {
  DAYLIGHT = 0,
  NORMAL,
  POWER_FAULT,
  BULB_FAULT,
};

inline const char *streetlightStatusName(StreetlightStatus s) {
  switch (s) {
    case StreetlightStatus::DAYLIGHT: return "DAYLIGHT";
    case StreetlightStatus::NORMAL: return "NIGHT - NORMAL";
    case StreetlightStatus::POWER_FAULT: return "POWER FAULT";
    case StreetlightStatus::BULB_FAULT: return "BULB FAULT";
  }
  return "UNKNOWN";
}

class RelayHardware {
public:
  virtual void configureOutputPin() = 0;
  virtual void writeRelayPin(bool logicHigh) = 0;
  virtual ~RelayHardware() {}
};

enum class SmsAlertCategory : uint8_t {
  GENERAL = 0,
  POWER_FAULT = 1,
  BULB_FAULT = 2,
  RESTORED = 3,
};

class SmsAlertSink {
public:
  virtual bool sendAlertSms(const char *message) = 0;
  virtual bool sendCategorizedAlertSms(SmsAlertCategory /*category*/, const char *message) {
    return sendAlertSms(message);
  }
  virtual ~SmsAlertSink() {}
};

// Preserves original updateLdrState() optical debounce (default 2000 ms) AND tracks
// post-transition electrical settling time (default 1500 ms) for HARDWARE_LDR_CONTROL.
class LdrDebouncer {
  uint32_t debounceMs_ = 2000;
  uint32_t settlingMs_ = 1500;
  int8_t stableState_ = -1;
  int8_t lastRawState_ = -1;
  uint32_t lastChangeMs_ = 0;
  uint32_t lastStableFlipMs_ = 0;
  bool hasFlipped_ = false;
  bool justFlipped_ = false;

public:
  void begin(
      uint8_t initialAmbient,
      uint32_t nowMs,
      uint32_t debounceMs = 2000,
      uint32_t electricalSettlingMs = 1500) {
    debounceMs_ = debounceMs;
    settlingMs_ = electricalSettlingMs;
    const int8_t clamped = initialAmbient > 0 ? 1 : 0;
    stableState_ = clamped;
    lastRawState_ = clamped;
    lastChangeMs_ = nowMs;
    lastStableFlipMs_ = nowMs;
    hasFlipped_ = false;
    justFlipped_ = false;
  }

  uint8_t update(
      uint8_t rawAmbient,
      uint32_t nowMs,
      bool &transitioningOut,
      bool &electricalSettlingOut) {
    justFlipped_ = false;
    const int8_t raw = rawAmbient > 0 ? 1 : 0;
    if (stableState_ < 0) {
      begin(static_cast<uint8_t>(raw), nowMs, debounceMs_, settlingMs_);
      transitioningOut = false;
      electricalSettlingOut = false;
      return static_cast<uint8_t>(stableState_);
    }
    if (raw != lastRawState_) {
      lastRawState_ = raw;
      lastChangeMs_ = nowMs;
    }
    if (raw != stableState_ && uint32_t(nowMs - lastChangeMs_) >= debounceMs_) {
      stableState_ = raw;
      lastStableFlipMs_ = nowMs;
      hasFlipped_ = true;
      justFlipped_ = true;
    }
    transitioningOut = (raw != stableState_);
    electricalSettlingOut =
        hasFlipped_ && (settlingMs_ > 0) && (uint32_t(nowMs - lastStableFlipMs_) < settlingMs_);
    return static_cast<uint8_t>(stableState_);
  }

  // Backward-compatible 3-argument overload: sets transitioningOut = true while either
  // optically debouncing OR electrically settling after a transition.
  uint8_t update(uint8_t rawAmbient, uint32_t nowMs, bool &transitioningOut) {
    bool optical = false;
    bool settling = false;
    const uint8_t st = update(rawAmbient, nowMs, optical, settling);
    transitioningOut = optical;
    return st;
  }

  bool isElectricallySettling(uint32_t nowMs) const {
    return hasFlipped_ && (settlingMs_ > 0) && (uint32_t(nowMs - lastStableFlipMs_) < settlingMs_);
  }

  bool justTransitionedStableState() const { return justFlipped_; }
  uint8_t stableState() const { return stableState_ > 0 ? 1 : 0; }
};

// Preserves exact determineStatus() & sendStatusAlert() rules from LuminaGrid_Firebase_Test.ino,
// plus post-transition electrical settling hold so hardware LDR -> relay switching transients
// never cause false POWER_FAULT or BULB_FAULT classification.
class LocalFaultAndSmsMonitor {
  StreetlightStatus previousStatus_ = StreetlightStatus::DAYLIGHT;
  uint32_t alertsTriggered_ = 0;

public:
  void reset(StreetlightStatus initial = StreetlightStatus::DAYLIGHT) {
    previousStatus_ = initial;
    alertsTriggered_ = 0;
  }

  StreetlightStatus evaluate(
      uint8_t stableLdr,
      bool ldrTransitioning,
      const MeasuredTelemetry &measured,
      const CalibrationProfile &cal,
      bool electricalSettling = false) const {
    if (ldrTransitioning || electricalSettling) {
      return previousStatus_;
    }
    if (stableLdr == 0) {
      return StreetlightStatus::DAYLIGHT;
    }
    const uint32_t vThreshCv = static_cast<uint32_t>(lroundf(cal.voltageFaultThresholdV * 100.0f));
    const uint32_t iThreshMa = static_cast<uint32_t>(lroundf(cal.currentFaultThresholdA * 1000.0f));
    if (measured.centiVolts < vThreshCv) {
      return StreetlightStatus::POWER_FAULT;
    }
    if (measured.milliAmps < iThreshMa) {
      return StreetlightStatus::BULB_FAULT;
    }
    return StreetlightStatus::NORMAL;
  }

  // Processes status transitions and invokes sink ONLY on fault entry or post-fault restoration.
  // Returns true if an SMS alert was triggered.
  bool processTransition(
      StreetlightStatus currentStatus,
      const MeasuredTelemetry &measured,
      bool smsEnabled,
      SmsAlertSink *sink,
      const char *sid = nullptr) {
    if (currentStatus == previousStatus_) return false;

    const StreetlightStatus prev = previousStatus_;
    previousStatus_ = currentStatus;

    const bool enteredFault =
        (currentStatus == StreetlightStatus::POWER_FAULT || currentStatus == StreetlightStatus::BULB_FAULT);
    const bool restoredFromFault =
        (currentStatus == StreetlightStatus::NORMAL &&
         (prev == StreetlightStatus::POWER_FAULT || prev == StreetlightStatus::BULB_FAULT));

    if (!enteredFault && !restoredFromFault) {
      // Preserved original rules:
      // DAYLIGHT -> NORMAL = no SMS; NORMAL -> DAYLIGHT = no SMS; FAULT -> DAYLIGHT = no SMS.
      return false;
    }

    alertsTriggered_++;
    if (!smsEnabled || !sink) return false;

    char msg[200]{};
    const double v = static_cast<double>(measured.centiVolts) / 100.0;
    const double i = static_cast<double>(measured.milliAmps) / 1000.0;
    SmsAlertCategory category = SmsAlertCategory::GENERAL;
    const char *heading = "LUMINAGRID";
    const char *label = "STREETLIGHT RESTORED";
    if (currentStatus == StreetlightStatus::POWER_FAULT) {
      category = SmsAlertCategory::POWER_FAULT;
      heading = "LUMINAGRID ALERT";
      label = "POWER FAULT";
    } else if (currentStatus == StreetlightStatus::BULB_FAULT) {
      category = SmsAlertCategory::BULB_FAULT;
      heading = "LUMINAGRID ALERT";
      label = "BULB FAULT";
    } else {
      category = SmsAlertCategory::RESTORED;
    }
    if (sid && sid[0]) {
      snprintf(msg, sizeof(msg),
               "%s\n%s\nPole: P-00%s\nVoltage: %.2f V\nCurrent: %.2f A",
               heading, label, sid, v, i);
    } else {
      snprintf(msg, sizeof(msg),
               "%s\n%s\nVoltage: %.2f V\nCurrent: %.2f A",
               heading, label, v, i);
    }
    return sink->sendCategorizedAlertSms(category, msg);
  }

  StreetlightStatus status() const { return previousStatus_; }
  uint32_t alertsTriggered() const { return alertsTriggered_; }
};

// Relay controller supporting both:
// - RelayControlMode::HARDWARE_LDR_CONTROL (Node 1 default: relay IN wired directly to LDR DO,
//   GPIO26 left completely unused, no polarity verification required).
// - RelayControlMode::ESP32_GPIO_CONTROL (optional software GPIO drive when explicitly configured).
class LocalRelayController {
  RelayControlMode mode_ = RelayControlMode::UNCONFIGURED;
  RelayPolarity polarity_ = RelayPolarity::UNCONFIGURED;
  bool gpioDriveEnabled_ = false;
  bool lampEnergized_ = false;
  uint32_t transitionCount_ = 0;

  bool logicLevelForLamp(bool energized) const {
    return polarity_ == RelayPolarity::ACTIVE_LOW ? !energized : energized;
  }

public:
  bool begin(
      RelayControlMode mode,
      RelayPolarity polarity,
      bool polarityVerified,
      RelayHardware &hw) {
    mode_ = mode;
    polarity_ = polarity;
    lampEnergized_ = false;
    transitionCount_ = 0;

    if (mode_ == RelayControlMode::HARDWARE_LDR_CONTROL) {
      // Hardware LDR DO directly drives relay IN; leave GPIO26 completely untouched!
      gpioDriveEnabled_ = false;
      return true;
    }

    gpioDriveEnabled_ =
        (mode_ == RelayControlMode::ESP32_GPIO_CONTROL) &&
        polarityVerified &&
        (polarity == RelayPolarity::ACTIVE_LOW || polarity == RelayPolarity::ACTIVE_HIGH);
    if (gpioDriveEnabled_) {
      hw.configureOutputPin();
      hw.writeRelayPin(logicLevelForLamp(false));
    }
    return gpioDriveEnabled_;
  }

  // Backward-compatible overload for ESP32_GPIO_CONTROL tests.
  bool begin(RelayPolarity polarity, bool polarityVerified, RelayHardware &hw) {
    return begin(RelayControlMode::ESP32_GPIO_CONTROL, polarity, polarityVerified, hw);
  }

  bool applyStableAmbient(uint8_t stableAmbient, RelayHardware &hw) {
    if (stableAmbient > 1) return false;
    if (mode_ == RelayControlMode::HARDWARE_LDR_CONTROL) {
      // Passively track expected hardware relay state from GPIO27 LDR DO without touching GPIO26.
      const bool desired = (stableAmbient == 1);
      if (desired != lampEnergized_) {
        lampEnergized_ = desired;
        transitionCount_++;
      }
      return true;
    }
    if (!gpioDriveEnabled_) return false;
    const bool desired = (stableAmbient == 1);
    if (desired != lampEnergized_) {
      lampEnergized_ = desired;
      transitionCount_++;
      hw.writeRelayPin(logicLevelForLamp(lampEnergized_));
    }
    return true;
  }

  RelayControlMode mode() const { return mode_; }
  bool isHardwareLdrControlled() const { return mode_ == RelayControlMode::HARDWARE_LDR_CONTROL; }
  bool isGpioDriven() const { return gpioDriveEnabled_; }
  bool isRelayEnabled() const {
    return mode_ == RelayControlMode::HARDWARE_LDR_CONTROL || gpioDriveEnabled_;
  }
  bool isLampEnergized() const { return lampEnergized_; }
  uint32_t transitionCount() const { return transitionCount_; }
};

} // namespace lg22
