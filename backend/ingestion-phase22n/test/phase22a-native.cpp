#include <fstream>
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
#include "VerifiedTlsRootCache.h"
#include "Node1UploadCadence.h"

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
  lg22::ModemStatus dnsStatus = lg22::ModemStatus::OK;
  lg22::ModemStatus tcpStatus = lg22::ModemStatus::OK;
  lg22::ModemStatus tlsStatus = lg22::ModemStatus::OK;
  lg22::ModemStatus httpStatus = lg22::ModemStatus::OK;
  std::string cannedHttpResponse;
  int simulatedStageCode = 0;
  std::string simulatedStageDetail = "OK";
  std::string simulatedResolvedIp = "104.16.132.229";
  mutable uint32_t simulatedElapsedStepMs = 0;
  mutable uint32_t simulatedMonotonicOffsetMs = 0;

  uint32_t monotonicMs(uint32_t fallbackNowMs) const override {
    if (simulatedElapsedStepMs > 0) {
      simulatedMonotonicOffsetMs += simulatedElapsedStepMs;
    }
    return fallbackNowMs + simulatedMonotonicOffsetMs;
  }

  bool failSmsPromptOnce = false;
  bool failSmsBodyOnce = false;
  int nextSmsMr = 42;
  int lastSmsMr = -1;
  uint32_t smsEscCleanupCalls = 0;
  std::string simulatedCarrier = "SMART";
  bool simulatedGprsReg = true;
  bool simulatedGprsAttached = true;
  lg22::ModemStatus ntpStatus = lg22::ModemStatus::OK;
  int simulatedNtpExpectedTz = lg22::SIM800_NTP_POLICY_TZ_QUARTERS;
  std::string ntpCclkResponse = "+CCLK: \"26/11/21,10:00:00+32\"";
  std::string simulatedCntpResult = "+CNTP: 1";
  std::string simulatedClts = "+CLTS: 0";
  std::string simulatedCntp = "+CNTP: pool.ntp.org,32";
  std::string simulatedCntpCaps = "+CNTP: 64,(-47~48)";
  std::string simulatedFwRev = "Revision:1418B05SIM800L24";
  std::string simulatedIp = "10.22.1.5";
  uint32_t cclkCalls = 0;
  uint32_t clockDiagCalls = 0;
  uint32_t ntpCalls = 0;
  uint32_t detachCalls = 0;
  uint32_t lastHttpTimeoutMs = 0;
  std::string lastRawWireRequest;

  uint32_t simChecks = 0;
  uint32_t regChecks = 0;
  uint32_t gprsCalls = 0;
  uint32_t dnsCalls = 0;
  uint32_t tcpCalls = 0;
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
    cclkCalls++;
    if (ka) ka->onModemWaitSlice(nowMs);
    if (cclkStatus != lg22::ModemStatus::OK) return cclkStatus;
    snprintf(cclkOut, 64, "%s", cclkResponse.c_str());
    return lg22::ModemStatus::OK;
  }

  lg22::ModemStatus resolveDns(
      const char *host,
      char resolvedIpOut[24],
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    dnsCalls++;
    if (ka) ka->onModemWaitSlice(nowMs);
    if (!host || !host[0] || dnsStatus != lg22::ModemStatus::OK) {
      if (resolvedIpOut) resolvedIpOut[0] = 0;
      return dnsStatus != lg22::ModemStatus::OK ? dnsStatus : lg22::ModemStatus::DNS_RESOLVE_FAILED;
    }
    if (resolvedIpOut) snprintf(resolvedIpOut, 24, "%s", simulatedResolvedIp.c_str());
    return lg22::ModemStatus::OK;
  }

  lg22::ModemStatus connectTcp(
      const char *hostOrIp,
      uint16_t port,
      uint32_t /*timeoutMs*/,
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    tcpCalls++;
    if (ka) ka->onModemWaitSlice(nowMs);
    if (!hostOrIp || !hostOrIp[0] || port != 443) return lg22::ModemStatus::TCP_CONNECT_FAILED;
    if (tcpStatus != lg22::ModemStatus::OK) return tcpStatus;
    if (tlsStatus == lg22::ModemStatus::TCP_CONNECT_FAILED) return lg22::ModemStatus::TCP_CONNECT_FAILED;
    return lg22::ModemStatus::OK;
  }

  int lastStageCode() const override { return simulatedStageCode; }
  void lastStageDetail(char out[40]) const override {
    if (out) snprintf(out, 40, "%s", simulatedStageDetail.c_str());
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
      uint32_t timeoutMs,
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    httpCalls++;
    lastHttpTimeoutMs = timeoutMs;
    if (ka) ka->onModemWaitSlice(nowMs);
    assert(wireRequest != nullptr && requestLen > 0);
    lastRawWireRequest.assign(wireRequest, requestLen);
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
    lastSmsMr = -1;
    if (failSmsBodyOnce) {
      failSmsBodyOnce = false;
      return lg22::ModemStatus::SMS_SEND_FAILED;
    }
    lastSmsMr = nextSmsMr;
    nextSmsMr = (nextSmsMr + 1) & 0xFF;
    deliveredSmsPayloads.emplace_back(body ? body : "");
    return lg22::ModemStatus::OK;
  }

  void smsAbortPendingPrompt(uint32_t nowMs, lg22::LocalControlKeepAlive *ka) override {
    if (ka) ka->onModemWaitSlice(nowMs);
    smsEscCleanupCalls++;
    atCommands.emplace_back("ESC_0x1B_AT_OK");
  }

  int lastSmsMessageRef() const override { return lastSmsMr; }

  lg22::ModemStatus queryGprsStatus(
      char carrierOut[32],
      bool &gprsRegOut,
      bool &gprsAttachedOut,
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    if (ka) ka->onModemWaitSlice(nowMs);
    if (carrierOut) snprintf(carrierOut, 32, "%s", simulatedCarrier.c_str());
    gprsRegOut = simulatedGprsReg;
    gprsAttachedOut = simulatedGprsAttached;
    return gprsRegOut ? lg22::ModemStatus::OK : lg22::ModemStatus::NOT_REGISTERED;
  }

  lg22::ModemStatus syncClockViaGprsNtp(
      const char *apn,
      char cclkOut[64],
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    assert(apn != nullptr && apn[0] != '\0');
    ntpCalls++;
    if (ka) ka->onModemWaitSlice(nowMs);
    if (ntpStatus != lg22::ModemStatus::OK) return ntpStatus;
    snprintf(cclkOut, 64, "%s", ntpCclkResponse.c_str());
    return lg22::ModemStatus::OK;
  }

  int ntpExpectedTzQuarters() const override { return simulatedNtpExpectedTz; }

  void lastCntpResult(char out[64]) const override {
    if (out) snprintf(out, 64, "%s", simulatedCntpResult.c_str());
  }

  void queryClockDiagnostics(
      char cltsOut[24],
      char cntpOut[48],
      char cntpCapsOut[48],
      char fwRevOut[40],
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    clockDiagCalls++;
    if (ka) ka->onModemWaitSlice(nowMs);
    if (cltsOut) snprintf(cltsOut, 24, "%s", simulatedClts.c_str());
    if (cntpOut) snprintf(cntpOut, 48, "%s", simulatedCntp.c_str());
    if (cntpCapsOut) snprintf(cntpCapsOut, 48, "%s", simulatedCntpCaps.c_str());
    if (fwRevOut) snprintf(fwRevOut, 40, "%s", simulatedFwRev.c_str());
  }

  lg22::ModemStatus testGprsAttachAndIp(
      const char *apn,
      char ipOut[24],
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *ka) override {
    if (ipOut) snprintf(ipOut, 24, "NONE");
    const auto st = attachGprs(apn, nowMs, ka);
    if (st != lg22::ModemStatus::OK) return st;
    if (ipOut) snprintf(ipOut, 24, "%s", simulatedIp.c_str());
    return lg22::ModemStatus::OK;
  }

  void detachGprs(uint32_t nowMs, lg22::LocalControlKeepAlive *ka) override {
    detachCalls++;
    if (ka) ka->onModemWaitSlice(nowMs);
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
  const auto n3 = lg22::node3ProvisionalProfile();
  const auto n4 = lg22::node4ProvisionalProfile();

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
  assert(n2.slot == 2);
  assert(strcmp(n2.logicalNode, "node002") == 0);
  assert(strcmp(n2.deviceId, "lg22-node002") == 0);
  assert(strcmp(n2.sid, "2") == 0);
  assert(n2.streetlightId == 2);
  assert(strcmp(n2.keyId, "k_node002_v1") == 0);
  assert(n2.relayControlMode == lg22::RelayControlMode::HARDWARE_LDR_CONTROL);
  assert(n2.pins.relayControlPin == lg22::PIN_UNCONFIGURED);
  assert(n2.pins.voltageAdcPin == 34 && n2.pins.currentAdcPin == 35 && n2.pins.ldrDigitalPin == 27);
  assert(n2.pins.sim800RxPin == 16 && n2.pins.sim800TxPin == 17);
  assert(lg22::relayDriveReady(n2) == true);
  assert(lg22::cellularProfileReady(n2) == true); // Phase 60A: Smart carrier APN "internet" confirmed
  assert(strcmp(n2.cellularApn, "internet") == 0);
  assert(n2.sim800Baud == 115200);
  assert(n2.calibration.benchVerified == false);  // Uncalibrated until Node 2 bench verification
  assert(lg22::sensorCalibrationVerified(n2) == false);
  // ACS712 5A nominal with 10k/20k divider (must NOT copy Node 1 measured 1579.77 / 128.215 / 5.0785)
  assert(n2.calibration.voltageDividerRatio == 5.0f);
  assert(n2.calibration.acs712ZeroMv > 1666.0f && n2.calibration.acs712ZeroMv < 1667.0f);
  assert(n2.calibration.acs712SensitivityMvPerA > 123.0f && n2.calibration.acs712SensitivityMvPerA < 124.0f);
  assert(lg22::smsAlertsReady(n2) == false);

  // Node 3 & Node 4 verified hardware profiles (independent identity, keyId, unverified calibration, empty default APN).
  assert(lg22::validateHardwareProfile(n3) == lg22::ProfileStatus::OK);
  assert(n3.slot == 3 && strcmp(n3.logicalNode, "node003") == 0 && strcmp(n3.keyId, "k_node003_v1") == 0);
  assert(n3.sim800Baud == 9600 && n3.calibration.benchVerified == false && !lg22::cellularProfileReady(n3));
  assert(lg22::validateHardwareProfile(n4) == lg22::ProfileStatus::OK);
  assert(n4.slot == 4 && strcmp(n4.logicalNode, "node004") == 0 && strcmp(n4.keyId, "k_node004_v1") == 0);
  assert(n4.sim800Baud == 9600 && n4.calibration.benchVerified == false && !lg22::cellularProfileReady(n4));

  // Unconfigured sentinel & Node 5 demo record -> rejected fail-closed.
  assert(lg22::validateHardwareProfile(lg22::unconfiguredSentinelProfile(5)) == lg22::ProfileStatus::INVALID_NODE_SLOT);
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

  // 3b. Unsynchronized UtcClockSynchronizer MUST fail closed inside Sim800lGprsTelemetrySink::transmit()
  //     with ZERO unverified queryCclk() fallback, ZERO GPRS attach, ZERO TLS, and ZERO HTTP!
  modem.cclkResponse = "+CCLK: \"26/11/21,15:06:10+32\"";
  assert(uploader.tryUploadSample(
             n1Verified, testEp, key1, mt, "2026-11-21T02:00:00.000Z",
             "r_2201_0001", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             20000, crypto, gprsSink) == lg22::SendOutcome::BLOCKED_NO_TRUSTED_TIME);
  assert(gprsSink.lastModemStatus() == lg22::ModemStatus::CLOCK_UNAVAILABLE);
  assert(modem.cclkCalls == 0 && modem.gprsCalls == 0 && modem.tlsCalls == 0 && modem.httpCalls == 0);
  // Reset uploader backoff and synchronize clock via verified NTP (+00) for step 4 tests.
  uploader.configure(true, 15000, 2500, true);
  assert(lg22::bootstrapUtcClockFromModem(modem, arb, clock, 20000, &keepAlive, n1Verified.cellularApn) ==
         lg22::ModemStatus::OK);
  assert(modem.cclkCalls == 0 && modem.ntpCalls == 1);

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
  assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,02:00:00+00\"", 0, 20000) == true);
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
  bool removeKey(const char *key) override {
    strings.erase(key);
    bools.erase(key);
    floats.erase(key);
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

  // 1. Healthy read-only MODEM_CHECK: queries AT, SIM, CREG, CSQ, COPS, CGREG, CGATT, CCLK,
  //    CLTS?, CNTP?, CNTP=?, and GMR with ZERO GPRS/NTP/TLS/HTTP/SMS traffic.
  lg22::ModemHealthReport rep{};
  assert(lg22::runReadOnlyModemHealthCheck(modem, arb, 12345, &keepAlive, rep) == true);
  assert(rep.uartAcquired == true);
  assert(rep.atAttempted == true && rep.atOk == true);
  assert(rep.simAttempted == true && rep.simReady == true);
  assert(rep.regAttempted == true && rep.registered == true && rep.signalOk == true && rep.csq == 18);
  assert(rep.clockDiagAttempted == true && modem.clockDiagCalls == 1);
  assert(std::string(rep.cltsState) == "+CLTS: 0");
  assert(std::string(rep.cntpConfig) == "+CNTP: pool.ntp.org,32");
  assert(std::string(rep.cntpCaps) == "+CNTP: 64,(-47~48)");
  assert(std::string(rep.modemFwRev) == "Revision:1418B05SIM800L24");
  assert(rep.clockAttempted == true && rep.clockRawPresent == true && rep.clockValidUtc == true);
  assert(rep.clockHasTz == true && rep.clockTzQuarters == 32);
  assert(std::string(rep.utcIso) == "2026-11-21T02:00:00.000Z");
  assert(rep.firstError == lg22::ModemStatus::OK);
  assert(arb.owner() == lg22::UartOwner::NONE);
  assert(modem.gprsCalls == 0 && modem.ntpCalls == 0 && modem.tlsCalls == 0 && modem.httpCalls == 0);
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

  // 6. UTC bootstrap deadlock fix & fail-closed unverified-CCLK guard:
  //    With an uninitialized clock at non-zero uptime (nowMs=25000):
  //    - Missing APN fails closed with CLOCK_UNAVAILABLE even if AT+CCLK? returns a plausible local string.
  clock.reset();
  modem.cclkResponse = "+CCLK: \"26/11/21,10:00:00+32\"";
  const uint32_t cclkBeforeBootstrap = modem.cclkCalls;
  assert(lg22::bootstrapUtcClockFromModem(modem, arb, clock, 25000, &keepAlive, nullptr) ==
         lg22::ModemStatus::CLOCK_UNAVAILABLE);
  assert(clock.isSynchronized(25000) == false);
  assert(modem.cclkCalls == cclkBeforeBootstrap);
  assert(arb.owner() == lg22::UartOwner::NONE);

  //    - Verified GPRS NTP with matching policy timezone (+32) synchronizes gUtcClock BEFORE
  //      tryUploadSample(), AND env.sampleNowMs=25000 passes into Sim800lGprsTelemetrySink::transmit()
  //      so currentEpoch(25000) succeeds (no nowMs=0 wrap!).
  modem.ntpCclkResponse = "+CCLK: \"26/11/21,10:00:00+32\"";
  assert(lg22::bootstrapUtcClockFromModem(modem, arb, clock, 25000, &keepAlive, "internet") ==
         lg22::ModemStatus::OK);
  assert(modem.cclkCalls == cclkBeforeBootstrap);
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

void testPhase22nGprsTestUtcNtpProvisioningAndStagingProbe() {
  BcryptCrypto crypto;
  SimulatedSim800lDriver modem;
  lg22::Sim800lUartArbitrator arb;
  lg22::UtcClockSynchronizer clock;
  TestKeepAlive keepAlive;

  // 1. Extended read-only MODEM_CHECK reports carrier, CGREG, and CGATT with ZERO GPRS attach/SMS/HTTP.
  lg22::ModemHealthReport mrep{};
  assert(lg22::runReadOnlyModemHealthCheck(modem, arb, 5000, &keepAlive, mrep) == true);
  assert(mrep.gprsStatusAttempted == true);
  assert(std::string(mrep.carrier) == "SMART");
  assert(mrep.gprsRegistered == true && mrep.gprsAttached == true);
  assert(modem.gprsCalls == 0 && modem.ntpCalls == 0 && modem.httpCalls == 0);

  // 2. Secret-safe NVS provisioning helpers (PROV_APN, PROV_HMAC, PROV_ENDPOINT, PROV_CA, PROV_CLEAR).
  InMemoryKeyValueStore store;
  assert(lg22::provisionApn(store, "bad apn with spaces") == false);
  assert(lg22::provisionApn(store, "internet") == true);
  assert(lg22::provisionHmacKeyHex(store, "not_hex") == false);
  const char *node1KeyHex = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
  assert(lg22::provisionHmacKeyHex(store, node1KeyHex) == true);
  // Direct Firebase host MUST be rejected by provisionEndpointHostAndSha256:
  assert(lg22::provisionEndpointHostAndSha256(
             store, "luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app",
             "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef") == false);
  assert(lg22::provisionEndpointHostAndSha256(
             store, "tunnel-test.luminagrid.test",
             "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef") == true);
  // Endpoint stays unapproved until valid Root CA PEM is provisioned:
  auto pCheck = lg22::node1ProvisionalProfile();
  lg22::PrivateRuntimeConfig cfg;
  lg22::loadPrivateRuntimeConfig(store, pCheck, cfg);
  assert(cfg.endpoint.valid() == false);
  assert(lg22::provisionRootCaPemAndApprove(store, "NOT_A_PEM") == false);
  const char *testPem =
      "-----BEGIN CERTIFICATE-----\n"
      "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA00000000000000000000\n"
      "-----END CERTIFICATE-----\n";
  assert(lg22::provisionRootCaPemAndApprove(store, testPem) == true);
  lg22::loadPrivateRuntimeConfig(store, pCheck, cfg);
  assert(cfg.endpoint.valid() == true);
  assert(cfg.hasHmacKey == true);
  assert(cfg.isSmsStageReady() == false && cfg.isGprsStageReady(pCheck) == false); // STILL DISARMED!
  assert(pCheck.calibration.benchVerified == false);

  // 3. Separately triggered GPRS_TEST acquires verified UTC via SIM800L GPRS SNTP (AT+CNTP) with
  //    configured policy timezone (+32), attaches GPRS + gets IP, verifies TLS 1.2 handshake only
  //    (ZERO HTTP telemetry), and detaches cleanly.
  modem.cclkResponse = "+CCLK: \"04/01/01,00:00:05+00\"";
  modem.ntpCclkResponse = "+CCLK: \"26/11/21,10:00:00+32\"";
  lg22::GprsTestReport grep{};
  assert(lg22::runOneShotGprsTest(
             modem, arb, clock, pCheck.cellularApn, &cfg.endpoint, &crypto,
             30000, &keepAlive, grep) == true);
  assert(grep.uartAcquired == true && grep.simReady == true && grep.registered == true && grep.csq == 18);
  assert(grep.utcSynced == true && std::string(grep.utcSource) == "NTP");
  assert(std::string(grep.rawNtpCclk) == "+CCLK: \"26/11/21,10:00:00+32\"");
  assert(std::string(grep.utcIso) == "2026-11-21T02:00:00.000Z");
  assert(grep.gprsConnected == true && std::string(grep.ipAddr) == "10.22.1.5");
  assert(grep.tlsAttempted == true && grep.tlsVerified == true);
  assert(modem.httpCalls == 0 && modem.detachCalls >= 1 && arb.owner() == lg22::UartOwner::NONE);

  // 4. GPRS_TEST failure path: both NITZ & NTP unavailable -> fails closed with CLOCK_UNAVAILABLE & detaches!
  clock.reset();
  modem.ntpStatus = lg22::ModemStatus::CLOCK_UNAVAILABLE;
  assert(lg22::runOneShotGprsTest(
             modem, arb, clock, pCheck.cellularApn, &cfg.endpoint, &crypto,
             31000, &keepAlive, grep) == false);
  assert(grep.utcSynced == false && grep.status == lg22::ModemStatus::CLOCK_UNAVAILABLE);
  assert(grep.tlsAttempted == false && arb.owner() == lg22::UartOwner::NONE);

  // 5. Distinct non-production STAGING_PROBE works even when benchVerified==false (while production
  //    /v1/device/telemetry remains strictly BLOCKED_UNCALIBRATED!).
  modem.ntpStatus = lg22::ModemStatus::OK;
  const char *probeReqId = "cccc0000000000000000000000000001";
  const char *probeNonce = "dddd0000000000000000000000000001";
  modem.cannedHttpResponse =
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n\r\n"
      "{\"code\":\"committed\",\"request_id\":\"cccc0000000000000000000000000001\"}";
  lg22::StagingProbeReport srep{};
  assert(pCheck.calibration.benchVerified == false);
  assert(lg22::runOneShotStagingProbe(
             modem, arb, clock, pCheck, cfg.endpoint, cfg.hmacKey,
             probeNonce, probeReqId, 32000, crypto, &keepAlive, srep) == true);
  assert(srep.utcSynced == true && srep.tlsVerified == true && srep.httpStatus == 200 && srep.receiptVerified == true);
  assert(modem.lastRawWireRequest.find("POST /v1/device/staging-probe HTTP/1.1") == 0);
  assert(arb.owner() == lg22::UartOwner::NONE);

  // Emit the C++-signed STAGING_PROBE wire request for Node.js reverse-proxy verification!
  std::cout << "PHASE22N_STAGING_PROBE:"
            << "{\"requestId\":\"" << probeReqId
            << "\",\"wireRequest\":\"" << jsonEscape(modem.lastRawWireRequest) << "\"}\n";

  // Clear provisioned credentials and verify everything resets & disarms cleanly:
  assert(lg22::clearProvisionedCredentials(store) == true);
  auto pCleared = lg22::node1ProvisionalProfile();
  lg22::loadPrivateRuntimeConfig(store, pCleared, cfg);
  assert(cfg.hasHmacKey == false && cfg.endpoint.valid() == false);
  assert(cfg.isSmsStageReady() == false && cfg.isGprsStageReady(pCleared) == false);
}

void testClockTimezoneConsistencyAndAllAcquisitionPaths() {
  BcryptCrypto crypto;
  lg22::Sim800lUartArbitrator arb;
  lg22::UtcClockSynchronizer clock;
  TestKeepAlive keepAlive;
  char iso[25]{};

  // --- (A) Legitimate Philippine local time (+32 = UTC+08:00) converts accurately to UTC ---
  lg22::ParsedSim800Cclk parsed{};
  assert(lg22::parseSim800Cclk("+CCLK: \"26/11/21,23:06:10+32\"", parsed) == true);
  assert(parsed.tzQuarters == 32);
  assert(lg22::epochUtcToIso(parsed.utcEpoch, iso) == true);
  assert(std::string(iso) == "2026-11-21T15:06:10.000Z");

  // Also preserve negative timezone offsets (-32 = UTC-08:00: 07:06:10-08:00 == 15:06:10Z)
  assert(lg22::parseSim800Cclk("+CCLK: \"26/11/21,07:06:10-32\"", parsed) == true);
  assert(parsed.tzQuarters == -32);
  assert(lg22::epochUtcToIso(parsed.utcEpoch, iso) == true);
  assert(std::string(iso) == "2026-11-21T15:06:10.000Z");

  clock.reset();
  assert(clock.syncFromSim800Cclk("+CCLK: \"26/11/21,23:06:10+32\"", 10000) == true);
  assert(clock.nowIsoUtc(10000, iso) == true);
  assert(std::string(iso) == "2026-11-21T15:06:10.000Z");

  clock.reset();
  bool tzMismatch = true;
  assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,23:06:10+32\"", 32, 10000, &tzMismatch) == true);
  assert(tzMismatch == false);
  assert(clock.nowIsoUtc(10000, iso) == true);
  assert(std::string(iso) == "2026-11-21T15:06:10.000Z");

  // --- (B) Legitimate UTC with +00 (and -00) converts accurately to UTC ---
  assert(lg22::parseSim800Cclk("+CCLK: \"26/11/21,15:06:10+00\"\r\n\r\nOK\r\n", parsed) == true);
  assert(parsed.tzQuarters == 0);
  assert(lg22::epochUtcToIso(parsed.utcEpoch, iso) == true);
  assert(std::string(iso) == "2026-11-21T15:06:10.000Z");

  assert(lg22::parseSim800Cclk("+CCLK: \"26/11/21,15:06:10-00\"", parsed) == true);
  assert(parsed.tzQuarters == 0);
  assert(lg22::epochUtcToIso(parsed.utcEpoch, iso) == true);
  assert(std::string(iso) == "2026-11-21T15:06:10.000Z");

  clock.reset();
  tzMismatch = true;
  assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,15:06:10+00\"", 0, 10000, &tzMismatch) == true);
  assert(tzMismatch == false);
  assert(clock.nowIsoUtc(10000, iso) == true);
  assert(std::string(iso) == "2026-11-21T15:06:10.000Z");

  // --- (C) Physically observed inconsistent "+CCLK: \"26/11/21,15:06:10+32\"" with expectedTz=0 ---
  // Must fail closed with tzMismatch=true and leave clock unsynchronized.
  clock.reset();
  tzMismatch = false;
  assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,15:06:10+32\"", 0, 10000, &tzMismatch) == false);
  assert(tzMismatch == true);
  assert(clock.isSynchronized(10000) == false);

  // Also test the earlier observed GPRS_TEST mismatch ("26/11/21,13:22:36+32" with expectedTz=0)
  tzMismatch = false;
  assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,13:22:36+32\"", 0, 10000, &tzMismatch) == false);
  assert(tzMismatch == true);
  assert(clock.isSynchronized(10000) == false);

  // --- (D) Invalid modem RTC dates, missing timezone suffixes, and malformed +CCLK strings ---
  const char *const invalidCclkCases[] = {
    "+CCLK: \"04/01/01,00:00:12+00\"", // uninitialized SIM800L default RTC
    "+CCLK: \"04/01/01,00:00:12+32\"", // uninitialized RTC with +32
    "+CCLK: \"25/12/31,23:59:59+00\"", // before UTC_EPOCH_MIN (2026-01-01)
    "+CCLK: \"31/01/01,00:00:00+00\"", // at/after UTC_EPOCH_MAX (2031-01-01)
    "+CCLK: \"70/01/01,00:00:00+00\"", // far-future RTC
    "+CCLK: \"26/02/29,12:00:00+00\"", // 2026 is not a leap year
    "+CCLK: \"26/02/30,12:00:00+00\"", // impossible calendar date
    "+CCLK: \"26/13/01,12:00:00+00\"", // invalid month
    "+CCLK: \"26/11/21,24:00:00+00\"", // invalid hour
    "+CCLK: \"26/11/21,15:06:10\"",    // missing +-ZZ suffix (must NOT silently default to 0)
    "+CCLK: \"26/11/21,15:06:10+60\"", // timezone > +56 quarters (+14:00)
    "+CCLK: \"26/11/21,15:06:10-52\"", // timezone < -48 quarters (-12:00)
    "+CCLK: \"26/11/21,15:06:10+009\"",// trailing digit inside quotes
    "+CCLK: \"26/11/21,15:06:10+00",   // missing closing quote
    "",                                // empty string
  };
  for (const char *bad : invalidCclkCases) {
    assert(lg22::parseSim800Cclk(bad, parsed) == false);
    tzMismatch = true;
    assert(clock.syncFromNtpCclk(bad, 0, 10000, &tzMismatch) == false);
    assert(tzMismatch == false);
    assert(clock.isSynchronized(10000) == false);
  }

  // --- (E) All affected clock acquisition paths fail closed on the physically observed mismatch ---
  lg8::Endpoint testEp{};
  testEp.host = "offline-ingress.luminagrid.test";
  testEp.allowedHost = "offline-ingress.luminagrid.test";
  testEp.audience = lg7::audience;
  testEp.rootPem = "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n";
  testEp.rootSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  testEp.approved = true;

  auto n1 = makeOfflineSyntheticTestProfile(1, true);
  uint8_t key1[32]{};
  memset(key1, 0xA1, 32);
  lg22::MeasuredTelemetry mt{1200, 1800, 2160, 1, true};

  {
    SimulatedSim800lDriver modem;
    modem.simulatedNtpExpectedTz = 0; // matches AT+CNTP="pool.ntp.org",0
    modem.cclkResponse = "+CCLK: \"26/11/21,15:06:10+32\"";
    modem.ntpCclkResponse = "+CCLK: \"26/11/21,15:06:10+32\"";
    clock.reset();

    // Path 1: bootstrapUtcClockFromModem() MUST return CLOCK_TZ_MISMATCH and leave clock unsynced.
    assert(lg22::bootstrapUtcClockFromModem(modem, arb, clock, 40000, &keepAlive, "internet") ==
           lg22::ModemStatus::CLOCK_TZ_MISMATCH);
    assert(clock.isSynchronized(40000) == false);
    assert(modem.cclkCalls == 0 && modem.ntpCalls == 1 && arb.owner() == lg22::UartOwner::NONE);

    // Path 2: runOneShotGprsTest() MUST fail closed with CLOCK_TZ_MISMATCH and SKIP BearSSL TLS.
    // Even if clock had a prior synced epoch, a failed/mismatched GPRS_TEST MUST reset clock!
    assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,15:06:10+00\"", 0, 39000) == true);
    lg22::GprsTestReport grep{};
    assert(lg22::runOneShotGprsTest(
               modem, arb, clock, "internet", &testEp, &crypto, 41000, &keepAlive, grep) == false);
    assert(grep.utcSynced == false);
    assert(std::string(grep.utcSource) == "NONE");
    assert(std::string(grep.rawNtpCclk) == "+CCLK: \"26/11/21,15:06:10+32\"");
    assert(grep.gprsConnected == true);
    assert(grep.tlsAttempted == false && grep.tlsVerified == false);
    assert(grep.status == lg22::ModemStatus::CLOCK_TZ_MISMATCH);
    assert(clock.isSynchronized(41000) == false);
    assert(modem.cclkCalls == 0 && modem.tlsCalls == 0 && modem.httpCalls == 0);
    assert(arb.owner() == lg22::UartOwner::NONE);

    // Path 3: runOneShotStagingProbe() MUST fail closed with CLOCK_TZ_MISMATCH BEFORE GPRS/TLS/HTTP.
    const uint32_t gprsBeforeProbe = modem.gprsCalls;
    lg22::StagingProbeReport srep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, n1, testEp, key1,
               "dddd0000000000000000000000000002", "cccc0000000000000000000000000002",
               42000, crypto, &keepAlive, srep) == false);
    assert(srep.utcSynced == false && srep.tlsVerified == false && srep.receiptVerified == false);
    assert(srep.status == lg22::ModemStatus::CLOCK_TZ_MISMATCH);
    assert(std::string(srep.rawNtpCclk) == "+CCLK: \"26/11/21,15:06:10+32\"");
    assert(modem.cclkCalls == 0 && modem.gprsCalls == gprsBeforeProbe);
    assert(modem.tlsCalls == 0 && modem.httpCalls == 0 && arb.owner() == lg22::UartOwner::NONE);

    // Path 4: Sim800lGprsTelemetrySink::transmit() MUST fail closed with BLOCKED_NO_TRUSTED_TIME
    // both when clock is unsynchronized and when a previously valid clock expires (> maxAgeMs).
    lg22::Sim800lGprsTelemetrySink sink(modem, arb, clock, testEp, crypto, &keepAlive);
    lg22::BoundedTelemetryUploader up;
    up.configure(true, 15000, 2500, true);
    assert(up.tryUploadSample(
               n1, testEp, key1, mt, "2026-11-21T15:06:10.000Z",
               "r_2201_aa01", "11111111111111111111111111111112", "aaaa0000000000000000000000000010",
               43000, crypto, sink) == lg22::SendOutcome::BLOCKED_NO_TRUSTED_TIME);
    assert(sink.lastModemStatus() == lg22::ModemStatus::CLOCK_UNAVAILABLE);
    assert(modem.cclkCalls == 0 && modem.gprsCalls == gprsBeforeProbe && modem.tlsCalls == 0);

    // Expired verified clock (> DEFAULT_CLOCK_MAX_AGE_MS = 3600000 ms) must also fail closed without queryCclk.
    assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,15:06:10+00\"", 0, 1000) == true);
    up.configure(true, 15000, 2500, true);
    assert(up.tryUploadSample(
               n1, testEp, key1, mt, "2026-11-21T16:06:15.000Z",
               "r_2201_aa02", "11111111111111111111111111111113", "aaaa0000000000000000000000000011",
               1000 + lg22::DEFAULT_CLOCK_MAX_AGE_MS + 5000, crypto, sink) ==
           lg22::SendOutcome::BLOCKED_NO_TRUSTED_TIME);
    assert(sink.lastModemStatus() == lg22::ModemStatus::CLOCK_UNAVAILABLE);
    assert(modem.cclkCalls == 0 && modem.gprsCalls == gprsBeforeProbe && modem.tlsCalls == 0);

    // Path 5: Read-only MODEM_CHECK reports raw CCLK + CLTS/CNTP/CNTP_CAPS/FW with ZERO GPRS/NTP/TLS/HTTP.
    const uint32_t ntpBeforeCheck = modem.ntpCalls;
    lg22::ModemHealthReport mrep{};
    assert(lg22::runReadOnlyModemHealthCheck(modem, arb, 44000, &keepAlive, mrep) == true);
    assert(std::string(mrep.rawCclk) == "+CCLK: \"26/11/21,15:06:10+32\"");
    assert(mrep.clockHasTz == true && mrep.clockTzQuarters == 32);
    assert(std::string(mrep.cltsState) == "+CLTS: 0");
    assert(std::string(mrep.cntpConfig) == "+CNTP: pool.ntp.org,32");
    assert(std::string(mrep.cntpCaps) == "+CNTP: 64,(-47~48)");
    assert(std::string(mrep.modemFwRev) == "Revision:1418B05SIM800L24");
    assert(modem.ntpCalls == ntpBeforeCheck && modem.gprsCalls == gprsBeforeProbe && modem.tlsCalls == 0);
  }

  // --- (F) Failed or unavailable NTP fails closed across ALL paths even with plausible AT+CCLK? ---
  {
    SimulatedSim800lDriver modem;
    modem.cclkResponse = "+CCLK: \"26/11/21,23:06:10+32\"";
    modem.ntpStatus = lg22::ModemStatus::GPRS_ATTACH_FAILED;
    clock.reset();

    assert(lg22::bootstrapUtcClockFromModem(modem, arb, clock, 50000, &keepAlive, "internet") ==
           lg22::ModemStatus::GPRS_ATTACH_FAILED);
    assert(clock.isSynchronized(50000) == false && modem.cclkCalls == 0);

    lg22::StagingProbeReport srep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, n1, testEp, key1,
               "dddd0000000000000000000000000003", "cccc0000000000000000000000000003",
               51000, crypto, &keepAlive, srep) == false);
    assert(srep.utcSynced == false && srep.status == lg22::ModemStatus::GPRS_ATTACH_FAILED);
    assert(modem.cclkCalls == 0 && modem.gprsCalls == 0 && modem.tlsCalls == 0 && modem.httpCalls == 0);

    modem.ntpStatus = lg22::ModemStatus::CLOCK_UNAVAILABLE;
    lg22::GprsTestReport grep{};
    assert(lg22::runOneShotGprsTest(
               modem, arb, clock, "internet", &testEp, &crypto, 52000, &keepAlive, grep) == false);
    assert(grep.utcSynced == false && grep.status == lg22::ModemStatus::CLOCK_UNAVAILABLE);
    assert(grep.tlsAttempted == false && modem.cclkCalls == 0 && modem.tlsCalls == 0);
  }

  // --- (G) Positive end-to-end verification for BOTH +00 UTC and +32 PH local NTP configurations ---
  for (int tc = 0; tc < 2; ++tc) {
    SimulatedSim800lDriver modem;
    modem.cclkResponse = "+CCLK: \"04/01/01,00:00:05+00\"";
    modem.simulatedNtpExpectedTz = (tc == 0) ? 0 : 32;
    modem.ntpCclkResponse = (tc == 0)
                                ? "+CCLK: \"26/11/21,15:06:10+00\""
                                : "+CCLK: \"26/11/21,23:06:10+32\"";
    clock.reset();
    assert(lg22::bootstrapUtcClockFromModem(modem, arb, clock, 60000, &keepAlive, "internet") ==
           lg22::ModemStatus::OK);
    assert(clock.nowIsoUtc(60000, iso) == true);
    assert(std::string(iso) == "2026-11-21T15:06:10.000Z");

    clock.reset();
    lg22::GprsTestReport grep{};
    assert(lg22::runOneShotGprsTest(
               modem, arb, clock, "internet", &testEp, &crypto, 61000, &keepAlive, grep) == true);
    assert(grep.utcSynced == true && std::string(grep.utcSource) == "NTP");
    assert(std::string(grep.utcIso) == "2026-11-21T15:06:10.000Z");
    assert(grep.tlsAttempted == true && grep.tlsVerified == true);

    clock.reset();
    const char *reqId = (tc == 0) ? "cccc0000000000000000000000000010" : "cccc0000000000000000000000000011";
    const char *nonce = (tc == 0) ? "dddd0000000000000000000000000010" : "dddd0000000000000000000000000011";
    modem.cannedHttpResponse =
        std::string("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n\r\n"
                    "{\"code\":\"committed\",\"request_id\":\"") + reqId + "\"}";
    lg22::StagingProbeReport srep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, n1, testEp, key1, nonce, reqId, 62000, crypto, &keepAlive, srep) == true);
    assert(srep.utcSynced == true && srep.tlsVerified == true && srep.receiptVerified == true);
    assert(modem.lastRawWireRequest.find("X-LG-Timestamp: 2026-11-21T15:06:10.000Z\r\n") != std::string::npos);
    assert(modem.cclkCalls == 0);
  }
}

void testIsolatedNtpTestRolloverAndBackoff() {
  lg22::Sim800lUartArbitrator arb;
  lg22::UtcClockSynchronizer clock;
  TestKeepAlive keepAlive;
  char iso[25]{};

  // --- (1) Single authoritative timezone policy == 32 (UTC+08:00) & exact 23:48:31+32 -> 15:48:31Z ---
  assert(lg22::SIM800_NTP_POLICY_TZ_QUARTERS == 32);
  lg22::ParsedSim800Cclk parsed{};
  assert(lg22::parseSim800Cclk("+CCLK: \"26/11/21,23:48:31+32\"", parsed) == true);
  assert(parsed.tzQuarters == 32);
  assert(lg22::epochUtcToIso(parsed.utcEpoch, iso) == true);
  assert(std::string(iso) == "2026-11-21T15:48:31.000Z");

  // --- (2) Isolated NTP_TEST: success path (captures before/CNTP/after, ZERO TLS/HTTP/SMS/TinyGSM GPRS) ---
  {
    SimulatedSim800lDriver modem;
    assert(modem.ntpExpectedTzQuarters() == 32);
    modem.cclkResponse = "+CCLK: \"26/11/21,15:48:31+32\"";
    modem.ntpCclkResponse = "+CCLK: \"26/11/21,23:48:31+32\"";
    modem.simulatedCntpResult = "+CNTP: 1";
    clock.reset();

    lg22::NtpTestReport rep{};
    assert(lg22::runOneShotNtpTest(modem, arb, clock, "internet", 70000, &keepAlive, rep) == true);
    assert(rep.uartAcquired == true && rep.simReady == true && rep.registered == true && rep.csq == 18);
    assert(rep.policyTzQuarters == 32);
    assert(std::string(rep.rawCclkBefore) == "+CCLK: \"26/11/21,15:48:31+32\"");
    assert(std::string(rep.rawCntpResult) == "+CNTP: 1");
    assert(std::string(rep.rawCclkAfter) == "+CCLK: \"26/11/21,23:48:31+32\"");
    assert(rep.utcSynced == true);
    assert(std::string(rep.utcIso) == "2026-11-21T15:48:31.000Z");
    assert(rep.status == lg22::ModemStatus::OK);
    assert(clock.nowIsoUtc(70000, iso) == true && std::string(iso) == "2026-11-21T15:48:31.000Z");
    assert(modem.ntpCalls == 1 && modem.cclkCalls == 1);
    assert(modem.gprsCalls == 0 && modem.tlsCalls == 0 && modem.httpCalls == 0);
    assert(modem.deliveredSmsPayloads.empty() && modem.atCommands.empty());
    assert(arb.owner() == lg22::UartOwner::NONE);

    // Mismatch under policy 32 (e.g., +00 returned instead of +32) -> fails closed & clears clock!
    modem.ntpCclkResponse = "+CCLK: \"26/11/21,15:48:31+00\"";
    assert(lg22::runOneShotNtpTest(modem, arb, clock, "internet", 71000, &keepAlive, rep) == false);
    assert(rep.utcSynced == false && rep.status == lg22::ModemStatus::CLOCK_TZ_MISMATCH);
    assert(std::string(rep.rawCclkAfter) == "+CCLK: \"26/11/21,15:48:31+00\"");
    assert(clock.isSynchronized(71000) == false);
    assert(modem.gprsCalls == 0 && modem.tlsCalls == 0 && modem.httpCalls == 0);
    assert(arb.owner() == lg22::UartOwner::NONE);

    // CNTP network error (+CNTP: 64) -> fails closed with CLOCK_UNAVAILABLE
    modem.ntpStatus = lg22::ModemStatus::CLOCK_UNAVAILABLE;
    modem.simulatedCntpResult = "+CNTP: 64";
    assert(lg22::runOneShotNtpTest(modem, arb, clock, "internet", 72000, &keepAlive, rep) == false);
    assert(rep.utcSynced == false && rep.status == lg22::ModemStatus::CLOCK_UNAVAILABLE);
    assert(std::string(rep.rawCntpResult) == "+CNTP: 64");
    assert(clock.isSynchronized(72000) == false && arb.owner() == lg22::UartOwner::NONE);

    // A transient diagnostic failure must not clear a previously verified, live anchor.
    assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,23:48:31+32\"", 32, 72000));
    assert(!lg22::runOneShotNtpTest(modem, arb, clock, "internet", 72100, &keepAlive, rep));
    assert(!rep.utcSynced && clock.isSynchronized(72100));

    // Empty APN -> fails closed with APN_MISMATCH without touching UART/modem
    const uint32_t ntpBeforeEmpty = modem.ntpCalls;
    assert(lg22::runOneShotNtpTest(modem, arb, clock, "", 73000, &keepAlive, rep) == false);
    assert(rep.uartAcquired == false && rep.status == lg22::ModemStatus::APN_MISMATCH);
    assert(modem.ntpCalls == ntpBeforeEmpty && arb.owner() == lg22::UartOwner::NONE);
  }

  // --- (3) Full 32-bit millis() rollover & permanent stale-clock invalidation ---
  {
    // 3a. Normal wrap across 0xFFFFFFFF -> 0x00000000 within 1-hour maxAgeMs works accurately.
    clock.reset(lg22::DEFAULT_CLOCK_MAX_AGE_MS);
    const uint32_t preWrapMs = 0xFFFFF000UL; // 4096 ms before 32-bit wrap
    assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,23:48:31+32\"", 32, preWrapMs) == true);
    const uint32_t postWrapMs = 0x00001000UL; // 4096 ms after wrap -> total 8192 ms (+8 s)
    assert(clock.nowIsoUtc(postWrapMs, iso) == true);
    assert(std::string(iso) == "2026-11-21T15:48:39.000Z");

    // 3b. Once expired (> maxAgeMs), a full 49.71-day (2^32 ms) wrap back to exact syncedAtMs
    //     MUST stay permanently invalidated and NEVER resurrect a stale timestamp!
    clock.reset(lg22::DEFAULT_CLOCK_MAX_AGE_MS);
    const uint32_t t0 = 1000UL;
    assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,23:48:31+32\"", 32, t0) == true);
    clock.service(t0 + lg22::DEFAULT_CLOCK_MAX_AGE_MS); // exactly at boundary -> still valid
    assert(clock.isSynchronized(t0 + lg22::DEFAULT_CLOCK_MAX_AGE_MS) == true);
    clock.service(t0 + lg22::DEFAULT_CLOCK_MAX_AGE_MS + 1UL); // 1 ms past expiry -> permanently cleared!
    assert(clock.isSynchronized(t0 + lg22::DEFAULT_CLOCK_MAX_AGE_MS + 1UL) == false);
    // Simulate full 49.71-day rollover back to t0 (where uint32_t(t0 - t0) == 0!):
    assert(clock.isSynchronized(t0) == false);
    assert(clock.nowIsoUtc(t0, iso) == false);

    // 3c. Multi-step rollover via service() without calling currentEpoch in between:
    clock.reset(lg22::DEFAULT_CLOCK_MAX_AGE_MS);
    assert(clock.syncFromNtpCclk("+CCLK: \"26/11/21,23:48:31+32\"", 32, t0) == true);
    clock.service(t0 + 0x70000000UL);
    clock.service(t0 + 0xE0000000UL);
    clock.service(t0); // wrapped past 2^32 ms back to t0!
    assert(clock.isSynchronized(t0) == false);
  }

  // --- (4) Bounded ClockBootstrapBackoff ---
  {
    lg22::ClockBootstrapBackoff backoff;
    backoff.reset(60000UL, 3600000UL, 900000UL);
    assert(backoff.canAttempt(1000) == true);

    // UART_BUSY retries promptly in 5 s without escalating failure backoff delay.
    backoff.recordResult(lg22::ModemStatus::UART_BUSY, 1000);
    assert(backoff.canAttempt(5999) == false);
    assert(backoff.canAttempt(6000) == true);
    assert(backoff.currentDelayMs() == 60000UL);

    // Transient failure escalates: 60s -> 120s -> 240s -> ... -> capped at 3600s.
    backoff.recordResult(lg22::ModemStatus::CLOCK_UNAVAILABLE, 10000);
    assert(backoff.canAttempt(69999) == false);
    assert(backoff.canAttempt(70000) == true);
    assert(backoff.currentDelayMs() == 120000UL);

    // Persistent CLOCK_TZ_MISMATCH jumps immediately to >= 15 min (900s) -> 30 min -> 60 min cap.
    backoff.recordResult(lg22::ModemStatus::CLOCK_TZ_MISMATCH, 70000);
    assert(backoff.canAttempt(70000 + 899999UL) == false);
    assert(backoff.canAttempt(70000 + 900000UL) == true);
    assert(backoff.currentDelayMs() == 1800000UL);

    backoff.recordResult(lg22::ModemStatus::CLOCK_TZ_MISMATCH, 1000000);
    assert(backoff.canAttempt(1000000 + 1799999UL) == false);
    assert(backoff.canAttempt(1000000 + 1800000UL) == true);
    assert(backoff.currentDelayMs() == 3600000UL);

    backoff.recordResult(lg22::ModemStatus::CLOCK_TZ_MISMATCH, 3000000);
    assert(backoff.canAttempt(3000000 + 3599999UL) == false);
    assert(backoff.canAttempt(3000000 + 3600000UL) == true);
    assert(backoff.currentDelayMs() == 3600000UL); // capped at 1 hour

    // OK resets backoff cleanly, and rollover near 0xFFFFF000UL works safely.
    backoff.recordResult(lg22::ModemStatus::OK, 7000000);
    assert(backoff.consecutiveFailures() == 0 && backoff.canAttempt(7000000) == true);
    backoff.recordResult(lg22::ModemStatus::CLOCK_UNAVAILABLE, 0xFFFFF000UL);
    assert(backoff.canAttempt(0x00001000UL) == false);
    assert(backoff.canAttempt(uint32_t(0xFFFFF000UL + 60000UL)) == true);
  }
}

void testBoundedSapbrNtpServerSelection() {
  using Choice = lg22::NtpServerSelection;
  using Status = lg22::ModemStatus;
  struct Step {
    const char *command;
    const char *reply;
    uint32_t ms = 50;
    bool ok = true;
  };
  class ScriptedAt : public lg22::Sim800lAtChannel {
  public:
    std::vector<Step> steps;
    size_t consumed = 0;
    uint32_t now = 0xfffff000UL;

    bool transactAt(const char *cmd, const char *, char *capture, size_t capacity,
                    uint32_t timeout, lg22::LocalControlKeepAlive *) override {
      assert(consumed < steps.size() && timeout > 0);
      const auto &step = steps[consumed++];
      assert(strcmp(cmd, step.command) == 0);
      now += step.ms > timeout ? timeout : step.ms;
      snprintf(capture, capacity, "%s", step.reply);
      return step.ok && step.ms <= timeout;
    }
  };
  const Step closed{"AT+SAPBR=2,1", "\r\n+SAPBR: 1,3,\"0.0.0.0\"\r\nOK\r\n"};
  const Step open{"AT+SAPBR=2,1", "\r\n+SAPBR: 1,1,\"10.0.0.7\"\r\nOK\r\n"};
  const Step close{"AT+SAPBR=0,1", "OK\r\n"};
  const Step pool{"AT+CNTP=\"pool.ntp.org\",32", "OK\r\n"};
  const Step alternate{"AT+CNTP=\"time.cloudflare.com\",32", "OK\r\n"};
  const Step success{"AT+CNTP", "OK\r\n\r\n+CNTP: 1\r\n", 2100};
  const Step serviceError{"AT+CNTP", "OK\r\n\r\n+CNTP: 64\r\n", 11500};
  const Step cclk{"AT+CCLK?", "\r\n+CCLK: \"26/11/24,19:10:00+32\"\r\nOK\r\n"};
  const std::vector<Step> prepare{
    closed, {"AT+SAPBR=3,1,\"Contype\",\"GPRS\"", "OK\r\n"},
    {"AT+SAPBR=3,1,\"APN\",\"internet\"", "OK\r\n"}, {"AT+SAPBR=1,1", "OK\r\n", 2000},
    open, {"AT+CNTPCID=1", "OK\r\n"},
  };
  const auto run = [&](const char *name, Choice selection, const std::vector<Step> &steps,
                       Status expected, int poolCode, int altCode, bool expectClosed, const char *detail) {
    ScriptedAt at;
    at.steps = steps;
    lg22::SapbrNtpReport report{};
    char raw[64]{};
    const auto start = at.now;
    assert(lg22::syncSim800SapbrNtp(at, "internet", selection, [&] { return at.now; },
                                   nullptr, raw, report) == expected);
    assert(at.consumed == at.steps.size());
    assert(uint32_t(at.now - start) <= lg22::STAGE_BUDGET_NTP_MS);
    assert(report.poolCode == poolCode && report.cloudflareCode == altCode);
    assert(report.bearerClosed == expectClosed && strcmp(report.detail, detail) == 0);
    if (expected == Status::OK) {
      lg22::UtcClockSynchronizer clock;
      assert(clock.syncFromNtpCclk(raw, 32, report.sampledAtMs));
      uint32_t sampleEpoch = 0;
      uint32_t laterEpoch = 0;
      assert(clock.currentEpoch(report.sampledAtMs, sampleEpoch));
      assert(clock.currentEpoch(report.sampledAtMs + 45000UL, laterEpoch) && laterEpoch == sampleEpoch + 45);
      assert(clock.currentEpoch(report.sampledAtMs + 3600000UL, laterEpoch) &&
             laterEpoch == sampleEpoch + 3600);
      assert(!clock.currentEpoch(report.sampledAtMs + 3600001UL, laterEpoch));
    } else {
      assert(raw[0] == 0);
    }
    printf("PHASE49_NTP:%s pool=%d cloudflare=%d cleanup=%s elapsed=%lu\n", name, poolCode, altCode,
           expectClosed ? "VERIFIED" : "UNCONFIRMED", static_cast<unsigned long>(uint32_t(at.now - start)));
  };
  const auto with = [&](std::initializer_list<Step> tail) {
    auto steps = prepare;
    steps.insert(steps.end(), tail);
    return steps;
  };

  run("pool_success_no_fallback", Choice::PRIMARY_WITH_FALLBACK, with({pool, success, cclk, close, closed}),
      Status::OK, 1, -1, true, "+CNTP: 1");
  run("complete_64_fresh_connected_then_alternate", Choice::PRIMARY_WITH_FALLBACK,
      with({pool, serviceError, open, alternate, success, cclk, pool, close, closed}), Status::OK, 64, 1, true, "+CNTP: 1");
  const auto blockedFallback = [&](const char *name, Step recheck) {
    run(name, Choice::PRIMARY_WITH_FALLBACK, with({pool, serviceError, recheck, pool, close, closed}),
        Status::CLOCK_UNAVAILABLE, 64, -1, true, "CNTP_FALLBACK_BEARER_UNCONFIRMED");
  };
  blockedFallback("fresh_state_disconnected", closed);
  blockedFallback("fresh_state_connecting", {"AT+SAPBR=2,1", "+SAPBR: 1,0,\"0.0.0.0\"\r\nOK\r\n"});
  blockedFallback("fresh_state_closing", {"AT+SAPBR=2,1", "+SAPBR: 1,2,\"10.0.0.7\"\r\nOK\r\n"});
  blockedFallback("fresh_state_wrong_profile", {"AT+SAPBR=2,1", "+SAPBR: 2,1,\"10.0.0.7\"\r\nOK\r\n"});
  blockedFallback("fresh_state_invalid_ip", {"AT+SAPBR=2,1", "+SAPBR: 1,1,\"10.0.0.999\"\r\nOK\r\n"});
  blockedFallback("fresh_state_missing_terminal_ok", {"AT+SAPBR=2,1", "+SAPBR: 1,1,\"10.0.0.7\"\r\n"});
  blockedFallback("fresh_state_ambiguous_duplicate",
      {"AT+SAPBR=2,1", "+SAPBR: 1,1,\"10.0.0.7\"\r\n+SAPBR: 1,3,\"0.0.0.0\"\r\nOK\r\n"});
  blockedFallback("fresh_state_bearer_deactivated",
      {"AT+SAPBR=2,1", "+SAPBR: 1,1,\"10.0.0.7\"\r\nOK\r\n+SAPBR 1: DEACT\r\n"});
  blockedFallback("fresh_state_timeout", {open.command, open.reply, 1600});
  run("insufficient_budget_before_recheck", Choice::PRIMARY_WITH_FALLBACK,
      with({{pool.command, pool.reply, 1450}, {serviceError.command, serviceError.reply, 12000}, pool, close, closed}),
      Status::CLOCK_UNAVAILABLE, 64, -1, true, "CNTP_FALLBACK_INSUFFICIENT_TIME");
  run("insufficient_budget_after_recheck", Choice::PRIMARY_WITH_FALLBACK,
      with({{pool.command, pool.reply, 1200}, {serviceError.command, serviceError.reply, 11800},
            {open.command, open.reply, 500}, pool, close, closed}),
      Status::CLOCK_UNAVAILABLE, 64, -1, true, "CNTP_FALLBACK_INSUFFICIENT_TIME");
  run("alternative_terminal_failure", Choice::PRIMARY_WITH_FALLBACK,
      with({pool, serviceError, open, alternate, {"AT+CNTP", "OK\r\n+CNTP: 65\r\n"}, pool, close, closed}),
      Status::CLOCK_UNAVAILABLE, 64, 65, true, "+CNTP: 65");
  run("standalone_cloudflare_restores_pool", Choice::CLOUDFLARE_ONLY,
      with({alternate, success, cclk, pool, close, closed}), Status::OK, -1, 1, true, "+CNTP: 1");
  run("pool_only_never_fails_over", Choice::POOL_ONLY, with({pool, serviceError, close, closed}),
      Status::CLOCK_UNAVAILABLE, 64, -1, true, "+CNTP: 64");
  run("bearer_error_skips_alternate", Choice::PRIMARY_WITH_FALLBACK,
      with({pool, {"AT+CNTP", "OK\r\n+CNTP: 61\r\n"}, close, closed}),
      Status::CLOCK_UNAVAILABLE, 61, -1, true, "+CNTP: 61");
  run("host_timeout_skips_alternate", Choice::PRIMARY_WITH_FALLBACK,
      with({pool, {"AT+CNTP", "OK\r\n", 13000}, close, closed}),
      Status::CLOCK_UNAVAILABLE, -1, -1, true, "CNTP_AT_TIMEOUT_OR_ERROR");
  run("partial_result_skips_alternate", Choice::PRIMARY_WITH_FALLBACK,
      with({pool, {"AT+CNTP", "OK\r\n+CNTP: 64"}, close, closed}),
      Status::CLOCK_UNAVAILABLE, -1, -1, true, "CNTP_RESULT_AMBIGUOUS");
  run("alternate_uses_remaining_deadline", Choice::PRIMARY_WITH_FALLBACK,
      with({pool, serviceError, open, alternate, {"AT+CNTP", "", 14000}, pool, close, closed}),
      Status::CLOCK_UNAVAILABLE, 64, -1, true, "CNTP_AT_TIMEOUT_OR_ERROR");
  run("unconfirmed_close_rejects_clock", Choice::PRIMARY_WITH_FALLBACK,
      with({pool, success, cclk, close, open}), Status::CLOCK_UNAVAILABLE, 1, -1, false, "SAPBR_CLOSE_UNCONFIRMED");
  run("unconfirmed_close_rejects_alternate_clock", Choice::PRIMARY_WITH_FALLBACK,
      with({pool, serviceError, open, alternate, success, cclk, pool, close, open}),
      Status::CLOCK_UNAVAILABLE, 64, 1, false, "SAPBR_CLOSE_UNCONFIRMED");
  run("preexisting_bearer_closed_without_sync", Choice::PRIMARY_WITH_FALLBACK, {open, close, closed},
      Status::CLOCK_UNAVAILABLE, -1, -1, true, "SAPBR_NOT_CLOSED_AT_ENTRY");
}

void testClientCoreCloudflareDuplicateRobotsTagAndStrictHeaderGuards() {
  auto feedAll = [](const std::string &raw) {
    lg8::HttpResponse resp;
    for (char c : raw) {
      resp.feed(c);
    }
    return resp;
  };

  const char *const reqId = "a4609c673550c8701323b5568c00c186";
  const std::string okBody = std::string("{\"code\":\"committed\",\"request_id\":\"") + reqId + "\"}";
  assert(okBody.size() == 68);

  // 1. Exact captured Cloudflare Quick Tunnel HTTP 200 response with identical duplicate x-robots-tag: none
  const std::string cfCaptured200 =
      "HTTP/1.1 200 OK\r\n"
      "Date: Sat, 21 Nov 2026 16:42:54 GMT\r\n"
      "Content-Type: application/json\r\n"
      "Content-Length: 68\r\n"
      "Connection: close\r\n"
      "Cf-Ray: a5e12676eb548e07-HKG\r\n"
      "Cf-Cache-Status: DYNAMIC\r\n"
      "Cache-Control: no-store\r\n"
      "Server: cloudflare\r\n"
      "X-Robots-Tag: none\r\n"
      "X-Robots-Tag: none\r\n\r\n" +
      okBody;
  {
    const auto r = feedAll(cfCaptured200);
    assert(r.complete == true && r.invalid == false && r.status == 200);
    assert(r.committed(reqId) == true);
  }

  // 2. Conflicting or non-"none" duplicate x-robots-tag MUST be rejected!
  const std::vector<std::string> badRobotsCases = {
    // none followed by conflicting value
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nX-Robots-Tag: none\r\nX-Robots-Tag: noindex\r\n\r\n" + okBody,
    // non-"none" followed by none
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nX-Robots-Tag: noindex\r\nX-Robots-Tag: none\r\n\r\n" + okBody,
    // identical duplicate non-"none" value
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nX-Robots-Tag: noindex\r\nX-Robots-Tag: noindex\r\n\r\n" + okBody,
  };
  for (const auto &raw : badRobotsCases) {
    const auto r = feedAll(raw);
    assert(r.invalid == true && r.committed(reqId) == false);
  }

  // 3. Duplicate framing, security-sensitive, and arbitrary other headers MUST stay strictly rejected!
  const std::vector<std::string> dupSecurityCases = {
    // Duplicate Content-Length (identical & conflicting)
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nContent-Length: 68\r\n\r\n" + okBody,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nContent-Length: 10\r\n\r\n" + okBody,
    // Duplicate Content-Type
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Type: application/json\r\nContent-Length: 68\r\n\r\n" + okBody,
    // Duplicate Transfer-Encoding & Content-Encoding
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n" + okBody,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nContent-Encoding: gzip\r\nContent-Encoding: gzip\r\n\r\n" + okBody,
    // Duplicate Connection, Host, Server, Cache-Control
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nConnection: close\r\nConnection: close\r\n\r\n" + okBody,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nHost: example.test\r\nHost: example.test\r\n\r\n" + okBody,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nServer: cloudflare\r\nServer: cloudflare\r\n\r\n" + okBody,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nCache-Control: no-store\r\nCache-Control: no-store\r\n\r\n" + okBody,
  };
  for (const auto &raw : dupSecurityCases) {
    const auto r = feedAll(raw);
    assert(r.invalid == true && r.committed(reqId) == false);
  }

  // 4. Existing malformed HTTP response rejections remain intact (encoding, missing length, bad type, >24 headers)
  std::string tooManyRobots = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n";
  for (int i = 0; i < 23; ++i) tooManyRobots += "X-Robots-Tag: none\r\n"; // 25 headers total > 24!
  tooManyRobots += "\r\n" + okBody;

  const std::vector<std::string> malformedCases = {
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + okBody, // missing Content-Length
    "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: 68\r\n\r\n" + okBody, // non-exact Content-Type
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nTransfer-Encoding: chunked\r\n\r\n" + okBody,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nContent-Encoding: gzip\r\n\r\n" + okBody,
    tooManyRobots,
  };
  for (const auto &raw : malformedCases) {
    const auto r = feedAll(raw);
    assert(r.invalid == true && r.committed(reqId) == false);
  }

  // 5. End-to-end authenticated runOneShotStagingProbe() receipt verification with captured Cloudflare 200 response
  BcryptCrypto crypto;
  SimulatedSim800lDriver modem;
  lg22::Sim800lUartArbitrator arb;
  lg22::UtcClockSynchronizer clock;
  TestKeepAlive keepAlive;
  auto prof = lg22::node1ProvisionalProfile(); // benchVerified=false still permitted for STAGING_PROBE
  lg8::Endpoint ep{};
  ep.host = "tunnel-test.trycloudflare.com";
  ep.allowedHost = "tunnel-test.trycloudflare.com";
  ep.audience = lg7::audience;
  ep.rootPem = "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n";
  ep.rootSha256 = "ebd41040e4bb3ec742c9e381d31ef2a41a48b6685c96e7cef3c1df6cd4331c99";
  ep.approved = true;
  uint8_t key1[32]{};
  memset(key1, 0xA1, 32);
  modem.ntpCclkResponse = "+CCLK: \"26/11/22,00:42:54+32\"";
  modem.cannedHttpResponse = cfCaptured200;

  lg22::StagingProbeReport srep{};
  assert(lg22::runOneShotStagingProbe(
             modem, arb, clock, prof, ep, key1,
             "bbbb1111222233334444555566667777", reqId, 80000, crypto, &keepAlive, srep) == true);
  assert(srep.utcSynced == true && srep.tlsVerified == true && srep.httpStatus == 200 && srep.receiptVerified == true);
  assert(srep.status == lg22::ModemStatus::OK);
  assert(arb.owner() == lg22::UartOwner::NONE);
}

void testClientCoreCloudflareServerTimingAndStrictGuards() {
  auto feedAll = [](const std::string &raw) {
    lg8::HttpResponse resp;
    for (char c : raw) {
      resp.feed(c);
    }
    return resp;
  };

  const char *const capturedReqId = "498a20300ed1e36a161c98e7238fb495";
  const char *const otherReqId = "00000000000000000000000000000001";
  const std::string body200 =
      std::string("{\"code\":\"committed\",\"request_id\":\"") + capturedReqId + "\"}";
  const std::string body401 = "{\"code\":\"invalid_signature\"}";
  const std::string body409 = "{\"code\":\"replay_detected\"}";
  assert(body200.size() == 68 && body401.size() == 28 && body409.size() == 26);

  // 1. Exact captured Cloudflare api.luminagridph.com HTTP 200 response (486 B, 12 headers, 2 Server-Timing)
  const std::string cfApi200 =
      "HTTP/1.1 200 OK\r\n"
      "Date: Tue, 24 Nov 2026 08:17:05 GMT\r\n"
      "Content-Type: application/json\r\n"
      "Content-Length: 68\r\n"
      "Connection: close\r\n"
      "Cache-Control: no-store\r\n"
      "cf-cache-status: DYNAMIC\r\n"
      "Server-Timing: cfCacheStatus;desc=\"DYNAMIC\"\r\n"
      "Server-Timing: cfEdge;dur=33,cfOrigin;dur=73\r\n"
      "Nel: {\"report_to\":\"cf-nel\",\"success_fraction\":0.0,\"max_age\":604800}\r\n"
      "Server: cloudflare\r\n"
      "CF-RAY: a5f6f9a6ebb3eff5-HKG\r\n"
      "alt-svc: h3=\":443\"; ma=86400\r\n\r\n" +
      body200;
  assert(cfApi200.size() == 486);
  {
    const auto r = feedAll(cfApi200);
    assert(r.complete == true && r.invalid == false && r.status == 200);
    assert(r.body == body200);
    assert(r.committed(capturedReqId) == true);
    assert(r.committed(otherReqId) == false);
    assert(strcmp(r.classification(capturedReqId), "COMMITTED RECEIPT VERIFIED") == 0);
  }

  // 2. Exact captured Cloudflare api.luminagridph.com HTTP 401 response (456 B, 12 headers, 2 Server-Timing)
  const std::string cfApi401 =
      "HTTP/1.1 401 Unauthorized\r\n"
      "Date: Tue, 24 Nov 2026 08:17:04 GMT\r\n"
      "Content-Type: application/json\r\n"
      "Content-Length: 28\r\n"
      "Connection: close\r\n"
      "Cache-Control: no-store\r\n"
      "cf-cache-status: DYNAMIC\r\n"
      "Server-Timing: cfCacheStatus;desc=\"DYNAMIC\"\r\n"
      "Server-Timing: cfEdge;dur=73,cfOrigin;dur=66\r\n"
      "Nel: {\"report_to\":\"cf-nel\",\"success_fraction\":0.0,\"max_age\":604800}\r\n"
      "Server: cloudflare\r\n"
      "CF-RAY: a5f6f9a2fb080454-HKG\r\n"
      "alt-svc: h3=\":443\"; ma=86400\r\n\r\n" +
      body401;
  assert(cfApi401.size() == 456);
  {
    const auto r = feedAll(cfApi401);
    assert(r.complete == true && r.invalid == false && r.status == 401);
    assert(r.body == body401);
    assert(r.committed(capturedReqId) == false);
    lg8::Receipt rc{};
    assert(lg8::receiptJson(r.body, rc) == true && rc.code == "invalid_signature" && rc.id.empty());
    assert(strcmp(r.classification(capturedReqId), "REJECTED OR UNEXPECTED; PRESERVE OPERATION") == 0);
  }

  // 3. Exact captured Cloudflare api.luminagridph.com HTTP 409 response (450 B, 12 headers, 2 Server-Timing)
  const std::string cfApi409 =
      "HTTP/1.1 409 Conflict\r\n"
      "Date: Tue, 24 Nov 2026 08:17:05 GMT\r\n"
      "Content-Type: application/json\r\n"
      "Content-Length: 26\r\n"
      "Connection: close\r\n"
      "Cache-Control: no-store\r\n"
      "cf-cache-status: DYNAMIC\r\n"
      "Server-Timing: cfCacheStatus;desc=\"DYNAMIC\"\r\n"
      "Server-Timing: cfEdge;dur=33,cfOrigin;dur=66\r\n"
      "Nel: {\"report_to\":\"cf-nel\",\"success_fraction\":0.0,\"max_age\":604800}\r\n"
      "Server: cloudflare\r\n"
      "CF-RAY: a5f6f9a94fdd85f8-HKG\r\n"
      "alt-svc: h3=\":443\"; ma=86400\r\n\r\n" +
      body409;
  assert(cfApi409.size() == 450);
  {
    const auto r = feedAll(cfApi409);
    assert(r.complete == true && r.invalid == false && r.status == 409);
    assert(r.body == body409);
    assert(r.committed(capturedReqId) == false);
    lg8::Receipt rc{};
    assert(lg8::receiptJson(r.body, rc) == true && rc.code == "replay_detected" && rc.id.empty());
    assert(strcmp(r.classification(capturedReqId), "REJECTED OR UNEXPECTED; PRESERVE OPERATION") == 0);
  }

  // 4. Case-insensitive repeated Server-Timing headers are permitted and informational only.
  const std::string mixedCaseServerTiming =
      "HTTP/1.1 200 OK\r\n"
      "Content-Type: application/json\r\n"
      "Content-Length: 68\r\n"
      "server-timing: cfCacheStatus;desc=\"DYNAMIC\"\r\n"
      "SERVER-TIMING: cfEdge;dur=12,cfOrigin;dur=44\r\n"
      "SeRvEr-TiMiNg: content-length=999;code=committed\r\n\r\n" +
      body200;
  {
    const auto r = feedAll(mixedCaseServerTiming);
    assert(r.complete == true && r.invalid == false && r.status == 200);
    assert(r.committed(capturedReqId) == true);
  }

  // 5. Negative tests: conflicting/duplicate Content-Length, other duplicates, malformed, oversized, chunked/gzip.
  const std::string oversizedServerTiming =
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n"
      "Server-Timing: " + std::string(242, 'a') + "\r\n\r\n" + body200; // 15 + 242 = 257 > 256!
  const std::string oversizedReportTo =
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n"
      "Report-To: " + std::string(257, 'r') + "\r\n\r\n" + body200; // 268 B > 256!
  std::string tooManyServerTiming =
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n";
  for (int i = 0; i < 23; ++i) {
    tooManyServerTiming += "Server-Timing: s" + std::to_string(i) + ";dur=1\r\n"; // 25 headers > 24!
  }
  tooManyServerTiming += "\r\n" + body200;

  std::string oversizedHeaderBlock =
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n";
  for (int i = 0; i < 16; ++i) {
    oversizedHeaderBlock += "Server-Timing: " + std::string(120, 'x') + "\r\n"; // 16*137 = 2192 > 2044!
  }
  oversizedHeaderBlock += "\r\n" + body200;

  std::string badCtlServerTiming =
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n"
      "Server-Timing: ok";
  badCtlServerTiming.push_back('\x01');
  badCtlServerTiming += "\r\n\r\n" + body200;

  std::string badDelServerTiming =
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n"
      "Server-Timing: ok";
  badDelServerTiming.push_back('\x7f');
  badDelServerTiming += "\r\n\r\n" + body200;

  const std::vector<std::string> negativeCases = {
    // Conflicting & duplicate Content-Length alongside repeated Server-Timing
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nContent-Length: 10\r\nServer-Timing: a\r\nServer-Timing: b\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 10\r\nContent-Length: 68\r\nServer-Timing: a\r\nServer-Timing: b\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nContent-Length: 68\r\nServer-Timing: a\r\nServer-Timing: b\r\n\r\n" + body200,
    // Security-sensitive / unsupported duplicate headers alongside Server-Timing
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Type: application/json\r\nContent-Length: 68\r\nServer-Timing: a\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nConnection: close\r\nConnection: keep-alive\r\nServer-Timing: a\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nServer-Timing: a\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nCF-RAY: r1\r\nCF-RAY: r2\r\nServer-Timing: a\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nNel: a\r\nNel: b\r\nServer-Timing: a\r\n\r\n" + body200,
    // Malformed header syntax
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nMalformedNoColon\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n: empty-name\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nServer-Timing : space-before-colon\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nServer_Timing: bad-underscore\r\n\r\n" + body200,
    badCtlServerTiming,
    badDelServerTiming,
    // Oversized header line (> 256), too many headers (> 24), oversized header block (> 2044)
    oversizedServerTiming,
    oversizedReportTo,
    tooManyServerTiming,
    oversizedHeaderBlock,
    // Unsupported Transfer-Encoding & Content-Encoding alongside repeated Server-Timing
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nTransfer-Encoding: chunked\r\nServer-Timing: a\r\nServer-Timing: b\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nContent-Encoding: gzip\r\nServer-Timing: a\r\nServer-Timing: b\r\n\r\n" + body200,
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\nContent-Encoding: br\r\nServer-Timing: a\r\nServer-Timing: b\r\n\r\n" + body200,
  };
  for (const auto &raw : negativeCases) {
    const auto r = feedAll(raw);
    assert(r.invalid == true && r.committed(capturedReqId) == false);
  }

  // 6. End-to-end staging-probe & production telemetry flows with exact captured 200, 401, 409 responses
  BcryptCrypto crypto;
  SimulatedSim800lDriver modem;
  lg22::Sim800lUartArbitrator arb;
  lg22::UtcClockSynchronizer clock;
  TestKeepAlive keepAlive;
  auto prof = lg22::node1ProvisionalProfile();
  prof.calibration.benchVerified = true;
  lg8::Endpoint ep{};
  ep.host = "api.luminagridph.com";
  ep.allowedHost = "api.luminagridph.com";
  ep.audience = lg7::audience;
  ep.rootPem = "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n";
  ep.rootSha256 = "69729b8e15a86efc177a57afb7171dfc64add28c2fca8cf1507e34453ccb1470";
  ep.approved = true;
  uint8_t key1[32]{};
  memset(key1, 0xA1, 32);
  modem.ntpCclkResponse = "+CCLK: \"26/11/24,16:17:05+32\"";

  // 6a. Captured 200 -> STAGING_PROBE succeeds and verifies exact receipt
  modem.cannedHttpResponse = cfApi200;
  lg22::StagingProbeReport srep{};
  assert(lg22::runOneShotStagingProbe(
             modem, arb, clock, prof, ep, key1,
             "11112222333344445555666677778888", capturedReqId, 90000, crypto, &keepAlive, srep) == true);
  assert(srep.tlsVerified && srep.httpStatus == 200 && srep.receiptVerified && srep.status == lg22::ModemStatus::OK);
  assert(arb.owner() == lg22::UartOwner::NONE);

  // 6b. Captured 401 -> cleanly parsed as HTTP 401, receiptVerified=false, no false commit
  modem.cannedHttpResponse = cfApi401;
  srep = lg22::StagingProbeReport{};
  assert(lg22::runOneShotStagingProbe(
             modem, arb, clock, prof, ep, key1,
             "22223333444455556666777788889999", capturedReqId, 100000, crypto, &keepAlive, srep) == false);
  assert(srep.tlsVerified && srep.httpStatus == 401 && !srep.receiptVerified && srep.status == lg22::ModemStatus::OK);
  assert(arb.owner() == lg22::UartOwner::NONE);

  // 6c. Captured 409 -> cleanly parsed as HTTP 409, receiptVerified=false, no false commit
  modem.cannedHttpResponse = cfApi409;
  srep = lg22::StagingProbeReport{};
  assert(lg22::runOneShotStagingProbe(
             modem, arb, clock, prof, ep, key1,
             "3333444455556666777788889999aaaa", capturedReqId, 110000, crypto, &keepAlive, srep) == false);
  assert(srep.tlsVerified && srep.httpStatus == 409 && !srep.receiptVerified && srep.status == lg22::ModemStatus::OK);
  assert(arb.owner() == lg22::UartOwner::NONE);

  // 6d. Captured 200 with mismatched request_id -> receiptVerified=false!
  modem.cannedHttpResponse = cfApi200;
  srep = lg22::StagingProbeReport{};
  assert(lg22::runOneShotStagingProbe(
             modem, arb, clock, prof, ep, key1,
             "444455556666777788889999aaaabbbb", otherReqId, 120000, crypto, &keepAlive, srep) == false);
  assert(srep.httpStatus == 200 && !srep.receiptVerified);

  printf("PHASE42_HTTP_PARSER:cf_200=PASS cf_401=PASS cf_409=PASS case_insensitive=PASS negatives=%zu_REJECTED\n",
         negativeCases.size());
}

void testNode1UploadCadenceAndMonotonicUtc() {
  lg22::Node1UploadCadence timer;
  assert(timer.due(0) == true);
  assert(timer.inFlight() == false);

  // 1. In-flight non-overlap guard and cancelAttempt()
  assert(timer.tryBegin(10000) == true);
  assert(timer.inFlight() == true);
  assert(timer.due(100000) == false);
  assert(timer.tryBegin(10001) == false);
  timer.cancelAttempt();
  assert(timer.inFlight() == false);
  assert(timer.due(10002) == true);

  // 2. Fast committed send (15 s) -> enforces 45 s start-to-start (30 s quiet >= 20 s)
  assert(timer.tryBegin(10000) == true);
  timer.recordCompletion(25000, true);
  assert(timer.inFlight() == false);
  assert(timer.lastWaitAfterFinishMs() == 30000);
  assert(timer.due(54999) == false);
  assert(timer.due(55000) == true);

  // 3. Observed Phase 28 committed send (21 s) -> 45 s start-to-start (24 s quiet >= 20 s)
  assert(timer.tryBegin(55000) == true);
  timer.recordCompletion(76000, true);
  assert(timer.lastWaitAfterFinishMs() == 24000);
  assert(timer.due(99999) == false);
  assert(timer.due(100000) == true);

  // 4. Exact 25 s committed send -> 45 s start-to-start (20 s quiet)
  assert(timer.tryBegin(100000) == true);
  timer.recordCompletion(125000, true);
  assert(timer.lastWaitAfterFinishMs() == 20000);
  assert(timer.due(144999) == false);
  assert(timer.due(145000) == true);

  // 5. Typical slower cellular send (28 s) -> enforces >= 20 s quiet floor (48 s start-to-start)
  assert(timer.tryBegin(145000) == true);
  timer.recordCompletion(173000, true);
  assert(timer.lastWaitAfterFinishMs() == 20000);
  assert(timer.due(192999) == false);
  assert(timer.due(193000) == true);

  // 6. Long cellular send (> 45 s: 55 s) -> STILL enforces >= 20 s quiet after cleanup
  assert(timer.tryBegin(200000) == true);
  timer.recordCompletion(255000, true);
  assert(timer.lastWaitAfterFinishMs() == 20000);
  assert(timer.due(274999) == false);
  assert(timer.due(275000) == true);

  // 7. Exponential failure backoff after cleanup (20 s -> 40 s -> 60 s -> 60 s cap), reset on commit
  assert(timer.tryBegin(280000) == true);
  timer.recordCompletion(285000, false);
  assert(timer.lastWaitAfterFinishMs() == 20000);
  assert(timer.due(304999) == false && timer.due(305000) == true);

  assert(timer.tryBegin(305000) == true);
  timer.recordCompletion(315000, false);
  assert(timer.lastWaitAfterFinishMs() == 40000);
  assert(timer.due(354999) == false && timer.due(355000) == true);

  // recordModemQuiet during 40 s backoff must NOT shorten existing backoff or reset failureDelayMs_
  timer.recordModemQuiet(320000);
  assert(timer.due(354999) == false && timer.due(355000) == true);

  assert(timer.tryBegin(355000) == true);
  timer.recordCompletion(360000, false);
  assert(timer.lastWaitAfterFinishMs() == 60000);
  assert(timer.due(419999) == false && timer.due(420000) == true);

  assert(timer.tryBegin(420000) == true);
  timer.recordCompletion(425000, false);
  assert(timer.lastWaitAfterFinishMs() == 60000);
  assert(timer.due(484999) == false && timer.due(485000) == true);

  // Next committed transmission resets failure backoff back to 20 s
  assert(timer.tryBegin(485000) == true);
  timer.recordCompletion(510000, true);
  assert(timer.currentFailureDelayMs() == 20000);
  assert(timer.lastWaitAfterFinishMs() == 20000);
  assert(timer.due(529999) == false && timer.due(530000) == true);

  // recordModemQuiet extends quiet window by 20 s when idle
  timer.recordModemQuiet(540000);
  assert(timer.due(559999) == false && timer.due(560000) == true);

  // 8. 32-bit millis() rollover across UINT32_MAX during BOTH in-flight duration and quiet wait
  lg22::Node1UploadCadence wrapTimer;
  const uint32_t startNearWrap = UINT32_MAX - 9999U;
  assert(wrapTimer.tryBegin(startNearWrap) == true);
  const uint32_t finishAfterWrap = uint32_t(startNearWrap + 21000U); // wraps across 0!
  wrapTimer.recordCompletion(finishAfterWrap, true);
  assert(wrapTimer.lastWaitAfterFinishMs() == 24000); // 45 s - 21 s = 24 s
  assert(wrapTimer.due(uint32_t(finishAfterWrap + 23999U)) == false);
  assert(wrapTimer.due(uint32_t(finishAfterWrap + 24000U)) == true);

  // Service advancing well past another full 49.71-day rollover stays due without aliasing!
  uint32_t t = uint32_t(finishAfterWrap + 24000U);
  for (int step = 0; step < 10; ++step) {
    t = uint32_t(t + 600000000U); // 10 x 600e6 ms = 6e9 ms > 2^32 ms
    wrapTimer.service(t);
    assert(wrapTimer.due(t) == true);
  }

  // 9. Monotonic post-handshake UTC timestamp handling during runOneShotProductionTelemetry()
  BcryptCrypto crypto;
  SimulatedSim800lDriver modem;
  lg22::Sim800lUartArbitrator arb;
  lg22::UtcClockSynchronizer clock;
  TestKeepAlive keepAlive;
  auto prof = lg22::node1ProvisionalProfile();
  prof.calibration.benchVerified = true;
  lg8::Endpoint ep{};
  ep.host = "api.luminagridph.com";
  ep.allowedHost = "api.luminagridph.com";
  ep.audience = lg7::audience;
  ep.rootPem = "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n";
  ep.rootSha256 = "69729b8e15a86efc177a57afb7171dfc64add28c2fca8cf1507e34453ccb1470";
  ep.approved = true;
  uint8_t key1[32]{};
  memset(key1, 0xA1, 32);

  // Simulate 3 s per monotonicMs() query across GPRS/DNS/TCP/TLS so post-handshake UTC advances past NTP sync!
  modem.ntpCclkResponse = "+CCLK: \"26/11/24,16:20:00+32\""; // 08:20:00Z
  modem.simulatedElapsedStepMs = 3000;
  lg22::MeasuredTelemetry mt{1205, 1420, 1711, 1, true};
  const char *reqId = "aaaa1111bbbb2222cccc3333dddd4444";
  const std::string okBody = std::string("{\"code\":\"committed\",\"request_id\":\"") + reqId + "\"}";
  modem.cannedHttpResponse =
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n"
      "Server-Timing: cfCacheStatus;desc=\"DYNAMIC\"\r\n"
      "Server-Timing: cfEdge;dur=30,cfOrigin;dur=70\r\n\r\n" +
      okBody;
  lg22::StagingProbeReport rep{};
  assert(lg22::runOneShotProductionTelemetry(
             modem, arb, clock, prof, ep, key1, mt, "r_420001_abcd1234",
             "1234567890abcdef1234567890abcdef", reqId, 50000, crypto, &keepAlive, rep) == true);
  assert(rep.utcSynced && rep.tlsVerified && rep.receiptVerified);
  // Post-handshake UTC must be strictly later than initial 08:20:00Z and match X-LG-Timestamp & JSON body
  assert(std::string(rep.timestampIso) > "2026-11-24T08:20:00.000Z");
  assert(modem.lastRawWireRequest.find(std::string("X-LG-Timestamp: ") + rep.timestampIso + "\r\n") != std::string::npos);
  assert(modem.lastRawWireRequest.find(std::string("\"timestamp\":\"") + rep.timestampIso + "\"") != std::string::npos);

  printf("PHASE42_CADENCE:start_interval_45s=PASS quiet_20s=PASS backoff=PASS rollover=PASS utc_monotonic=PASS\n");
}

void testEsp32PreferencesExactFitSha256AndPartialProvisionRetry() {
  // Models ESP32 Arduino Core 3.3.12 Preferences::getString(key, buf, maxLen):
  // returns nvs_get_str byte length INCLUDING terminating NUL (1..maxLen), or 0 on missing/overflow.
  class Esp32NulInclusiveMockStore : public lg22::ConfigKeyValueStore {
    std::map<std::string, std::string> strs_;
    std::map<std::string, bool> bools_;
    std::map<std::string, float> floats_;

    size_t simulateEsp32PreferencesGetString(const char *key, char *outBuf, size_t maxLen) const {
      if (!key || !outBuf || maxLen == 0) return 0;
      auto it = strs_.find(key);
      if (it == strs_.end()) return 0;
      const size_t lenWithNul = it->second.size() + 1;
      if (lenWithNul > maxLen) return 0;
      memcpy(outBuf, it->second.c_str(), lenWithNul);
      return lenWithNul;
    }

  public:
    bool readString(const char *key, char *outBuf, size_t outCap) const override {
      if (!key || !outBuf || outCap == 0) return false;
      outBuf[0] = 0;
      const size_t n = simulateEsp32PreferencesGetString(key, outBuf, outCap);
      if (n == 0 || n > outCap) {
        outBuf[0] = 0;
        return false;
      }
      outBuf[outCap - 1] = 0;
      return outBuf[0] != 0;
    }
    bool readBool(const char *key, bool defaultVal) const override {
      auto it = bools_.find(key ? key : "");
      return it == bools_.end() ? defaultVal : it->second;
    }
    bool readFloat(const char *key, float &outVal) const override {
      auto it = floats_.find(key ? key : "");
      if (it == floats_.end()) return false;
      outVal = it->second;
      return true;
    }
    bool writeString(const char *key, const char *val) override {
      if (!key || !val) return false;
      strs_[key] = val;
      return true;
    }
    bool writeBool(const char *key, bool val) override {
      if (!key) return false;
      bools_[key] = val;
      return true;
    }
    bool writeFloat(const char *key, float val) override {
      if (!key) return false;
      floats_[key] = val;
      return true;
    }
    bool removeKey(const char *key) override {
      if (!key) return false;
      strs_.erase(key);
      bools_.erase(key);
      floats_.erase(key);
      return true;
    }
  };

  Esp32NulInclusiveMockStore store;
  const char *const testHmac = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const char *const oldCrossSignedSha = "76b27b80a58027dc3cf1da68dac17010ed93997d0b603e2fadbe85012493b5a7";
  const char *const gtsRootR4Sha = "349dfa4058c5e263123b398ae795573c4e1313c83fe68f93556cd5e8031b3c7d";
  const char *const tunnelHost = "canvas-grocery-shortly-methods.trycloudflare.com";
  const char *const validPem =
      "-----BEGIN CERTIFICATE-----\n"
      "MIICCTCCAY6gAwIBAgINAgPlwGjvYxqccpBbljAKBggqhkjOPQQDAzBHMQswCQYD\n"
      "-----END CERTIFICATE-----\n";

  // 1. Reproduce partially provisioned state left after previous failed PROV_CA_END:
  //    hmac_key_hex + ep_host + ep_allowed + old cross-signed ca_sha256, with ep_approved=false.
  assert(lg22::provisionHmacKeyHex(store, testHmac) == true);
  assert(lg22::provisionEndpointHostAndSha256(store, tunnelHost, oldCrossSignedSha) == true);
  {
    auto prof = lg22::node1ProvisionalProfile();
    lg22::PrivateRuntimeConfig cfg{};
    lg22::loadPrivateRuntimeConfig(store, prof, cfg);
    assert(cfg.hasHmacKey == true);
    assert(cfg.endpoint.valid() == false);
    assert(cfg.isSmsStageReady() == false);
    assert(cfg.isGprsStageReady(prof) == false);
  }

  // 2. Retry cleanly with same HMAC key, updated self-signed GTS Root R4 DER SHA-256, and PEM.
  //    Exact-fit char shaBuf[65] and char rootCaSha256[65] MUST succeed when Preferences::getString
  //    returns 65 (64 hex chars + NUL).
  assert(lg22::provisionHmacKeyHex(store, testHmac) == true);
  assert(lg22::provisionEndpointHostAndSha256(store, tunnelHost, gtsRootR4Sha) == true);
  assert(lg22::provisionRootCaPemAndApprove(store, validPem) == true);

  {
    auto prof = lg22::node1ProvisionalProfile();
    lg22::PrivateRuntimeConfig cfg{};
    lg22::loadPrivateRuntimeConfig(store, prof, cfg);
    assert(cfg.hasHmacKey == true);
    assert(cfg.endpoint.valid() == true);
    assert(strcmp(cfg.endpoint.host, tunnelHost) == 0);
    assert(strcmp(cfg.endpoint.rootSha256, gtsRootR4Sha) == 0);
    assert(cfg.isSmsStageReady() == false);
    assert(cfg.isGprsStageReady(prof) == false);
  }

  // 3. Empty string (n == 1 with outBuf[0] == '\0') and oversized string (n == 0) must still fail closed.
  assert(store.writeString("empty_key", "") == true);
  char smallBuf[8]{};
  assert(store.readString("empty_key", smallBuf, sizeof(smallBuf)) == false);
  assert(store.readString("ca_sha256", smallBuf, sizeof(smallBuf)) == false);
}

void testSim800TcpIpToolkitDnsStageDiagnosticsAndCleanup() {
  // Scripted AT channel mock for testing initializeSim800TcpIpToolkit, resolveSim800Dns, and shutdownSim800TcpIpToolkit.
  struct ScriptedAtStep {
    std::string expectedCmd;
    bool returnOk = true;
    std::string response;
  };
  class ScriptedSim800AtChannel : public lg22::Sim800lAtChannel {
  public:
    std::vector<ScriptedAtStep> script;
    std::vector<std::string> issuedCmds;
    size_t cursor = 0;

    bool transactAt(
        const char *cmd,
        const char *requiredToken,
        char *captureBuf,
        size_t captureCap,
        uint32_t /*timeoutMs*/,
        lg22::LocalControlKeepAlive * /*keepAlive*/) override {
      issuedCmds.emplace_back(cmd ? cmd : "");
      if (captureBuf && captureCap > 0) captureBuf[0] = 0;
      assert(cursor < script.size());
      const auto &step = script[cursor++];
      assert(step.expectedCmd == (cmd ? cmd : ""));
      if (captureBuf && captureCap > 0) {
        snprintf(captureBuf, captureCap, "%s", step.response.c_str());
      }
      if (!step.returnOk) return false;
      if (requiredToken && requiredToken[0]) {
        return strstr(step.response.c_str(), requiredToken) != nullptr;
      }
      return true;
    }
  };

  // 1. Happy path from clean IP INITIAL (with lingering active SAPBR=1,1 closed automatically, zero CGATT=0, zero CGACT=1,1)
  {
    ScriptedSim800AtChannel at;
    at.script = {
      {"AT+SAPBR=2,1", true, "+SAPBR: 1,1,\"10.22.1.4\"\r\nOK\r\n"},
      {"AT+SAPBR=0,1", true, "OK\r\n"},
      {"AT+CGATT?", true, "+CGATT: 1\r\nOK\r\n"},
      {"AT+CIPSTATUS", true, "OK\r\n\r\nSTATE: IP INITIAL\r\n"},
      {"AT+CIPMUX=1", true, "OK\r\n"},
      {"AT+CIPQSEND=1", true, "OK\r\n"},
      {"AT+CIPRXGET=1", true, "OK\r\n"},
      {"AT+CIPSSL=0", true, "OK\r\n"},
      {"AT+CSTT=\"internet\",\"\",\"\"", true, "OK\r\n"},
      {"AT+CIPSTATUS", true, "OK\r\n\r\nSTATE: IP START\r\n"},
      {"AT+CIICR", true, "OK\r\n"},
      {"AT+CIFSR;E0", true, "10.22.1.5\r\n\r\nOK\r\n"},
      {"AT+CIPSTATUS", true, "OK\r\n\r\nSTATE: IP STATUS\r\n"},
      {"AT+CDNSCFG=\"8.8.8.8\",\"8.8.4.4\"", true, "OK\r\n"},
    };
    char ip[24]{};
    char detail[40]{};
    const auto st = lg22::initializeSim800TcpIpToolkit(at, "internet", ip, detail, nullptr);
    assert(st == lg22::ModemStatus::OK);
    assert(std::string(ip) == "10.22.1.5");
    assert(std::string(detail) == "IP_STATUS_READY");
    assert(at.cursor == at.script.size());
    for (const auto &c : at.issuedCmds) {
      assert(c != "AT+CGATT=0");
      assert(c.find("AT+CGACT") == std::string::npos);
      assert(c != "AT+SAPBR=1,1");
    }
  }

  // 2. Dirty pre-existing TCP/IP state (e.g. TCP CLOSED or IP STATUS) + initially detached CGATT=0 ->
  //    attaches via CGATT=1, resets via AT+CIPSHUT to IP INITIAL, and accepts bare CIFSR response without trailing OK.
  {
    ScriptedSim800AtChannel at;
    at.script = {
      {"AT+SAPBR=2,1", true, "+SAPBR: 1,3,\"0.0.0.0\"\r\nOK\r\n"},
      {"AT+CGATT?", true, "+CGATT: 0\r\nOK\r\n"},
      {"AT+CGATT=1", true, "OK\r\n"},
      {"AT+CGATT?", true, "+CGATT: 1\r\nOK\r\n"},
      {"AT+CIPSTATUS", true, "OK\r\n\r\nSTATE: TCP CLOSED\r\n"},
      {"AT+CIPSHUT", true, "SHUT OK\r\n"},
      {"AT+CIPSTATUS", true, "OK\r\n\r\nSTATE: IP INITIAL\r\n"},
      {"AT+CIPMUX=1", true, "OK\r\n"},
      {"AT+CIPQSEND=1", true, "OK\r\n"},
      {"AT+CIPRXGET=1", true, "OK\r\n"},
      {"AT+CIPSSL=0", true, "OK\r\n"},
      {"AT+CSTT=\"internet\",\"\",\"\"", true, "OK\r\n"},
      {"AT+CIPSTATUS", true, "OK\r\n\r\nSTATE: IP START\r\n"},
      {"AT+CIICR", true, "OK\r\n"},
      {"AT+CIFSR;E0", false, "100.65.12.9\r\n"}, // bare IP without OK still accepted when valid IPv4 + IP STATUS
      {"AT+CIPSTATUS", true, "OK\r\n\r\nSTATE: IP STATUS\r\n"},
      {"AT+CDNSCFG=\"8.8.8.8\",\"8.8.4.4\"", true, "OK\r\n"},
    };
    char ip[24]{};
    char detail[40]{};
    assert(lg22::initializeSim800TcpIpToolkit(at, "internet", ip, detail, nullptr) == lg22::ModemStatus::OK);
    assert(std::string(ip) == "100.65.12.9");
    assert(std::string(detail) == "IP_STATUS_READY");
  }

  // 3. Failure modes in initializeSim800TcpIpToolkit (invalid APN, CGATT fail, CIICR timeout/error, invalid CIFSR IP)
  {
    ScriptedSim800AtChannel at;
    char ip[24]{};
    char detail[40]{};
    assert(lg22::initializeSim800TcpIpToolkit(at, "", ip, detail, nullptr) == lg22::ModemStatus::APN_MISMATCH);
    assert(std::string(detail) == "APN_EMPTY");

    at.cursor = 0;
    at.script = {
      {"AT+SAPBR=2,1", true, "+SAPBR: 1,3,\"0.0.0.0\"\r\nOK\r\n"},
      {"AT+CGATT?", true, "+CGATT: 1\r\nOK\r\n"},
      {"AT+CIPSTATUS", true, "OK\r\n\r\nSTATE: IP INITIAL\r\n"},
      {"AT+CIPMUX=1", true, "OK\r\n"},
      {"AT+CIPQSEND=1", true, "OK\r\n"},
      {"AT+CIPRXGET=1", true, "OK\r\n"},
      {"AT+CIPSSL=0", true, "OK\r\n"},
      {"AT+CSTT=\"internet\",\"\",\"\"", true, "OK\r\n"},
      {"AT+CIPSTATUS", true, "OK\r\n\r\nSTATE: IP START\r\n"},
      {"AT+CIICR", false, "+CME ERROR: operation not allowed\r\n"},
    };
    assert(lg22::initializeSim800TcpIpToolkit(at, "internet", ip, detail, nullptr) == lg22::ModemStatus::GPRS_ATTACH_FAILED);
    assert(std::string(detail) == "CIICR_FAILED");
  }

  // 4. SIM800L DNS resolution (AT+CDNSGIP) — success, DNS error code, timeout, host mismatch, non-public IP rejection
  {
    ScriptedSim800AtChannel at;
    const char *const host = "canvas-grocery-shortly-methods.trycloudflare.com";
    char resolvedIp[24]{};
    int dnsCode = 0;
    char detail[40]{};

    at.script = {
      {std::string("AT+CDNSGIP=\"") + host + "\"", true,
       std::string("OK\r\n\r\n+CDNSGIP: 1,\"") + host + "\",\"104.16.132.229\",\"104.16.133.229\"\r\n"},
    };
    assert(lg22::resolveSim800Dns(at, host, resolvedIp, dnsCode, detail, 15000, nullptr) == lg22::ModemStatus::OK);
    assert(std::string(resolvedIp) == "104.16.132.229" && dnsCode == 1 && std::string(detail) == "CDNSGIP_OK");

    // DNS error code 8
    at.cursor = 0;
    at.script = {
      {std::string("AT+CDNSGIP=\"") + host + "\"", true, "OK\r\n\r\n+CDNSGIP: 0,8\r\n"},
    };
    assert(lg22::resolveSim800Dns(at, host, resolvedIp, dnsCode, detail, 15000, nullptr) == lg22::ModemStatus::DNS_RESOLVE_FAILED);
    assert(resolvedIp[0] == '\0' && dnsCode == 8 && std::string(detail) == "CDNSGIP_ERR_8");

    // DNS timeout
    at.cursor = 0;
    at.script = {
      {std::string("AT+CDNSGIP=\"") + host + "\"", false, "OK\r\n"},
    };
    assert(lg22::resolveSim800Dns(at, host, resolvedIp, dnsCode, detail, 15000, nullptr) == lg22::ModemStatus::DNS_RESOLVE_FAILED);
    assert(std::string(detail) == "CDNSGIP_TIMEOUT");

    // Non-public RFC1918 IPv4 in DNS response must be rejected
    at.cursor = 0;
    at.script = {
      {std::string("AT+CDNSGIP=\"") + host + "\"", true,
       std::string("OK\r\n+CDNSGIP: 1,\"") + host + "\",\"192.168.1.1\"\r\n"},
    };
    assert(lg22::resolveSim800Dns(at, host, resolvedIp, dnsCode, detail, 15000, nullptr) == lg22::ModemStatus::DNS_RESOLVE_FAILED);
    assert(std::string(detail) == "CDNSGIP_NONPUBLIC_IP");

    // Bounded teardown (AT+CIPSHUT without CGATT=0)
    at.cursor = 0;
    at.script = {
      {"AT+CIPSHUT", true, "SHUT OK\r\n"},
    };
    assert(lg22::shutdownSim800TcpIpToolkit(at, detail, 5000, nullptr) == true);
    assert(std::string(detail) == "CIPSHUT_OK");
  }

  // 5. Full runOneShotStagingProbe stage-by-stage listener verification (happy path + per-stage failure attribution + pre-cleanup emission)
  struct CapturingStageListener : public lg22::StagingStageListener {
    std::vector<lg22::StagingStageRecord> stages;
    bool preCleanupCalled = false;
    size_t stagesBeforePreCleanup = 0;
    lg22::ModemStatus preCleanupStatus = lg22::ModemStatus::OK;

    void onStageComplete(const lg22::StagingStageRecord &rec) override {
      stages.push_back(rec);
    }
    void onPreCleanup(const lg22::StagingProbeReport &rep) override {
      preCleanupCalled = true;
      stagesBeforePreCleanup = stages.size();
      preCleanupStatus = rep.status;
    }
  };

  BcryptCrypto crypto;
  lg22::Sim800lUartArbitrator arb;
  TestKeepAlive keepAlive;
  auto prof = lg22::node1ProvisionalProfile();
  lg8::Endpoint ep{};
  ep.host = "canvas-grocery-shortly-methods.trycloudflare.com";
  ep.allowedHost = "canvas-grocery-shortly-methods.trycloudflare.com";
  ep.audience = lg7::audience;
  ep.rootPem = "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n";
  ep.rootSha256 = "349dfa4058c5e263123b398ae795573c4e1313c83fe68f93556cd5e8031b3c7d";
  ep.approved = true;
  uint8_t key1[32]{};
  memset(key1, 0x5A, 32);
  const char *const reqId = "e1112222333344445555666677778888";
  const std::string ok200 =
      std::string("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n"
                  "X-Robots-Tag: none\r\nX-Robots-Tag: none\r\n\r\n"
                  "{\"code\":\"committed\",\"request_id\":\"") + reqId + "\"}";

  // 5A. Happy path: all 7 stages (NTP -> GPRS -> DNS -> TCP -> TLS -> HTTP -> CLEANUP) + pre-cleanup fired before CLEANUP
  {
    SimulatedSim800lDriver modem;
    lg22::UtcClockSynchronizer clock;
    modem.ntpCclkResponse = "+CCLK: \"26/11/22,01:50:00+32\"";
    modem.cannedHttpResponse = ok200;
    CapturingStageListener listener;
    lg22::StagingProbeReport rep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, prof, ep, key1,
               "11112222333344445555666677778888", reqId, 90000, crypto, &keepAlive, rep, &listener) == true);
    assert(rep.utcSynced && rep.gprsInitialized && rep.dnsResolved && rep.tcpConnected && rep.tlsVerified && rep.receiptVerified && rep.cleanupCompleted);
    assert(rep.stageCount == 7 && listener.stages.size() == 7);
    assert(listener.preCleanupCalled && listener.stagesBeforePreCleanup == 6 && listener.preCleanupStatus == lg22::ModemStatus::OK);
    assert(listener.stages[0].stage == lg22::StagingStageId::NTP && listener.stages[0].ok && listener.stages[0].timeoutBudgetMs == lg22::STAGE_BUDGET_NTP_MS);
    assert(listener.stages[1].stage == lg22::StagingStageId::GPRS_INIT && listener.stages[1].ok && listener.stages[1].timeoutBudgetMs == lg22::STAGE_BUDGET_GPRS_INIT_MS);
    assert(listener.stages[2].stage == lg22::StagingStageId::DNS && listener.stages[2].ok && listener.stages[2].timeoutBudgetMs == lg22::STAGE_BUDGET_DNS_MS);
    assert(listener.stages[3].stage == lg22::StagingStageId::TCP && listener.stages[3].ok && listener.stages[3].timeoutBudgetMs == lg22::STAGE_BUDGET_TCP_MS);
    assert(listener.stages[4].stage == lg22::StagingStageId::TLS && listener.stages[4].ok && listener.stages[4].timeoutBudgetMs == lg22::STAGE_BUDGET_TLS_MS);
    assert(listener.stages[5].stage == lg22::StagingStageId::HTTP && listener.stages[5].ok && listener.stages[5].detailCode == 200);
    assert(listener.stages[6].stage == lg22::StagingStageId::CLEANUP && listener.stages[6].ok);
  }

  // 5B. DNS failure is distinguished from GPRS and TCP failure, and emitted before cleanup
  {
    SimulatedSim800lDriver modem;
    lg22::UtcClockSynchronizer clock;
    modem.ntpCclkResponse = "+CCLK: \"26/11/22,01:50:00+32\"";
    modem.dnsStatus = lg22::ModemStatus::DNS_RESOLVE_FAILED;
    modem.simulatedStageCode = 8;
    modem.simulatedStageDetail = "CDNSGIP_ERR_8";
    CapturingStageListener listener;
    lg22::StagingProbeReport rep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, prof, ep, key1,
               "11112222333344445555666677778888", reqId, 95000, crypto, &keepAlive, rep, &listener) == false);
    assert(rep.status == lg22::ModemStatus::DNS_RESOLVE_FAILED);
    assert(rep.utcSynced && rep.gprsInitialized && !rep.dnsResolved && !rep.tcpConnected && !rep.tlsVerified);
    assert(modem.tcpCalls == 0 && modem.tlsCalls == 0 && modem.httpCalls == 0);
    assert(listener.preCleanupCalled && listener.stagesBeforePreCleanup == 3);
    const auto *dnsRec = rep.findStage(lg22::StagingStageId::DNS);
    assert(dnsRec != nullptr && !dnsRec->ok && dnsRec->status == lg22::ModemStatus::DNS_RESOLVE_FAILED && dnsRec->detailCode == 8);
  }

  // 5C. TCP failure is distinguished from DNS and TLS failure
  {
    SimulatedSim800lDriver modem;
    lg22::UtcClockSynchronizer clock;
    modem.ntpCclkResponse = "+CCLK: \"26/11/22,01:50:00+32\"";
    modem.tcpStatus = lg22::ModemStatus::TCP_CONNECT_FAILED;
    modem.simulatedStageDetail = "CIPSTART_FAILED";
    CapturingStageListener listener;
    lg22::StagingProbeReport rep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, prof, ep, key1,
               "11112222333344445555666677778888", reqId, 96000, crypto, &keepAlive, rep, &listener) == false);
    assert(rep.status == lg22::ModemStatus::TCP_CONNECT_FAILED);
    assert(rep.utcSynced && rep.gprsInitialized && rep.dnsResolved && !rep.tcpConnected && !rep.tlsVerified);
    assert(modem.tlsCalls == 0 && modem.httpCalls == 0);
    assert(listener.preCleanupCalled && listener.stagesBeforePreCleanup == 4);
  }

  // 5D. TLS failure is distinguished from TCP and HTTP failure and preserves BearSSL error code
  {
    SimulatedSim800lDriver modem;
    lg22::UtcClockSynchronizer clock;
    modem.ntpCclkResponse = "+CCLK: \"26/11/22,01:50:00+32\"";
    modem.tlsStatus = lg22::ModemStatus::TLS_VERIFY_FAILED;
    modem.simulatedStageCode = 62; // BR_ERR_X509_NOT_TRUSTED
    modem.simulatedStageDetail = "BEARSSL_ERR_62";
    CapturingStageListener listener;
    lg22::StagingProbeReport rep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, prof, ep, key1,
               "11112222333344445555666677778888", reqId, 97000, crypto, &keepAlive, rep, &listener) == false);
    assert(rep.status == lg22::ModemStatus::TLS_VERIFY_FAILED);
    assert(rep.utcSynced && rep.gprsInitialized && rep.dnsResolved && rep.tcpConnected && !rep.tlsVerified);
    assert(modem.httpCalls == 0);
    const auto *tlsRec = rep.findStage(lg22::StagingStageId::TLS);
    assert(tlsRec != nullptr && !tlsRec->ok && tlsRec->detailCode == 62 && std::string(tlsRec->detail) == "BEARSSL_ERR_62");
  }

  // 5E. HTTP read timeout vs receipt mismatch stage diagnostics
  {
    SimulatedSim800lDriver modem;
    lg22::UtcClockSynchronizer clock;
    modem.ntpCclkResponse = "+CCLK: \"26/11/22,01:50:00+32\"";
    modem.httpStatus = lg22::ModemStatus::HTTP_READ_TIMEOUT;
    modem.simulatedStageDetail = "HTTP_READ_TIMEOUT_0B";
    CapturingStageListener listener;
    lg22::StagingProbeReport rep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, prof, ep, key1,
               "11112222333344445555666677778888", reqId, 98000, crypto, &keepAlive, rep, &listener) == false);
    assert(rep.status == lg22::ModemStatus::HTTP_READ_TIMEOUT && !rep.receiptVerified);
    const auto *httpRec = rep.findStage(lg22::StagingStageId::HTTP);
    assert(httpRec != nullptr && !httpRec->ok && std::string(httpRec->detail) == "HTTP_READ_TIMEOUT_0B");

    // HTTP 200 with mismatched request_id fails receipt verification cleanly
    modem.httpStatus = lg22::ModemStatus::OK;
    modem.cannedHttpResponse =
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 68\r\n\r\n"
        "{\"code\":\"committed\",\"request_id\":\"ffffffffffffffffffffffffffffffff\"}";
    CapturingStageListener listener2;
    lg22::StagingProbeReport rep2{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, prof, ep, key1,
               "11112222333344445555666677778888", reqId, 99000, crypto, &keepAlive, rep2, &listener2) == false);
    assert(rep2.httpStatus == 200 && !rep2.receiptVerified);
    const auto *httpRec2 = rep2.findStage(lg22::StagingStageId::HTTP);
    assert(httpRec2 != nullptr && !httpRec2->ok && std::string(httpRec2->detail) == "HTTP_200_RECEIPT_MISMATCH");
  }

  // 5F. Monotonic elapsed-ms stage timing & post-TLS timestamp refresh verification
  {
    SimulatedSim800lDriver modem;
    lg22::UtcClockSynchronizer clock;
    modem.ntpCclkResponse = "+CCLK: \"26/11/22,01:50:00+32\""; // 2026-11-21T17:50:00.000Z at NTP completion
    modem.cannedHttpResponse = ok200;
    modem.simulatedElapsedStepMs = 1500; // 1.5s advance per monotonicMs() query
    CapturingStageListener listener;
    lg22::StagingProbeReport rep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, prof, ep, key1,
               "11112222333344445555666677778888", reqId, 100000, crypto, &keepAlive, rep, &listener) == true);
    for (const auto &s : listener.stages) {
      assert(s.ok && s.elapsedMs >= 1500);
    }
    // Post-TLS HTTP signing timestamp advances from 17:50:00Z by the elapsed GPRS+DNS+TCP+TLS duration!
    assert(modem.lastRawWireRequest.find("X-LG-Timestamp: 2026-11-21T17:50:00.000Z") == std::string::npos);
    assert(modem.lastRawWireRequest.find("X-LG-Timestamp: 2026-11-21T17:50:") != std::string::npos);
  }
}

void testTcpToTlsUpgradeSingleDialGuardAndBoundedTlsTimeout() {
  // 1. Compile-time & runtime pinned TinyGSM 0.12.0 version guard
  static_assert(lg22::isPinnedTinyGsmVersion("0.12.0"), "0.12.0 must pass");
  static_assert(!lg22::isPinnedTinyGsmVersion("0.13.0-rc.1"), "0.13.0-rc.1 must be rejected");
  assert(lg22::isPinnedTinyGsmVersion("0.12.0") == true);
  assert(lg22::isPinnedTinyGsmVersion("0.13.0-rc.1") == false);
  assert(lg22::isPinnedTinyGsmVersion("0.11.7") == false);
  assert(lg22::isPinnedTinyGsmVersion("") == false);
  assert(lg22::isPinnedTinyGsmVersion(nullptr) == false);

  // 2. Sim800PlainSocketGuard unit verification (single-dial, pre-ClientHello connected(), 64B read clamp, deadline)
  {
    lg22::Sim800PlainSocketGuard g;
    // Unopened dial window rejects connect() immediately
    assert(g.authorizeDial("104.16.231.132", 443) == false);
    assert(g.redialRejected == true);

    // Stage 4 opens single-dial window
    g.beginDialWindow();
    assert(g.dialWindowOpen == true && g.dialConsumed == false && g.redialRejected == false);
    assert(g.authorizeDial("104.16.231.132", 443) == true);
    assert(g.dialWindowOpen == false && g.dialConsumed == true && g.redialRejected == false);
    g.recordDialOutcome(true);
    assert(g.tcpEstablished == true && g.firstWriteCompleted == false);

    // Pre-ClientHello connected() short-circuits to true so connectSSL() never polls AT+CIPRXGET=4,0 / AT+CIPSTATUS=0
    assert(g.shouldShortCircuitConnectedBeforeFirstWrite(10000) == true);

    // Any hidden second connect() call from ESP_SSLClient::connectSSL() is rejected in 0 ms!
    assert(g.authorizeDial("canvas-grocery-shortly-methods.trycloudflare.com", 443) == false);
    assert(g.redialRejected == true);

    // Reset redialRejected to test normal ClientHello write transition
    g.redialRejected = false;
    g.armDeadline(10000, 60000);
    assert(g.shouldShortCircuitConnectedBeforeFirstWrite(10050) == true);
    g.noteWriteAttempt(10100, 312); // TLS ClientHello written
    assert(g.firstWriteCompleted == true);
    assert(g.shouldShortCircuitConnectedBeforeFirstWrite(10150) == false);

    // 64-byte read chunk clamping
    assert(lg22::Sim800PlainSocketGuard::clampReadSize(16384) == 64);
    assert(lg22::Sim800PlainSocketGuard::clampReadSize(1455) == 64);
    assert(lg22::Sim800PlainSocketGuard::clampReadSize(511) == 64);
    assert(lg22::Sim800PlainSocketGuard::clampReadSize(64) == 64);
    assert(lg22::Sim800PlainSocketGuard::clampReadSize(5) == 5);
    assert(lg22::Sim800PlainSocketGuard::clampReadSize(1) == 1);

    // Hard deadline enforcement (including 32-bit wraparound)
    assert(g.checkExpired(69999) == false);
    assert(g.checkExpired(70000) == true);
    assert(g.deadlineTimedOut == true && g.tcpEstablished == false);
    assert(g.shouldShortCircuitConnectedBeforeFirstWrite(70001) == false);

    lg22::Sim800PlainSocketGuard gWrap;
    gWrap.beginDialWindow();
    assert(gWrap.authorizeDial("104.16.231.132", 443) == true);
    gWrap.recordDialOutcome(true);
    gWrap.armDeadline(0xFFFFF000UL, 60000UL);
    assert(gWrap.checkExpired(0xFFFFFF00UL) == false);
    assert(gWrap.checkExpired(uint32_t(0xFFFFF000UL + 59999UL)) == false);
    assert(gWrap.checkExpired(uint32_t(0xFFFFF000UL + 60000UL)) == true);
    assert(gWrap.deadlineTimedOut == true);
  }

  // 3. End-to-end TCP-to-TLS upgrade, STAGING_TLS_ENTER / STAGING_TLS_EXIT ordering, redial guard, and bounded TLS timeout
  class GuardedTlsMockDriver : public SimulatedSim800lDriver {
  public:
    lg22::Sim800PlainSocketGuard guard{};
    bool simulateHiddenSecondConnectInTls = false;
    bool simulateTlsStallTimeout = false;
    int simulatedBearSslErr = 0;

    lg22::ModemStatus connectTcp(
        const char *hostOrIp,
        uint16_t port,
        uint32_t /*timeoutMs*/,
        uint32_t nowMs,
        lg22::LocalControlKeepAlive *ka) override {
      tcpCalls++;
      if (ka) ka->onModemWaitSlice(nowMs);
      guard.beginDialWindow();
      if (!guard.authorizeDial(hostOrIp, port) || tcpStatus != lg22::ModemStatus::OK) {
        guard.recordDialOutcome(false);
        simulatedStageDetail = "CIPSTART_FAILED";
        return lg22::ModemStatus::TCP_CONNECT_FAILED;
      }
      guard.recordDialOutcome(true);
      simulatedStageDetail = "CIPSTART_CONNECT_OK";
      return lg22::ModemStatus::OK;
    }

    lg22::ModemStatus handshakeVerifiedTls(
        const lg8::Endpoint &endpoint,
        uint32_t /*currentUtcEpoch*/,
        lg8::Crypto & /*crypto*/,
        uint32_t handshakeTimeoutMs,
        uint32_t nowMs,
        lg22::LocalControlKeepAlive *ka) override {
      tlsCalls++;
      if (ka) ka->onModemWaitSlice(nowMs);

      lg22::StagingTlsEnterRecord enterRec{};
      enterRec.configOk = endpoint.valid();
      enterRec.trustAnchorCount = endpoint.valid() ? 1 : 0;
      enterRec.tcpConnected = guard.tcpEstablished;
      enterRec.redialGuardArmed = !guard.dialWindowOpen && guard.dialConsumed;
      enterRec.timeoutBudgetMs = handshakeTimeoutMs;
      enterRec.freeHeapBytes = 184320;
      snprintf(enterRec.detail, sizeof(enterRec.detail), "READY_FOR_BEARSSL");
      emitTlsEnter(enterRec);

      guard.armDeadline(nowMs, handshakeTimeoutMs);

      // Verify pre-ClientHello connected() short-circuit is active on entry to connectSSL()
      assert(guard.shouldShortCircuitConnectedBeforeFirstWrite(nowMs) == true);

      bool ok = true;
      uint32_t elapsed = 3850;
      if (simulateHiddenSecondConnectInTls) {
        // Simulate ESP_SSLClient attempting a second TCP connect(endpoint.host, 443)
        const bool allowed = guard.authorizeDial(endpoint.host, 443);
        assert(allowed == false && guard.redialRejected == true);
        ok = false;
        elapsed = 1;
      } else if (simulateTlsStallTimeout) {
        // Simulate BearSSL mUpdateEngine() / mRunUntil() stalling until hard deadline expires
        guard.noteWriteAttempt(nowMs + 50, 312); // ClientHello written
        const uint32_t expiredAt = nowMs + handshakeTimeoutMs;
        assert(guard.checkExpired(expiredAt) == true);
        ok = false;
        elapsed = handshakeTimeoutMs;
      } else if (tlsStatus != lg22::ModemStatus::OK) {
        guard.noteWriteAttempt(nowMs + 50, 312);
        ok = false;
        elapsed = 2100;
      } else {
        guard.noteWriteAttempt(nowMs + 50, 312);
        assert(guard.shouldShortCircuitConnectedBeforeFirstWrite(nowMs + 60) == false);
      }
      guard.disarmDeadline();

      const int sslErr = guard.redialRejected ? -10003 : (ok ? 0 : simulatedBearSslErr);
      if (!ok) {
        simulatedStageCode = (sslErr != 0) ? sslErr : (guard.deadlineTimedOut ? -10005 : -10006);
        if (guard.redialRejected) {
          simulatedStageDetail = "REDIAL_GUARD_REJECTED";
        } else if (guard.deadlineTimedOut) {
          simulatedStageDetail = "TLS_TIMEOUT_ERR_" + std::to_string(sslErr);
        } else {
          simulatedStageDetail = "BEARSSL_ERR_" + std::to_string(sslErr);
        }
      } else {
        simulatedStageCode = 0;
        simulatedStageDetail = "BEARSSL_TLS12_VERIFIED";
      }

      lg22::StagingTlsExitRecord exitRec{};
      exitRec.ok = ok;
      exitRec.elapsedMs = elapsed;
      exitRec.bearSslError = sslErr;
      exitRec.writeError = ok ? 0 : 2;
      exitRec.tcpConnected = guard.tcpEstablished;
      exitRec.redialRejected = guard.redialRejected;
      exitRec.timedOut = guard.deadlineTimedOut;
      snprintf(exitRec.detail, sizeof(exitRec.detail), "%s", simulatedStageDetail.c_str());
      emitTlsExit(exitRec);

      return ok ? lg22::ModemStatus::OK : lg22::ModemStatus::TLS_VERIFY_FAILED;
    }
  };

  class TlsOrderCapturingListener : public lg22::StagingStageListener {
  public:
    std::vector<std::string> events;
    lg22::StagingTlsEnterRecord capturedEnter{};
    lg22::StagingTlsExitRecord capturedExit{};

    void onStageComplete(const lg22::StagingStageRecord &rec) override {
      events.push_back(std::string("STAGE:") + lg22::stagingStageName(rec.stage) + ":" + (rec.ok ? "YES" : "NO"));
    }
    void onTlsEnter(const lg22::StagingTlsEnterRecord &rec) override {
      capturedEnter = rec;
      events.push_back("TLS_ENTER");
    }
    void onTlsExit(const lg22::StagingTlsExitRecord &rec) override {
      capturedExit = rec;
      events.push_back(std::string("TLS_EXIT:") + (rec.ok ? "YES" : "NO"));
    }
    void onPreCleanup(const lg22::StagingProbeReport & /*rep*/) override {
      events.push_back("PRE_CLEANUP");
    }
  };

  BcryptCrypto crypto;
  lg22::Sim800lUartArbitrator arb;
  TestKeepAlive keepAlive;
  auto prof = lg22::node1ProvisionalProfile();
  lg8::Endpoint ep{};
  ep.host = "canvas-grocery-shortly-methods.trycloudflare.com";
  ep.allowedHost = "canvas-grocery-shortly-methods.trycloudflare.com";
  ep.audience = lg7::audience;
  ep.rootPem =
      "-----BEGIN CERTIFICATE-----\n"
      "MIICCTCCAY6gAwIBAgINAgPlwGjvYxqccpBQUjAKBggqhkjOPQQDAzBHMQswCQYD\n"
      "-----END CERTIFICATE-----\n";
  ep.rootSha256 = "349dfa4058c5e263123b398ae795573c4e1313c83fe68f93556cd5e8031b3c7d";
  ep.approved = true;
  uint8_t key1[32]{};
  memset(key1, 0x5A, 32);
  const char *const reqId = "d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f";
  const std::string cfOk200 =
      "HTTP/1.1 200 OK\r\n"
      "Content-Type: application/json\r\n"
      "Content-Length: 68\r\n"
      "Connection: close\r\n"
      "X-Robots-Tag: none\r\n"
      "X-Robots-Tag: none\r\n\r\n"
      "{\"code\":\"committed\",\"request_id\":\"d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f\"}";

  // 3A. Successful TCP-to-TLS upgrade path + exact event ordering + authenticated receipt
  {
    GuardedTlsMockDriver modem;
    lg22::UtcClockSynchronizer clock;
    modem.ntpCclkResponse = "+CCLK: \"26/11/22,02:30:00+32\"";
    modem.cannedHttpResponse = cfOk200;
    TlsOrderCapturingListener listener;
    lg22::StagingProbeReport rep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, prof, ep, key1,
               "11112222333344445555666677778888", reqId, 110000, crypto, &keepAlive, rep, &listener) == true);
    assert(rep.receiptVerified == true && rep.tlsVerified == true && rep.httpStatus == 200);
    assert(rep.tlsEnter.attempted && rep.tlsEnter.configOk && rep.tlsEnter.trustAnchorCount == 1);
    assert(rep.tlsEnter.tcpConnected && rep.tlsEnter.redialGuardArmed && rep.tlsEnter.timeoutBudgetMs == 60000);
    assert(rep.tlsExit.attempted && rep.tlsExit.ok && rep.tlsExit.bearSslError == 0);
    assert(!rep.tlsExit.redialRejected && !rep.tlsExit.timedOut);
    assert(std::string(rep.tlsExit.detail) == "BEARSSL_TLS12_VERIFIED");

    // Verify exact event sequence: STAGE:TCP:YES -> TLS_ENTER -> TLS_EXIT:YES -> STAGE:TLS:YES -> STAGE:HTTP:YES -> PRE_CLEANUP -> STAGE:CLEANUP:YES
    const std::vector<std::string> expectedOrder = {
      "STAGE:NTP:YES",
      "STAGE:GPRS:YES",
      "STAGE:DNS:YES",
      "STAGE:TCP:YES",
      "TLS_ENTER",
      "TLS_EXIT:YES",
      "STAGE:TLS:YES",
      "STAGE:HTTP:YES",
      "PRE_CLEANUP",
      "STAGE:CLEANUP:YES"
    };
    assert(listener.events == expectedOrder);
  }

  // 3B. Hidden second TCP connect inside connectSSL() is rejected in 0 ms without crashing on null _eng
  {
    GuardedTlsMockDriver modem;
    lg22::UtcClockSynchronizer clock;
    modem.ntpCclkResponse = "+CCLK: \"26/11/22,02:30:00+32\"";
    modem.simulateHiddenSecondConnectInTls = true;
    TlsOrderCapturingListener listener;
    lg22::StagingProbeReport rep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, prof, ep, key1,
               "11112222333344445555666677778888", reqId, 120000, crypto, &keepAlive, rep, &listener) == false);
    assert(rep.status == lg22::ModemStatus::TLS_VERIFY_FAILED);
    assert(rep.tcpConnected == true && rep.tlsVerified == false);
    assert(rep.tlsEnter.attempted && rep.tlsEnter.tcpConnected && rep.tlsEnter.redialGuardArmed);
    assert(rep.tlsExit.attempted && !rep.tlsExit.ok && rep.tlsExit.redialRejected && !rep.tlsExit.timedOut);
    assert(rep.tlsExit.bearSslError == -10003);
    assert(std::string(rep.tlsExit.detail) == "REDIAL_GUARD_REJECTED");
    assert(modem.httpCalls == 0 && rep.cleanupCompleted == true);
  }

  // 3C. Bounded TLS timeout failure path when BearSSL mUpdateEngine()/mRunUntil() stalls
  {
    GuardedTlsMockDriver modem;
    lg22::UtcClockSynchronizer clock;
    modem.ntpCclkResponse = "+CCLK: \"26/11/22,02:30:00+32\"";
    modem.simulateTlsStallTimeout = true;
    TlsOrderCapturingListener listener;
    lg22::StagingProbeReport rep{};
    assert(lg22::runOneShotStagingProbe(
               modem, arb, clock, prof, ep, key1,
               "11112222333344445555666677778888", reqId, 130000, crypto, &keepAlive, rep, &listener) == false);
    assert(rep.status == lg22::ModemStatus::TLS_VERIFY_FAILED);
    assert(rep.tcpConnected == true && rep.tlsVerified == false);
    assert(rep.tlsEnter.attempted && rep.tlsExit.attempted);
    assert(!rep.tlsExit.ok && rep.tlsExit.timedOut && !rep.tlsExit.redialRejected);
    assert(rep.tlsExit.elapsedMs == lg22::STAGE_BUDGET_TLS_MS);
    assert(std::string(rep.tlsExit.detail) == "TLS_TIMEOUT_ERR_0");
    const auto *tlsStage = rep.findStage(lg22::StagingStageId::TLS);
    assert(tlsStage != nullptr && !tlsStage->ok && tlsStage->detailCode == -10005);
    assert(modem.httpCalls == 0 && rep.cleanupCompleted == true);
    const std::vector<std::string> expectedTimeoutOrder = {
      "STAGE:NTP:YES",
      "STAGE:GPRS:YES",
      "STAGE:DNS:YES",
      "STAGE:TCP:YES",
      "TLS_ENTER",
      "TLS_EXIT:NO",
      "STAGE:TLS:NO",
      "PRE_CLEANUP",
      "STAGE:CLEANUP:YES"
    };
    assert(listener.events == expectedTimeoutOrder);
  }
}

void testEngineeringPreviewSigningAndCellularPath() {
  BcryptCrypto crypto;
  lg22::Sim800lUartArbitrator arb;
  TestKeepAlive keepAlive;
  // Unverified bench calibration MUST still allow operator-controlled engineering preview
  // while leaving production GPRS uploader blocked!
  auto prof = lg22::node1ProvisionalProfile();
  assert(prof.calibration.benchVerified == false);
  prof.cellularApn = "smartlte";

  lg8::Endpoint ep{};
  ep.host = "offline-ingress.luminagrid.test";
  ep.allowedHost = "offline-ingress.luminagrid.test";
  ep.audience = lg7::audience;
  ep.rootPem = "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n";
  ep.rootSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  ep.approved = true;

  uint8_t key1[32]{};
  memset(key1, 0xA1, 32);

  // 1. Test computeRawAdcDiagnostics() BEFORE zero-cal (unzeroed: raw ADC + mV, NO amperes claimed,
  //    even if GPIO35 sits at 2500 mV where acquireAndValidate would reject >10 A!)
  lg22::RawAdcDiagnostics rawUnzeroed{};
  assert(lg22::computeRawAdcDiagnostics(
             prof.calibration,
             lg22::RawSensorInput{2978.0f, 3102.0f, 1},
             false /* sessionZeroCalibrated */,
             rawUnzeroed) == lg22::SensorError::OK);
  assert(rawUnzeroed.ambientLight == 1);
  assert(rawUnzeroed.voltageAdcRaw == 2978 && rawUnzeroed.currentAdcRaw == 3102);
  assert(rawUnzeroed.voltageAdcMv > 2399.0f && rawUnzeroed.voltageAdcMv < 2401.0f);
  assert(rawUnzeroed.currentAdcMv > 2499.0f && rawUnzeroed.currentAdcMv < 2501.0f);
  assert(rawUnzeroed.voltageEstimateValid == true);
  assert(rawUnzeroed.currentEstimateValid == false);
  assert(prof.calibration.benchVerified == false);

  // 2. Test computeRawAdcDiagnostics() WITH session bulb-OFF zero-cal (still benchVerified=false)
  lg22::RawAdcDiagnostics rawZeroed{};
  assert(lg22::computeRawAdcDiagnostics(
             prof.calibration,
             lg22::RawSensorInput{2978.0f, 1172.0f, 1},
             true /* sessionZeroCalibrated */,
             rawZeroed) == lg22::SensorError::OK);
  assert(rawZeroed.voltageEstimateValid == true && rawZeroed.currentEstimateValid == true);
  assert(rawZeroed.estMilliAmps > 1700 && rawZeroed.estMilliAmps < 1900);
  assert(prof.calibration.benchVerified == false);

  // Build unzeroed raw-ADC preview sample (exact state before CAL_ZERO CONFIRM_OFF)
  lg22::EngineeringPreviewSample sample{};
  sample.voltageEstimateValid = rawUnzeroed.voltageEstimateValid;
  sample.estCentiVolts = rawUnzeroed.estCentiVolts;
  sample.currentEstimateValid = rawUnzeroed.currentEstimateValid; // false -> UNZEROED_RAW_ONLY
  sample.estMilliAmps = rawUnzeroed.estMilliAmps;
  sample.estCentiWatts = rawUnzeroed.estCentiWatts;
  sample.ambientLight = rawUnzeroed.ambientLight;
  sample.voltageAdcRaw = rawUnzeroed.voltageAdcRaw;
  sample.currentAdcRaw = 1172;
  sample.voltageAdcDeciMv = 24000;
  sample.currentAdcDeciMv = 9445;
  sample.sessionZeroCalibrated = false;
  sample.settling = false;

  // Reject out-of-range ADC or LDR inputs
  {
    lg22::EngineeringPreviewSample bad = sample;
    bad.voltageAdcRaw = 5000;
    const lg7::Meta badMeta{
      prof.deviceId, prof.keyId, prof.keyVersion,
      "2026-11-21T02:00:00.000Z",
      "99998888777766665555444433332222",
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    };
    char badWire[lg8::REQUEST_MAX + 1]{};
    assert(lg22::buildSignedEngineeringPreviewRequest(
               ep, badMeta, key1, prof.streetlightId, bad, crypto, badWire, sizeof(badWire)) == false);
  }

  // Run full 7-stage SIM800L transport with runOneShotEngineeringPreview and capture exact wire request
  SimulatedSim800lDriver modem;
  lg22::UtcClockSynchronizer clock;
  modem.ntpCclkResponse = "+CCLK: \"26/11/21,10:00:00+32\"";
  const char *const nonceHex = "55556666777788889999aaaabbbbcccc";
  const char *const reqIdHex = "f0e1d2c3b4a5968778695a4b3c2d1e0f";
  modem.cannedHttpResponse =
      "HTTP/1.1 200 OK\r\n"
      "Content-Type: application/json\r\n"
      "Content-Length: 68\r\n"
      "Connection: close\r\n\r\n"
      "{\"code\":\"committed\",\"request_id\":\"f0e1d2c3b4a5968778695a4b3c2d1e0f\"}";

  lg22::StagingProbeReport rep{};
  assert(lg22::runOneShotEngineeringPreview(
             modem, arb, clock, prof, ep, key1,
             nonceHex, reqIdHex, sample, 140000, crypto, &keepAlive, rep) == true);
  assert(rep.utcSynced == true && rep.gprsInitialized == true && rep.dnsResolved == true);
  assert(rep.tcpConnected == true && rep.tlsVerified == true && rep.httpStatus == 200 && rep.receiptVerified == true);
  assert(rep.cleanupCompleted == true && arb.owner() == lg22::UartOwner::NONE);
  assert(prof.calibration.benchVerified == false);
  assert(modem.lastRawWireRequest.find("POST /v1/device/engineering-preview HTTP/1.1\r\n") == 0);
  assert(modem.lastRawWireRequest.find("\"preview\":true") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"calibration_status\":\"UNCALIBRATED_ESTIMATE\"") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"bench_verified\":false") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"current_est_a\":null") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"power_est_w\":null") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"zero_mode\":\"UNZEROED_RAW_ONLY\"") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"v_adc_raw\":2978") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"v_adc_mv\":2400.0") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"i_adc_raw\":1172") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"i_adc_mv\":944.5") != std::string::npos);

  std::cout << "PHASE22N_ENGINEERING_PREVIEW:{\"requestId\":\"" << reqIdHex
            << "\",\"wireRequest\":\"" << jsonEscape(modem.lastRawWireRequest) << "\"}\n";
}

// Phase 23A offline verification of URC-safe AT+CIPRXGET=2/4 parsing, interleaved +CIPRXGET: 1,0
// notifications, immediate exit on confirmed remote TCP closure, partial TLS certificate delivery
// bounded timeout (TCP up vs. down), and framing/byte-timeout protection (zero 0xFF corruption).
void testSim800CipRxGetUrcAndTlsClosureHandling() {
  // 1. Pure parser unit checks: mode-1 URC MUST NEVER match mode-2 or mode-4 parsers.
  {
    uint8_t urcMux = 99;
    assert(lg22::parseSim800CipRxGetUrc("+CIPRXGET: 1,0", urcMux) && urcMux == 0);
    assert(lg22::parseSim800CipRxGetUrc("+CIPRXGET: 1,2", urcMux) && urcMux == 2);
    assert(!lg22::parseSim800CipRxGetUrc("+CIPRXGET: 4,0,64", urcMux));
    assert(!lg22::parseSim800CipRxGetUrc("+CIPRXGET: 2,0,64,0", urcMux));

    uint16_t avail = 999;
    assert(!lg22::parseSim800CipRxGetAvail("+CIPRXGET: 1,0", 0, avail));
    assert(!lg22::parseSim800CipRxGetAvail("+CIPRXGET: 2,0,64,0", 0, avail));
    assert(!lg22::parseSim800CipRxGetAvail("+CIPRXGET: 4,1,64", 0, avail));
    assert(lg22::parseSim800CipRxGetAvail("+CIPRXGET: 4,0,1460", 0, avail) && avail == 1460);

    uint16_t got = 0, rem = 0;
    assert(!lg22::parseSim800CipRxGetReadHeader("+CIPRXGET: 1,0", 0, 64, got, rem));
    assert(!lg22::parseSim800CipRxGetReadHeader("+CIPRXGET: 4,0,64", 0, 64, got, rem));
    assert(!lg22::parseSim800CipRxGetReadHeader("+CIPRXGET: 2,0,65,0", 0, 64, got, rem)); // > maxRequested
    assert(!lg22::parseSim800CipRxGetReadHeader("+CIPRXGET: 2,1,32,0", 0, 64, got, rem)); // wrong mux
    assert(lg22::parseSim800CipRxGetReadHeader("+CIPRXGET: 2,0,64,1396", 0, 64, got, rem) && got == 64 && rem == 1396);
    assert(lg22::parseSim800CipRxGetReadHeader("+CIPRXGET: 2,0,0,0", 0, 64, got, rem) && got == 0 && rem == 0);

    uint16_t acc = 0;
    assert(lg22::parseSim800DataAccept("DATA ACCEPT:0,180", 0, acc) && acc == 180);
    assert(!lg22::parseSim800DataAccept("DATA ACCEPT:1,180", 0, acc));
    assert(lg22::parseSim800ClosedUrc("0, CLOSED", 0));
    assert(lg22::parseSim800ClosedUrc("+PDP: DEACT", 0));
    assert(!lg22::parseSim800ClosedUrc("1, CLOSED", 0));

    bool conn = false;
    assert(lg22::parseSim800CipStatusLine("+CIPSTATUS: 0,0,\"TCP\",\"104.16.230.132\",\"443\",\"CONNECTED\"", 0, conn) && conn == true);
    assert(lg22::parseSim800CipStatusLine("+CIPSTATUS: 0,0,\"TCP\",\"104.16.230.132\",\"443\",\"CLOSED\"", 0, conn) && conn == false);
    assert(lg22::parseSim800CipStatusLine("+CIPSTATUS: 0,0,\"TCP\",\"104.16.230.132\",\"443\",\"REMOTE CLOSING\"", 0, conn) && conn == false);
  }

  // Deterministic scripted SIM800L UART2 stream emulator for Sim800BufferedSocket
  class ScriptedSim800Stream : public lg22::Sim800ByteStream {
  public:
    std::vector<uint8_t> rxFromModem;
    size_t rxPos = 0;
    std::string txAccum;
    uint32_t nowMs = 10000;
    size_t pendingRawSendBytes = 0;
    std::vector<uint8_t> sentPayloads;

    // Scripted modem state
    std::vector<uint8_t> modemTcpBuffer;
    size_t modemTcpPos = 0;
    bool modemConnected = true;
    bool interleaveUrcOnAvail = false;
    bool interleaveUrcOnRead = false;
    bool interleaveUrcAfterPayload = false;
    bool interleaveUrcOnSend = false;
    bool emitClosedUrcAfterLastByte = false;
    bool truncateNextReadPayload = false;
    bool emitOversizedReadHeader = false;
    bool closeRightAfterSend = false;
    bool overrideNextSendPrompt = false;
    std::string nextSendPrompt;
    bool statusCommandError = false;
    bool statusCommandSilence = false;
    std::string sendAckOverride;
    std::vector<size_t> observedSendLengths;
    bool dropConnectionAtMsEnabled = false;
    uint32_t dropConnectionAtMs = 0;
    uint32_t sleepStepMs = 10;

    void pushAscii(const std::string &s) {
      rxFromModem.insert(rxFromModem.end(), s.begin(), s.end());
    }
    void pushBytes(const uint8_t *p, size_t n) {
      rxFromModem.insert(rxFromModem.end(), p, p + n);
    }

    int available() override {
      if (dropConnectionAtMsEnabled && nowMs >= dropConnectionAtMs && modemConnected) {
        modemConnected = false;
        pushAscii("\r\n0, CLOSED\r\n");
      }
      return static_cast<int>(rxFromModem.size() - rxPos);
    }
    int readByte() override {
      if (rxPos >= rxFromModem.size()) return -1;
      return static_cast<int>(rxFromModem[rxPos++]);
    }
    void flush() override {}
    uint32_t millisNow() override { return nowMs; }
    void sleepMs(uint32_t ms) override {
      nowMs += (ms > 0 ? ms : sleepStepMs);
    }

    size_t writeBytes(const uint8_t *buf, size_t len) override {
      for (size_t i = 0; i < len; ++i) {
        if (pendingRawSendBytes > 0) {
          sentPayloads.push_back(buf[i]);
          pendingRawSendBytes--;
          if (pendingRawSendBytes == 0) {
            if (interleaveUrcOnSend) {
              pushAscii("\r\n+CIPRXGET: 1,0\r\n");
            }
            if (!sendAckOverride.empty()) {
              pushAscii(sendAckOverride);
              sendAckOverride.clear();
            } else {
              char resp[48]{};
              snprintf(resp, sizeof(resp), "\r\nDATA ACCEPT:0,%u\r\n", static_cast<unsigned>(lastSendLen_));
              pushAscii(resp);
            }
            if (closeRightAfterSend) {
              modemConnected = false;
              pushAscii("0, CLOSED\r\n");
            }
          }
          continue;
        }
        const char ch = static_cast<char>(buf[i]);
        if (ch == '\r') continue;
        if (ch == '\n') {
          handleCommand(txAccum);
          txAccum.clear();
        } else {
          txAccum.push_back(ch);
        }
      }
      return len;
    }

  private:
    size_t lastSendLen_ = 0;

    void handleCommand(const std::string &cmd) {
      if (cmd.rfind("AT+CIPSEND=0,", 0) == 0) {
        lastSendLen_ = static_cast<size_t>(std::stoul(cmd.substr(13)));
        observedSendLengths.push_back(lastSendLen_);
        if (overrideNextSendPrompt) {
          overrideNextSendPrompt = false;
          if (nextSendPrompt.find('>') != std::string::npos) pendingRawSendBytes = lastSendLen_;
          pushAscii(nextSendPrompt);
          return;
        }
        pendingRawSendBytes = lastSendLen_;
        if (interleaveUrcOnSend) {
          pushAscii("\r\n+CIPRXGET: 1,0\r\n");
        }
        pushAscii("\r\n> ");
        return;
      }
      if (cmd == "AT+CIPRXGET=4,0") {
        if (interleaveUrcOnAvail) {
          pushAscii("\r\n+CIPRXGET: 1,0\r\n");
        }
        const size_t rem = modemTcpBuffer.size() - modemTcpPos;
        char resp[64]{};
        snprintf(resp, sizeof(resp), "\r\n+CIPRXGET: 4,0,%u\r\n\r\nOK\r\n", static_cast<unsigned>(rem));
        pushAscii(resp);
        return;
      }
      if (cmd.rfind("AT+CIPRXGET=2,0,", 0) == 0) {
        const size_t req = static_cast<size_t>(std::stoul(cmd.substr(16)));
        if (interleaveUrcOnRead) {
          pushAscii("\r\n+CIPRXGET: 1,0\r\n");
        }
        if (emitOversizedReadHeader) {
          pushAscii("\r\n+CIPRXGET: 2,0,200,0\r\n\r\nOK\r\n");
          return;
        }
        const size_t avail = modemTcpBuffer.size() - modemTcpPos;
        const size_t take = req < avail ? req : avail;
        const size_t rem = avail - take;
        char hdr[64]{};
        snprintf(hdr, sizeof(hdr), "\r\n+CIPRXGET: 2,0,%u,%u\r\n",
                 static_cast<unsigned>(take), static_cast<unsigned>(rem));
        pushAscii(hdr);
        if (truncateNextReadPayload && take > 7) {
          pushBytes(modemTcpBuffer.data() + modemTcpPos, 7);
          modemTcpPos += 7;
          // Intentionally omit remaining bytes and OK to simulate mid-frame UART stall!
          return;
        }
        if (take > 0) {
          pushBytes(modemTcpBuffer.data() + modemTcpPos, take);
          modemTcpPos += take;
        }
        if (interleaveUrcAfterPayload) {
          pushAscii("\r\n+CIPRXGET: 1,0\r\n");
        }
        if (emitClosedUrcAfterLastByte && modemTcpPos == modemTcpBuffer.size()) {
          modemConnected = false;
          pushAscii("\r\n0, CLOSED\r\n");
        }
        pushAscii("\r\nOK\r\n");
        return;
      }
      if (cmd == "AT+CIPSTATUS=0") {
        if (statusCommandSilence) return;
        if (statusCommandError) {
          pushAscii("\r\nERROR\r\n");
          return;
        }
        if (modemConnected) {
          pushAscii("\r\n+CIPSTATUS: 0,0,\"TCP\",\"104.16.230.132\",\"443\",\"CONNECTED\"\r\n\r\nOK\r\n");
        } else {
          pushAscii("\r\n+CIPSTATUS: 0,0,\"TCP\",\"104.16.230.132\",\"443\",\"CLOSED\"\r\n\r\nOK\r\n");
        }
        return;
      }
      if (cmd == "AT+CIPCLOSE=0,1") {
        modemConnected = false;
        pushAscii("\r\n0, CLOSE OK\r\n");
        return;
      }
    }
  };

  // Mirrors ESP_SSLClient::mUpdateEngine() + mRunUntil() receive loop exactly:
  // spins calling available() and read() until either targetBytes are read, read() returns <= 0
  // (aborting immediately on EOF/framing error), or handshakeTimeoutMs expires.
  auto simulateBearSslRecvLoop = [](lg22::Sim800BufferedSocket &sock,
                                    ScriptedSim800Stream &st,
                                    size_t targetBytes,
                                    uint32_t handshakeTimeoutMs,
                                    std::vector<uint8_t> &receivedOut) -> bool {
    const uint32_t start = st.millisNow();
    uint8_t tmp[64]{};
    while (receivedOut.size() < targetBytes) {
      const int avail = sock.available();
      if (avail > 0) {
        const size_t want = static_cast<size_t>(avail) < sizeof(tmp) ? static_cast<size_t>(avail) : sizeof(tmp);
        const int rlen = sock.read(tmp, want);
        if (rlen <= 0) {
          return false; // Exact ESP_SSLClient::mUpdateEngine() line 2017 abort!
        }
        receivedOut.insert(receivedOut.end(), tmp, tmp + rlen);
        continue;
      }
      if (uint32_t(st.millisNow() - start) > handshakeTimeoutMs) {
        return false;
      }
    }
    return true;
  };

  TestKeepAlive ka;

  // Phase 33 experiments use the public desktop server handshake and synthetic UART responses.
  {
    ScriptedSim800Stream st;
    std::ifstream file("ngrok-desktop-first-flight.bin", std::ios::binary);
    std::vector<uint8_t> wire(3633);
    file.read(reinterpret_cast<char *>(wire.data()), static_cast<std::streamsize>(wire.size()));
    assert(file && file.peek() == std::char_traits<char>::eof());
    std::ifstream bearFile("ngrok-bearssl-first-flight.bin", std::ios::binary | std::ios::ate);
    const auto bearSize = bearFile.tellg();
    assert(bearSize > 0);
    std::vector<uint8_t> actualBearFlight(static_cast<size_t>(bearSize));
    bearFile.seekg(0);
    bearFile.read(reinterpret_cast<char *>(actualBearFlight.data()), static_cast<std::streamsize>(actualBearFlight.size()));
    assert(bearFile && bearFile.peek() == std::char_traits<char>::eof());
    for (const size_t count : {wire.size(), actualBearFlight.size()}) {
      auto flight = (count == actualBearFlight.size()) ? actualBearFlight : wire;
      flight.resize(count, 0xa5);
      ScriptedSim800Stream stream;
      stream.modemTcpBuffer = flight;
      stream.interleaveUrcOnAvail = true;
      stream.interleaveUrcOnRead = true;
      lg22::Sim800BufferedSocket socket(stream, 0);
      socket.beginDialWindow(&ka);
      assert(socket.authorizeDial("13.229.3.203", 443));
      socket.recordDialOutcome(true);
      socket.armDeadline(stream.millisNow(), 60000, &ka, true);
      const std::vector<uint8_t> syntheticHello(241, 0x16);
      assert(socket.write(syntheticHello.data(), syntheticHello.size()) == syntheticHello.size());
      std::vector<uint8_t> received;
      assert(simulateBearSslRecvLoop(socket, stream, count, 60000, received));
      assert(received == flight && socket.diagnostics().rxBytes == count);
      assert(socket.diagnostics().parseErrorCount == 0);
      const std::vector<uint8_t> largeWrite(1025, 0xab);
      assert(socket.write(largeWrite.data(), largeWrite.size()) == largeWrite.size());
      assert((stream.observedSendLengths == std::vector<size_t>{241, 512, 512, 1}));
      printf("PHASE33_FRAGMENTATION:bytes=%zu byte_exact=YES send_cap=512\n", count);
    }

    const auto testPrompt = [&](const char *label, const std::string &reply,
                                lg22::Sim800SendPrompt expected, bool expectLocalTimeout) {
      ScriptedSim800Stream stream;
      stream.modemTcpBuffer = actualBearFlight;
      lg22::Sim800BufferedSocket socket(stream, 0);
      socket.beginDialWindow(&ka);
      assert(socket.authorizeDial("13.229.3.203", 443));
      socket.recordDialOutcome(true);
      socket.armDeadline(stream.millisNow(), 60000, &ka, true);
      const std::vector<uint8_t> syntheticHello(241, 0x16);
      assert(socket.write(syntheticHello.data(), syntheticHello.size()) == syntheticHello.size());
      std::vector<uint8_t> received;
      assert(simulateBearSslRecvLoop(socket, stream, actualBearFlight.size(), 60000, received));
      assert(received == actualBearFlight);
      stream.overrideNextSendPrompt = true;
      stream.nextSendPrompt = reply;
      const uint8_t syntheticRecord[75]{0x16};
      const auto start = stream.millisNow();
      assert(socket.write(syntheticRecord, sizeof(syntheticRecord)) == 0);
      const auto &diag = socket.diagnostics();
      const auto &control = diag.control;
      assert(control.sendPrompt == expected);
      assert(control.sendMux == 0 && control.sendBytes == sizeof(syntheticRecord));
      assert(control.promptElapsedMs == stream.millisNow() - start);
      assert(control.promptElapsedMs == (expectLocalTimeout ? 5000UL : 0UL));
      assert(diag.txBytes == 241 && diag.rxBytes == actualBearFlight.size());
      assert(!diag.deadlineTimedOut);
      assert(control.tcpClosedUrc == (reply == "\r\n0, CLOSED\r\n" || reply == "\r\n>0, CLOSED\r\n"));
      if (expected == lg22::Sim800SendPrompt::MODEM_ERROR) {
        // A later status-command failure must not create false evidence of TCP closure.
        stream.statusCommandError = true;
        stream.sleepMs(500);
        assert(socket.isConnected());
        assert(control.cipStatusUnknown && !diag.tcpClosedObserved);
        stream.pushAscii("\r\n0, CLOSED\r\n");
        assert(!socket.isConnected());
        assert(control.tcpClosedUrc && diag.tcpClosedObserved);
      }
      printf("PHASE35_PROMPT:%s result=%s prompt_ms=%lu closed_urc=%u status_unknown=%u\n",
             label, lg22::sim800SendPromptName(control.sendPrompt),
             static_cast<unsigned long>(control.promptElapsedMs),
             static_cast<unsigned>(control.tcpClosedUrc), static_cast<unsigned>(control.cipStatusUnknown));
    };

    using Prompt = lg22::Sim800SendPrompt;
    testPrompt("closed_before_prompt", "\r\n0, CLOSED\r\n", Prompt::CLOSED_URC, false);
    testPrompt("closed_immediately_after_prompt", "\r\n>0, CLOSED\r\n", Prompt::READY, false);
    testPrompt("modem_error_then_status_error_and_late_close", "\r\nERROR\r\n", Prompt::MODEM_ERROR, false);
    testPrompt("cme_error", "\r\n+CME ERROR: 3\r\n", Prompt::MODEM_ERROR, false);
    testPrompt("bare_send_fail", "\r\nSEND FAIL\r\n", Prompt::SEND_FAIL, false);
    testPrompt("same_mux_send_fail", "\r\n0, SEND FAIL\r\n", Prompt::MUX_SEND_FAIL, false);
    testPrompt("same_mux_send_fail_no_space", "\r\n0,SEND FAIL\r\n", Prompt::MUX_SEND_FAIL, false);
    testPrompt("different_mux_send_fail", "\r\n1, SEND FAIL\r\n", Prompt::TIMEOUT, true);
    testPrompt("silence", "", Prompt::TIMEOUT, true);
    testPrompt("bearer_deactivated", "\r\n+PDP: DEACT\r\n", Prompt::PDP_DEACT, false);

    // Replay the Phase 37 summary with the socket gone at different points.
    // Modem data already buffered stays readable after a silent close.
    enum class CloseOrder { BeforeFlightDrain, AfterSendError, PdpAfterSendError, StatusError };
    const auto testCloseOrder = [&](const char *label, CloseOrder order) {
      ScriptedSim800Stream stream;
      stream.modemTcpBuffer = actualBearFlight;
      lg22::Sim800BufferedSocket socket(stream, 0);
      socket.beginDialWindow(&ka);
      assert(socket.authorizeDial("13.229.3.203", 443));
      socket.recordDialOutcome(true);
      socket.armDeadline(stream.millisNow(), 60000, &ka, true);
      const std::vector<uint8_t> syntheticHello(241, 0x16);
      assert(socket.write(syntheticHello.data(), syntheticHello.size()) == syntheticHello.size());
      if (order == CloseOrder::BeforeFlightDrain) stream.modemConnected = false;

      std::vector<uint8_t> received;
      assert(simulateBearSslRecvLoop(socket, stream, actualBearFlight.size(), 60000, received));
      assert(received == actualBearFlight);
      assert(!socket.diagnostics().tcpClosedObserved);

      stream.overrideNextSendPrompt = true;
      stream.nextSendPrompt = "\r\nERROR\r\n";
      const uint8_t syntheticRecord[75]{0x16};
      assert(socket.write(syntheticRecord, sizeof(syntheticRecord)) == 0);
      if (order == CloseOrder::AfterSendError) stream.modemConnected = false;
      if (order == CloseOrder::PdpAfterSendError) stream.pushAscii("\r\n+PDP: DEACT\r\n");
      if (order == CloseOrder::StatusError) stream.statusCommandError = true;
      stream.sleepMs(500);
      const bool statusUnknown = order == CloseOrder::StatusError;
      assert(socket.isConnected() == statusUnknown);

      const auto &diag = socket.diagnostics();
      assert(diag.control.sendPrompt == Prompt::MODEM_ERROR);
      assert(diag.control.sendMux == 0 && diag.control.sendBytes == sizeof(syntheticRecord));
      assert((stream.observedSendLengths == std::vector<size_t>{241, 75}));
      assert(stream.sentPayloads == syntheticHello);
      assert(diag.txBytes == 241 && diag.rxBytes == actualBearFlight.size());
      assert(std::string(diag.parseErrorDetail) == "CIPSEND_NO_PROMPT");
      assert(diag.tcpClosedObserved == !statusUnknown && !diag.control.tcpClosedUrc);
      assert(diag.control.cipStatusUnknown == statusUnknown && !diag.deadlineTimedOut);
      printf("PHASE38_CLOSE_ORDER:%s tx=%lu rx=%lu tcp_closed=%u closed_urc=%u status_unknown=%u\n",
             label, static_cast<unsigned long>(diag.txBytes), static_cast<unsigned long>(diag.rxBytes),
             static_cast<unsigned>(diag.tcpClosedObserved), static_cast<unsigned>(diag.control.tcpClosedUrc),
             static_cast<unsigned>(diag.control.cipStatusUnknown));
    };
    testCloseOrder("silent_close_before_drain", CloseOrder::BeforeFlightDrain);
    testCloseOrder("close_after_send_error", CloseOrder::AfterSendError);
    testCloseOrder("pdp_deact_after_send_error", CloseOrder::PdpAfterSendError);
    testCloseOrder("status_error_only", CloseOrder::StatusError);

    {
      ScriptedSim800Stream stream;
      lg22::Sim800BufferedSocket socket(stream, 0);
      socket.beginDialWindow(&ka);
      assert(socket.authorizeDial("13.229.3.203", 443));
      socket.recordDialOutcome(true);
      socket.armDeadline(stream.millisNow(), 60000, &ka, true);
      const uint8_t hello[]{0x16};
      assert(socket.write(hello, sizeof(hello)) == sizeof(hello));
      stream.statusCommandSilence = true;
      stream.sleepMs(500);
      assert(socket.isConnected());
      assert(socket.diagnostics().control.cipStatusUnknown && !socket.diagnostics().tcpClosedObserved);
      stream.sendAckOverride = "\r\n0, SEND FAIL\r\n";
      assert(socket.write(hello, sizeof(hello)) == 0);
      assert(socket.diagnostics().control.sendPrompt == Prompt::READY);
      assert(std::string(socket.diagnostics().parseErrorDetail) == "MUX_SEND_FAIL");
      printf("PHASE35_STATUS:missing_reply=UNKNOWN post_prompt_mux_failure=PASS\n");
    }
  }

  // 2. Interleaved unsolicited +CIPRXGET: 1,0 URCs + binary payload with NUL/CRLF/0xFF and embedded URC text
  {
    ScriptedSim800Stream st;
    st.interleaveUrcOnSend = true;
    st.interleaveUrcOnAvail = true;
    st.interleaveUrcOnRead = true;
    st.interleaveUrcAfterPayload = true;

    std::vector<uint8_t> expectedPayload;
    const char *embeddedUrc = "+CIPRXGET: 1,0\r\n";
    for (uint8_t i = 0; i < 32; ++i) expectedPayload.push_back(i);
    expectedPayload.push_back(0x00);
    expectedPayload.push_back(0x0D);
    expectedPayload.push_back(0x0A);
    expectedPayload.push_back(0xFF);
    for (size_t i = 0; i < strlen(embeddedUrc); ++i) expectedPayload.push_back(static_cast<uint8_t>(embeddedUrc[i]));
    while (expectedPayload.size() < 80) expectedPayload.push_back(static_cast<uint8_t>(0xA0 + (expectedPayload.size() % 16)));
    st.modemTcpBuffer = expectedPayload;

    lg22::Sim800BufferedSocket sock(st, 0);
    sock.beginDialWindow(&ka);
    assert(sock.authorizeDial("104.16.230.132", 443));
    sock.recordDialOutcome(true);
    sock.armDeadline(st.millisNow(), 60000UL, &ka, true);

    std::vector<uint8_t> clientHello(48, 0x16);
    assert(sock.write(clientHello.data(), clientHello.size()) == 48);

    std::vector<uint8_t> received;
    assert(simulateBearSslRecvLoop(sock, st, expectedPayload.size(), 60000UL, received) == true);
    sock.disarmDeadline();

    assert(received == expectedPayload); // Exact byte-for-byte ordering preserved!
    assert(sock.diagnostics().txBytes == 48);
    assert(sock.diagnostics().rxBytes == 80);
    assert(sock.diagnostics().rxUrcCount >= 4);
    assert(sock.diagnostics().parseErrorCount == 0);
    assert(!sock.diagnostics().tcpClosedObserved && !sock.diagnostics().deadlineTimedOut);
  }

  // 3A. Clean remote TCP closure during TLS immediately after ClientHello (0 RX bytes) -> exits fast (< 2s, NOT 60s!)
  {
    ScriptedSim800Stream st;
    st.closeRightAfterSend = true;
    lg22::Sim800BufferedSocket sock(st, 0);
    sock.beginDialWindow(&ka);
    assert(sock.authorizeDial("104.16.230.132", 443));
    sock.recordDialOutcome(true);
    const uint32_t t0 = st.millisNow();
    sock.armDeadline(t0, 60000UL, &ka, true);

    std::vector<uint8_t> clientHello(120, 0x16);
    assert(sock.write(clientHello.data(), clientHello.size()) == 120);

    std::vector<uint8_t> received;
    assert(simulateBearSslRecvLoop(sock, st, 256, 60000UL, received) == false);
    const uint32_t elapsed = st.millisNow() - t0;
    sock.disarmDeadline();

    assert(elapsed < 2000UL); // Immediate abort on closure, NEVER waits 60 seconds!
    assert(received.empty());
    assert(sock.diagnostics().txBytes == 120);
    assert(sock.diagnostics().rxBytes == 0);
    assert(sock.diagnostics().tcpClosedObserved == true);
    assert(sock.diagnostics().deadlineTimedOut == false);
    assert(sock.diagnostics().parseErrorCount == 0);
  }

  // 3B. Server sends 32 final bytes THEN 0, CLOSED URC -> all 32 bytes delivered BEFORE EOF fires!
  {
    ScriptedSim800Stream st;
    st.emitClosedUrcAfterLastByte = true;
    std::vector<uint8_t> finalBytes(32);
    for (size_t i = 0; i < 32; ++i) finalBytes[i] = static_cast<uint8_t>(0x30 + i);
    st.modemTcpBuffer = finalBytes;

    lg22::Sim800BufferedSocket sock(st, 0);
    sock.beginDialWindow(&ka);
    assert(sock.authorizeDial("104.16.230.132", 443));
    sock.recordDialOutcome(true);
    sock.armDeadline(st.millisNow(), 60000UL, &ka, true);

    uint8_t req[16]{1};
    assert(sock.write(req, sizeof(req)) == sizeof(req));

    // Ask for 64 bytes so BearSSL keeps reading after the 32 bytes and hits EOF immediately after!
    std::vector<uint8_t> received;
    const uint32_t t0 = st.millisNow();
    assert(simulateBearSslRecvLoop(sock, st, 64, 60000UL, received) == false);
    const uint32_t elapsed = st.millisNow() - t0;
    sock.disarmDeadline();

    assert(received == finalBytes); // Zero trailing-byte loss!
    assert(elapsed < 2000UL);
    assert(sock.diagnostics().rxBytes == 32);
    assert(sock.diagnostics().tcpClosedObserved == true);
    assert(sock.diagnostics().deadlineTimedOut == false);
  }

  // 3C. Silent remote TCP closure (no URC) detected via AT+CIPRXGET=4 -> 0 + AT+CIPSTATUS -> CLOSED
  {
    ScriptedSim800Stream st;
    lg22::Sim800BufferedSocket sock(st, 0);
    sock.beginDialWindow(&ka);
    assert(sock.authorizeDial("104.16.230.132", 443));
    sock.recordDialOutcome(true);
    const uint32_t t0 = st.millisNow();
    sock.armDeadline(t0, 60000UL, &ka, true);

    uint8_t ch[64]{0x16};
    assert(sock.write(ch, sizeof(ch)) == sizeof(ch));
    st.modemConnected = false; // Peer closed silently without sending "0, CLOSED" URC

    std::vector<uint8_t> received;
    assert(simulateBearSslRecvLoop(sock, st, 128, 60000UL, received) == false);
    const uint32_t elapsed = st.millisNow() - t0;
    sock.disarmDeadline();

    assert(elapsed < 2000UL);
    assert(sock.diagnostics().tcpClosedObserved == true);
    assert(sock.diagnostics().deadlineTimedOut == false);
  }

  // 4A. Partial TLS certificate delivery (128 bytes) followed by silent stall -> bounded 60s timeout WITH TCP STILL CONNECTED
  {
    ScriptedSim800Stream st;
    st.modemTcpBuffer.assign(128, 0x30); // Partial X.509 cert chain (128 bytes of 3500)
    st.modemConnected = true;

    lg22::Sim800BufferedSocket sock(st, 0);
    sock.beginDialWindow(&ka);
    assert(sock.authorizeDial("104.16.230.132", 443));
    sock.recordDialOutcome(true);
    const uint32_t t0 = st.millisNow();
    sock.armDeadline(t0, 60000UL, &ka, true);

    uint8_t ch[90]{0x16};
    assert(sock.write(ch, sizeof(ch)) == sizeof(ch));

    std::vector<uint8_t> received;
    assert(simulateBearSslRecvLoop(sock, st, 3500, 60000UL, received) == false);
    const uint32_t elapsed = st.millisNow() - t0;
    sock.disarmDeadline();

    assert(received.size() == 128);
    assert(elapsed >= 60000UL && elapsed < 60500UL);
    assert(sock.diagnostics().txBytes == 90);
    assert(sock.diagnostics().rxBytes == 128);
    assert(sock.diagnostics().deadlineTimedOut == true);
    assert(sock.diagnostics().tcpConnectedAtDeadline == true); // Timeout with TCP still connected!
    assert(sock.diagnostics().tcpClosedObserved == false);
  }

  // 4B. Timeout after TCP disconnect (disconnect occurs right as budget expires while closure abort disarmed)
  {
    ScriptedSim800Stream st;
    st.dropConnectionAtMsEnabled = true;
    st.dropConnectionAtMs = st.millisNow() + 500UL;

    lg22::Sim800BufferedSocket sock(st, 0);
    sock.beginDialWindow(&ka);
    assert(sock.authorizeDial("104.16.230.132", 443));
    sock.recordDialOutcome(true);
    const uint32_t t0 = st.millisNow();
    sock.armDeadline(t0, 1000UL, &ka, false /* test timeout-after-disconnect classification */);

    uint8_t ch[40]{0x16};
    assert(sock.write(ch, sizeof(ch)) == sizeof(ch));

    while (!sock.deadlineTimedOut()) {
      (void)sock.available();
      st.sleepMs(50);
    }
    sock.disarmDeadline();

    assert(sock.diagnostics().deadlineTimedOut == true);
    assert(sock.diagnostics().tcpClosedObserved == true);
    assert(sock.diagnostics().tcpConnectedAtDeadline == false); // Timeout after TCP disconnect!
  }

  // 5A. Truncated AT+CIPRXGET=2 byte stream (modem promises 16 bytes, sends 7 then stalls) -> ZERO 0xFF corruption!
  {
    ScriptedSim800Stream st;
    st.modemTcpBuffer.assign(16, 0x55);
    st.truncateNextReadPayload = true;

    lg22::Sim800BufferedSocket sock(st, 0);
    sock.beginDialWindow(&ka);
    assert(sock.authorizeDial("104.16.230.132", 443));
    sock.recordDialOutcome(true);
    sock.armDeadline(st.millisNow(), 60000UL, &ka, true);

    uint8_t ch[32]{0x16};
    assert(sock.write(ch, sizeof(ch)) == sizeof(ch));

    std::vector<uint8_t> received;
    assert(simulateBearSslRecvLoop(sock, st, 16, 60000UL, received) == false);
    sock.disarmDeadline();

    assert(received.empty()); // Zero corrupted/0xFF bytes pushed to BearSSL!
    assert(sock.diagnostics().rxBytes == 0);
    assert(sock.diagnostics().parseErrorCount >= 1);
    assert(sock.diagnostics().fatalIoError == true);
    assert(std::string(sock.diagnostics().parseErrorDetail) == "CIPRXGET2_BYTE_TIMEOUT");
  }

  // 5B. Oversized AT+CIPRXGET=2 header (readLen=200 > maxRequested=64) -> flagged as CIPRXGET2_BAD_HEADER
  {
    ScriptedSim800Stream st;
    st.modemTcpBuffer.assign(64, 0x44);
    st.emitOversizedReadHeader = true;

    lg22::Sim800BufferedSocket sock(st, 0);
    sock.beginDialWindow(&ka);
    assert(sock.authorizeDial("104.16.230.132", 443));
    sock.recordDialOutcome(true);
    sock.armDeadline(st.millisNow(), 60000UL, &ka, true);

    uint8_t ch[32]{0x16};
    assert(sock.write(ch, sizeof(ch)) == sizeof(ch));

    std::vector<uint8_t> received;
    assert(simulateBearSslRecvLoop(sock, st, 64, 60000UL, received) == false);
    sock.disarmDeadline();

    assert(received.empty());
    assert(sock.diagnostics().parseErrorCount >= 1);
    assert(sock.diagnostics().fatalIoError == true);
    assert(std::string(sock.diagnostics().parseErrorDetail) == "CIPRXGET2_BAD_HEADER");
  }
}

void testSmsProvisioningOneShotTestRateLimitsAndEscCleanup() {
  // 1. +CMGS reference parser
  int mr = -1;
  assert(lg22::parseSim800CmgsReference("\r\n+CMGS: 137\r\n\r\nOK\r\n", mr) && mr == 137);
  assert(lg22::parseSim800CmgsReference("+CMGS:0\r\n", mr) && mr == 0);
  assert(lg22::parseSim800CmgsReference("+CMGS: 255", mr) && mr == 255);
  assert(!lg22::parseSim800CmgsReference("+CMGS: 256", mr) && mr == -1);
  assert(!lg22::parseSim800CmgsReference("+CMS ERROR: 500", mr) && mr == -1);

  // 2. Secure E.164 recipient provisioning (NEVER arms flag_sms automatically!)
  InMemoryKeyValueStore store;
  lg22::PrivateRuntimeConfig cfg{};
  auto prof = lg22::node1ProvisionalProfile();

  assert(!lg22::provisionSmsRecipientE164(store, "09171234567"));     // missing '+'
  assert(!lg22::provisionSmsRecipientE164(store, "+12345"));          // too short
  assert(!lg22::provisionSmsRecipientE164(store, "+63917123456a"));   // non-digit
  assert(!lg22::provisionSmsRecipientE164(store, "+63917 1234567"));  // space
  assert(lg22::provisionSmsRecipientE164(store, "+639170000001"));    // valid E.164

  lg22::loadPrivateRuntimeConfig(store, prof, cfg);
  assert(cfg.hasSmsRecipient == true);
  assert(std::string(cfg.smsRecipientE164) == "+639170000001");
  assert(cfg.flags.smsAlertsEnabled == false);
  assert(cfg.isSmsStageReady() == false); // Automatic alerts stay DISARMED!

  // 3. One-shot SMS_TEST works while automatic flag_sms == false, captures +CMGS ref, coordinates UART2
  SimulatedSim800lDriver modem;
  lg22::Sim800lUartArbitrator arb;
  TestKeepAlive ka;
  lg22::SmsTestReport rep{};

  // Fails closed if UART2 is owned by GPRS_DATA
  assert(arb.acquire(lg22::UartOwner::GPRS_DATA));
  assert(!lg22::runOneShotSmsTest(modem, arb, prof, cfg.smsRecipientE164, 1000, &ka, rep));
  assert(rep.status == lg22::ModemStatus::UART_BUSY && !rep.uartAcquired && !rep.sent);
  arb.release(lg22::UartOwner::GPRS_DATA);

  // Succeeds when UART2 is free, returning +CMGS ref without arming automatic SMS
  modem.nextSmsMr = 77;
  assert(lg22::runOneShotSmsTest(modem, arb, prof, cfg.smsRecipientE164, 2000, &ka, rep));
  assert(rep.sent && rep.messageRef == 77 && !rep.escCleanupInvoked);
  assert(rep.status == lg22::ModemStatus::OK && arb.owner() == lg22::UartOwner::NONE);
  assert(cfg.isSmsStageReady() == false);
  assert(modem.deliveredSmsPayloads.size() == 1);
  assert(modem.deliveredSmsPayloads[0].find("CONTROLLED SMS VERIFICATION") != std::string::npos);

  // Failed AT+CMGS prompt triggers explicit 0x1B ESC cleanup before releasing UART2
  modem.failSmsPromptOnce = true;
  assert(!lg22::runOneShotSmsTest(modem, arb, prof, cfg.smsRecipientE164, 3000, &ka, rep));
  assert(!rep.sent && rep.status == lg22::ModemStatus::SMS_PROMPT_TIMEOUT);
  assert(rep.escCleanupInvoked && modem.smsEscCleanupCalls == 1);
  assert(arb.owner() == lg22::UartOwner::NONE);

  // Failed body submit also triggers explicit 0x1B ESC cleanup before releasing UART2
  modem.failSmsBodyOnce = true;
  assert(!lg22::runOneShotSmsTest(modem, arb, prof, cfg.smsRecipientE164, 4000, &ka, rep));
  assert(!rep.sent && rep.status == lg22::ModemStatus::SMS_SEND_FAILED);
  assert(rep.escCleanupInvoked && modem.smsEscCleanupCalls == 2);
  assert(arb.owner() == lg22::UartOwner::NONE);

  // 4. Automatic NonBlockingSmsController: ESC cleanup on failure, per-fault cooldown, and daily SMS cap
  lg22::NonBlockingSmsController sms;
  lg22::PrivateSmsConfig armedCfg{true, cfg.smsRecipientE164};
  // Configure short test cooldown (300 s = 300000 ms), daily cap = 3 / 86400000 ms
  sms.configure(armedCfg, 3, 5000, 300000UL, 3, 86400000UL);
  sms.resetRateLimitState();

  auto driveSmsToIdle = [&](uint32_t &tMs) {
    for (int step = 0; step < 8 && sms.hasPending(); ++step) {
      tMs += 50;
      (void)sms.tick(tMs, arb, modem, &ka);
    }
  };

  uint32_t t = 10000;
  // 4a. First BULB_FAULT fails once on body -> invokes 0x1B ESC cleanup, then succeeds on retry!
  modem.failSmsBodyOnce = true;
  modem.nextSmsMr = 91;
  assert(sms.enqueueAlert(lg22::SmsAlertCategory::BULB_FAULT, "LUMINAGRID ALERT\nBULB FAULT", t));
  driveSmsToIdle(t); // reaches BACKOFF_RETRY after body failure + ESC cleanup
  assert(modem.smsEscCleanupCalls == 3);
  assert(arb.owner() == lg22::UartOwner::NONE);
  assert(sms.state() == lg22::SmsState::BACKOFF_RETRY);

  t += 5500;
  driveSmsToIdle(t);
  assert(!sms.hasPending() && sms.sentCount() == 1 && sms.lastMessageRef() == 91);
  assert(sms.dailySentCount() == 1);
  lg22::SmsDispatchOutcome out{};
  assert(sms.consumeLastOutcome(out) && out.ok && out.messageRef == 91 && out.dailyCount == 1 && out.dailyCap == 3);

  // 4b. Duplicate BULB_FAULT inside 5-min cooldown (flicker spam) MUST be blocked!
  t += 10000;
  assert(!sms.enqueueAlert(lg22::SmsAlertCategory::BULB_FAULT, "LUMINAGRID ALERT\nBULB FAULT", t));
  assert(sms.lastError() == lg22::ModemStatus::SMS_RATE_LIMITED);
  assert(sms.rateLimitedCount() == 1 && sms.sentCount() == 1);

  // 4c. Distinct category (POWER_FAULT) is still allowed immediately (not blocked by BULB_FAULT cooldown!)
  modem.nextSmsMr = 92;
  assert(sms.enqueueAlert(lg22::SmsAlertCategory::POWER_FAULT, "LUMINAGRID ALERT\nPOWER FAULT", t));
  driveSmsToIdle(t);
  assert(sms.sentCount() == 2 && sms.lastMessageRef() == 92 && sms.dailySentCount() == 2);

  // 4d. After 5-min cooldown passes, RESTORED succeeds (hits daily cap = 3/3)
  t += 310000UL;
  modem.nextSmsMr = 93;
  assert(sms.enqueueAlert(lg22::SmsAlertCategory::RESTORED, "LUMINAGRID\nSTREETLIGHT RESTORED", t));
  driveSmsToIdle(t);
  assert(sms.sentCount() == 3 && sms.dailySentCount() == 3);

  // 4e. 4th alert within rolling 24h window MUST be blocked by daily cap (even after cooldown expires!)
  t += 400000UL;
  assert(!sms.enqueueAlert(lg22::SmsAlertCategory::BULB_FAULT, "LUMINAGRID ALERT\nBULB FAULT", t));
  assert(sms.lastError() == lg22::ModemStatus::SMS_DAILY_CAP_REACHED);
  assert(sms.dailyCapBlockedCount() == 1 && sms.sentCount() == 3);

  // 4f. After rolling 24-hour window elapses, daily cap resets cleanly and next alert succeeds!
  t += 86400000UL;
  modem.nextSmsMr = 94;
  assert(sms.enqueueAlert(lg22::SmsAlertCategory::BULB_FAULT, "LUMINAGRID ALERT\nBULB FAULT", t));
  driveSmsToIdle(t);
  assert(sms.sentCount() == 4 && sms.lastMessageRef() == 94 && sms.dailySentCount() == 1);

  // 5. CLEAR_SMS wipes sms_to AND forces flag_sms=false
  store.writeBool("flag_sms", true);
  assert(lg22::clearSmsRecipient(store));
  lg22::loadPrivateRuntimeConfig(store, prof, cfg);
  assert(!cfg.hasSmsRecipient && !cfg.flags.smsAlertsEnabled && !cfg.isSmsStageReady());
}

void testStage3HttpBudgetTeardownAndOneShotTelemOnce() {
  BcryptCrypto crypto;
  SimulatedSim800lDriver modem;
  lg22::Sim800lUartArbitrator arb;
  lg22::UtcClockSynchronizer clock;
  TestKeepAlive ka;

  auto n1Verified = makeOfflineSyntheticTestProfile(1, true);
  auto n1Unverified = makeOfflineSyntheticTestProfile(1, false);

  lg8::Endpoint ep{};
  ep.host = "short-tunnel-test.trycloudflare.com";
  ep.allowedHost = "short-tunnel-test.trycloudflare.com";
  ep.audience = lg7::audience;
  ep.rootPem = "-----BEGIN CERTIFICATE-----\nOFFLINE_TEST_ONLY\n-----END CERTIFICATE-----\n";
  ep.rootSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  ep.approved = true;
  assert(ep.valid());

  uint8_t key1[32]{};
  memset(key1, 0x5A, sizeof(key1));
  lg22::MeasuredTelemetry mt{1140, 1720, 1961, 1, true};

  // 1. Stage 3 Sim800lGprsTelemetrySink MUST clamp short cooperative step budget (2500 ms) up to
  //    STAGE_BUDGET_HTTP_MS (20000 ms) AND invoke detachGprs() on both success and failure!
  assert(clock.syncFromNtpCclk("+CCLK: \"26/11/23,04:15:00+32\"", 32, 10000) == true);
  lg22::Sim800lGprsTelemetrySink gprsSink(modem, arb, clock, ep, crypto, &ka);
  lg22::BoundedTelemetryUploader uploader;
  uploader.configure(true, 2000, 2500 /* small loop slice budget */, true);

  assert(uploader.tryUploadSample(
             n1Verified, ep, key1, mt, "2026-11-22T20:15:00.000Z",
             "r_250001_a1b2c3d4", "11111111111111111111111111111111", "aaaa0000000000000000000000000001",
             10000, crypto, gprsSink) == lg22::SendOutcome::COMMITTED);
  assert(modem.lastHttpTimeoutMs == lg22::STAGE_BUDGET_HTTP_MS);
  assert(modem.closeCalls == 1 && modem.detachCalls == 1);
  assert(arb.owner() == lg22::UartOwner::NONE);

  // Verify detachGprs() also runs after TLS failure in Stage 3!
  modem.tlsStatus = lg22::ModemStatus::TLS_VERIFY_FAILED;
  assert(uploader.tryUploadSample(
             n1Verified, ep, key1, mt, "2026-11-22T20:15:05.000Z",
             "r_250002_a1b2c3d4", "22222222222222222222222222222222", "aaaa0000000000000000000000000002",
             15000, crypto, gprsSink) == lg22::SendOutcome::TLS_VALIDATION_FAILED);
  assert(modem.closeCalls == 2 && modem.detachCalls == 2);
  assert(arb.owner() == lg22::UartOwner::NONE);
  modem.tlsStatus = lg22::ModemStatus::OK;

  // 2. One-shot TELEM_ONCE fail-closed guards: unverified calibration, missing key, invalid endpoint, busy UART2
  lg22::StagingProbeReport rep{};
  assert(!lg22::runOneShotProductionTelemetry(
      modem, arb, clock, n1Unverified, ep, key1, mt, "r_250003_deadbeef",
      "33333333333333333333333333333333", "bbbb0000000000000000000000000001",
      20000, crypto, &ka, rep));
  assert(rep.status == lg22::ModemStatus::DISARMED && !rep.uartAcquired);

  assert(!lg22::runOneShotProductionTelemetry(
      modem, arb, clock, n1Verified, ep, nullptr, mt, "r_250003_deadbeef",
      "33333333333333333333333333333333", "bbbb0000000000000000000000000001",
      20000, crypto, &ka, rep));
  assert(rep.status == lg22::ModemStatus::DISARMED && !rep.uartAcquired);

  assert(arb.acquire(lg22::UartOwner::SMS_ALERT));
  assert(!lg22::runOneShotProductionTelemetry(
      modem, arb, clock, n1Verified, ep, key1, mt, "r_250003_deadbeef",
      "33333333333333333333333333333333", "bbbb0000000000000000000000000001",
      20000, crypto, &ka, rep));
  assert(rep.status == lg22::ModemStatus::UART_BUSY && !rep.uartAcquired);
  arb.release(lg22::UartOwner::SMS_ALERT);

  // 3. One-shot TELEM_ONCE succeeds with verified calibration while continuous flag_gprs remains DISARMED!
  const char *reqId = "cccc0000000000000000000000000009";
  const char *rid = "r_250009_1234abcd";
  const std::string telemRespBody =
      std::string("{\"code\":\"committed\",\"request_id\":\"") + reqId + "\"}";
  modem.cannedHttpResponse =
      std::string("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ") +
      std::to_string(telemRespBody.size()) + "\r\n\r\n" + telemRespBody;
  modem.lastHttpTimeoutMs = 0;
  const uint32_t detachBefore = modem.detachCalls;
  const uint32_t closeBefore = modem.closeCalls;

  assert(lg22::runOneShotProductionTelemetry(
      modem, arb, clock, n1Verified, ep, key1, mt, rid,
      "44444444444444444444444444444444", reqId,
      25000, crypto, &ka, rep));
  assert(rep.utcSynced && rep.gprsInitialized && rep.dnsResolved && rep.tcpConnected);
  assert(rep.tlsVerified && rep.httpStatus == 200 && rep.receiptVerified && rep.cleanupCompleted);
  assert(rep.status == lg22::ModemStatus::OK);
  assert(std::string(rep.readingId) == rid);
  assert(std::string(rep.timestampIso) == "2026-11-22T20:15:15.000Z");
  assert(modem.lastHttpTimeoutMs == lg22::STAGE_BUDGET_HTTP_MS);
  assert(modem.closeCalls == closeBefore + 1 && modem.detachCalls == detachBefore + 1);
  assert(arb.owner() == lg22::UartOwner::NONE);
  assert(modem.lastRawWireRequest.find("POST /v1/device/telemetry HTTP/1.1\r\n") == 0);
  assert(modem.lastRawWireRequest.find("\"reading_id\":\"r_250009_1234abcd\"") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"streetlight_id\":1") != std::string::npos);
  assert(modem.lastRawWireRequest.find("\"light_status\":\"ON\"") != std::string::npos);
  assert(modem.lastRawWireRequest.find("engineering-preview") == std::string::npos);
  assert(modem.lastRawWireRequest.find("staging-probe") == std::string::npos);
}

} // namespace

static void testVerifiedTlsRootCache() {
  struct FakeAnchors {
    struct Cert { const uint8_t *data = nullptr; size_t data_len = 0; } cert;
    struct Anchor { unsigned flags = 0; } anchor;
    uint8_t der = 0;
    size_t count = 0;

    bool append(const char *pem) {
      der = static_cast<uint8_t>(pem[strlen("-----BEGIN CERTIFICATE-----\n")]);
      if (der == 'M') return false;
      cert = {&der, 1};
      anchor = {der == 'L' ? 0U : 1U};
      count = der == 'T' ? 2 : 1;
      return true;
    }
    size_t getCount() const { return count; }
    const Cert *getX509Certs() const { return &cert; }
    const Anchor *getTrustAnchors() const { return &anchor; }
  };

  lg22::VerifiedTlsRootCache<FakeAnchors, 1> cache;
  BcryptCrypto crypto;
  const FakeAnchors *bound = nullptr;
  unsigned bindCount = 0;
  auto bind = [&](const FakeAnchors *next) {
    assert(next != bound);
    if (bound) assert(bound == cache.get()); // Old trust list still alive during the switch.
    bound = next;
    ++bindCount;
  };
  auto fingerprint = [&](uint8_t byte, char out[65]) {
    uint8_t hash[32]{};
    assert(crypto.hash(&byte, 1, hash));
    lg8::hex(hash, 32, out);
  };

  lg8::Endpoint endpoint{};
  endpoint.host = "test.example.org";
  endpoint.allowedHost = endpoint.host;
  endpoint.approved = true;
  char sha[65]{};
  endpoint.rootSha256 = sha;
  endpoint.rootPem = "-----BEGIN CERTIFICATE-----\nA";
  fingerprint('A', sha);
  assert(cache.load(endpoint, crypto, bind) && bindCount == 1 && bound->der == 'A');
  assert(cache.load(endpoint, crypto, bind) && bindCount == 1);
  endpoint.rootPem = "-----BEGIN CERTIFICATE-----\nB";
  fingerprint('B', sha);
  assert(cache.load(endpoint, crypto, bind) && bindCount == 2 && bound->der == 'B');
  assert(cache.load(endpoint, crypto, bind) && bindCount == 2);
  endpoint.rootPem = "-----BEGIN CERTIFICATE-----\nA";
  assert(!cache.load(endpoint, crypto, bind)); // A different PEM with the same configured digest.
  endpoint.rootPem = "-----BEGIN CERTIFICATE-----\nL";
  fingerprint('L', sha);
  assert(!cache.load(endpoint, crypto, bind));
  endpoint.rootPem = "-----BEGIN CERTIFICATE-----\nT";
  fingerprint('T', sha);
  assert(!cache.load(endpoint, crypto, bind));
  endpoint.rootPem = "-----BEGIN CERTIFICATE-----\nM";
  fingerprint('M', sha);
  assert(!cache.load(endpoint, crypto, bind));
  assert(bindCount == 2 && cache.get() == bound && bound->der == 'B');
  endpoint.approved = false;
  assert(!cache.load(endpoint, crypto, bind));
  printf("PHASE35_ROOT_CACHE:initial=PASS reuse=PASS same_boot_rotate=PASS mismatched_or_invalid=REJECTED\n");
}

void testNode2UncalibratedProductionArmingRejection() {
  class SimpleStore : public lg22::ConfigKeyValueStore {
    std::map<std::string, std::string> s_;
    std::map<std::string, bool> b_;
    std::map<std::string, float> f_;
  public:
    bool readString(const char *k, char *out, size_t cap) const override {
      auto it = s_.find(k);
      if (it == s_.end() || it->second.empty() || it->second.size() + 1 > cap) return false;
      memcpy(out, it->second.c_str(), it->second.size() + 1);
      return true;
    }
    bool readBool(const char *k, bool def) const override {
      auto it = b_.find(k);
      return it == b_.end() ? def : it->second;
    }
    bool readFloat(const char *k, float &out) const override {
      auto it = f_.find(k);
      if (it == f_.end()) return false;
      out = it->second;
      return true;
    }
    bool writeString(const char *k, const char *v) override { s_[k] = v ? v : ""; return true; }
    bool writeBool(const char *k, bool v) override { b_[k] = v; return true; }
    bool writeFloat(const char *k, float v) override { f_[k] = v; return true; }
  };

  SimpleStore store;
  auto profile = lg22::profileForSlot(2);
  lg22::PrivateRuntimeConfig cfg{};

  // 1. Fresh Node 2 defaults: uncalibrated, unprovisioned, GPRS & SMS strictly DISARMED.
  lg22::loadPrivateRuntimeConfig(store, profile, cfg);
  assert(profile.slot == 2 && strcmp(profile.deviceId, "lg22-node002") == 0 && strcmp(profile.sid, "2") == 0);
  assert(profile.calibration.benchVerified == false);
  assert(cfg.isGprsStageReady(profile) == false);
  assert(cfg.isSmsStageReady() == false);

  // 2. Even if flag_gprs=true + valid HMAC + valid endpoint are provisioned, uncalibrated Node 2 MUST stay DISARMED!
  store.writeBool("flag_gprs", true);
  assert(lg22::provisionHmacKeyHex(store, "2222222222222222222222222222222222222222222222222222222222222222"));
  assert(store.writeString("ep_host", "staging.example.invalid"));
  assert(store.writeString("ep_allowed", "staging.example.invalid"));
  assert(store.writeString("ca_pem", "-----BEGIN CERTIFICATE-----\nNODE2TESTCA\n-----END CERTIFICATE-----\n"));
  assert(store.writeString("ca_sha256", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
  assert(store.writeBool("ep_approved", true));
  profile = lg22::profileForSlot(2);
  lg22::loadPrivateRuntimeConfig(store, profile, cfg);
  assert(cfg.hasHmacKey == true);
  assert(cfg.endpoint.valid() == true);
  assert(profile.calibration.benchVerified == false);
  assert(cfg.isGprsStageReady(profile) == false); // MUST reject uncalibrated production arming!

  // 3. Even if benchVerified=true, missing HMAC key MUST STILL keep GPRS DISARMED!
  profile.calibration.voltageDividerRatio = 5.05f;
  profile.calibration.acs712ZeroMv = 1660.0f;
  profile.calibration.acs712SensitivityMvPerA = 124.0f;
  profile.calibration.benchVerified = true;
  assert(lg22::saveVerifiedCalibration(store, profile));
  store.writeString("hmac_key_hex", "");
  profile = lg22::profileForSlot(2);
  lg22::loadPrivateRuntimeConfig(store, profile, cfg);
  assert(profile.calibration.benchVerified == true);
  assert(cfg.hasHmacKey == false);
  assert(cfg.isGprsStageReady(profile) == false);

  // 4. With verified calibration + unique Node 2 HMAC + valid endpoint + Smart APN + flag_gprs=true -> ARMED!
  assert(lg22::provisionHmacKeyHex(store, "2222222222222222222222222222222222222222222222222222222222222222"));
  profile = lg22::profileForSlot(2);
  lg22::loadPrivateRuntimeConfig(store, profile, cfg);
  assert(cfg.isGprsStageReady(profile) == true);

  // 5. Explicit disarm clears flag_gprs cleanly.
  store.writeBool("flag_gprs", false);
  profile = lg22::profileForSlot(2);
  lg22::loadPrivateRuntimeConfig(store, profile, cfg);
  assert(cfg.isGprsStageReady(profile) == false);

  // 6. Node 2 telemetry sample embeds streetlight_id == 2 and passes canonical Phase 7 payload check.
  lg22::MeasuredTelemetry m{1150, 1300, 1495, 1, true};
  lg7::Sample sample{};
  assert(lg22::buildPhase7Sample(profile, m, "2026-11-25T10:30:00.000Z", "r_200001_deadbeef", sample));
  assert(sample.sid == 2);
  char body[520]{};
  assert(lg7::payload(sample, body, sizeof(body)));
  assert(strstr(body, "\"streetlight_id\":2") != nullptr);
  printf("PHASE60A_NODE2_ARMING_GATE:uncalibrated_blocked=PASS missing_hmac_blocked=PASS calibrated_armed=PASS sid2_payload=PASS\n");
}

void testPermanentCalibrationMaintenanceLock() {
  lg22::CalibrationProfile live = lg22::profileForSlot(1).calibration;
  live.voltageDividerRatio = 5.1959f;
  live.acs712ZeroMv = 1619.27f;
  live.acs712SensitivityMvPerA = 142.720f;
  live.benchVerified = true;

  lg22::CalibrationMaintenanceSession lock;
  // 1. Default LOCKED on boot
  assert(!lock.isUnlocked(1000));
  assert(!lock.isUnlockedReadOnly());
  assert(lock.remainingMs(1000) == 0);

  // 2. Unlock refused if GPRS or SMS is armed
  assert(!lock.unlock(1000, live, true, false));
  assert(!lock.unlock(1000, live, false, true));
  assert(!lock.unlock(1000, live, true, true));
  assert(!lock.isUnlocked(1000));

  // 3. Unlock succeeds when both GPRS & SMS are DISARMED; edits isolate to draft only
  assert(lock.unlock(1000, live, false, false, 180000UL));
  assert(lock.isUnlocked(1000));
  assert(lock.remainingMs(11000) == 170000UL);
  lock.markZeroDone(1500.0f);
  lock.markVoltDone(5.2500f);
  assert(lock.hasDraftZero() && lock.hasDraftVolt() && !lock.hasDraftCurr() && !lock.isDraftComplete());
  // Live profile must remain completely unaltered!
  assert(live.voltageDividerRatio == 5.1959f);
  assert(live.acs712ZeroMv == 1619.27f);
  assert(live.acs712SensitivityMvPerA == 142.720f);

  // 4. Time-bounded auto re-lock after 180s discards uncommitted draft
  assert(!lock.service(180999UL));
  assert(lock.isUnlocked(180999UL));
  assert(lock.service(181000UL));
  assert(!lock.isUnlocked(181000UL));
  assert(!lock.hasDraftZero() && !lock.hasDraftVolt() && !lock.isDraftComplete());

  // 5. Bounded CAL_EXTEND renewal (max 3 renewals, never indefinite) + median5Adc spike rejection
  assert(lock.unlock(200000UL, live, false, false, 180000UL));
  assert(lock.extensionsRemaining() == 3);
  assert(lock.extend(300000UL) && lock.extensionsRemaining() == 2);
  assert(lock.extend(400000UL) && lock.extensionsRemaining() == 1);
  assert(lock.extend(500000UL) && lock.extensionsRemaining() == 0);
  assert(!lock.extend(550000UL)); // 4th renewal strictly denied!

  const uint16_t noisy[5] = {2010, 4095, 2005, 0, 2008};
  assert(lg22::median5Adc(noisy) == 2008.0f);

  // 6. Full 3-step draft completes and manual lock re-engages cleanly
  lock.markZeroDone(1620.0f);
  lock.markVoltDone(5.2000f);
  lock.markCurrDone(140.0f);
  assert(lock.isDraftComplete());
  assert(lock.draft().acs712ZeroMv == 1620.0f);
  lock.lock();
  assert(!lock.isUnlocked(550001UL));
  assert(!lock.isDraftComplete());
  printf("CALIBRATION_LOCK:default_locked=PASS armed_blocked=PASS draft_isolated=PASS auto_relock=PASS bounded_extend=PASS median5=PASS manual_relock=PASS\n");
}

int main() {
  testVerifiedTlsRootCache();
  testProfilesAndHardwareLdrControlMode();
  testNode2UncalibratedProductionArmingRejection();
  testOriginalAcs712CalibrationAndIncrementalAccumulator();
  testPermanentCalibrationMaintenanceLock();
  testHardwareLdrRelayElectricalSettlingFaultDetectionAndSms();
  testUtcClockSynchronizerAndTimestampValidation();
  testSim800lGprsSmsUartCoordinationAndRelayResponsiveness();
  testFourNodeSim800lGprsSinkAndEmitEnvelopes();
  testPrivateConfigLoaderIndependentFlagsAndBulbOffCalibration();
  testModemCheckAndUtcBootstrapDeadlockFix();
  testPhase22nGprsTestUtcNtpProvisioningAndStagingProbe();
  testClockTimezoneConsistencyAndAllAcquisitionPaths();
  testIsolatedNtpTestRolloverAndBackoff();
  testBoundedSapbrNtpServerSelection();
  testClientCoreCloudflareDuplicateRobotsTagAndStrictHeaderGuards();
  testClientCoreCloudflareServerTimingAndStrictGuards();
  testNode1UploadCadenceAndMonotonicUtc();
  testEsp32PreferencesExactFitSha256AndPartialProvisionRetry();
  testSim800TcpIpToolkitDnsStageDiagnosticsAndCleanup();
  testTcpToTlsUpgradeSingleDialGuardAndBoundedTlsTimeout();
  testEngineeringPreviewSigningAndCellularPath();
  testSim800CipRxGetUrcAndTlsClosureHandling();
  testSmsProvisioningOneShotTestRateLimitsAndEscCleanup();
  testStage3HttpBudgetTeardownAndOneShotTelemOnce();
  std::cout << "PHASE22A_NATIVE_TESTS:ALL_PASSED\n";
  return 0;
}
