// Phase 22A/22B Native Offline Verification Harness (C++17 / Windows BCrypt).
// Exercises:
// - Owner-confirmed Node 1 HARDWARE_LDR_CONTROL mode (relay IN directly connected to LDR DO,
//   GPIO26 left completely unused, no GPIO26 polarity verification required, LDR monitored on GPIO27).
// - 2000 ms optical LDR debounce + 1500 ms post-transition electrical settling guard before
//   classifying POWER_FAULT or BULB_FAULT.
// - Preserved Node 1 features (ACS712 0.050 V/A + incremental non-blocking boot zero calibration,
//   4-state fault detector, exact SMS transition rules, and sensor calibration gate).
// - Phase 22B SIM800L GPRS transport (Sim800lGprsTelemetrySink) & Non-blocking SIM800L SMS
//   controller (NonBlockingSmsController) with shared UART2 arbitration (Sim800lUartArbitrator)
//   and LocalControlKeepAlive responsiveness.

#define LUMINAGRID_NATIVE_TEST_HOST 1
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>

#include <cassert>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <map>
#include <string>
#include <vector>

#include "NodeProfiles.h"
#include "SensorCalibration.h"
#include "LocalRelayController.h"
#include "CellularTransport.h"
#include "PrivateConfigStore.h"

#pragma comment(lib, "bcrypt.lib")

namespace {

class BcryptCrypto : public lg8::Crypto {
public:
  bool hash(const uint8_t *data, size_t size, uint8_t out[32]) override {
    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_HASH_HANDLE h = nullptr;
    bool ok = false;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) == 0) {
      if (BCryptCreateHash(alg, &h, nullptr, 0, nullptr, 0, 0) == 0) {
        if (BCryptHashData(h, const_cast<PUCHAR>(data), static_cast<ULONG>(size), 0) == 0 &&
            BCryptFinishHash(h, out, 32, 0) == 0) {
          ok = true;
        }
        BCryptDestroyHash(h);
      }
      BCryptCloseAlgorithmProvider(alg, 0);
    }
    return ok;
  }

  bool hmac(const uint8_t key[32], const uint8_t *data, size_t size, uint8_t out[32]) override {
    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_HASH_HANDLE h = nullptr;
    bool ok = false;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, BCRYPT_ALG_HANDLE_HMAC_FLAG) == 0) {
      if (BCryptCreateHash(alg, &h, nullptr, 0, const_cast<PUCHAR>(key), 32, 0) == 0) {
        if (BCryptHashData(h, const_cast<PUCHAR>(data), static_cast<ULONG>(size), 0) == 0 &&
            BCryptFinishHash(h, out, 32, 0) == 0) {
          ok = true;
        }
        BCryptDestroyHash(h);
      }
      BCryptCloseAlgorithmProvider(alg, 0);
    }
    return ok;
  }
};

class MockRelayHardware : public lg22::RelayHardware {
public:
  bool configuredAsOutput = false;
  bool lastPinHigh = false;
  uint32_t writes = 0;
  void configureOutputPin() override { configuredAsOutput = true; }
  void writeRelayPin(bool logicHigh) override {
    lastPinHigh = logicHigh;
    writes++;
  }
};

class MockSmsSink : public lg22::SmsAlertSink {
public:
  std::vector<std::string> messages;
  bool sendAlertSms(const char *message) override {
    messages.emplace_back(message);
    return true;
  }
};

class TestKeepAlive : public lg22::LocalControlKeepAlive {
public:
  uint32_t sliceCalls = 0;
  uint32_t simNowMs = 1000;
  uint8_t simulatedRawLdr = 0;
  bool isTransitioning = false;
  bool isSettling = false;
  uint8_t stableLdr = 0;
  lg22::LdrDebouncer *debouncer = nullptr;
  lg22::LocalRelayController *hardwareLdrRelay = nullptr;
  MockRelayHardware *unusedGpio26Hw = nullptr;

  void onModemWaitSlice(uint32_t /*nowMs*/) override {
    sliceCalls++;
    simNowMs += 500;
    if (debouncer) {
      stableLdr = debouncer->update(simulatedRawLdr, simNowMs, isTransitioning, isSettling);
    }
    if (hardwareLdrRelay && unusedGpio26Hw) {
      hardwareLdrRelay->applyStableAmbient(stableLdr, *unusedGpio26Hw);
    }
  }
};

struct CapturedEnvelope {
  uint8_t slot;
  std::string deviceId;
  std::string keyId;
  std::string keyVersion;
  std::string sid;
  std::string requestId;
  std::string readingId;
  std::string body;
  std::string wireRequest;
};

class SimulatedSim800lDriver : public lg22::Sim800lModemDriver {
public:
  lg22::ModemStatus simStatus = lg22::ModemStatus::OK;
  lg22::ModemStatus regStatus = lg22::ModemStatus::OK;
  int simulatedCsq = 18;
  lg22::ModemStatus gprsStatus = lg22::ModemStatus::OK;
  lg22::ModemStatus cclkStatus = lg22::ModemStatus::OK;
  std::string cclkResponse = "+CCLK: \"26/11/21,10:00:00+32\"";
  lg22::ModemStatus tlsStatus = lg22::ModemStatus::OK;
  lg22::ModemStatus httpStatus = lg22::ModemStatus::OK;
  std::string cannedHttpResponse;

  bool failSmsPromptOnce = false;
  bool failSmsBodyOnce = false;

  uint32_t simChecks = 0;
  uint32_t regChecks = 0;
  uint32_t gprsCalls = 0;
  uint32_t tlsCalls = 0;
  uint32_t httpCalls = 0;
  uint32_t closeCalls = 0;
  std::vector<std::string> atCommands;
  std::vector<std::string> deliveredSmsPayloads;
  std::vector<CapturedEnvelope> capturedEnvelopes;

  const lg22::NodeProfile *activeProfile = nullptr;
  const lg22::SignedTelemetryEnvelope *activeEnvelope = nullptr;

  lg22::ModemStatus checkSimReady(uint32_t nowMs, lg22::LocalControlKeepAlive *ka) override {
    simChecks++;
    if (ka) ka->onModemWaitSlice(nowMs);
    return simStatus;
  }

  lg22::ModemStatus checkNetworkRegistration(int &csqOut, uint32_t nowMs, lg22::LocalControlKeepAlive *ka) override {
    regChecks++;
    if (ka) ka->onModemWaitSlice(nowMs);
    csqOut = simulatedCsq;
    return regStatus;
  }

  lg22::ModemStatus attachGprs(const char *apn, uint32_t nowMs, lg22::LocalControlKeepAlive *ka) override {
    assert(apn != nullptr && apn[0] != '\0');
    gprsCalls++;
    if (ka) ka->onModemWaitSlice(nowMs);
    return gprsStatus;
  }

  lg22::ModemStatus queryCclk(char cclkOut[64], uint32_t nowMs, lg22::LocalControlKeepAlive *ka) override {
    if (ka) ka->onModemWaitSlice(nowMs);
    if (cclkStatus != lg22::ModemStatus::OK) return cclkStatus;
    snprintf(cclkOut, 64, "%s", cclkResponse.c_str());
    return lg22::ModemStatus::OK;
  }

  lg22::ModemStatus connectVerifiedTls(
      const lg8::Endpoint &endpoint,
      uint32_t currentUtcEpoch,
      lg8::Crypto & /*crypto*/,
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    tlsCalls++;
    if (ka) ka->onModemWaitSlice(nowMs);
    if (!endpoint.valid() || currentUtcEpoch < lg22::UTC_EPOCH_MIN || currentUtcEpoch >= lg22::UTC_EPOCH_MAX) {
      return lg22::ModemStatus::TLS_VERIFY_FAILED;
    }
    return tlsStatus;
  }

  lg22::ModemStatus writeAndReadHttp(
      const char *wireRequest,
      size_t requestLen,
      lg8::HttpResponse &responseOut,
      uint32_t /*timeoutMs*/,
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    httpCalls++;
    if (ka) ka->onModemWaitSlice(nowMs);
    assert(wireRequest != nullptr && requestLen > 0);
    if (httpStatus != lg22::ModemStatus::OK) {
      return httpStatus;
    }
    if (activeProfile && activeEnvelope) {
      capturedEnvelopes.push_back(CapturedEnvelope{
        activeProfile->slot,
        activeProfile->deviceId,
        activeProfile->keyId,
        activeProfile->keyVersion,
        activeProfile->sid,
        activeEnvelope->requestId,
        activeEnvelope->readingId,
        activeEnvelope->body,
        std::string(wireRequest, requestLen),
      });
    }
    std::string resp = cannedHttpResponse;
    if (resp.empty()) {
      const char *reqId = (activeEnvelope != nullptr) ? activeEnvelope->requestId : "aaaa0000000000000000000000000001";
      char bodyBuf[160]{};
      snprintf(bodyBuf, sizeof(bodyBuf), "{\"code\":\"committed\",\"request_id\":\"%s\"}", reqId);
      char headBuf[256]{};
      snprintf(
          headBuf,
          sizeof(headBuf),
          "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %u\r\n\r\n%s",
          static_cast<unsigned>(strlen(bodyBuf)),
          bodyBuf);
      resp = headBuf;
    }
    for (char c : resp) {
      responseOut.feed(c);
    }
    return lg22::ModemStatus::OK;
  }

  void closeSession(uint32_t nowMs, lg22::LocalControlKeepAlive *ka) override {
    closeCalls++;
    if (ka) ka->onModemWaitSlice(nowMs);
  }

  lg22::ModemStatus smsEnterTextMode(uint32_t nowMs, lg22::LocalControlKeepAlive *ka) override {
    if (ka) ka->onModemWaitSlice(nowMs);
    atCommands.emplace_back("AT+CMGF=1");
    return lg22::ModemStatus::OK;
  }

  lg22::ModemStatus smsBeginSend(
      const char *recipientE164,
      uint32_t /*timeoutMs*/,
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    if (ka) ka->onModemWaitSlice(nowMs);
    char cmd[64]{};
    snprintf(cmd, sizeof(cmd), "AT+CMGS=\"%s\"", recipientE164 ? recipientE164 : "");
    atCommands.emplace_back(cmd);
    if (failSmsPromptOnce) {
      failSmsPromptOnce = false;
      return lg22::ModemStatus::SMS_PROMPT_TIMEOUT;
    }
    return lg22::ModemStatus::OK;
  }

  lg22::ModemStatus smsFinishSend(
      const char *body,
      uint32_t /*timeoutMs*/,
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    if (ka) ka->onModemWaitSlice(nowMs);
    if (failSmsBodyOnce) {
      failSmsBodyOnce = false;
      return lg22::ModemStatus::SMS_SEND_FAILED;
    }
    deliveredSmsPayloads.emplace_back(body ? body : "");
    return lg22::ModemStatus::OK;
  }
};

std::string jsonEscape(const std::string &in) {
  std::string out;
  out.reserve(in.size() + 16);
  for (char c : in) {
    if (c == '\\') out += "\\\\";
    else if (c == '"') out += "\\\"";
    else if (c == '\r') out += "\\r";
    else if (c == '\n') out += "\\n";
    else out += c;
  }
  return out;
}

lg22::NodeProfile makeOfflineSyntheticTestProfile(uint8_t slot, bool benchVerified = true) {
  static const char *const LOGICALS[4] = {"node001", "node002", "node003", "node004"};
  static const char *const DEV_IDS[4] = {"lg22-node001", "lg22-node002", "lg22-node003", "lg22-node004"};
  static const char *const SIDS[4] = {"1", "2", "3", "4"};
  static const char *const KEY_REFS[4] = {"nvs:lg22/node001/hmac_v1", "nvs:lg22/node002/hmac_v1", "nvs:lg22/node003/hmac_v1", "nvs:lg22/node004/hmac_v1"};
  static const char *const KEY_IDS[4] = {"k_node001_v1", "k_node002_v1", "k_node003_v1", "k_node004_v1"};
  const uint8_t idx = static_cast<uint8_t>(slot - 1);
  auto p = lg22::node1ProvisionalProfile();
  p.slot = slot;
  p.logicalNode = LOGICALS[idx];
  p.deviceId = DEV_IDS[idx];
  p.sid = SIDS[idx];
  p.streetlightId = slot;
  p.boardModelHint = "OFFLINE-SYNTHETIC-TEST-ONLY";
  p.sim800Baud = (slot == 2) ? 115200U : 9600U;
  p.cellularApn = "internet";
  p.authKeyRef = KEY_REFS[idx];
  p.keyId = KEY_IDS[idx];
  p.calibration.benchVerified = benchVerified;
  return p;
}

void testProfilesAndHardwareLdrControlMode() {
  const auto n1 = lg22::node1ProvisionalProfile();
  const auto n2 = lg22::node2ProvisionalProfile();
  const auto n3 = lg22::node3UnconfiguredProfile();
  const auto n4 = lg22::node4UnconfiguredProfile();

  // Owner hardware confirmation: Node 1 uses HARDWARE_LDR_CONTROL, leaves GPIO26 unused,
  // and does NOT require GPIO26 relay polarity verification!
  assert(lg22::validateHardwareProfile(n1) == lg22::ProfileStatus::OK);
  assert(n1.relayControlMode == lg22::RelayControlMode::HARDWARE_LDR_CONTROL);
  assert(n1.pins.relayControlPin == lg22::PIN_UNCONFIGURED); // GPIO26 left unused!
  assert(n1.pins.ldrDigitalPin == 27);                       // Continue monitoring LDR through GPIO27
  assert(n1.pins.voltageAdcPin == 34);
  assert(n1.pins.currentAdcPin == 35);
  assert(lg22::relayDriveReady(n1) == true);                 // Ready without GPIO26 polarity verification!
  assert(lg22::cellularProfileReady(n1) == true);
  assert(lg22::sensorCalibrationVerified(n1) == false);      // Bench calibration gate still active
  assert(lg22::smsAlertsReady(n1) == false);                 // Phone number NOT embedded in repo!
  assert((lg22::PrivateSmsConfig{false, ""}).valid() == false);
  assert(n1.sendTestSmsOnBoot == false);
  assert(n1.sim800Baud == 9600);
  // Owner physically verified de-energized ACS712 5A (185 mV/A, 5V VCC) + reversed 20k/10k divider (0.333333):
  // provisional theoretical sensitivity = 61.6667 mV/A, nominal zero = 833.333 mV, benchVerified = false.
  assert(n1.calibration.acs712ZeroMv > 833.0f && n1.calibration.acs712ZeroMv < 834.0f);
  assert(n1.calibration.acs712SensitivityMvPerA > 61.6f && n1.calibration.acs712SensitivityMvPerA < 61.7f);
  assert(n1.calibration.benchVerified == false);
  assert(n1.calibration.ldrDebounceMs == 2000);
  assert(n1.calibration.electricalSettlingMs == 1500);
  assert(n1.timing.sensorUploadIntervalMs == 2000);
  assert(n1.timing.heartbeatIntervalMs == 5000);

  // If someone accidentally assigns a relay pin while in HARDWARE_LDR_CONTROL mode, reject it!
  auto accidentalPin = n1;
  accidentalPin.pins.relayControlPin = 26;
  assert(lg22::validateHardwareProfile(accidentalPin) == lg22::ProfileStatus::UNCONFIGURED_GPIO);

  assert(lg22::validateHardwareProfile(n2) == lg22::ProfileStatus::OK);
  assert(n2.relayControlMode == lg22::RelayControlMode::HARDWARE_LDR_CONTROL);
  assert(n2.pins.relayControlPin == lg22::PIN_UNCONFIGURED);
  assert(lg22::relayDriveReady(n2) == true);
  assert(lg22::cellularProfileReady(n2) == false); // APN unverified
  assert(n2.sim800Baud == 115200);

  // Node 3 & Node 4 fail closed until per-board baud/calibration/APN are confirmed.
  assert(lg22::validateHardwareProfile(n3) == lg22::ProfileStatus::UNCONFIGURED_GPIO);
  assert(lg22::validateHardwareProfile(n4) == lg22::ProfileStatus::UNCONFIGURED_GPIO);

  // Node 5 is demo DB record only -> rejected.
  auto n5 = n1;
  n5.slot = 5;
  n5.streetlightId = 5;
  assert(lg22::validateHardwareProfile(n5) == lg22::ProfileStatus::INVALID_NODE_SLOT);

  // Duplicate GPIO conflict among active pins rejected.
  auto dup = n1;
  dup.pins.ldrDigitalPin = 34;
  assert(lg22::validateHardwareProfile(dup) == lg22::ProfileStatus::DUPLICATE_GPIO_CONFLICT);
}

void testOriginalAcs712CalibrationAndIncrementalAccumulator() {
  auto cal = lg22::node1ProvisionalProfile().calibration;

  // IncrementalAdcAccumulator non-blocking 1000-sample boot zero calibration (20 samples/slice = 50 slices)
  lg22::IncrementalAdcAccumulator bootAcc;
  bootAcc.configure(cal.zeroCalibSamples);
  uint32_t slices = 0;
  float completedZeroAvg = 0.0f;
  bool done = false;
  while (!done) {
    for (uint16_t i = 0; i < 20; ++i) {
      if (bootAcc.pushSample(1034, completedZeroAvg)) { // ~833.3 mV (5V ACS712 + physical 20k/10k divider zero)
        done = true;
        break;
      }
    }
    slices++;
  }
  assert(slices == 50);

  float zeroMv = 0.0f;
  assert(lg22::computeBootZeroMv(completedZeroAvg, cal, zeroMv) == true);
  assert(zeroMv > 832.0f && zeroMv < 835.0f);
  cal.acs712ZeroMv = zeroMv;

  // Shorted ADC pin rejected by boot zero calibration
  assert(lg22::computeBootZeroMv(10.0f, cal, zeroMv) == false);
  assert(lg22::computeBootZeroMv(4090.0f, cal, zeroMv) == false);

  // IncrementalAdcAccumulator non-blocking 300-sample runtime window (20 samples/slice = 15 slices)
  lg22::IncrementalAdcAccumulator runAcc;
  runAcc.configure(cal.currentReadSamples);
  uint32_t runSlices = 0;
  float completedRunAvg = 0.0f;
  bool runDone = false;
  while (!runDone) {
    for (uint16_t i = 0; i < 20; ++i) {
      if (runAcc.pushSample(1172, completedRunAvg)) {
        runDone = true;
        break;
      }
    }
    runSlices++;
  }
  assert(runSlices == 15);

  // 1.80 A * 61.6667 mV/A = 111.0 mV above 833.3 mV = 944.3 mV -> ADC ~1171.8
  lg22::MeasuredTelemetry m{};
  assert(lg22::acquireAndValidate(cal, lg22::RawSensorInput{2978.18f, 1171.8f, 1}, m) == lg22::SensorError::OK);
  assert(m.centiVolts >= 1198 && m.centiVolts <= 1202);
  assert(m.milliAmps >= 1790 && m.milliAmps <= 1810);
  assert(m.centiWatts >= 2145 && m.centiWatts <= 2175); // ~21.6W instantaneous
  assert(m.ambientLight == 1);
  assert(m.lightOn == true);

  // Verify 0.50 A fault threshold separation around 833.3 mV (~30.83 mV / ~38.3 ADC counts):
  // 0.45 A -> delta 27.75 mV (861.0 mV -> ADC ~1068.4) -> lightOn == false (BULB_FAULT)
  // 0.55 A -> delta 33.92 mV (867.2 mV -> ADC ~1076.1) -> lightOn == true  (NORMAL)
  lg22::MeasuredTelemetry belowThresh{};
  assert(lg22::acquireAndValidate(cal, lg22::RawSensorInput{2978.18f, 1068.4f, 1}, belowThresh) == lg22::SensorError::OK);
  assert(belowThresh.milliAmps >= 440 && belowThresh.milliAmps <= 460 && belowThresh.lightOn == false);
  lg22::MeasuredTelemetry aboveThresh{};
  assert(lg22::acquireAndValidate(cal, lg22::RawSensorInput{2978.18f, 1076.1f, 1}, aboveThresh) == lg22::SensorError::OK);
  assert(aboveThresh.milliAmps >= 540 && aboveThresh.milliAmps <= 560 && aboveThresh.lightOn == true);

  // Invalid readings fail closed
  assert(lg22::acquireAndValidate(cal, lg22::RawSensorInput{4096.0f, 2048.0f, 0}, m) == lg22::SensorError::ADC_OUT_OF_RANGE);
  assert(lg22::acquireAndValidate(cal, lg22::RawSensorInput{2978.0f, 2048.0f, 2}, m) == lg22::SensorError::LDR_INVALID);
}

void testHardwareLdrRelayElectricalSettlingFaultDetectionAndSms() {
  const auto n1 = lg22::node1ProvisionalProfile();
  const auto cal = n1.calibration;

  // 1. HARDWARE_LDR_CONTROL mode on Node 1: relay is ready without GPIO26 polarity verification,
  //    passively tracks lamp state from GPIO27 LDR DO, and NEVER touches GPIO26 (0 output configs, 0 writes).
  MockRelayHardware hwUnusedGpio26;
  lg22::LocalRelayController relayHwLdr;
  assert(relayHwLdr.begin(n1.relayControlMode, n1.relayPolarity, n1.relayPolarityVerified, hwUnusedGpio26) == true);
  assert(relayHwLdr.isHardwareLdrControlled() == true);
  assert(relayHwLdr.isGpioDriven() == false);
  assert(relayHwLdr.isRelayEnabled() == true);
  assert(hwUnusedGpio26.configuredAsOutput == false && hwUnusedGpio26.writes == 0);
  assert(relayHwLdr.applyStableAmbient(1, hwUnusedGpio26) == true);
  assert(relayHwLdr.isLampEnergized() == true);
  assert(hwUnusedGpio26.configuredAsOutput == false && hwUnusedGpio26.writes == 0);
  assert(relayHwLdr.applyStableAmbient(0, hwUnusedGpio26) == true);
  assert(relayHwLdr.isLampEnergized() == false);
  assert(hwUnusedGpio26.configuredAsOutput == false && hwUnusedGpio26.writes == 0);

  // 2. Exact 2000 ms optical LDR debounce + 1500 ms post-transition electrical settling time
  //    before classifying POWER_FAULT or BULB_FAULT!
  lg22::LdrDebouncer ldr;
  ldr.begin(0, 1000, cal.ldrDebounceMs, cal.electricalSettlingMs);
  lg22::LocalFaultAndSmsMonitor mon;
  mon.reset(lg22::StreetlightStatus::DAYLIGHT);
  MockSmsSink sms;

  bool trans = false;
  bool settling = false;
  // Night begins at t=5000: optically debouncing for 2000ms (t=5000..6999) -> holds DAYLIGHT
  assert(ldr.update(1, 5000, trans, settling) == 0 && trans == true);
  lg22::MeasuredTelemetry lowV{100, 0, 0, 1, false};
  assert(mon.evaluate(0, trans, lowV, cal, settling) == lg22::StreetlightStatus::DAYLIGHT);

  // At t=7000 (2000ms elapsed): optical debounce completes (stableLdr = 1),
  // AND 1500ms electrical settling window begins (t=7000..8499)!
  assert(ldr.update(1, 7000, trans, settling) == 1 && trans == false && settling == true);
  assert(ldr.justTransitionedStableState() == true);
  // While electricalSettling == true (e.g. t=7000 and t=8200), transient relay contact bounce or
  // low current while the 12V filament heats up MUST NOT trigger a false POWER_FAULT or BULB_FAULT!
  lg22::MeasuredTelemetry bulbFault{1200, 100, 120, 1, false};
  assert(mon.evaluate(1, trans, lowV, cal, settling) == lg22::StreetlightStatus::DAYLIGHT);
  assert(mon.evaluate(1, trans, bulbFault, cal, settling) == lg22::StreetlightStatus::DAYLIGHT);
  assert(ldr.update(1, 8200, trans, settling) == 1 && trans == false && settling == true);
  assert(mon.evaluate(1, trans, bulbFault, cal, settling) == lg22::StreetlightStatus::DAYLIGHT);

  // At t=8500 (>= 2000ms optical debounce + 1500ms electrical settling): settling completes!
  assert(ldr.update(1, 8500, trans, settling) == 1 && trans == false && settling == false);
  lg22::MeasuredTelemetry normalNight{1200, 1800, 2160, 1, true};
  auto st = mon.evaluate(1, trans, normalNight, cal, settling);
  assert(st == lg22::StreetlightStatus::NORMAL);
  assert(mon.processTransition(st, normalNight, true, &sms) == false);
  assert(sms.messages.empty()); // DAYLIGHT -> NORMAL sends NO SMS

  // Bulb fails after settling (12V, 0.10A < 0.50A) -> BULB_FAULT (SENDS SMS!)
  st = mon.evaluate(1, false, bulbFault, cal, false);
  assert(st == lg22::StreetlightStatus::BULB_FAULT);
  assert(mon.processTransition(st, bulbFault, true, &sms) == true);
  assert(sms.messages.size() == 1 && sms.messages[0].find("BULB FAULT") != std::string::npos);

  // Bulb restored (12V, 1.8A) -> STREETLIGHT RESTORED (SENDS SMS!)
  st = mon.evaluate(1, false, normalNight, cal, false);
  assert(st == lg22::StreetlightStatus::NORMAL);
  assert(mon.processTransition(st, normalNight, true, &sms) == true);
  assert(sms.messages.size() == 2 && sms.messages[1].find("STREETLIGHT RESTORED") != std::string::npos);

  // Power fails (1.0V < 3.0V) -> POWER_FAULT (SENDS SMS!)
  st = mon.evaluate(1, false, lowV, cal, false);
  assert(st == lg22::StreetlightStatus::POWER_FAULT);
  assert(mon.processTransition(st, lowV, true, &sms) == true);
  assert(sms.messages.size() == 3 && sms.messages[2].find("POWER FAULT") != std::string::npos);

  // Dawn arrives after fault: 2000ms debounce + 1500ms electrical settling -> DAYLIGHT (NO restored SMS!)
  assert(ldr.update(0, 10000, trans, settling) == 1 && trans == true);
  assert(ldr.update(0, 12000, trans, settling) == 0 && trans == false && settling == true);
  assert(ldr.update(0, 13500, trans, settling) == 0 && trans == false && settling == false);
  st = mon.evaluate(0, false, lowV, cal, false);
  assert(st == lg22::StreetlightStatus::DAYLIGHT);
  assert(mon.processTransition(st, lowV, true, &sms) == false);
  assert(sms.messages.size() == 3);
}

void testUtcClockSynchronizerAndTimestampValidation() {
  // 1. Always reject uptime-* or invalid ISO-8601 strings
  assert(lg7::utc("uptime-12345") == false);
  assert(lg7::utc("2026-11-21T02:00:00.000Z") == true);

  // 2. Reject uninitialized SIM800L RTC (+CCLK: "04/01/01,00:00:00+00")
  lg22::UtcClockSynchronizer clock;
  assert(clock.isSynchronized(1000) == false);
  char iso[25]{};
  assert(clock.nowIsoUtc(1000, iso) == false);
  assert(clock.syncFromSim800Cclk("+CCLK: \"04/01/01,00:00:00+00\"", 1000) == false);
  assert(clock.isSynchronized(1000) == false);

  // 3. Accept valid SIM800L NITZ (+CCLK: "26/11/21,11:30:00+32" -> 2026-11-21 11:30:00 UTC+8 = 03:30:00Z)
  assert(clock.syncFromSim800Cclk("+CCLK: \"26/11/21,11:30:00+32\"", 10000) == true);
  assert(clock.isSynchronized(10000) == true);
  assert(clock.nowIsoUtc(10000, iso) == true);
  assert(std::string(iso) == "2026-11-21T03:30:00.000Z");

  // 4. Advance monotonically by elapsed millis (+5000 ms -> 03:30:05.000Z)
  assert(clock.nowIsoUtc(15000, iso) == true);
  assert(std::string(iso) == "2026-11-21T03:30:05.000Z");
}

void testSim800lGprsSmsUartCoordinationAndRelayResponsiveness() {
  BcryptCrypto crypto;
  SimulatedSim800lDriver modem;
  lg22::Sim800lUartArbitrator arb;
  lg22::UtcClockSynchronizer clock;

  auto n1Unverified = lg22::node1ProvisionalProfile();
  auto n1Verified = makeOfflineSyntheticTestProfile(1, true);

  // Set up TestKeepAlive with LdrDebouncer and Node 1's HARDWARE_LDR_CONTROL controller (GPIO26 unused)
  TestKeepAlive keepAlive;
  lg22::LdrDebouncer ldr;
  ldr.begin(0, keepAlive.simNowMs, n1Verified.calibration.ldrDebounceMs, n1Verified.calibration.electricalSettlingMs);
  MockRelayHardware unusedGpio26Hw;
  lg22::LocalRelayController hardwareLdrRelay;
  assert(hardwareLdrRelay.begin(
             n1Verified.relayControlMode,
             n1Verified.relayPolarity,
             n1Verified.relayPolarityVerified,
             unusedGpio26Hw) == true);
  assert(hardwareLdrRelay.isLampEnergized() == false);

  keepAlive.debouncer = &ldr;
  keepAlive.hardwareLdrRelay = &hardwareLdrRelay;
  keepAlive.unusedGpio26Hw = &unusedGpio26Hw;

  lg8::Endpoint testEp{};
  testEp.host = "offline-ingress.luminagrid.test";
  testEp.allowedHost = "offline-ingress.luminagrid.test";
  testEp.audience = lg7::audience;
  testEp.rootPem = "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n";
  testEp.rootSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  testEp.approved = true;

  lg22::Sim800lGprsTelemetrySink gprsSink(modem, arb, clock, testEp, crypto, &keepAlive);
  lg22::NonBlockingSmsController smsCtrl;

  uint8_t key1[32]{};
  memset(key1, 0xA1, 32);
  lg22::MeasuredTelemetry mt{1200, 1800, 2160, 1, true};

  // 1. Default-disabled uploader MUST return DISARMED and perform 0 modem calls.
  lg22::BoundedTelemetryUploader uploader;
  assert(uploader.state() == lg22::TransportState::DISARMED);
  assert(uploader.tryUploadSample(
             n1Verified, testEp, key1, mt, "2026-11-21T02:00:00.000Z",
             "r_2201_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             20000, crypto, gprsSink) == lg22::SendOutcome::DISARMED);
  assert(modem.simChecks == 0);

  // 2. Armed uploader with unverified sensor calibration MUST fail closed with BLOCKED_UNCALIBRATED.
  uploader.configure(true, 15000, 2500, true);
  assert(uploader.tryUploadSample(
             n1Unverified, testEp, key1, mt, "2026-11-21T02:00:00.000Z",
             "r_2201_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             20000, crypto, gprsSink) == lg22::SendOutcome::BLOCKED_UNCALIBRATED);
  assert(modem.simChecks == 0);

  // 3. Empty or "uptime-*" timestamp MUST fail closed with BLOCKED_NO_TRUSTED_TIME.
  assert(uploader.tryUploadSample(
             n1Verified, testEp, key1, mt, "",
             "r_2201_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             20000, crypto, gprsSink) == lg22::SendOutcome::BLOCKED_NO_TRUSTED_TIME);
  assert(uploader.tryUploadSample(
             n1Verified, testEp, key1, mt, "uptime-20000",
             "r_2201_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             20000, crypto, gprsSink) == lg22::SendOutcome::BLOCKED_NO_TRUSTED_TIME);

  // 4. Simulate nightfall during a failed cellular registration + TLS failure,
  //    proving GPIO27 LDR monitoring and HARDWARE_LDR_CONTROL state tracking remain responsive
  //    while GPIO26 remains completely unused (0 output configs, 0 writes).
  keepAlive.simulatedRawLdr = 1; // Nightfall starts!
  modem.regStatus = lg22::ModemStatus::NOT_REGISTERED;
  assert(uploader.tryUploadSample(
             n1Verified, testEp, key1, mt, "2026-11-21T02:00:00.000Z",
             "r_2201_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             20000, crypto, gprsSink) == lg22::SendOutcome::TRANSIENT_FAILURE);
  assert(uploader.consecutiveFailures() == 1);

  const uint32_t simChecksBeforeBackoff = modem.simChecks;
  assert(uploader.tryUploadSample(
             n1Verified, testEp, key1, mt, "2026-11-21T02:00:00.000Z",
             "r_2201_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             25000, crypto, gprsSink) == lg22::SendOutcome::TRANSIENT_FAILURE);
  assert(modem.simChecks == simChecksBeforeBackoff);

  modem.regStatus = lg22::ModemStatus::OK;
  modem.tlsStatus = lg22::ModemStatus::TLS_VERIFY_FAILED;
  assert(uploader.tryUploadSample(
             n1Verified, testEp, key1, mt, "2026-11-21T02:00:00.000Z",
             "r_2201_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             31000, crypto, gprsSink) == lg22::SendOutcome::TLS_VALIDATION_FAILED);
  assert(uploader.consecutiveFailures() == 2);
  assert(modem.httpCalls == 0);

  assert(keepAlive.sliceCalls >= 6);
  assert(keepAlive.stableLdr == 1);
  assert(hardwareLdrRelay.isLampEnergized() == true);
  assert(unusedGpio26Hw.configuredAsOutput == false && unusedGpio26Hw.writes == 0);

  // 5. Default-disabled NonBlockingSmsController rejects alerts and sends 0 AT commands.
  smsCtrl.configure(lg22::PrivateSmsConfig{false, ""});
  assert(smsCtrl.state() == lg22::SmsState::DISARMED);
  assert(smsCtrl.enqueueAlert("LuminaGrid Alert: POWER FAULT! V: 1.00V, I: 0.000A") == false);
  assert(modem.atCommands.empty());

  // 6. Arm NonBlockingSmsController with synthetic offline E.164 recipient (+639000000000) and
  //    verify shared UART2 arbitration between SMS and GPRS!
  lg22::PrivateSmsConfig syntheticSmsCfg{true, "+639000000000"};
  smsCtrl.configure(syntheticSmsCfg, 3, 3000);
  assert(smsCtrl.state() == lg22::SmsState::IDLE);
  assert(smsCtrl.enqueueAlert("LuminaGrid Alert: BULB FAULT! V: 12.00V, I: 0.100A") == true);

  assert(smsCtrl.tick(52000, arb, modem, &keepAlive) == lg22::ModemStatus::OK);
  assert(arb.owner() == lg22::UartOwner::SMS_ALERT);

  modem.tlsStatus = lg22::ModemStatus::OK;
  assert(uploader.tryUploadSample(
             n1Verified, testEp, key1, mt, "2026-11-21T02:00:00.000Z",
             "r_2201_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             52000, crypto, gprsSink) == lg22::SendOutcome::DEFERRED_UART_BUSY);

  assert(smsCtrl.tick(52100, arb, modem, &keepAlive) == lg22::ModemStatus::OK);
  assert(smsCtrl.tick(52200, arb, modem, &keepAlive) == lg22::ModemStatus::OK);
  assert(smsCtrl.tick(52300, arb, modem, &keepAlive) == lg22::ModemStatus::OK);
  assert(arb.owner() == lg22::UartOwner::NONE);
  assert(smsCtrl.sentCount() == 1);
  assert(modem.deliveredSmsPayloads.size() == 1);
  assert(modem.deliveredSmsPayloads[0].find("BULB FAULT") != std::string::npos);

  modem.failSmsPromptOnce = true;
  assert(smsCtrl.enqueueAlert("LuminaGrid: STREETLIGHT RESTORED. V: 12.00V, I: 1.800A") == true);
  smsCtrl.tick(53000, arb, modem, &keepAlive);
  smsCtrl.tick(53100, arb, modem, &keepAlive);
  assert(smsCtrl.tick(53200, arb, modem, &keepAlive) == lg22::ModemStatus::SMS_PROMPT_TIMEOUT);
  assert(arb.owner() == lg22::UartOwner::NONE);
  smsCtrl.tick(56300, arb, modem, &keepAlive);
  smsCtrl.tick(56400, arb, modem, &keepAlive);
  smsCtrl.tick(56500, arb, modem, &keepAlive);
  smsCtrl.tick(56600, arb, modem, &keepAlive);
  smsCtrl.tick(56700, arb, modem, &keepAlive);
  assert(smsCtrl.sentCount() == 2);
  assert(modem.deliveredSmsPayloads.size() == 2);
  assert(modem.deliveredSmsPayloads[1].find("STREETLIGHT RESTORED") != std::string::npos);

  assert(uploader.tryUploadSample(
             n1Verified, testEp, key1, mt, "2026-11-21T02:00:00.000Z",
             "r_2201_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             57000, crypto, gprsSink) == lg22::SendOutcome::COMMITTED);
  assert(uploader.consecutiveFailures() == 0);
  assert(arb.owner() == lg22::UartOwner::NONE);
  assert(unusedGpio26Hw.configuredAsOutput == false && unusedGpio26Hw.writes == 0);
}

void testFourNodeSim800lGprsSinkAndEmitEnvelopes() {
  BcryptCrypto crypto;
  SimulatedSim800lDriver modem;
  lg22::Sim800lUartArbitrator arb;
  lg22::UtcClockSynchronizer clock;
  TestKeepAlive keepAlive;

  lg8::Endpoint testEp{};
  testEp.host = "offline-ingress.luminagrid.test";
  testEp.allowedHost = "offline-ingress.luminagrid.test";
  testEp.audience = lg7::audience;
  testEp.rootPem = "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n";
  testEp.rootSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  testEp.approved = true;
  assert(testEp.valid() == true);

  lg22::Sim800lGprsTelemetrySink gprsSink(modem, arb, clock, testEp, crypto, &keepAlive);

  // Production Firebase host MUST be rejected by Endpoint::valid().
  lg8::Endpoint prodEp = testEp;
  prodEp.host = "luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app";
  prodEp.allowedHost = prodEp.host;
  assert(prodEp.valid() == false);

  const float voltageAdcs[4] = {2978.18f, 3020.0f, 2940.0f, 3060.0f};
  const float currentAdcs[4] = {1171.8f, 1185.0f, 1034.0f, 1195.0f}; // Node 3 daylight OFF, Nodes 1,2,4 night ON (~1.8A @ 61.6667 mV/A)
  const uint8_t ldrStates[4] = {1, 1, 0, 1};
  const char *const readingIds[4] = {"r_2201_a1b2", "r_2202_c3d4", "r_2203_e5f6", "r_2204_0708"};
  const char *const nonces[4] = {
    "11111111111111111111111111111111",
    "22222222222222222222222222222222",
    "33333333333333333333333333333333",
    "44444444444444444444444444444444",
  };
  const char *const reqIds[4] = {
    "aaaa0000000000000000000000000001",
    "aaaa0000000000000000000000000002",
    "aaaa0000000000000000000000000003",
    "aaaa0000000000000000000000000004",
  };

  class RecordingGprsSink : public lg22::TelemetryTransportSink {
  public:
    SimulatedSim800lDriver *drv;
    lg22::Sim800lGprsTelemetrySink *inner;
    RecordingGprsSink(SimulatedSim800lDriver *d, lg22::Sim800lGprsTelemetrySink *i) : drv(d), inner(i) {}
    lg22::SendOutcome transmit(
        const lg22::NodeProfile &profile,
        const lg22::SignedTelemetryEnvelope &env,
        uint32_t maxBudgetMs) override {
      drv->activeProfile = &profile;
      drv->activeEnvelope = &env;
      return inner->transmit(profile, env, maxBudgetMs);
    }
  } recordingSink(&modem, &gprsSink);

  for (uint8_t slot = 1; slot <= 4; ++slot) {
    auto prof = makeOfflineSyntheticTestProfile(slot, true);
    float zeroMv = 0.0f;
    assert(lg22::computeBootZeroMv(1034.0f, prof.calibration, zeroMv));
    prof.calibration.acs712ZeroMv = zeroMv;

    lg22::MeasuredTelemetry mt{};
    assert(lg22::acquireAndValidate(
               prof.calibration,
               lg22::RawSensorInput{voltageAdcs[slot - 1], currentAdcs[slot - 1], ldrStates[slot - 1]},
               mt) == lg22::SensorError::OK);

    uint8_t nodeKey[32]{};
    memset(nodeKey, static_cast<int>(0xA0 + slot), 32);

    lg22::BoundedTelemetryUploader up;
    up.configure(true, 15000, 2500, true);
    assert(up.tryUploadSample(
               prof, testEp, nodeKey, mt,
               "2026-11-21T02:00:00.000Z", readingIds[slot - 1],
               nonces[slot - 1], reqIds[slot - 1],
               20000, crypto, recordingSink) == lg22::SendOutcome::COMMITTED);
  }

  assert(modem.capturedEnvelopes.size() == 4);

  std::cout << "PHASE22A_MOCK_ENVELOPES:[";
  for (size_t i = 0; i < modem.capturedEnvelopes.size(); ++i) {
    const auto &e = modem.capturedEnvelopes[i];
    if (i > 0) std::cout << ",";
    std::cout << "{\"slot\":" << unsigned(e.slot)
              << ",\"deviceId\":\"" << jsonEscape(e.deviceId)
              << "\",\"keyId\":\"" << jsonEscape(e.keyId)
              << "\",\"keyVersion\":\"" << jsonEscape(e.keyVersion)
              << "\",\"sid\":\"" << jsonEscape(e.sid)
              << "\",\"requestId\":\"" << jsonEscape(e.requestId)
              << "\",\"readingId\":\"" << jsonEscape(e.readingId)
              << "\",\"body\":\"" << jsonEscape(e.body)
              << "\",\"wireRequest\":\"" << jsonEscape(e.wireRequest)
              << "\"}";
  }
  std::cout << "]\n";
}

class InMemoryKeyValueStore : public lg22::ConfigKeyValueStore {
public:
  std::map<std::string, std::string> strings;
  std::map<std::string, bool> bools;
  std::map<std::string, float> floats;

  bool readString(const char *key, char *outBuf, size_t outCap) const override {
    auto it = strings.find(key);
    if (it == strings.end() || it->second.size() >= outCap) return false;
    snprintf(outBuf, outCap, "%s", it->second.c_str());
    return true;
  }
  bool readBool(const char *key, bool defaultVal) const override {
    auto it = bools.find(key);
    return it == bools.end() ? defaultVal : it->second;
  }
  bool readFloat(const char *key, float &outVal) const override {
    auto it = floats.find(key);
    if (it == floats.end()) return false;
    outVal = it->second;
    return true;
  }
  bool writeString(const char *key, const char *val) override {
    strings[key] = val ? val : "";
    return true;
  }
  bool writeBool(const char *key, bool val) override {
    bools[key] = val;
    return true;
  }
  bool writeFloat(const char *key, float val) override {
    floats[key] = val;
    return true;
  }
};

void testPrivateConfigLoaderIndependentFlagsAndBulbOffCalibration() {
  // 1. Empty store MUST leave all 3 stages disabled and all 6 private config fields unset.
  InMemoryKeyValueStore store;
  auto prof = lg22::node1ProvisionalProfile();
  lg22::PrivateRuntimeConfig cfg;
  lg22::loadPrivateRuntimeConfig(store, prof, cfg);
  assert(cfg.flags.localDiagnosticsEnabled == false);
  assert(cfg.flags.smsAlertsEnabled == false);
  assert(cfg.flags.gprsTelemetryEnabled == false);
  assert(cfg.hasHmacKey == false);
  assert(cfg.endpoint.valid() == false);
  assert(cfg.isSmsStageReady() == false);
  assert(cfg.isGprsStageReady(prof) == false);
  assert(cfg.hasVerifiedCalibration == false);

  // 2. Mandatory human-confirmed bulb-OFF guard (Phase 22D-1 Task 4):
  // LDR == 0 alone MUST NOT be assumed to guarantee the bulb is OFF!
  assert(lg22::isBulbSafelyOffForZeroCalibration(0, false, false, false) == false); // No human confirmation -> REJECT!
  assert(lg22::isBulbSafelyOffForZeroCalibration(1, false, false, true) == false);  // LDR == 1 -> REJECT!
  assert(lg22::isBulbSafelyOffForZeroCalibration(0, true, false, true) == false);   // Transitioning -> REJECT!
  assert(lg22::isBulbSafelyOffForZeroCalibration(0, false, true, true) == false);   // Settling -> REJECT!
  assert(lg22::isBulbSafelyOffForZeroCalibration(0, false, false, true) == true);   // Human-confirmed OFF + settled DAYLIGHT -> OK!

  // 3. Multimeter calibration helpers (CAL_VOLT + CAL_CURR) and persistence via saveVerifiedCalibration.
  float newVDiv = 0.0f;
  assert(lg22::computeCalibratedDividerRatio(12.15f, 3000.0f, prof.calibration, newVDiv) == true);
  assert(newVDiv > 5.00f && newVDiv < 5.06f);

  float newSens = 0.0f;
  assert(lg22::computeCalibratedAcsSensitivityMvPerA(1.75f, 1168.0f, 833.333f, prof.calibration, newSens) == true);
  assert(newSens > 60.5f && newSens < 63.0f);

  prof.calibration.voltageDividerRatio = newVDiv;
  prof.calibration.acs712ZeroMv = 833.333f;
  prof.calibration.acs712SensitivityMvPerA = newSens;
  prof.calibration.benchVerified = true;
  assert(lg22::saveVerifiedCalibration(store, prof) == true);

  // 4. Populate all 6 synthetic private config items (HMAC key, HTTPS endpoint, TLS anchor, APN, SMS recipient, calibration).
  store.writeString("hmac_key_hex", "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1");
  store.writeString("ep_host", "offline-ingress.luminagrid.test");
  store.writeString("ep_allowed", "offline-ingress.luminagrid.test");
  store.writeString("ca_pem", "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n");
  store.writeString("ca_sha256", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
  store.writeBool("ep_approved", true);
  store.writeString("apn", "smartlte");
  store.writeString("sms_to", "+639000000000");

  // Stage 1 only (Diagnostics ON; SMS OFF; GPRS OFF)
  store.writeBool("flag_diag", true);
  store.writeBool("flag_sms", false);
  store.writeBool("flag_gprs", false);
  auto prof1 = lg22::node1ProvisionalProfile();
  lg22::loadPrivateRuntimeConfig(store, prof1, cfg);
  assert(cfg.flags.localDiagnosticsEnabled == true);
  assert(cfg.isSmsStageReady() == false);
  assert(cfg.isGprsStageReady(prof1) == false);
  assert(cfg.hasHmacKey == true && cfg.hmacKey[0] == 0xA1 && cfg.hmacKey[31] == 0xA1);
  assert(cfg.endpoint.valid() == true);
  assert(std::string(prof1.cellularApn) == "smartlte");
  assert(cfg.hasVerifiedCalibration == true && prof1.calibration.benchVerified == true);

  // Stage 2 only (Diagnostics OFF; SMS ON; GPRS OFF)
  store.writeBool("flag_diag", false);
  store.writeBool("flag_sms", true);
  store.writeBool("flag_gprs", false);
  auto prof2 = lg22::node1ProvisionalProfile();
  lg22::loadPrivateRuntimeConfig(store, prof2, cfg);
  assert(cfg.flags.localDiagnosticsEnabled == false);
  assert(cfg.isSmsStageReady() == true);
  assert(cfg.isGprsStageReady(prof2) == false);

  // Stage 3 only (Diagnostics OFF; SMS OFF; GPRS ON)
  store.writeBool("flag_diag", false);
  store.writeBool("flag_sms", false);
  store.writeBool("flag_gprs", true);
  auto prof3 = lg22::node1ProvisionalProfile();
  lg22::loadPrivateRuntimeConfig(store, prof3, cfg);
  assert(cfg.flags.localDiagnosticsEnabled == false);
  assert(cfg.isSmsStageReady() == false);
  assert(cfg.isGprsStageReady(prof3) == true);

  // Production Firebase host in private config MUST fail closed!
  store.writeString("ep_host", "luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app");
  store.writeString("ep_allowed", "luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app");
  auto prof4 = lg22::node1ProvisionalProfile();
  lg22::loadPrivateRuntimeConfig(store, prof4, cfg);
  assert(cfg.endpoint.valid() == false);
  assert(cfg.isGprsStageReady(prof4) == false);
}

void testModemCheckAndUtcBootstrapDeadlockFix() {
  BcryptCrypto crypto;
  SimulatedSim800lDriver modem;
  lg22::Sim800lUartArbitrator arb;
  lg22::UtcClockSynchronizer clock;
  TestKeepAlive keepAlive;

  // 1. Healthy read-only MODEM_CHECK: queries AT, SIM, CREG, CSQ, CCLK with ZERO GPRS/TLS/HTTP/SMS traffic.
  lg22::ModemHealthReport rep{};
  assert(lg22::runReadOnlyModemHealthCheck(modem, arb, 12345, &keepAlive, rep) == true);
  assert(rep.uartAcquired == true);
  assert(rep.atAttempted == true && rep.atOk == true);
  assert(rep.simAttempted == true && rep.simReady == true);
  assert(rep.regAttempted == true && rep.registered == true && rep.signalOk == true && rep.csq == 18);
  assert(rep.clockAttempted == true && rep.clockRawPresent == true && rep.clockValidUtc == true);
  assert(std::string(rep.utcIso) == "2026-11-21T02:00:00.000Z");
  assert(rep.firstError == lg22::ModemStatus::OK);
  assert(arb.owner() == lg22::UartOwner::NONE);
  assert(modem.gprsCalls == 0 && modem.tlsCalls == 0 && modem.httpCalls == 0);
  assert(modem.deliveredSmsPayloads.empty() && modem.atCommands.empty());
  assert(keepAlive.sliceCalls > 0);

  // 2. AT_TIMEOUT fails fast without hanging and releases UART cleanly.
  modem.simStatus = lg22::ModemStatus::AT_TIMEOUT;
  assert(lg22::runReadOnlyModemHealthCheck(modem, arb, 13000, &keepAlive, rep) == false);
  assert(rep.uartAcquired == true && rep.atAttempted == true && rep.atOk == false);
  assert(rep.regAttempted == false && rep.clockAttempted == false);
  assert(rep.firstError == lg22::ModemStatus::AT_TIMEOUT);
  assert(arb.owner() == lg22::UartOwner::NONE);

  // 3. SIM_NOT_READY reports atOk=true, simReady=false, and still probes registration/clock cleanly.
  modem.simStatus = lg22::ModemStatus::SIM_NOT_READY;
  modem.regStatus = lg22::ModemStatus::NOT_REGISTERED;
  assert(lg22::runReadOnlyModemHealthCheck(modem, arb, 14000, &keepAlive, rep) == false);
  assert(rep.atOk == true && rep.simReady == false && rep.regAttempted == true && rep.registered == false);
  assert(rep.firstError == lg22::ModemStatus::SIM_NOT_READY);
  assert(arb.owner() == lg22::UartOwner::NONE);

  // 4. Uninitialized modem clock (04/01/01) reports clockRawPresent=true, clockValidUtc=false, CLOCK_UNAVAILABLE.
  modem.simStatus = lg22::ModemStatus::OK;
  modem.regStatus = lg22::ModemStatus::OK;
  modem.cclkResponse = "+CCLK: \"04/01/01,00:00:12+00\"";
  assert(lg22::runReadOnlyModemHealthCheck(modem, arb, 15000, &keepAlive, rep) == false);
  assert(rep.atOk == true && rep.simReady == true && rep.registered == true && rep.signalOk == true);
  assert(rep.clockRawPresent == true && rep.clockValidUtc == false);
  assert(rep.firstError == lg22::ModemStatus::CLOCK_UNAVAILABLE);
  assert(arb.owner() == lg22::UartOwner::NONE);

  // 5. Busy UART returns UART_BUSY immediately without stealing ownership.
  assert(arb.acquire(lg22::UartOwner::SMS_ALERT) == true);
  assert(lg22::runReadOnlyModemHealthCheck(modem, arb, 16000, &keepAlive, rep) == false);
  assert(rep.uartAcquired == false && rep.atAttempted == false && rep.firstError == lg22::ModemStatus::UART_BUSY);
  assert(arb.owner() == lg22::UartOwner::SMS_ALERT);
  arb.release(lg22::UartOwner::SMS_ALERT);

  // 6. UTC bootstrap deadlock fix:
  //    With an uninitialized clock at non-zero uptime (nowMs=25000):
  //    - Invalid 04/01/01 CCLK fails closed with CLOCK_UNAVAILABLE and upload stays BLOCKED_NO_TRUSTED_TIME.
  clock.reset();
  assert(lg22::bootstrapUtcClockFromModem(modem, arb, clock, 25000, &keepAlive) == lg22::ModemStatus::CLOCK_UNAVAILABLE);
  assert(clock.isSynchronized(25000) == false);
  assert(arb.owner() == lg22::UartOwner::NONE);

  //    - Valid NITZ CCLK synchronizes gUtcClock BEFORE tryUploadSample(), AND env.sampleNowMs=25000
  //      passes into Sim800lGprsTelemetrySink::transmit() so currentEpoch(25000) succeeds (no nowMs=0 wrap!).
  modem.cclkResponse = "+CCLK: \"26/11/21,10:00:00+32\"";
  assert(lg22::bootstrapUtcClockFromModem(modem, arb, clock, 25000, &keepAlive) == lg22::ModemStatus::OK);
  char isoUtc[25]{};
  assert(clock.nowIsoUtc(25000, isoUtc) == true);
  assert(std::string(isoUtc) == "2026-11-21T02:00:00.000Z");

  lg8::Endpoint testEp{};
  testEp.host = "offline-ingress.luminagrid.test";
  testEp.allowedHost = "offline-ingress.luminagrid.test";
  testEp.audience = lg7::audience;
  testEp.rootPem = "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n";
  testEp.rootSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  testEp.approved = true;
  lg22::Sim800lGprsTelemetrySink gprsSink(modem, arb, clock, testEp, crypto, &keepAlive);
  lg22::BoundedTelemetryUploader uploader;
  uploader.configure(true, 15000, 2500, true);
  auto n1 = makeOfflineSyntheticTestProfile(1, true);
  lg22::MeasuredTelemetry mt{1200, 1800, 2160, 1, true};
  uint8_t key1[32]{};
  memset(key1, 0xA1, 32);
  assert(uploader.tryUploadSample(
             n1, testEp, key1, mt, isoUtc,
             "r_2209_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             25000, crypto, gprsSink) == lg22::SendOutcome::COMMITTED);
  assert(arb.owner() == lg22::UartOwner::NONE);
}

} // namespace

int main() {
  testProfilesAndHardwareLdrControlMode();
  testOriginalAcs712CalibrationAndIncrementalAccumulator();
  testHardwareLdrRelayElectricalSettlingFaultDetectionAndSms();
  testUtcClockSynchronizerAndTimestampValidation();
  testSim800lGprsSmsUartCoordinationAndRelayResponsiveness();
  testFourNodeSim800lGprsSinkAndEmitEnvelopes();
  testPrivateConfigLoaderIndependentFlagsAndBulbOffCalibration();
  testModemCheckAndUtcBootstrapDeadlockFix();
  std::cout << "PHASE22A_NATIVE_TESTS:ALL_PASSED\n";
  return 0;
}
