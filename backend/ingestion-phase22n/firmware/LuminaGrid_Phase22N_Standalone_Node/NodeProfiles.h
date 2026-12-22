#pragma once
// Phase 22B: Four-Node Per-Board Hardware & Identity Profile Registry (OFFLINE CANDIDATE).
//
// OWNER HARDWARE CONFIRMATION (November 21, 2026):
// - Node 1's relay IN terminal is directly connected to the LDR DO terminal in hardware,
//   as shown in the owner's hardware schematic.
// - Node 1 uses RelayControlMode::HARDWARE_LDR_CONTROL:
//     * GPIO26 is left UNUSED (relayControlPin = PIN_UNCONFIGURED).
//     * No GPIO26 relay polarity verification is required in HARDWARE_LDR_CONTROL mode.
//     * ESP32 continues monitoring the LDR DO state through GPIO27.
//     * Includes post-transition electrical settling time (electricalSettlingMs = 1500 ms
//       after the 2000 ms optical debounce) before classifying power/bulb faults.
// - Node 5 is a demo database record ONLY and is permanently rejected as physical hardware.

#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include "SigningCore.h"

#ifndef LUMINAGRID_NODE_SLOT
#define LUMINAGRID_NODE_SLOT 1
#endif

namespace lg22 {

constexpr int8_t PIN_UNCONFIGURED = -1;
constexpr uint32_t BAUD_UNCONFIGURED = 0;

enum class RelayControlMode : uint8_t {
  UNCONFIGURED = 0,
  HARDWARE_LDR_CONTROL = 1, // Relay IN wired directly to LDR DO in hardware; GPIO26 unused
  ESP32_GPIO_CONTROL = 2,   // Relay driven by ESP32 GPIO output (requires verified polarity)
};

enum class RelayPolarity : uint8_t {
  UNCONFIGURED = 0,
  ACTIVE_LOW = 1,
  ACTIVE_HIGH = 2,
};

enum class ProfileStatus : uint8_t {
  OK = 0,
  INVALID_NODE_SLOT,
  INVALID_IDENTITY,
  UNCONFIGURED_GPIO,
  DUPLICATE_GPIO_CONFLICT,
  UNCONFIGURED_MODEM_BAUD,
  INVALID_CALIBRATION,
};

struct GpioMap {
  int8_t voltageAdcPin;   // ESP32 ADC1 (Node 1/2 documented: GPIO34)
  int8_t currentAdcPin;   // ESP32 ADC1 (Node 1/2 documented: GPIO35)
  int8_t ldrDigitalPin;   // Digital LDR DO monitor (Node 1/2 documented: GPIO27)
  int8_t relayControlPin; // PIN_UNCONFIGURED (-1) in HARDWARE_LDR_CONTROL mode (GPIO26 left unused)
  int8_t sim800RxPin;     // SIM800L UART2 RX (Node 1/2 documented: GPIO16)
  int8_t sim800TxPin;     // SIM800L UART2 TX (Node 1/2 documented: GPIO17)
};

struct CalibrationProfile {
  float adcReferenceVolts;       // 3.30 V (12-bit ESP32 ADC)
  uint16_t adcMaxCounts;         // 4095
  float voltageDividerRatio;     // 5.0 (preserved from LuminaGrid_Firebase_Test.ino)
  float voltageOffsetVolts;      // 0.0 V default
  float voltageFaultThresholdV;  // 3.0 V (under 3.0 V at night = POWER FAULT)
  float acs712ZeroMv;            // Theoretical ~833.333 mV (5V ACS712 + physical 20k/10k divider); human-confirmed bulb-OFF calibrated
  float acs712SensitivityMvPerA; // Provisional 61.6667 mV/A (185 mV/A * 10k/(20k+10k) = 0.0616667 V/A); benchVerified=false until measured
  float acs712NoiseFloorAmps;    // 0.00 A default (preserved raw abs delta; configurable floor)
  float currentFaultThresholdA;  // 0.50 A (under 0.50 A at night w/ voltage >= 3V = BULB FAULT)
  uint16_t zeroCalibSamples;     // 1000 samples on boot (preserved)
  uint16_t currentReadSamples;   // 300 samples per read (preserved)
  uint32_t ldrDebounceMs;        // 2000 ms optical debounce (preserved from LuminaGrid_Firebase_Test.ino)
  uint32_t electricalSettlingMs; // 1500 ms post-transition electrical settling time before fault classification
  bool ldrNightIsHigh;           // true: digital 1 = nighttime, 0 = daylight (preserved)
  bool dynamicBootZeroCalib;     // true: calibrateCurrentSensor() at setup() (preserved)
  bool benchVerified;            // false until ACS712 sensitivity is bench-confirmed on target board
};

struct TimingProfile {
  uint32_t sensorUploadIntervalMs; // Original sketch: 2000 ms (adjust for GPRS if needed)
  uint32_t heartbeatIntervalMs;    // Original sketch: 5000 ms
  uint32_t retryIntervalMs;        // Original sketch: 1000 ms
  uint32_t loopYieldMs;            // Original sketch: 10 ms
  uint32_t modemStepBudgetMs;      // Bounded per-step SIM800L budget
};

struct NodeProfile {
  uint8_t slot;                      // Physical node 1..4 ONLY (Node 5 rejected)
  const char *logicalNode;           // "node001" .. "node004"
  const char *deviceId;              // Provisioned opaque device handle
  const char *sid;                   // "1" .. "4"
  uint32_t streetlightId;            // 1 .. 4
  const char *boardModelHint;        // Documented board model or "UNVERIFIED"
  GpioMap pins;
  uint32_t sim800Baud;
  RelayControlMode relayControlMode; // HARDWARE_LDR_CONTROL on Node 1 (relay IN tied to LDR DO)
  RelayPolarity relayPolarity;       // Unused in HARDWARE_LDR_CONTROL mode
  bool relayPolarityVerified;        // Unused in HARDWARE_LDR_CONTROL mode
  CalibrationProfile calibration;
  TimingProfile timing;
  const char *cellularApn;           // Non-secret APN; empty "" blocks cellular dial fail-closed
  const char *smsRecipientRef;       // Non-secret ref only; empty "" keeps SMS disarmed
  bool sendTestSmsOnBoot;            // Preserved false (no boot SMS spam)
  const char *authKeyRef;            // Key storage ref ONLY (NEVER raw secret bytes)
  const char *keyId;                 // Provisioned key ID placeholder
  const char *keyVersion;            // Positive integer string ("1")
  bool provisional;                  // true for provisional profiles
};

inline bool isValidEsp32Gpio(int8_t pin) {
  return pin >= 0 && pin <= 39 && pin != 20 && pin != 24 && pin != 28 &&
         pin != 29 && pin != 30 && pin != 31 && !(pin >= 6 && pin <= 11);
}

inline bool isValidEsp32Adc1Pin(int8_t pin) {
  return pin >= 32 && pin <= 39;
}

inline bool isValidEsp32OutputPin(int8_t pin) {
  return isValidEsp32Gpio(pin) && pin < 34; // GPIO34..39 are input-only on ESP32
}

inline bool isSupportedModemBaud(uint32_t baud) {
  return baud == 9600 || baud == 19200 || baud == 38400 || baud == 57600 || baud == 115200;
}

inline ProfileStatus validateHardwareProfile(const NodeProfile &p) {
  if (p.slot < 1 || p.slot > 4 || p.streetlightId != p.slot) {
    return ProfileStatus::INVALID_NODE_SLOT;
  }
  if (!p.logicalNode || !p.deviceId || !p.sid || !p.authKeyRef || !p.keyId || !p.keyVersion) {
    return ProfileStatus::INVALID_IDENTITY;
  }
  char expectedLogical[8] = "node000";
  expectedLogical[6] = char('0' + p.slot);
  char expectedSid[2] = {char('0' + p.slot), 0};
  if (strcmp(p.logicalNode, expectedLogical) != 0 ||
      strcmp(p.sid, expectedSid) != 0 ||
      !lg7::identifier(p.deviceId) ||
      !lg7::identifier(p.keyId) ||
      !lg7::version(p.keyVersion) ||
      strlen(p.authKeyRef) < 4) {
    return ProfileStatus::INVALID_IDENTITY;
  }
  if (p.relayControlMode != RelayControlMode::HARDWARE_LDR_CONTROL &&
      p.relayControlMode != RelayControlMode::ESP32_GPIO_CONTROL) {
    return ProfileStatus::UNCONFIGURED_GPIO;
  }
  if (!isValidEsp32Adc1Pin(p.pins.voltageAdcPin) ||
      !isValidEsp32Adc1Pin(p.pins.currentAdcPin) ||
      !isValidEsp32Gpio(p.pins.ldrDigitalPin) ||
      !isValidEsp32Gpio(p.pins.sim800RxPin) ||
      !isValidEsp32OutputPin(p.pins.sim800TxPin)) {
    return ProfileStatus::UNCONFIGURED_GPIO;
  }
  if (p.relayControlMode == RelayControlMode::HARDWARE_LDR_CONTROL) {
    // In HARDWARE_LDR_CONTROL mode, relay IN is wired to LDR DO and GPIO26 MUST remain unused (-1).
    if (p.pins.relayControlPin != PIN_UNCONFIGURED) {
      return ProfileStatus::UNCONFIGURED_GPIO;
    }
  } else {
    if (!isValidEsp32OutputPin(p.pins.relayControlPin)) {
      return ProfileStatus::UNCONFIGURED_GPIO;
    }
  }
  const int8_t allPins[6] = {
    p.pins.voltageAdcPin, p.pins.currentAdcPin, p.pins.ldrDigitalPin,
    p.pins.relayControlPin, p.pins.sim800RxPin, p.pins.sim800TxPin,
  };
  for (int i = 0; i < 6; ++i) {
    if (allPins[i] == PIN_UNCONFIGURED) continue;
    for (int j = i + 1; j < 6; ++j) {
      if (allPins[j] == PIN_UNCONFIGURED) continue;
      if (allPins[i] == allPins[j]) return ProfileStatus::DUPLICATE_GPIO_CONFLICT;
    }
  }
  if (!isSupportedModemBaud(p.sim800Baud)) {
    return ProfileStatus::UNCONFIGURED_MODEM_BAUD;
  }
  const auto &c = p.calibration;
  if (!(c.adcReferenceVolts > 1.0f && c.adcReferenceVolts <= 5.0f) ||
      c.adcMaxCounts < 255 ||
      !(c.voltageDividerRatio > 0.0f && c.voltageDividerRatio <= 50.0f) ||
      !(c.voltageFaultThresholdV >= 0.5f && c.voltageFaultThresholdV <= 24.0f) ||
      !(c.acs712ZeroMv >= 200.0f && c.acs712ZeroMv <= 3300.0f) ||
      !(c.acs712SensitivityMvPerA >= 10.0f && c.acs712SensitivityMvPerA <= 500.0f) ||
      !(c.acs712NoiseFloorAmps >= 0.0f && c.acs712NoiseFloorAmps <= 0.5f) ||
      !(c.currentFaultThresholdA >= 0.05f && c.currentFaultThresholdA <= 5.0f) ||
      c.zeroCalibSamples < 10 || c.currentReadSamples < 1 ||
      c.ldrDebounceMs < 100 || c.ldrDebounceMs > 60000 ||
      c.electricalSettlingMs < 100 || c.electricalSettlingMs > 60000) {
    return ProfileStatus::INVALID_CALIBRATION;
  }
  return ProfileStatus::OK;
}

// In HARDWARE_LDR_CONTROL mode, the relay is switched directly by the hardware LDR DO signal,
// so no GPIO26 polarity verification is required and relay control is ready whenever the profile is valid.
inline bool relayDriveReady(const NodeProfile &p) {
  if (validateHardwareProfile(p) != ProfileStatus::OK) return false;
  if (p.relayControlMode == RelayControlMode::HARDWARE_LDR_CONTROL) {
    return p.pins.relayControlPin == PIN_UNCONFIGURED;
  }
  return p.relayControlMode == RelayControlMode::ESP32_GPIO_CONTROL &&
         p.relayPolarityVerified &&
         (p.relayPolarity == RelayPolarity::ACTIVE_LOW || p.relayPolarity == RelayPolarity::ACTIVE_HIGH);
}

inline bool cellularProfileReady(const NodeProfile &p) {
  return validateHardwareProfile(p) == ProfileStatus::OK &&
         p.cellularApn != nullptr &&
         strlen(p.cellularApn) > 0 &&
         strlen(p.cellularApn) <= 64;
}

// Calibration gate: telemetry upload requires benchVerified == true so theoretical
// provisional ACS712 sensitivity (61.6667 mV/A from 5A sensor + physical 20k/10k divider)
// is never reported as physically calibrated data before multimeter verification.
inline bool sensorCalibrationVerified(const NodeProfile &p) {
  return validateHardwareProfile(p) == ProfileStatus::OK &&
         p.calibration.benchVerified;
}

// Private SMS configuration mechanism (populated outside repo / in private NVS only).
// Valid E.164 recipient format: '+' followed by 10..15 digits. Never hardcode phone numbers.
struct PrivateSmsConfig {
  bool armed = false;
  const char *recipientE164 = "";
  bool valid() const {
    if (!armed || !recipientE164) return false;
    const size_t n = strlen(recipientE164);
    if (n < 11 || n > 16 || recipientE164[0] != '+') return false;
    for (size_t i = 1; i < n; ++i) {
      if (recipientE164[i] < '0' || recipientE164[i] > '9') return false;
    }
    return true;
  }
};

inline bool smsAlertsReady(const NodeProfile &p) {
  return validateHardwareProfile(p) == ProfileStatus::OK &&
         p.smsRecipientRef != nullptr &&
         strlen(p.smsRecipientRef) > 0;
}

// Node 1 profile:
// - Owner confirmed relay IN is wired directly to LDR DO -> RelayControlMode::HARDWARE_LDR_CONTROL.
// - GPIO26 is left UNUSED (PIN_UNCONFIGURED).
// - ESP32 monitors LDR DO on GPIO27, voltage on GPIO34, current on GPIO35, SIM800L on GPIO16/17.
// - Owner physically verified de-energized ACS712 5A (185 mV/A nominal, 5V VCC) with REVERSED
//   divider relative to original schematic: 20k (OUT->GPIO35) / 10k (GPIO35->GND):
//     * Theoretical divider factor: 10k / (20k + 10k) = 0.333333
//     * Theoretical GPIO35 sensitivity: 61.6667 mV/A (0.0616667 V/A) — PROVISIONAL ONLY (benchVerified = false)
//     * Theoretical zero-current voltage at 5V supply: 833.333 mV (~0.833 V)
// - 2000 ms optical debounce + 1500 ms post-transition electrical settling time before fault classification.
inline NodeProfile node1ProvisionalProfile() {
  return NodeProfile{
    1, "node001", "lg22-node001", "1", 1,
    "ESP32-D0WD-V3 rev 3.1 (4 MiB)",
    GpioMap{34, 35, 27, PIN_UNCONFIGURED, 16, 17},
    9600,
    RelayControlMode::HARDWARE_LDR_CONTROL,
    RelayPolarity::UNCONFIGURED,
    false,
    CalibrationProfile{
      3.30f, 4095, 5.0f, 0.0f, 3.0f,
      833.333f, 61.6667f, 0.0f, 0.50f, // Provisional ACS712 5A + physical 20k/10k divider (benchVerified=false)
      1000, 300, 2000, 1500, true, true, false,
    },
    TimingProfile{2000, 5000, 1000, 10, 2500},
    "internet", // Documented Smart carrier APN (empty user/pass)
    "",         // Recipient kept out of repo; SMS disarmed until configured privately
    false,      // SEND_TEST_SMS_ON_BOOT = false preserved
    "nvs:lg22/node001/hmac_v1",
    "k_node001_v1",
    "1",
    true,
  };
}

// Node 2 profile (Phase 60A owner-confirmed hardware):
// - Identical GPIOs to Node 1: V=GPIO34, I=GPIO35, LDR=GPIO27, SIM800L RX/TX=GPIO16/17, GPIO26 unused.
// - Relay IN wired directly to LDR DO -> RelayControlMode::HARDWARE_LDR_CONTROL.
// - SIM800L UART baud = 115200 (physically verified during commissioning), Smart carrier APN = "internet".
// - ACS712 5A (185 mV/A @ 5V VCC, 2500 mV zero) with 10k/20k voltage divider:
//     * Nominal 10k (OUT->GPIO35) / 20k (GPIO35->GND) divider factor = 20k / 30k = 0.666667
//     * Nominal zero = 1666.667 mV, nominal sensitivity = 123.3333 mV/A (PROVISIONAL ONLY; benchVerified = false)
//     * Actual divider orientation & coefficients MUST be bench-calibrated on Node 2 via DIAG RAW + CAL_ZERO/CAL_VOLT/CAL_CURR/SAVE_CAL.
inline NodeProfile node2ProvisionalProfile() {
  return NodeProfile{
    2, "node002", "lg22-node002", "2", 2,
    "Node 2 ESP32 + SIM800L (Phase 60A hardware-confirmed)",
    GpioMap{34, 35, 27, PIN_UNCONFIGURED, 16, 17},
    115200,
    RelayControlMode::HARDWARE_LDR_CONTROL,
    RelayPolarity::UNCONFIGURED,
    false,
    CalibrationProfile{
      3.30f, 4095, 5.0f, 0.0f, 3.0f,
      1666.667f, 123.3333f, 0.0f, 0.50f, // Nominal ACS712 5A + 10k/20k divider (benchVerified=false)
      1000, 300, 2000, 1500, true, true, false,
    },
    TimingProfile{2000, 5000, 1000, 10, 2500},
    "internet", // Verified Smart carrier APN (subject to physical connectivity verification on Node 2)
    "",         // Recipient kept out of repo; SMS disarmed until configured privately in NVS
    false,      // SEND_TEST_SMS_ON_BOOT = false preserved
    "nvs:lg22/node002/hmac_v1",
    "k_node002_v1",
    "1",
    true,
  };
}

// Node 3 profile (NODE3-SECURE-FIRMWARE-COMMISSIONING-20261129):
// Confirmed ESP32-D0WDQ6 rev 1.0 (4 MiB, MAC 30:ae:a4:5c:31:a4), HARDWARE_LDR_CONTROL,
// GPIO 34/35/27/16/17, SIM800L 9600, ACS712 5A + 20k/10k divider. NVS holds bench calibration & APN.
inline NodeProfile node3ProvisionalProfile() {
  return NodeProfile{
    3, "node003", "lg22-node003", "3", 3,
    "ESP32-D0WDQ6 rev 1.0 (4 MiB, MAC 30:ae:a4:5c:31:a4)",
    GpioMap{34, 35, 27, PIN_UNCONFIGURED, 16, 17},
    9600,
    RelayControlMode::HARDWARE_LDR_CONTROL,
    RelayPolarity::UNCONFIGURED,
    false,
    CalibrationProfile{
      3.30f, 4095, 5.0f, 0.0f, 3.0f,
      833.333f, 61.6667f, 0.0f, 0.50f,
      1000, 300, 2000, 1500, true, true, false,
    },
    TimingProfile{2000, 5000, 1000, 10, 2500},
    "", "", false,
    "nvs:lg22/node003/hmac_v1", "k_node003_v1", "1", true,
  };
}

// Node 4 profile (NODE4-SECURE-FIRMWARE-COMMISSIONING-20261129):
// Confirmed Node 4 ESP32 (4 MiB, MAC 20:50:0d:4e:21:18), HARDWARE_LDR_CONTROL,
// GPIO 34/35/27/16/17, SIM800L 9600, ACS712 5A + 20k/10k divider. NVS holds bench calibration & APN.
inline NodeProfile node4ProvisionalProfile() {
  return NodeProfile{
    4, "node004", "lg22-node004", "4", 4,
    "Node 4 ESP32 (4 MiB, MAC 20:50:0d:4e:21:18)",
    GpioMap{34, 35, 27, PIN_UNCONFIGURED, 16, 17},
    9600,
    RelayControlMode::HARDWARE_LDR_CONTROL,
    RelayPolarity::UNCONFIGURED,
    false,
    CalibrationProfile{
      3.30f, 4095, 5.0f, 0.0f, 3.0f,
      833.333f, 61.6667f, 0.0f, 0.50f,
      1000, 300, 2000, 1500, true, true, false,
    },
    TimingProfile{2000, 5000, 1000, 10, 2500},
    "", "", false,
    "nvs:lg22/node004/hmac_v1", "k_node004_v1", "1", true,
  };
}

// Preserved unconfigured sentinel for invalid/demo slot testing (e.g. Slot 5).
inline NodeProfile unconfiguredSentinelProfile(uint8_t slot) {
  return NodeProfile{
    slot, "unconfigured", "lg22-unconfigured", "0", 0,
    "UNVERIFIED",
    GpioMap{PIN_UNCONFIGURED, PIN_UNCONFIGURED, PIN_UNCONFIGURED, PIN_UNCONFIGURED, PIN_UNCONFIGURED, PIN_UNCONFIGURED},
    BAUD_UNCONFIGURED,
    RelayControlMode::UNCONFIGURED,
    RelayPolarity::UNCONFIGURED,
    false,
    CalibrationProfile{0.0f, 0, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0, 0, 0, 0, true, false, false},
    TimingProfile{2000, 5000, 1000, 10, 2500},
    "", "", false,
    "", "", "1", false,
  };
}

inline NodeProfile profileForSlot(uint8_t slot) {
  switch (slot) {
    case 1: return node1ProvisionalProfile();
    case 2: return node2ProvisionalProfile();
    case 3: return node3ProvisionalProfile();
    case 4: return node4ProvisionalProfile();
    default: return unconfiguredSentinelProfile(slot);
  }
}

inline const char *profileStatusText(ProfileStatus s) {
  switch (s) {
    case ProfileStatus::OK: return "ok";
    case ProfileStatus::INVALID_NODE_SLOT: return "invalid_node_slot";
    case ProfileStatus::INVALID_IDENTITY: return "invalid_identity";
    case ProfileStatus::UNCONFIGURED_GPIO: return "unconfigured_gpio";
    case ProfileStatus::DUPLICATE_GPIO_CONFLICT: return "duplicate_gpio_conflict";
    case ProfileStatus::UNCONFIGURED_MODEM_BAUD: return "unconfigured_modem_baud";
    case ProfileStatus::INVALID_CALIBRATION: return "invalid_calibration";
  }
  return "unknown";
}

} // namespace lg22

#if !defined(LUMINAGRID_NATIVE_TEST_HOST)
#if LUMINAGRID_NODE_SLOT == 1 || LUMINAGRID_NODE_SLOT == 2 || LUMINAGRID_NODE_SLOT == 3 || LUMINAGRID_NODE_SLOT == 4
// All 4 physically confirmed LuminaGrid nodes (SIDs 1..4) compile offline with per-node identity,
// HARDWARE_LDR_CONTROL, calibration lock default LOCKED, and upload/SMS disarmed by default.
#else
#error "Phase 22B fail-closed: LUMINAGRID_NODE_SLOT must be 1, 2, 3, or 4 (Node 5 is a demo database record only, not physical hardware)."
#endif
#endif
