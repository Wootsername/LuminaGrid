#pragma once
// Phase 22D: Private Runtime Configuration Loader, Independent Stage Activation Controls,
// and Multimeter Serial-Monitor Calibration Math (ZERO Secrets in Repo).
//
// Supports loading private runtime configuration (from ESP32 NVS Preferences "lg22_cfg"
// on hardware, or an in-memory ConfigKeyValueStore in offline native tests) for:
//   1. HMAC key (32 bytes / 64 hex chars, never echoed to Serial logs)
//   2. HTTPS endpoint (host + allowedHost, validated by lg8::Endpoint::valid())
//   3. TLS trust anchor (root CA PEM + 64-hex DER SHA-256)
//   4. Cellular APN override
//   5. SMS recipient (E.164 '+' + 10..15 digits, never echoed to Serial logs)
//   6. Physically verified calibration (voltage divider ratio, bulb-OFF ACS712 zero mV,
//      ACS712 sensitivity mV/A, benchVerified flag)
//
// Also implements 3 independent activation controls (ALL default false):
//   - localDiagnosticsEnabled (Stage 1: serial diagnostics & multimeter calibration)
//   - smsAlertsEnabled        (Stage 2: SIM800L non-blocking SMS alerts)
//   - gprsTelemetryEnabled    (Stage 3: SIM800L GPRS + TLS 1.2 + Phase 7 HMAC telemetry)

#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <math.h>
#include "NodeProfiles.h"
#include "ClientCore.h"

namespace lg22 {

// Portable key-value storage abstraction (ESP32 Preferences NVS in .ino; in-memory map in native tests).
class ConfigKeyValueStore {
public:
  virtual bool readString(const char *key, char *outBuf, size_t outCap) const = 0;
  virtual bool readBool(const char *key, bool defaultVal) const = 0;
  virtual bool readFloat(const char *key, float &outVal) const = 0;
  virtual bool writeString(const char *key, const char *val) = 0;
  virtual bool writeBool(const char *key, bool val) = 0;
  virtual bool writeFloat(const char *key, float val) = 0;
  virtual ~ConfigKeyValueStore() {}
};

// Independent stage activation flags (ALL default false for safe staged deployment).
struct FeatureFlags {
  bool localDiagnosticsEnabled = false;
  bool smsAlertsEnabled = false;
  bool gprsTelemetryEnabled = false;
};

// Complete runtime private configuration loaded from NVS (zero hardcoded secrets).
struct PrivateRuntimeConfig {
  FeatureFlags flags{};

  uint8_t hmacKey[32]{};
  bool hasHmacKey = false;

  char endpointHost[128]{};
  char endpointAllowedHost[128]{};
  char rootCaPem[2048]{};
  char rootCaSha256[65]{};
  lg8::Endpoint endpoint{};

  char apn[65]{};
  bool hasCustomApn = false;

  char smsRecipientE164[20]{};
  PrivateSmsConfig smsConfig{};

  bool hasVerifiedCalibration = false;

  void reset() {
    flags = FeatureFlags{};
    memset(hmacKey, 0, sizeof(hmacKey));
    hasHmacKey = false;
    endpointHost[0] = 0;
    endpointAllowedHost[0] = 0;
    rootCaPem[0] = 0;
    rootCaSha256[0] = 0;
    endpoint = lg8::Endpoint{};
    endpoint.host = "";
    endpoint.allowedHost = "";
    endpoint.audience = lg7::audience;
    endpoint.rootPem = "";
    endpoint.rootSha256 = "";
    endpoint.approved = false;
    apn[0] = 0;
    hasCustomApn = false;
    smsRecipientE164[0] = 0;
    smsConfig = PrivateSmsConfig{false, ""};
    hasVerifiedCalibration = false;
  }

  bool isSmsStageReady() const {
    return flags.smsAlertsEnabled && smsConfig.valid();
  }

  bool isGprsStageReady(const NodeProfile &profile) const {
    return flags.gprsTelemetryEnabled &&
           hasHmacKey &&
           endpoint.valid() &&
           cellularProfileReady(profile) &&
           sensorCalibrationVerified(profile);
  }
};

inline int hexNibble(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
  return -1;
}

inline bool decodeHex32(const char *hexStr, uint8_t out[32]) {
  if (!hexStr || !out || strlen(hexStr) != 64) return false;
  for (size_t i = 0; i < 32; ++i) {
    const int hi = hexNibble(hexStr[i * 2]);
    const int lo = hexNibble(hexStr[i * 2 + 1]);
    if (hi < 0 || lo < 0) return false;
    out[i] = static_cast<uint8_t>((hi << 4) | lo);
  }
  return true;
}

// Loads all 6 private configuration elements and 3 independent feature flags from NVS/store.
// Fails closed on any missing, malformed, or forbidden (e.g. production Firebase URL) value.
inline void loadPrivateRuntimeConfig(
    const ConfigKeyValueStore &store,
    NodeProfile &profile,
    PrivateRuntimeConfig &cfg) {
  cfg.reset();

  // 1. Independent stage activation controls (ALL default false).
  cfg.flags.localDiagnosticsEnabled = store.readBool("flag_diag", false);
  cfg.flags.smsAlertsEnabled = store.readBool("flag_sms", false);
  cfg.flags.gprsTelemetryEnabled = store.readBool("flag_gprs", false);

  // 2. Private 32-byte Phase 7 HMAC secret (64 hex chars).
  char hmacHex[80]{};
  if (store.readString("hmac_key_hex", hmacHex, sizeof(hmacHex))) {
    cfg.hasHmacKey = decodeHex32(hmacHex, cfg.hmacKey);
    memset(hmacHex, 0, sizeof(hmacHex));
  }

  // 3. Private HTTPS ingestion endpoint & TLS trust anchor (PEM + DER SHA-256).
  const bool hasHost = store.readString("ep_host", cfg.endpointHost, sizeof(cfg.endpointHost));
  const bool hasAllowed = store.readString("ep_allowed", cfg.endpointAllowedHost, sizeof(cfg.endpointAllowedHost));
  const bool hasPem = store.readString("ca_pem", cfg.rootCaPem, sizeof(cfg.rootCaPem));
  const bool hasSha = store.readString("ca_sha256", cfg.rootCaSha256, sizeof(cfg.rootCaSha256));
  const bool epApproved = store.readBool("ep_approved", false);
  if (hasHost && hasAllowed && hasPem && hasSha && epApproved) {
    cfg.endpoint.host = cfg.endpointHost;
    cfg.endpoint.allowedHost = cfg.endpointAllowedHost;
    cfg.endpoint.audience = lg7::audience;
    cfg.endpoint.rootPem = cfg.rootCaPem;
    cfg.endpoint.rootSha256 = cfg.rootCaSha256;
    cfg.endpoint.approved = true;
    if (!cfg.endpoint.valid()) {
      cfg.endpoint.approved = false;
    }
  }

  // 4. Cellular APN override.
  if (store.readString("apn", cfg.apn, sizeof(cfg.apn)) && strlen(cfg.apn) > 0 && strlen(cfg.apn) <= 64) {
    cfg.hasCustomApn = true;
    profile.cellularApn = cfg.apn;
  }

  // 5. Private SMS recipient (E.164 format; armed ONLY when flag_sms == true AND valid E.164).
  if (store.readString("sms_to", cfg.smsRecipientE164, sizeof(cfg.smsRecipientE164))) {
    PrivateSmsConfig candidate{cfg.flags.smsAlertsEnabled, cfg.smsRecipientE164};
    if (candidate.valid()) {
      cfg.smsConfig = candidate;
    }
  }

  // 6. Physically verified sensor calibration (never marked verified unless valid bounds & saved).
  float vDiv = 0.0f;
  float zeroMv = 0.0f;
  float sensMv = 0.0f;
  const bool calVerified = store.readBool("cal_verified", false);
  if (calVerified &&
      store.readFloat("cal_vdiv", vDiv) &&
      store.readFloat("cal_zero_mv", zeroMv) &&
      store.readFloat("cal_sens_mv", sensMv)) {
    NodeProfile trial = profile;
    trial.calibration.voltageDividerRatio = vDiv;
    trial.calibration.acs712ZeroMv = zeroMv;
    trial.calibration.acs712SensitivityMvPerA = sensMv;
    trial.calibration.benchVerified = true;
    if (validateHardwareProfile(trial) == ProfileStatus::OK) {
      profile.calibration = trial.calibration;
      cfg.hasVerifiedCalibration = true;
    }
  }
}

// Saves physically measured multimeter calibration into private NVS store.
inline bool saveVerifiedCalibration(
    ConfigKeyValueStore &store,
    const NodeProfile &profile) {
  if (!profile.calibration.benchVerified || validateHardwareProfile(profile) != ProfileStatus::OK) {
    return false;
  }
  return store.writeFloat("cal_vdiv", profile.calibration.voltageDividerRatio) &&
         store.writeFloat("cal_zero_mv", profile.calibration.acs712ZeroMv) &&
         store.writeFloat("cal_sens_mv", profile.calibration.acs712SensitivityMvPerA) &&
         store.writeBool("cal_verified", true);
}

// Pure multimeter calibration helpers for Serial Monitor calibration (Task 3 & Task 4).
// 1. Voltage divider calibration from multimeter voltage reading (e.g., 12.15 V).
inline bool computeCalibratedDividerRatio(
    float multimeterVolts,
    float measuredVoltageAdcAvg,
    const CalibrationProfile &cal,
    float &newDividerRatioOut) {
  if (!isfinite(multimeterVolts) || !isfinite(measuredVoltageAdcAvg) ||
      multimeterVolts < 3.0f || multimeterVolts > 25.0f ||
      measuredVoltageAdcAvg < 50.0f || measuredVoltageAdcAvg > static_cast<float>(cal.adcMaxCounts)) {
    return false;
  }
  const float vAdc = (measuredVoltageAdcAvg / static_cast<float>(cal.adcMaxCounts)) * cal.adcReferenceVolts;
  if (!(vAdc > 0.1f)) return false;
  const float ratio = multimeterVolts / vAdc;
  if (!isfinite(ratio) || ratio < 1.0f || ratio > 20.0f) return false;
  newDividerRatioOut = ratio;
  return true;
}

// 2. ACS712 sensitivity calibration from multimeter current reading with bulb ON (e.g., 1.75 A)
//    using the bulb-OFF calibrated zero voltage (acs712ZeroMv).
inline bool computeCalibratedAcsSensitivityMvPerA(
    float multimeterAmps,
    float measuredCurrentAdcAvg,
    float calibratedZeroMv,
    const CalibrationProfile &cal,
    float &newSensitivityMvPerAOut) {
  if (!isfinite(multimeterAmps) || !isfinite(measuredCurrentAdcAvg) || !isfinite(calibratedZeroMv) ||
      multimeterAmps < 0.20f || multimeterAmps > 10.0f ||
      measuredCurrentAdcAvg < 0.0f || measuredCurrentAdcAvg > static_cast<float>(cal.adcMaxCounts)) {
    return false;
  }
  const float iAdcMv =
      (measuredCurrentAdcAvg / static_cast<float>(cal.adcMaxCounts)) * cal.adcReferenceVolts * 1000.0f;
  const float deltaMv = fabsf(iAdcMv - calibratedZeroMv);
  if (!(deltaMv >= 5.0f)) return false;
  const float sens = deltaMv / multimeterAmps;
  if (!isfinite(sens) || sens < 15.0f || sens > 250.0f) return false;
  newSensitivityMvPerAOut = sens;
  return true;
}

// Mandatory human-confirmed bulb-OFF guard for current zero calibration (Phase 22D-1 Task 4):
// Never assume LDR == 0 alone guarantees the bulb is OFF (relay polarity or stuck contacts could
// still energize the lamp). Zero calibration requires BOTH:
//   1) explicit operator confirmation (humanConfirmedBulbOff == true after visual + meter check), AND
//   2) stable LDR == 0 (DAYLIGHT), neither optically debouncing nor electrically settling.
inline bool isBulbSafelyOffForZeroCalibration(
    uint8_t stableAmbient,
    bool ldrTransitioning,
    bool electricalSettling,
    bool humanConfirmedBulbOff) {
  return humanConfirmedBulbOff && (stableAmbient == 0) && !ldrTransitioning && !electricalSettling;
}

} // namespace lg22
