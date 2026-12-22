// LuminaGrid — Phase 22D Standalone Node 1 ESP32 + SIM800L GPRS & SMS Firmware.
//
// HARDWARE-CONFIRMED DEPLOYMENT ARCHITECTURE (DEFAULT-DISABLED STAGED ACTIVATION):
// - Node 1 relay IN is wired directly to LDR DO (RelayControlMode::HARDWARE_LDR_CONTROL);
//   GPIO26 is left completely UNUSED; ESP32 monitors LDR DO on GPIO27.
// - 2000 ms optical LDR debounce + 1500 ms post-transition electrical settling guard.
// - Bulb-OFF current zero calibration guard: ACS712 zero calibration runs ONLY when LDR DO == 0
//   (DAYLIGHT -> hardware relay OFF -> bulb OFF) and settled, unless a bench-verified zero was
//   loaded from private NVS Preferences ("lg22_cfg").
// - Private NVS configuration loader (PrivateConfigStore.h) for HMAC key, HTTPS endpoint,
//   TLS trust anchor (CA PEM + DER SHA-256), APN, SMS recipient, and verified calibration.
// - 3 independent activation controls (ALL default false):
//     1) localDiagnosticsEnabled (Serial diagnostics & multimeter calibration)
//     2) smsAlertsEnabled        (Non-blocking SIM800L AT+CMGF/AT+CMGS alerts)
//     3) gprsTelemetryEnabled    (SIM800L GPRS + BearSSL TLS 1.2 + Phase 7 HMAC telemetry)

#define TINY_GSM_MODEM_SIM800
#define TINY_GSM_RX_BUFFER 512
#define STATIC_SSLCLIENT_CONTEXT
#define STATIC_IN_BUFFER_SIZE 16709
#define STATIC_OUT_BUFFER_SIZE 16469

#include <Arduino.h>
#include <HardwareSerial.h>
#include <Preferences.h>
#include <TinyGsmClient.h>
#include <ESP_SSLClient.h>
#include <mbedtls/md.h>
#include <bootloader_random.h>
#include <esp_random.h>
#include <stdlib.h>

#include "NodeProfiles.h"
#include "SensorCalibration.h"
#include "LocalRelayController.h"
#include "CellularTransport.h"
#include "PrivateConfigStore.h"
#include "VerifiedTlsRootCache.h"
#include "Node1UploadCadence.h"

#if defined(TINYGSM_VERSION)
static_assert(lg22::isPinnedTinyGsmVersion(TINYGSM_VERSION), "Pin TinyGSM 0.12.0");
#endif
#if defined(ESP_SSLCLIENT_VERSION_MAJOR)
#if ESP_SSLCLIENT_VERSION_MAJOR != 3 || ESP_SSLCLIENT_VERSION_MINOR != 1 || ESP_SSLCLIENT_VERSION_PATCH != 3
#error "Pin reviewed ESP_SSLClient 3.1.3"
#endif
#endif
#if defined(SSLCLIENT_INSECURE_ONLY) || defined(TINY_GSM_SSL_CLIENT_AUTHENTICATION) || defined(TINY_GSM_DEBUG)
#error "CA validation and silent plain TCP transport required"
#endif

// Provide 16 KB stack for Arduino loopTask so BearSSL internal-core X.509 RSA/ECDSA chain validation
// and TinyGSM socket framing have ample headroom during TLS 1.2 handshakes.
SET_LOOP_TASK_STACK_SIZE(16384);

namespace {

constexpr uint16_t ADC_SLICE_SAMPLES = 20; // ~2ms per slice -> sub-15ms responsiveness
constexpr const char *NVS_NAMESPACE = "lg22_cfg";

class Esp32PreferencesStore : public lg22::ConfigKeyValueStore {
  mutable Preferences prefs_;

public:
  bool readString(const char *key, char *outBuf, size_t outCap) const override {
    if (!key || !outBuf || outCap == 0) return false;
    outBuf[0] = 0;
    if (!prefs_.begin(NVS_NAMESPACE, true)) return false;
    const size_t n = prefs_.getString(key, outBuf, outCap);
    prefs_.end();
    // ESP32 Preferences::getString(key, buf, maxLen) returns nvs_get_str length
    // INCLUDING the NUL terminator (1..outCap) on success, or 0 on error/overflow.
    if (n == 0 || n > outCap) {
      outBuf[0] = 0;
      return false;
    }
    outBuf[outCap - 1] = 0;
    return outBuf[0] != 0;
  }

  bool readBool(const char *key, bool defaultVal) const override {
    if (!key) return defaultVal;
    if (!prefs_.begin(NVS_NAMESPACE, true)) return defaultVal;
    const bool v = prefs_.getBool(key, defaultVal);
    prefs_.end();
    return v;
  }

  bool readFloat(const char *key, float &outVal) const override {
    if (!key) return false;
    if (!prefs_.begin(NVS_NAMESPACE, true)) return false;
    if (!prefs_.isKey(key)) {
      prefs_.end();
      return false;
    }
    outVal = prefs_.getFloat(key, NAN);
    prefs_.end();
    return isfinite(outVal);
  }

  bool writeString(const char *key, const char *val) override {
    if (!key || !val) return false;
    if (!prefs_.begin(NVS_NAMESPACE, false)) return false;
    const size_t written = prefs_.putString(key, val);
    prefs_.end();
    return written == strlen(val);
  }

  bool writeBool(const char *key, bool val) override {
    if (!key) return false;
    if (!prefs_.begin(NVS_NAMESPACE, false)) return false;
    const size_t written = prefs_.putBool(key, val);
    prefs_.end();
    return written > 0;
  }

  bool writeFloat(const char *key, float val) override {
    if (!key || !isfinite(val)) return false;
    if (!prefs_.begin(NVS_NAMESPACE, false)) return false;
    const size_t written = prefs_.putFloat(key, val);
    prefs_.end();
    return written > 0;
  }

  bool removeKey(const char *key) override {
    if (!key) return false;
    if (!prefs_.begin(NVS_NAMESPACE, false)) return false;
    const bool ok = prefs_.isKey(key) ? prefs_.remove(key) : true;
    prefs_.end();
    return ok;
  }
};

class Esp32RelayHardware : public lg22::RelayHardware {
  int8_t pin_ = lg22::PIN_UNCONFIGURED;
public:
  explicit Esp32RelayHardware(int8_t pin) : pin_(pin) {}
  void configureOutputPin() override {
    if (lg22::isValidEsp32OutputPin(pin_)) pinMode(pin_, OUTPUT);
  }
  void writeRelayPin(bool logicHigh) override {
    if (lg22::isValidEsp32OutputPin(pin_)) digitalWrite(pin_, logicHigh ? HIGH : LOW);
  }
};

class MbedCrypto : public lg8::Crypto {
  const mbedtls_md_info_t *sha256() { return mbedtls_md_info_from_type(MBEDTLS_MD_SHA256); }
public:
  bool hash(const uint8_t *data, size_t size, uint8_t out[32]) override {
    const auto *md = sha256();
    return md && mbedtls_md(md, data, size, out) == 0;
  }
  bool hmac(const uint8_t key[32], const uint8_t *data, size_t size, uint8_t out[32]) override {
    const auto *md = sha256();
    return md && mbedtls_md_hmac(md, key, 32, data, size, out) == 0;
  }
};

void serviceLocalLdrAndRelay();

class Esp32LocalControlKeepAlive : public lg22::LocalControlKeepAlive {
public:
  void onModemWaitSlice(uint32_t /*nowMs*/) override {
    serviceLocalLdrAndRelay();
  }
};

class Esp32HardwareSerialByteStream : public lg22::Sim800ByteStream {
  HardwareSerial &serial_;

public:
  explicit Esp32HardwareSerialByteStream(HardwareSerial &serial) : serial_(serial) {}
  int available() override { return serial_.available(); }
  int readByte() override { return serial_.read(); }
  size_t writeBytes(const uint8_t *buf, size_t len) override { return serial_.write(buf, len); }
  void flush() override { serial_.flush(); }
  uint32_t millisNow() override { return millis(); }
  void sleepMs(uint32_t ms) override { delay(ms); }
};

// Bounded TinyGSM plain-TCP client wrapper for SIM800L mux 0:
// - Uses TinyGSM 0.12.0 ONLY for AT+CIPSSL=0 + AT+CIPSTART=0,"TCP",... during Stage 4 connectTcp.
// - Delegates all post-connect socket I/O (AT+CIPSEND, AT+CIPRXGET=4, AT+CIPRXGET=2, AT+CIPSTATUS,
//   AT+CIPCLOSE) to in-project lg22::Sim800BufferedSocket so unsolicited "+CIPRXGET: 1,0" URCs can
//   never collide with mode-2/mode-4 responses, byte timeouts never inject 0xFF into BearSSL, and
//   confirmed remote TCP closure aborts BearSSL immediately instead of waiting 60 seconds.
class BoundedSim800PlainClient : public TinyGsmClient {
  Esp32HardwareSerialByteStream byteStream_;
  lg22::Sim800BufferedSocket socket_;
  lg22::LocalControlKeepAlive *keepAlive_ = nullptr;

public:
  BoundedSim800PlainClient(TinyGsm &modem, HardwareSerial &rawSerial, uint8_t mux = 0)
      : TinyGsmClient(modem, mux), byteStream_(rawSerial), socket_(byteStream_, mux) {}

  void beginDialWindow(lg22::LocalControlKeepAlive *keepAlive) {
    keepAlive_ = keepAlive;
    socket_.beginDialWindow(keepAlive);
  }

  void resetTlsDiagnostics() {
    socket_.resetTlsDiagnostics();
  }

  void armDeadline(uint32_t nowMs, uint32_t budgetMs, lg22::LocalControlKeepAlive *keepAlive, bool abortOnClosure = true) {
    keepAlive_ = keepAlive;
    socket_.armDeadline(nowMs, budgetMs, keepAlive, abortOnClosure);
  }

  void disarmDeadline() {
    socket_.disarmDeadline();
    keepAlive_ = nullptr;
  }

  const lg22::Sim800PlainSocketGuard &guard() const { return socket_.guard(); }
  const lg22::Sim800TlsTransportDiagnostics &diagnostics() const { return socket_.diagnostics(); }
  bool redialRejected() const { return socket_.redialRejected(); }
  bool deadlineTimedOut() const { return socket_.deadlineTimedOut(); }
  bool tcpEstablished() const { return socket_.tcpEstablished(); }

  int connect(const char *host, uint16_t port, int timeout_s) override {
    if (keepAlive_) keepAlive_->onModemWaitSlice(millis());
    if (!socket_.authorizeDial(host, port)) {
      return 0;
    }
    const int rc = TinyGsmClient::connect(host, port, timeout_s);
    this->rx.clear();
    this->sock_available = 0;
    this->got_data = false;
    this->sock_connected = (rc == 1);
    socket_.recordDialOutcome(rc == 1);
    if (rc == 1) {
      this->prev_check = millis();
    }
    if (keepAlive_) keepAlive_->onModemWaitSlice(millis());
    return rc == 1 ? 1 : 0;
  }

  int connect(const char *host, uint16_t port) override {
    return connect(host, port, 30);
  }

  int connect(IPAddress ip, uint16_t port) override {
    return connect(TinyGsmStringFromIp(ip).c_str(), port, 30);
  }

  uint8_t connected() override {
    const bool c = socket_.isConnected();
    this->sock_connected = c;
    return c ? 1 : 0;
  }

  int available() override {
    return socket_.available();
  }

  int read(uint8_t *buffer, size_t n) override {
    return socket_.read(buffer, n);
  }

  int read() override {
    uint8_t c = 0;
    return read(&c, 1) == 1 ? static_cast<int>(c) : -1;
  }

  size_t write(const uint8_t *buf, size_t size) override {
    return socket_.write(buf, size);
  }

  void flush() override {
    byteStream_.flush();
  }

  void stop(uint32_t maxWaitMs) {
    this->rx.clear();
    this->sock_available = 0;
    this->got_data = false;
    this->sock_connected = false;
    socket_.closeTcp(maxWaitMs);
  }

  void stop() override {
    stop(500UL);
  }
};

static void printSim800ControlDiagnostics(const lg22::Sim800ControlDiagnostics &control) {
  Serial.print(",sendPrompt=");
  Serial.print(lg22::sim800SendPromptName(control.sendPrompt));
  Serial.print(",sendMux=");
  Serial.print(control.sendMux);
  Serial.print(",sendBytes=");
  Serial.print(control.sendBytes);
  Serial.print(",promptMs=");
  Serial.print(control.promptElapsedMs);
  Serial.print(",closedUrc=");
  Serial.print(control.tcpClosedUrc ? "YES" : "NO");
  Serial.print(",cipStatusUnknown=");
  Serial.print(control.cipStatusUnknown ? "YES" : "NO");
}

class Esp32Sim800lDriver : public lg22::Sim800lModemDriver, public lg22::Sim800lAtChannel {
  HardwareSerial &serial_;
  TinyGsm modem_;
  BoundedSim800PlainClient tcpClient_;
  ESP_SSLClient sslClient_;
  lg22::VerifiedTlsRootCache<bssl::X509List, BR_X509_TA_CA> trustAnchors_;
  bool uartInitialized_ = false;
  bool rngEnabled_ = false;
  bool gprsToolkitTouched_ = false;
  bool tcpSessionTouched_ = false;
  lg22::SapbrNtpReport ntpReport_{};
  lg22::NtpServerSelection ntpSelection_ = lg22::NtpServerSelection::PRIMARY_WITH_FALLBACK;
  char localIp_[24]{};
  char resolvedIp_[24]{};
  int lastStageCode_ = 0;
  char lastStageDetail_[40]{};
  int lastSmsMessageRef_ = -1;

  void drainRx() {
    while (serial_.available()) serial_.read();
  }

public:
  bool transactAt(
      const char *cmd,
      const char *requiredToken,
      char *captureBuf,
      size_t captureCap,
      uint32_t timeoutMs,
      lg22::LocalControlKeepAlive *keepAlive) override {
    if (!uartInitialized_) return false;
    drainRx();
    if (cmd && cmd[0]) {
      serial_.print(cmd);
      serial_.print("\r\n");
    }
    if (captureBuf && captureCap > 0) captureBuf[0] = 0;
    size_t used = 0;
    const uint32_t start = millis();
    const bool waitForEolAfterToken =
        (requiredToken && requiredToken[0] && strcmp(requiredToken, ">") != 0);
    uint32_t tokenSeenAtMs = 0;

    while (uint32_t(millis() - start) < timeoutMs) {
      while (serial_.available()) {
        const int c = serial_.read();
        if (c < 0) break;
        if (captureBuf && used + 1 < captureCap) {
          captureBuf[used++] = static_cast<char>(c);
          captureBuf[used] = 0;
        }
      }
      if (captureBuf) {
        if (strstr(captureBuf, "ERROR") || strstr(captureBuf, "+CME ERROR") || strstr(captureBuf, "+CMS ERROR")) {
          return false;
        }
        if (requiredToken && requiredToken[0]) {
          const char *match = strstr(captureBuf, requiredToken);
          if (match) {
            if (!waitForEolAfterToken) {
              return true;
            }
            const char *afterToken = match + strlen(requiredToken);
            if (strchr(afterToken, '\n') != nullptr) {
              return true;
            }
            if (tokenSeenAtMs == 0) {
              tokenSeenAtMs = millis();
            } else if (uint32_t(millis() - tokenSeenAtMs) >= 250) {
              return true;
            }
          }
        }
      }
      if (keepAlive) keepAlive->onModemWaitSlice(millis());
      delay(2);
    }
    return false;
  }

private:

  bool ensureVerifiedTrustAnchor(const lg8::Endpoint &endpoint, lg8::Crypto &crypto) {
    if (ESP.getFreeHeap() < 100000) return false;
    return trustAnchors_.load(endpoint, crypto, [this](const bssl::X509List *verified) {
      sslClient_.setTrustAnchors(verified);
    });
  }

public:
  explicit Esp32Sim800lDriver(HardwareSerial &serial)
      : serial_(serial), modem_(serial_), tcpClient_(modem_, serial_, 0) {
    sslClient_.setClient(&tcpClient_);
  }

  void beginUart(const lg22::NodeProfile &profile) {
    if (lg22::validateHardwareProfile(profile) != lg22::ProfileStatus::OK) return;
    serial_.setRxBufferSize(2048);
    serial_.begin(profile.sim800Baud, SERIAL_8N1, profile.pins.sim800RxPin, profile.pins.sim800TxPin);
    serial_.setTimeout(100);
    uartInitialized_ = true;
  }

  lg22::ModemStatus checkSimReady(uint32_t /*nowMs*/, lg22::LocalControlKeepAlive *keepAlive) override {
    char buf[192]{};
    if (!transactAt("AT", "OK", buf, sizeof(buf), 1000, keepAlive)) return lg22::ModemStatus::AT_TIMEOUT;
    transactAt("ATE0", "OK", buf, sizeof(buf), 1000, keepAlive);
    // Wait for terminating "OK" so trailing OK never leaks into the next AT command frame.
    if (!transactAt("AT+CPIN?", "OK", buf, sizeof(buf), 1500, keepAlive) ||
        strstr(buf, "+CPIN: READY") == nullptr) {
      return lg22::ModemStatus::SIM_NOT_READY;
    }
    return lg22::ModemStatus::OK;
  }

  lg22::ModemStatus checkNetworkRegistration(
      int &csqOut, uint32_t /*nowMs*/, lg22::LocalControlKeepAlive *keepAlive) override {
    csqOut = -1;
    char buf[192]{};
    if (!transactAt("AT+CREG?", "OK", buf, sizeof(buf), 1500, keepAlive)) {
      return lg22::ModemStatus::NOT_REGISTERED;
    }
    const bool regHomeOrRoam =
        strstr(buf, "+CREG: 0,1") || strstr(buf, "+CREG: 0,5") ||
        strstr(buf, "+CREG: 1,1") || strstr(buf, "+CREG: 1,5");

    if (transactAt("AT+CSQ", "OK", buf, sizeof(buf), 1000, keepAlive)) {
      const char *p = strstr(buf, "+CSQ:");
      int rssi = -1, ber = -1;
      if (p && sscanf(p + 5, " %d , %d", &rssi, &ber) == 2 && rssi >= 0 && rssi <= 31) {
        csqOut = rssi;
      }
    }
    if (!regHomeOrRoam) return lg22::ModemStatus::NOT_REGISTERED;
    if (csqOut <= 0 || csqOut == 99) return lg22::ModemStatus::LOW_SIGNAL;
    return lg22::ModemStatus::OK;
  }

  uint32_t monotonicMs(uint32_t /*fallbackNowMs*/) const override { return millis(); }
  int lastStageCode() const override { return lastStageCode_; }
  void lastStageDetail(char out[40]) const override {
    if (!out) return;
    snprintf(out, 40, "%s", lastStageDetail_[0] ? lastStageDetail_ : "OK");
  }

  lg22::ModemStatus attachGprs(
      const char *apn, uint32_t /*nowMs*/, lg22::LocalControlKeepAlive *keepAlive) override {
    lastStageCode_ = 0;
    lastStageDetail_[0] = 0;
    localIp_[0] = 0;
    resolvedIp_[0] = 0;
    if (!apn || !apn[0]) {
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "APN_EMPTY");
      return lg22::ModemStatus::APN_MISMATCH;
    }
    gprsToolkitTouched_ = true;
    return lg22::initializeSim800TcpIpToolkit(*this, apn, localIp_, lastStageDetail_, keepAlive);
  }

  lg22::ModemStatus queryCclk(
      char cclkOut[64], uint32_t /*nowMs*/, lg22::LocalControlKeepAlive *keepAlive) override {
    if (!cclkOut) return lg22::ModemStatus::CLOCK_UNAVAILABLE;
    cclkOut[0] = 0;
    char buf[192]{};
    if (!transactAt("AT+CCLK?", "OK", buf, sizeof(buf), 1500, keepAlive)) {
      return lg22::ModemStatus::CLOCK_UNAVAILABLE;
    }
    const char *p = strstr(buf, "+CCLK:");
    if (!p) return lg22::ModemStatus::CLOCK_UNAVAILABLE;
    snprintf(cclkOut, 64, "%s", p);
    return lg22::ModemStatus::OK;
  }

  lg22::ModemStatus resolveDns(
      const char *host,
      char resolvedIpOut[24],
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    lastStageCode_ = 0;
    lastStageDetail_[0] = 0;
    resolvedIp_[0] = 0;
    char ipBuf[24]{};
    const lg22::ModemStatus st = lg22::resolveSim800Dns(
        *this, host, ipBuf, lastStageCode_, lastStageDetail_, lg22::STAGE_BUDGET_DNS_MS, keepAlive);
    if (st == lg22::ModemStatus::OK && ipBuf[0]) {
      snprintf(resolvedIp_, sizeof(resolvedIp_), "%s", ipBuf);
      if (resolvedIpOut) snprintf(resolvedIpOut, 24, "%s", ipBuf);
    } else if (resolvedIpOut) {
      resolvedIpOut[0] = 0;
    }
    return st;
  }

  lg22::ModemStatus connectTcp(
      const char *hostOrIp,
      uint16_t port,
      uint32_t timeoutMs,
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    lastStageCode_ = 0;
    lastStageDetail_[0] = 0;
    const char *dialTarget = (resolvedIp_[0] != 0) ? resolvedIp_ : hostOrIp;
    if (!dialTarget || !dialTarget[0] || port != 443) {
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "TCP_TARGET_INVALID");
      return lg22::ModemStatus::TCP_CONNECT_FAILED;
    }
    if (keepAlive) keepAlive->onModemWaitSlice(millis());
    tcpSessionTouched_ = true;
    tcpClient_.setTimeout(100);
    tcpClient_.beginDialWindow(keepAlive);
    int timeoutSec = static_cast<int>((timeoutMs + 999UL) / 1000UL);
    if (timeoutSec < 10) timeoutSec = 10;
    if (timeoutSec > 75) timeoutSec = 75;
    if (tcpClient_.connect(dialTarget, port, timeoutSec) != 1) {
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "CIPSTART_FAILED");
      return lg22::ModemStatus::TCP_CONNECT_FAILED;
    }
    if (keepAlive) keepAlive->onModemWaitSlice(millis());
    snprintf(lastStageDetail_, sizeof(lastStageDetail_), "CIPSTART_CONNECT_OK");
    return lg22::ModemStatus::OK;
  }

  lg22::ModemStatus handshakeVerifiedTls(
      const lg8::Endpoint &endpoint,
      uint32_t currentUtcEpoch,
      lg8::Crypto &crypto,
      uint32_t handshakeTimeoutMs,
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    lastStageCode_ = 0;
    lastStageDetail_[0] = 0;
    const uint32_t t0 = millis();
    const bool trustOk = ensureVerifiedTrustAnchor(endpoint, crypto);
    const bool tcpReadyOnEntry = tcpClient_.tcpEstablished();
    if (keepAlive) keepAlive->onModemWaitSlice(millis());

    useRealRandomGenerator(true);
    bootloader_random_enable();
    rngEnabled_ = true;
    tcpSessionTouched_ = true;

    unsigned long hsTimeoutSec = (handshakeTimeoutMs >= 1000UL) ? (handshakeTimeoutMs / 1000UL) : 60UL;
    if (hsTimeoutSec < 15UL) hsTimeoutSec = 15UL;
    if (hsTimeoutSec > 90UL) hsTimeoutSec = 90UL;
    const uint32_t effectiveBudgetMs = static_cast<uint32_t>(hsTimeoutSec * 1000UL);

    sslClient_.setClient(&tcpClient_, true);
    sslClient_.setDebugLevel(0);
    if (trustOk) {
      sslClient_.setTrustAnchors(trustAnchors_.get());
    }
    sslClient_.setX509Time(currentUtcEpoch);
    sslClient_.setBufferSizes(16384, 16384);
    sslClient_.setTimeout(15);                   // wrapper API expects seconds (-> 15000 ms)
    sslClient_.setHandshakeTimeout(hsTimeoutSec); // wrapper API expects seconds (-> hsTimeoutSec * 1000 ms)
    const bool verOk = sslClient_.setSSLVersion(BR_TLS12, BR_TLS12);
    const bool cfgOk = trustOk && verOk && endpoint.valid();

    lg22::StagingTlsEnterRecord enterRec{};
    enterRec.configOk = cfgOk;
    enterRec.trustAnchorCount = trustOk ? static_cast<uint8_t>(trustAnchors_.get()->getCount()) : 0;
    enterRec.tcpConnected = tcpReadyOnEntry;
    enterRec.redialGuardArmed = !tcpClient_.guard().dialWindowOpen && tcpClient_.guard().dialConsumed;
    enterRec.timeoutBudgetMs = effectiveBudgetMs;
    enterRec.freeHeapBytes = ESP.getFreeHeap();
    if (!trustOk) {
      snprintf(enterRec.detail, sizeof(enterRec.detail), "TRUST_ANCHOR_INIT_FAILED");
    } else if (!verOk) {
      snprintf(enterRec.detail, sizeof(enterRec.detail), "SET_TLS12_FAILED");
    } else if (!tcpReadyOnEntry) {
      snprintf(enterRec.detail, sizeof(enterRec.detail), "TCP_NOT_CONNECTED_ON_ENTRY");
    } else {
      snprintf(enterRec.detail, sizeof(enterRec.detail), "READY_FOR_BEARSSL");
    }
    emitTlsEnter(enterRec);

    if (!cfgOk || !tcpReadyOnEntry) {
      lastStageCode_ = !trustOk ? -10001 : (!verOk ? -10002 : -10004);
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "%s", enterRec.detail);
      lg22::StagingTlsExitRecord exitRec{};
      exitRec.ok = false;
      exitRec.elapsedMs = uint32_t(millis() - t0);
      exitRec.bearSslError = lastStageCode_;
      exitRec.writeError = 0;
      exitRec.tcpConnected = tcpClient_.tcpEstablished();
      exitRec.redialRejected = tcpClient_.redialRejected();
      exitRec.timedOut = false;
      snprintf(exitRec.detail, sizeof(exitRec.detail), "%s", lastStageDetail_);
      emitTlsExit(exitRec);
      return lg22::ModemStatus::TLS_VERIFY_FAILED;
    }

    tcpClient_.resetTlsDiagnostics();
    tcpClient_.armDeadline(millis(), effectiveBudgetMs, keepAlive, true);
    const bool ok = sslClient_.connect(endpoint.host, 443) == 1;
    tcpClient_.disarmDeadline();
    const uint32_t elapsedMs = uint32_t(millis() - t0);
    if (keepAlive) keepAlive->onModemWaitSlice(millis());

    const auto diag = tcpClient_.diagnostics();
    const bool redialRejected = tcpClient_.redialRejected();
    const bool timedOut = tcpClient_.deadlineTimedOut() || diag.deadlineTimedOut;
    // SAFETY: If redialRejected is true, connectSSL() returned at line 471 before mConnectSSL()
    // initialized _eng = &_sc.eng, so calling sslClient_.getLastSSLError() would dereference nullptr!
    const int sslErr = redialRejected ? -10003 : sslClient_.getLastSSLError();
    const int writeErr = sslClient_.getWriteError();

    if (!ok) {
      if (redialRejected) {
        lastStageCode_ = -10003;
        snprintf(lastStageDetail_, sizeof(lastStageDetail_), "REDIAL_GUARD_REJECTED");
      } else if (diag.fatalIoError && diag.parseErrorCount > 0) {
        lastStageCode_ = -10008;
        snprintf(
            lastStageDetail_, sizeof(lastStageDetail_), "%s",
            diag.parseErrorDetail[0] ? diag.parseErrorDetail : "MODEM_PARSE_ERR");
      } else if (diag.tcpClosedObserved && !timedOut) {
        lastStageCode_ = -10007;
        snprintf(
            lastStageDetail_, sizeof(lastStageDetail_), "TLS_TCP_CLOSED_TX%lu_RX%lu",
            static_cast<unsigned long>(diag.txBytes),
            static_cast<unsigned long>(diag.rxBytes));
      } else if (timedOut) {
        if (diag.tcpConnectedAtDeadline) {
          lastStageCode_ = -10005;
          snprintf(lastStageDetail_, sizeof(lastStageDetail_), "TLS_TIMEOUT_TCP_UP_ERR_%d", sslErr);
        } else {
          lastStageCode_ = -10009;
          snprintf(lastStageDetail_, sizeof(lastStageDetail_), "TLS_TIMEOUT_TCP_DOWN_ERR_%d", sslErr);
        }
      } else if (sslErr != 0) {
        lastStageCode_ = sslErr;
        snprintf(lastStageDetail_, sizeof(lastStageDetail_), "BEARSSL_ERR_%d", sslErr);
      } else {
        lastStageCode_ = (writeErr != 0) ? -writeErr : -10006;
        snprintf(lastStageDetail_, sizeof(lastStageDetail_), "BEARSSL_ERR_%d", sslErr);
      }
    } else {
      lastStageCode_ = 0;
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "BEARSSL_TLS12_VERIFIED");
    }

    lg22::StagingTlsExitRecord exitRec{};
    exitRec.ok = ok;
    exitRec.elapsedMs = elapsedMs;
    exitRec.bearSslError = sslErr;
    exitRec.writeError = writeErr;
    exitRec.tcpConnected = tcpClient_.tcpEstablished();
    exitRec.redialRejected = redialRejected;
    exitRec.timedOut = timedOut;
    exitRec.txBytes = diag.txBytes;
    exitRec.rxBytes = diag.rxBytes;
    exitRec.rxUrcCount = diag.rxUrcCount;
    exitRec.parseErrorCount = diag.parseErrorCount;
    exitRec.control = diag.control;
    exitRec.tcpClosedObserved = diag.tcpClosedObserved;
    exitRec.tcpConnectedAtTimeout = timedOut && diag.tcpConnectedAtDeadline;
    snprintf(exitRec.parseErrorDetail, sizeof(exitRec.parseErrorDetail), "%s", diag.parseErrorDetail);
    snprintf(exitRec.detail, sizeof(exitRec.detail), "%s", lastStageDetail_);
    emitTlsExit(exitRec);

    return ok ? lg22::ModemStatus::OK : lg22::ModemStatus::TLS_VERIFY_FAILED;
  }

  lg22::ModemStatus connectVerifiedTls(
      const lg8::Endpoint &endpoint,
      uint32_t currentUtcEpoch,
      lg8::Crypto &crypto,
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *keepAlive) override {
    if (!resolvedIp_[0]) {
      char dnsIp[24]{};
      const lg22::ModemStatus dnsSt = resolveDns(endpoint.host, dnsIp, nowMs, keepAlive);
      if (dnsSt != lg22::ModemStatus::OK) return dnsSt;
    }
    const char *dialTarget = resolvedIp_[0] ? resolvedIp_ : endpoint.host;
    const lg22::ModemStatus tcpSt =
        connectTcp(dialTarget, 443, lg22::STAGE_BUDGET_TCP_MS, nowMs, keepAlive);
    if (tcpSt != lg22::ModemStatus::OK) return tcpSt;
    return handshakeVerifiedTls(endpoint, currentUtcEpoch, crypto, lg22::STAGE_BUDGET_TLS_MS, nowMs, keepAlive);
  }

  lg22::ModemStatus writeAndReadHttp(
      const char *wireRequest,
      size_t requestLen,
      lg8::HttpResponse &responseOut,
      uint32_t timeoutMs,
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    lastStageCode_ = -1;
    lastStageDetail_[0] = 0;
    const uint32_t start = millis();
    tcpClient_.armDeadline(start, timeoutMs, keepAlive);
    size_t sent = 0;
    while (sent < requestLen && uint32_t(millis() - start) < timeoutMs) {
      const size_t chunk = (requestLen - sent > 128) ? 128 : (requestLen - sent);
      const size_t n = sslClient_.write(reinterpret_cast<const uint8_t *>(wireRequest) + sent, chunk);
      if (keepAlive) keepAlive->onModemWaitSlice(millis());
      if (n == 0 || n > chunk) {
        tcpClient_.disarmDeadline();
        snprintf(lastStageDetail_, sizeof(lastStageDetail_), "SSL_WRITE_CHUNK_FAILED");
        return lg22::ModemStatus::HTTP_WRITE_FAILED;
      }
      sent += n;
    }
    if (sent != requestLen) {
      tcpClient_.disarmDeadline();
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "SSL_WRITE_TIMEOUT");
      return lg22::ModemStatus::HTTP_WRITE_FAILED;
    }

    // ESP_SSLClient 3.1.3 BSSL_TCPClient::flush() runs `while (available() > 0) read();`,
    // which drains and discards any incoming HTTP response bytes!
    // Calling sslClient_.available() once invokes mUpdateEngine(), which flushes _write_idx
    // (br_ssl_engine_sendapp_ack) and transmits all encrypted BR_SSL_SENDREC records over
    // tcpClient_ while keeping 100% of any received HTTP response bytes intact in _recvapp_buf.
    (void)sslClient_.available();
    if (keepAlive) keepAlive->onModemWaitSlice(millis());
    if (sslClient_.getWriteError() != 0) {
      tcpClient_.disarmDeadline();
      lastStageCode_ = sslClient_.getWriteError();
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "SSL_FLUSH_ERR_%d", lastStageCode_);
      return lg22::ModemStatus::HTTP_WRITE_FAILED;
    }

    const uint32_t readStart = millis();
    while (!responseOut.complete && !responseOut.invalid && uint32_t(millis() - readStart) < timeoutMs) {
      while (sslClient_.available() > 0 && !responseOut.complete && !responseOut.invalid) {
        const int c = sslClient_.read();
        if (c < 0) break;
        responseOut.feed(static_cast<char>(c));
      }
      if (keepAlive) keepAlive->onModemWaitSlice(millis());
      if (!responseOut.complete && !responseOut.invalid) {
        if (tcpClient_.deadlineTimedOut()) break;
        if (!sslClient_.connected() && sslClient_.available() <= 0) break;
        delay(2);
      }
    }
    tcpClient_.disarmDeadline();
    lastStageCode_ = responseOut.status;
    if (responseOut.complete && !responseOut.invalid) {
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "HTTP_STATUS_%d", responseOut.status);
      return lg22::ModemStatus::OK;
    }
    if (responseOut.invalid) {
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "HTTP_PARSE_INVALID");
    } else {
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "HTTP_READ_TIMEOUT_%uB", static_cast<unsigned>(responseOut.bytes.size()));
    }
    return lg22::ModemStatus::HTTP_READ_TIMEOUT;
  }

  void closeSession(uint32_t /*nowMs*/, lg22::LocalControlKeepAlive *keepAlive) override {
    tcpClient_.disarmDeadline();
    if (tcpSessionTouched_) {
      // Close TinyGSM socket with a strict 1000 ms bound first, then detach _basic_client
      // while calling sslClient_.stop() so BSSL_SSLClient::stop() frees BearSSL immediately
      // without invoking GsmClient::stop(15000L).
      tcpClient_.stop(1000);
      sslClient_.setClient(nullptr, false);
      sslClient_.stop();
      sslClient_.setClient(&tcpClient_, true);
      tcpSessionTouched_ = false;
    }
    resolvedIp_[0] = 0;
    if (rngEnabled_) {
      bootloader_random_disable();
      rngEnabled_ = false;
    }
    if (keepAlive) keepAlive->onModemWaitSlice(millis());
  }

  lg22::ModemStatus smsEnterTextMode(
      uint32_t /*nowMs*/, lg22::LocalControlKeepAlive *keepAlive) override {
    char buf[128]{};
    if (!transactAt("AT+CMGF=1", "OK", buf, sizeof(buf), 1000, keepAlive)) {
      return lg22::ModemStatus::SMS_MODE_FAILED;
    }
    transactAt("AT+CSCS=\"GSM\"", "OK", buf, sizeof(buf), 1000, keepAlive);
    return lg22::ModemStatus::OK;
  }

  lg22::ModemStatus smsBeginSend(
      const char *recipientE164,
      uint32_t timeoutMs,
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    if (!recipientE164 || !recipientE164[0]) return lg22::ModemStatus::SMS_SEND_FAILED;
    char cmd[48]{};
    snprintf(cmd, sizeof(cmd), "AT+CMGS=\"%s\"", recipientE164);
    char buf[128]{};
    return transactAt(cmd, ">", buf, sizeof(buf), timeoutMs, keepAlive)
               ? lg22::ModemStatus::OK
               : lg22::ModemStatus::SMS_PROMPT_TIMEOUT;
  }

  lg22::ModemStatus smsFinishSend(
      const char *body,
      uint32_t timeoutMs,
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    lastSmsMessageRef_ = -1;
    if (!uartInitialized_ || !body) return lg22::ModemStatus::SMS_SEND_FAILED;
    drainRx();
    serial_.print(body);
    serial_.write(0x1A); // Ctrl-Z
    char buf[256]{};
    if (!transactAt("", "+CMGS:", buf, sizeof(buf), timeoutMs, keepAlive)) {
      return lg22::ModemStatus::SMS_SEND_FAILED;
    }
    int parsedMr = -1;
    if (lg22::parseSim800CmgsReference(buf, parsedMr)) {
      lastSmsMessageRef_ = parsedMr;
    }
    return lg22::ModemStatus::OK;
  }

  void smsAbortPendingPrompt(
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    if (!uartInitialized_) return;
    // Send ESC (0x1B) to cleanly exit any half-open AT+CMGS '>' prompt before releasing UART2.
    serial_.write(0x1B);
    serial_.print("\r\n");
    serial_.flush();
    const uint32_t waitStart = millis();
    while (uint32_t(millis() - waitStart) < 350) {
      drainRx();
      if (keepAlive) keepAlive->onModemWaitSlice(millis());
      delay(5);
    }
    char buf[64]{};
    (void)transactAt("AT", "OK", buf, sizeof(buf), 1000, keepAlive);
  }

  int lastSmsMessageRef() const override {
    return lastSmsMessageRef_;
  }

  lg22::ModemStatus queryGprsStatus(
      char carrierOut[32],
      bool &gprsRegOut,
      bool &gprsAttachedOut,
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    if (carrierOut) snprintf(carrierOut, 32, "UNAVAILABLE");
    gprsRegOut = false;
    gprsAttachedOut = false;
    char buf[192]{};

    // 1. Registered mobile carrier name (read-only AT+COPS?)
    if (transactAt("AT+COPS?", "OK", buf, sizeof(buf), 1500, keepAlive)) {
      const char *p = strstr(buf, "+COPS:");
      if (p) {
        const char *q1 = strchr(p, '"');
        const char *q2 = q1 ? strchr(q1 + 1, '"') : nullptr;
        if (q1 && q2 && q2 > q1 + 1 && carrierOut) {
          size_t len = static_cast<size_t>(q2 - (q1 + 1));
          if (len >= 31) len = 31;
          size_t outIdx = 0;
          for (size_t i = 0; i < len; ++i) {
            const char c = q1[1 + i];
            if (c >= 0x20 && c < 0x7F && c != ',') {
              carrierOut[outIdx++] = (c == ' ') ? '_' : c;
            }
          }
          carrierOut[outIdx] = 0;
          if (outIdx == 0) snprintf(carrierOut, 32, "UNAVAILABLE");
        }
      }
    }

    // 2. Packet-switched GPRS network registration (read-only AT+CGREG?)
    if (transactAt("AT+CGREG?", "OK", buf, sizeof(buf), 1500, keepAlive)) {
      gprsRegOut =
          strstr(buf, "+CGREG: 0,1") || strstr(buf, "+CGREG: 0,5") ||
          strstr(buf, "+CGREG: 1,1") || strstr(buf, "+CGREG: 1,5");
    }

    // 3. Packet domain attachment state (read-only AT+CGATT?)
    if (transactAt("AT+CGATT?", "OK", buf, sizeof(buf), 1500, keepAlive)) {
      gprsAttachedOut = (strstr(buf, "+CGATT: 1") != nullptr);
    }

    return gprsRegOut ? lg22::ModemStatus::OK : lg22::ModemStatus::NOT_REGISTERED;
  }

  int ntpExpectedTzQuarters() const override { return lg22::SIM800_NTP_POLICY_TZ_QUARTERS; }
  uint32_t ntpClockSampleMs(uint32_t /*fallback*/) const override { return ntpReport_.sampledAtMs; }
  bool ntpFallbackSucceeded() const override { return ntpReport_.poolCode >= 62 && ntpReport_.cloudflareCode == 1; }
  void setNtpSelection(lg22::NtpServerSelection selection) { ntpSelection_ = selection; }
  const lg22::SapbrNtpReport &lastNtpReport() const { return ntpReport_; }

  void lastCntpResult(char out[64]) const override {
    if (!out) return;
    lg22::copySingleLineTrimmed(ntpReport_.detail[0] ? ntpReport_.detail : "UNAVAILABLE", out, 64);
  }

  // Strictly read-only modem clock diagnostics (AT+CLTS?, AT+CNTP?, AT+CNTP=?, AT+GMR / AT+CGMR).
  // Performs ZERO writes to modem configuration, NVRAM, RTC, GPRS bearer, or NVS.
  void queryClockDiagnostics(
      char cltsOut[24],
      char cntpOut[48],
      char cntpCapsOut[48],
      char fwRevOut[40],
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    if (cltsOut) snprintf(cltsOut, 24, "UNAVAILABLE");
    if (cntpOut) snprintf(cntpOut, 48, "UNAVAILABLE");
    if (cntpCapsOut) snprintf(cntpCapsOut, 48, "UNAVAILABLE");
    if (fwRevOut) snprintf(fwRevOut, 40, "UNAVAILABLE");

    char buf[192]{};
    if (cltsOut && transactAt("AT+CLTS?", "OK", buf, sizeof(buf), 1000, keepAlive)) {
      const char *p = strstr(buf, "+CLTS:");
      if (p) lg22::copySingleLineTrimmed(p, cltsOut, 24);
    }
    if (cntpOut && transactAt("AT+CNTP?", "OK", buf, sizeof(buf), 1000, keepAlive)) {
      const char *p = strstr(buf, "+CNTP:");
      if (p) lg22::copySingleLineTrimmed(p, cntpOut, 48);
    }
    if (cntpCapsOut && transactAt("AT+CNTP=?", "OK", buf, sizeof(buf), 1000, keepAlive)) {
      const char *p = strstr(buf, "+CNTP:");
      if (p) lg22::copySingleLineTrimmed(p, cntpCapsOut, 48);
    }
    if (fwRevOut) {
      const char *fwCmds[2] = {"AT+GMR", "AT+CGMR"};
      for (size_t ci = 0; ci < 2; ++ci) {
        if (!transactAt(fwCmds[ci], "OK", buf, sizeof(buf), 1000, keepAlive)) continue;
        const char *cur = buf;
        bool found = false;
        while (*cur) {
          while (*cur == '\r' || *cur == '\n' || *cur == ' ' || *cur == '\t') ++cur;
          if (!*cur) break;
          const char *eol = cur;
          while (*eol && *eol != '\r' && *eol != '\n') ++eol;
          char line[48]{};
          size_t n = static_cast<size_t>(eol - cur);
          if (n >= sizeof(line)) n = sizeof(line) - 1;
          memcpy(line, cur, n);
          line[n] = 0;
          lg22::copySingleLineTrimmed(line, line, sizeof(line));
          if (line[0] && strcmp(line, "OK") != 0 && strcmp(line, fwCmds[ci]) != 0) {
            snprintf(fwRevOut, 40, "%s", line);
            found = true;
            break;
          }
          cur = eol;
        }
        if (found) break;
      }
    }
  }

  // The caller owns UART2 for the entire bounded SAPBR operation.
  lg22::ModemStatus syncClockViaGprsNtp(
      const char *apn,
      char cclkOut[64],
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    return lg22::syncSim800SapbrNtp(*this, apn, ntpSelection_, []() { return millis(); },
                                   keepAlive, cclkOut, ntpReport_);
  }

  lg22::ModemStatus testGprsAttachAndIp(
      const char *apn,
      char ipOut[24],
      uint32_t nowMs,
      lg22::LocalControlKeepAlive *keepAlive) override {
    if (ipOut) snprintf(ipOut, 24, "NONE");
    const lg22::ModemStatus st = attachGprs(apn, nowMs, keepAlive);
    if (st != lg22::ModemStatus::OK) return st;
    if (!lg22::parseValidSim800Ipv4(localIp_, false, ipOut)) {
      return lg22::ModemStatus::GPRS_ATTACH_FAILED;
    }
    return lg22::ModemStatus::OK;
  }

  void detachGprs(uint32_t /*nowMs*/, lg22::LocalControlKeepAlive *keepAlive) override {
    if (keepAlive) keepAlive->onModemWaitSlice(millis());
    if (gprsToolkitTouched_) {
      lg22::shutdownSim800TcpIpToolkit(*this, lastStageDetail_, 5000, keepAlive);
      gprsToolkitTouched_ = false;
    } else {
      snprintf(lastStageDetail_, sizeof(lastStageDetail_), "NO_BEARER_TOUCHED");
    }
    localIp_[0] = 0;
    resolvedIp_[0] = 0;
    if (keepAlive) keepAlive->onModemWaitSlice(millis());
  }
};

// Global runtime instances for Node 1
Esp32PreferencesStore gNvsStore;
lg22::NodeProfile gProfile = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
lg22::PrivateRuntimeConfig gPrivateConfig;

Esp32RelayHardware gRelayHw(gProfile.pins.relayControlPin);
lg22::LdrDebouncer gLdr;
lg22::LocalFaultAndSmsMonitor gFaultMonitor;
lg22::LocalRelayController gRelay;

lg22::IncrementalAdcAccumulator gBootZeroAccum;
lg22::IncrementalAdcAccumulator gCurrentAccum;
bool gBootZeroCalibrated = false;
bool gHumanConfirmedBulbOffForZeroCal = false;
uint32_t gLastZeroWaitLogMs = 0;

MbedCrypto gCrypto;
HardwareSerial gModemSerial(2);
Esp32LocalControlKeepAlive gKeepAlive;
Esp32Sim800lDriver gModemDriver(gModemSerial);
lg22::Sim800lUartArbitrator gUartArbitrator;
lg22::UtcClockSynchronizer gUtcClock;
lg22::NonBlockingSmsController gSmsController;
lg22::Sim800lGprsTelemetrySink gGprsSink(
    gModemDriver, gUartArbitrator, gUtcClock, gPrivateConfig.endpoint, gCrypto, &gKeepAlive);
lg22::BoundedTelemetryUploader gUploader;

class SmsControllerSinkAdapter : public lg22::SmsAlertSink {
public:
  bool sendAlertSms(const char *message) override {
    return gSmsController.enqueueAlert(lg22::SmsAlertCategory::GENERAL, message, millis());
  }
  bool sendCategorizedAlertSms(lg22::SmsAlertCategory category, const char *message) override {
    return gSmsController.enqueueAlert(category, message, millis());
  }
} gSmsEnqueueAdapter;

bool gHardwareValid = false;
uint8_t gLatestStableAmbient = 0;
bool gLatestLdrTransitioning = false;
bool gLatestElectricalSettling = false;
float gLastVoltageAdcAvg = 0.0f;
float gLastCurrentAdcAvg = 0.0f;
lg22::MeasuredTelemetry gLastMeasured{};
bool gHasMeasured = false;
uint32_t gLastDiagPrintMs = 0;
uint32_t gLastMonitorPrintMs = 0;
lg22::ClockBootstrapBackoff gClockBootstrapBackoff;
lg22::Node1UploadCadence gNode1UploadCadence;

// Permanent Calibration Maintenance Lock (default LOCKED; time-bounded draft session).
lg22::CalibrationMaintenanceSession gCalLock;
bool gDraftZeroCaptureActive = false;

// Session physical calibration progress (all 3 required before SAVE_CAL marks benchVerified=true)
bool gSessionCalZeroDone = false;
bool gSessionCalVoltDone = false;
bool gSessionCalCurrDone = false;

// Volatile RAM-only Engineering Preview & Raw ADC Diagnostic controls (ALWAYS OFF on boot; NEVER persisted to NVS).
// Transmits genuine live GPIO27/GPIO34/GPIO35 readings ONLY to /v1/device/engineering-preview
// explicitly tagged UNCALIBRATED_ESTIMATE, leaving benchVerified=false and gprs=DISARMED untouched.
constexpr uint32_t ENGINEERING_PREVIEW_INTERVAL_MS = 20000UL;
constexpr uint32_t ENGINEERING_PREVIEW_MAX_PACKETS = 30UL;
bool gEngineeringPreviewEnabled = false;
uint32_t gEngineeringPreviewSentCount = 0;
uint32_t gEngineeringPreviewLastDoneMs = 0;
bool gEngineeringPreviewHasAttempted = false;
bool gRawAdcDiagEnabled = false;
uint32_t gLastRawDiagPrintMs = 0;

char gSerialLineBuf[256]{};
size_t gSerialLineLen = 0;
char gProvCaBuf[2048]{};
size_t gProvCaLen = 0;
bool gCapturingCaPem = false;

void serviceLocalLdrAndRelay() {
  if (!gHardwareValid) return;
  const uint32_t nowMs = millis();
  const uint8_t rawPin = digitalRead(gProfile.pins.ldrDigitalPin) == HIGH ? 1 : 0;
  const uint8_t rawAmbient =
      gProfile.calibration.ldrNightIsHigh ? rawPin : static_cast<uint8_t>(1 - rawPin);
  gLatestStableAmbient = gLdr.update(
      rawAmbient, nowMs, gLatestLdrTransitioning, gLatestElectricalSettling);
  if (gLdr.justTransitionedStableState()) {
    gCurrentAccum.reset();
    Serial.print("LDR STABLE STATE CHANGED TO: ");
    Serial.print(gLatestStableAmbient);
    Serial.println(gLatestStableAmbient ? " (NIGHT)" : " (DAYLIGHT)");
  }
  gRelay.applyStableAmbient(gLatestStableAmbient, gRelayHw);
}

void randomHex32(char out[33]) {
  uint8_t bytes[16]{};
  esp_fill_random(bytes, sizeof(bytes));
  lg8::hex(bytes, sizeof(bytes), out);
}

void createReadingId(uint32_t nowMs, char out[40]) {
  const uint32_t rnd = esp_random();
  snprintf(out, 40, "r_%lu_%08lx", static_cast<unsigned long>(nowMs), static_cast<unsigned long>(rnd));
}

void applyLoadedRuntimeControls() {
  gSmsController.configure(gPrivateConfig.smsConfig);
  gUploader.configure(
      gPrivateConfig.isGprsStageReady(gProfile),
      gProfile.timing.sensorUploadIntervalMs,
      gProfile.timing.modemStepBudgetMs,
      true /* requireBenchCalibration */);
}

void printStartupBanner() {
  Serial.println();
  Serial.println("=================================");
  Serial.println("   LUMINAGRID STREETLIGHT NODE");
  Serial.print("            NODE ");
  Serial.println(gProfile.slot);
  Serial.println("=================================");
  Serial.print("Node Identity : ");
  Serial.print(gProfile.logicalNode);
  Serial.print(" (sid=");
  Serial.print(gProfile.sid);
  Serial.print(", device=");
  Serial.print(gProfile.deviceId);
  Serial.println(")");
  Serial.print("Transport     : SIM800L Cellular-Only (UART2 GPIO");
  Serial.print(gProfile.pins.sim800RxPin);
  Serial.print("/GPIO");
  Serial.print(gProfile.pins.sim800TxPin);
  Serial.print(" @ ");
  Serial.print(gProfile.sim800Baud);
  Serial.println(" baud, No Wi-Fi)");
  Serial.print("Relay Mode    : ");
  Serial.print(gRelay.isHardwareLdrControlled() ? "HARDWARE_LDR_CONTROL" : "ESP32_GPIO_CONTROL");
  Serial.print(" (GPIO26 ");
  Serial.print(gProfile.pins.relayControlPin == lg22::PIN_UNCONFIGURED ? "UNUSED" : "CONFIGURED");
  Serial.print(", LDR GPIO");
  Serial.print(gProfile.pins.ldrDigitalPin);
  Serial.println(")");
  Serial.print("SMS Status    : ");
  Serial.println(gPrivateConfig.isSmsStageReady() ? "ARMED" : "DISARMED");
  Serial.print("GPRS Status   : ");
  Serial.println(gPrivateConfig.isGprsStageReady(gProfile) ? "ARMED" : "DISARMED");
  Serial.print("CALIBRATION   : ");
  Serial.println(gProfile.calibration.benchVerified ? "VERIFIED" : "UNVERIFIED");
  Serial.println("---------------------------------");
}

void printLegacyMonitorLine(lg22::StreetlightStatus st, bool hasLiveReadings) {
  const char *stateTag =
      gLatestLdrTransitioning ? " (TRANSITIONING)"
                              : (gLatestElectricalSettling ? " (SETTLING)" : "");
  const char *calTag = gProfile.calibration.benchVerified ? "" : " | CALIBRATION: UNVERIFIED";
  char line[160]{};
  if (!hasLiveReadings) {
    snprintf(
        line, sizeof(line),
        "LDR: %u%s | Voltage: UNAVAILABLE | Current: %s | Power: UNAVAILABLE | STATUS: %s%s",
        static_cast<unsigned>(gLatestStableAmbient),
        stateTag,
        gBootZeroCalibrated ? "UNAVAILABLE" : "WAITING",
        gLatestStableAmbient == 0 ? "DAYLIGHT" : "WAITING",
        calTag);
  } else {
    snprintf(
        line, sizeof(line),
        "LDR: %u%s | Voltage: %.2f V | Current: %.3f A | Power: %.2f W | STATUS: %s%s",
        static_cast<unsigned>(gLatestStableAmbient),
        stateTag,
        static_cast<double>(gLastMeasured.centiVolts) / 100.0,
        static_cast<double>(gLastMeasured.milliAmps) / 1000.0,
        static_cast<double>(gLastMeasured.centiWatts) / 100.0,
        lg22::streetlightStatusName(st),
        calTag);
  }
  Serial.println(line);
}

void printReadableModemCheck(const lg22::ModemHealthReport &rep) {
  Serial.println("--- SIM800L DIAGNOSTIC (READ-ONLY) ---");
  Serial.print("UART2 (GPIO");
  Serial.print(gProfile.pins.sim800RxPin);
  Serial.print("/GPIO");
  Serial.print(gProfile.pins.sim800TxPin);
  Serial.print(" @ ");
  Serial.print(gProfile.sim800Baud);
  Serial.print(") : ");
  Serial.println(rep.uartAcquired ? "OK" : "BUSY");
  Serial.print("AT Communication             : ");
  Serial.println(!rep.atAttempted ? "SKIPPED" : (rep.atOk ? "OK" : "TIMEOUT"));
  Serial.print("SIM Readiness                : ");
  Serial.println((!rep.simAttempted || !rep.atOk) ? "SKIPPED" : (rep.simReady ? "READY" : "NOT_READY"));
  Serial.print("GSM Registration             : ");
  Serial.println(!rep.regAttempted ? "SKIPPED" : (rep.registered ? "REGISTERED" : "NOT_REGISTERED"));
  Serial.print("Signal Quality (CSQ)         : ");
  if (rep.csq >= 0) {
    Serial.println(rep.csq);
  } else {
    Serial.println("UNAVAILABLE");
  }
  Serial.print("Carrier (COPS)               : ");
  Serial.println(rep.carrier[0] ? rep.carrier : "UNAVAILABLE");
  Serial.print("GPRS Registration (CGREG)    : ");
  Serial.println(!rep.gprsStatusAttempted ? "SKIPPED" : (rep.gprsRegistered ? "REGISTERED" : "NOT_REGISTERED"));
  Serial.print("GPRS Attached (CGATT)        : ");
  Serial.println(!rep.gprsStatusAttempted ? "SKIPPED" : (rep.gprsAttached ? "ATTACHED" : "DETACHED"));
  Serial.print("Configured APN               : ");
  Serial.println((gProfile.cellularApn && gProfile.cellularApn[0]) ? gProfile.cellularApn : "UNSET");
  Serial.print("Modem Clock (CCLK)           : ");
  if (!rep.clockAttempted) {
    Serial.println("SKIPPED");
  } else if (rep.clockValidUtc) {
    Serial.print("PARSED_UNVERIFIED (");
    Serial.print(rep.utcIso);
    Serial.println(")");
  } else {
    Serial.println(rep.clockRawPresent ? "INVALID_EPOCH" : "UNAVAILABLE");
  }
  Serial.print("Clock Config (CLTS / CNTP)   : ");
  Serial.print(rep.cltsState[0] ? rep.cltsState : "UNAVAILABLE");
  Serial.print(" / ");
  Serial.println(rep.cntpConfig[0] ? rep.cntpConfig : "UNAVAILABLE");
  Serial.print("CNTP Capabilities / Modem FW : ");
  Serial.print(rep.cntpCaps[0] ? rep.cntpCaps : "UNAVAILABLE");
  Serial.print(" / ");
  Serial.println(rep.modemFwRev[0] ? rep.modemFwRev : "UNAVAILABLE");
  Serial.print("SMS / GPRS                   : ");
  Serial.print(gPrivateConfig.isSmsStageReady() ? "ARMED" : "DISARMED");
  Serial.print(" / ");
  Serial.println(gPrivateConfig.isGprsStageReady(gProfile) ? "ARMED" : "DISARMED");
  Serial.print("Error                        : ");
  Serial.println(lg22::modemStatusName(rep.firstError));
  Serial.println("--------------------------------------");
}

void printStatusBanner() {
  Serial.print("PHASE22D_STATUS:node=");
  Serial.print(gProfile.logicalNode);
  Serial.print(",sid=");
  Serial.print(gProfile.sid);
  Serial.print(",relayMode=");
  Serial.print(gRelay.isHardwareLdrControlled() ? "HARDWARE_LDR_CONTROL" : "ESP32_GPIO_CONTROL");
  Serial.print(",gpio26=");
  Serial.print(gProfile.pins.relayControlPin == lg22::PIN_UNCONFIGURED ? "UNUSED" : "CONFIGURED");
  Serial.print(",diag=");
  Serial.print(gPrivateConfig.flags.localDiagnosticsEnabled ? "ON" : "OFF");
  Serial.print(",sms=");
  Serial.print(gPrivateConfig.isSmsStageReady() ? "ARMED" : "DISARMED");
  Serial.print(",smsTo=");
  Serial.print(gPrivateConfig.hasSmsRecipient ? "SET" : "UNSET");
  Serial.print(",gprs=");
  Serial.print(gPrivateConfig.isGprsStageReady(gProfile) ? "ARMED" : "DISARMED");
  Serial.print(",hmacKey=");
  Serial.print(gPrivateConfig.hasHmacKey ? "SET" : "UNSET");
  Serial.print(",endpoint=");
  Serial.print(gPrivateConfig.endpoint.valid() ? "VALID" : "UNSET");
  Serial.print(",benchVerified=");
  Serial.print(gProfile.calibration.benchVerified ? "true" : "false");
  Serial.print(",zeroCal=");
  Serial.print(gBootZeroCalibrated ? "DONE" : "WAIT_BULB_OFF");
  Serial.print(",vDiv=");
  Serial.print(gProfile.calibration.voltageDividerRatio, 4);
  Serial.print(",zeroMv=");
  Serial.print(gProfile.calibration.acs712ZeroMv, 2);
  Serial.print(",sensMvA=");
  Serial.print(gProfile.calibration.acs712SensitivityMvPerA, 3);
  Serial.print(",diagRaw=");
  Serial.print(gRawAdcDiagEnabled ? "ON" : "OFF");
  Serial.print(",preview=");
  Serial.print(gEngineeringPreviewEnabled ? "ON" : "OFF");
  Serial.print(",calLock=");
  Serial.println(gCalLock.isUnlockedReadOnly() ? "UNLOCKED" : "LOCKED");
}

bool sampleLiveRawAdcDiagnostics(lg22::RawAdcDiagnostics &out) {
  out = lg22::RawAdcDiagnostics{};
  serviceLocalLdrAndRelay();

  const uint16_t targetSamples =
      gProfile.calibration.currentReadSamples > 0 ? gProfile.calibration.currentReadSamples : 300;
  uint32_t currentSum = 0;
  for (uint16_t i = 0; i < targetSamples; ++i) {
    currentSum += static_cast<uint32_t>(analogRead(gProfile.pins.currentAdcPin));
    if ((i + 1) % ADC_SLICE_SAMPLES == 0) {
      serviceLocalLdrAndRelay();
    }
  }
  const float currentAdcAvg = static_cast<float>(currentSum) / static_cast<float>(targetSamples);
  const float voltageAdcRaw = static_cast<float>(analogRead(gProfile.pins.voltageAdcPin));
  serviceLocalLdrAndRelay();

  const uint8_t rawLdrPin =
      gProfile.calibration.ldrNightIsHigh
          ? gLatestStableAmbient
          : static_cast<uint8_t>(1 - gLatestStableAmbient);
  const lg22::SensorError err = lg22::computeRawAdcDiagnostics(
      gProfile.calibration,
      lg22::RawSensorInput{voltageAdcRaw, currentAdcAvg, rawLdrPin},
      gBootZeroCalibrated,
      out);
  return err == lg22::SensorError::OK;
}

void serviceRawAdcDiagnostics(uint32_t nowMs) {
  if (!gRawAdcDiagEnabled) return;
  if (uint32_t(nowMs - gLastRawDiagPrintMs) < 1000) return;
  gLastRawDiagPrintMs = nowMs;

  lg22::RawAdcDiagnostics d{};
  if (!sampleLiveRawAdcDiagnostics(d)) {
    Serial.println("DIAG_RAW:err=ADC_READ_INVALID,cal=UNVERIFIED,benchVerified=false");
    return;
  }

  Serial.print("DIAG_RAW:ldr=");
  Serial.print(static_cast<unsigned>(d.ambientLight));
  Serial.print(d.ambientLight ? "(NIGHT)" : "(DAYLIGHT)");
  Serial.print(",settling=");
  Serial.print((gLatestLdrTransitioning || gLatestElectricalSettling) ? 1 : 0);
  Serial.print(",vRaw=");
  Serial.print(d.voltageAdcRaw);
  Serial.print(",vMv=");
  Serial.print(d.voltageAdcMv, 1);
  Serial.print(",vProvV=");
  if (d.voltageEstimateValid) {
    Serial.print(d.provisionalVoltageV, 2);
    Serial.print("(DIV");
    Serial.print(d.dividerRatioAssumed, 3);
    Serial.print("_ASSUMED)");
  } else {
    Serial.print("OUT_OF_RANGE");
  }
  Serial.print(",iRaw=");
  Serial.print(d.currentAdcRaw);
  Serial.print(",iMv=");
  Serial.print(d.currentAdcMv, 1);
  Serial.print(",iProvA=");
  if (d.currentEstimateValid) {
    Serial.print(d.provisionalCurrentA, 3);
    Serial.print("(SESSION_ZERO_");
    Serial.print(d.zeroMvUsed, 1);
    Serial.print("mV_UNVERIFIED)");
  } else {
    Serial.print("UNZEROED_RAW_ONLY");
  }
  Serial.print(",cal=");
  Serial.print(gProfile.calibration.benchVerified ? "VERIFIED" : "UNVERIFIED");
  Serial.print(",benchVerified=");
  Serial.println(gProfile.calibration.benchVerified ? "true" : "false");
}

bool captureLiveEngineeringPreviewSample(lg22::EngineeringPreviewSample &out) {
  out = lg22::EngineeringPreviewSample{};
  lg22::RawAdcDiagnostics d{};
  if (!sampleLiveRawAdcDiagnostics(d)) {
    return false;
  }

  out.voltageEstimateValid = d.voltageEstimateValid;
  out.estCentiVolts = d.estCentiVolts;
  out.currentEstimateValid = d.currentEstimateValid;
  out.estMilliAmps = d.estMilliAmps;
  out.estCentiWatts = d.estCentiWatts;
  out.ambientLight = d.ambientLight;
  out.voltageAdcRaw = d.voltageAdcRaw;
  out.currentAdcRaw = d.currentAdcRaw;
  const long vDeciMv = lroundf(d.voltageAdcMv * 10.0f);
  const long iDeciMv = lroundf(d.currentAdcMv * 10.0f);
  out.voltageAdcDeciMv = static_cast<uint16_t>(vDeciMv < 0 ? 0 : (vDeciMv > 33000 ? 33000 : vDeciMv));
  out.currentAdcDeciMv = static_cast<uint16_t>(iDeciMv < 0 ? 0 : (iDeciMv > 33000 ? 33000 : iDeciMv));
  out.sessionZeroCalibrated = d.sessionZeroCalibrated;
  out.settling = gLatestLdrTransitioning || gLatestElectricalSettling;
  return true;
}

bool executeOneEngineeringPreviewTransmission() {
  lg22::EngineeringPreviewSample sample{};
  if (!captureLiveEngineeringPreviewSample(sample)) {
    Serial.println("ENGINEERING_PREVIEW:utc=SKIP,tls=SKIP,http=-1,receipt=FAIL,err=SENSOR_OUT_OF_BOUNDS,cal=UNCALIBRATED_ESTIMATE,benchVerified=false");
    return false;
  }

  class SerialPreviewStagePrinter : public lg22::StagingStageListener {
  public:
    void onStageComplete(const lg22::StagingStageRecord &rec) override {
      Serial.print("PREVIEW_STAGE:stage=");
      Serial.print(lg22::stagingStageName(rec.stage));
      Serial.print(",ok=");
      Serial.print(rec.ok ? "YES" : "NO");
      Serial.print(",ms=");
      Serial.print(rec.elapsedMs);
      Serial.print(",err=");
      Serial.print(lg22::modemStatusName(rec.status));
      Serial.print(",code=");
      Serial.print(rec.detailCode);
      Serial.print(",detail=");
      Serial.println(rec.detail[0] ? rec.detail : "NONE");
      Serial.flush();
    }
    void onTlsEnter(const lg22::StagingTlsEnterRecord &rec) override {
      Serial.print("PREVIEW_TLS_ENTER:cfg=");
      Serial.print(rec.configOk ? "OK" : "FAIL");
      Serial.print(",ta=");
      Serial.print(rec.trustAnchorCount);
      Serial.print(",tcpConnected=");
      Serial.print(rec.tcpConnected ? "YES" : "NO");
      Serial.print(",redialGuard=");
      Serial.print(rec.redialGuardArmed ? "ARMED" : "UNARMED");
      Serial.print(",budgetMs=");
      Serial.print(rec.timeoutBudgetMs);
      Serial.print(",heap=");
      Serial.print(rec.freeHeapBytes);
      Serial.print(",detail=");
      Serial.println(rec.detail[0] ? rec.detail : "NONE");
      Serial.flush();
    }
    void onTlsExit(const lg22::StagingTlsExitRecord &rec) override {
      Serial.print("PREVIEW_TLS_EXIT:ok=");
      Serial.print(rec.ok ? "YES" : "NO");
      Serial.print(",ms=");
      Serial.print(rec.elapsedMs);
      Serial.print(",tx=");
      Serial.print(rec.txBytes);
      Serial.print(",rx=");
      Serial.print(rec.rxBytes);
      Serial.print(",urc=");
      Serial.print(rec.rxUrcCount);
      Serial.print(",parseErr=");
      Serial.print(rec.parseErrorCount);
      Serial.print(",parseDetail=");
      Serial.print(rec.parseErrorDetail[0] ? rec.parseErrorDetail : "NONE");
      Serial.print(",tcpClosed=");
      Serial.print(rec.tcpClosedObserved ? "YES" : "NO");
      printSim800ControlDiagnostics(rec.control);
      Serial.print(",tcpUpAtTimeout=");
      Serial.print(rec.tcpConnectedAtTimeout ? "YES" : "NO");
      Serial.print(",sslErr=");
      Serial.print(rec.bearSslError);
      Serial.print(",writeErr=");
      Serial.print(rec.writeError);
      Serial.print(",tcpConnected=");
      Serial.print(rec.tcpConnected ? "YES" : "NO");
      Serial.print(",timedOut=");
      Serial.print(rec.timedOut ? "YES" : "NO");
      Serial.print(",detail=");
      Serial.println(rec.detail[0] ? rec.detail : "NONE");
      Serial.flush();
    }
  } stagePrinter;

  char nonceHex[33]{};
  char reqIdHex[33]{};
  randomHex32(nonceHex);
  randomHex32(reqIdHex);
  static lg22::StagingProbeReport rep{};
  rep = lg22::StagingProbeReport{};
  const bool ok = lg22::runOneShotEngineeringPreview(
      gModemDriver, gUartArbitrator, gUtcClock, gProfile,
      gPrivateConfig.endpoint, gPrivateConfig.hasHmacKey ? gPrivateConfig.hmacKey : nullptr,
      nonceHex, reqIdHex, sample, millis(), gCrypto, &gKeepAlive, rep, &stagePrinter);
  if (gProfile.slot >= 1 && gProfile.slot <= 4 && rep.uartAcquired) {
    gNode1UploadCadence.recordModemQuiet(millis());
  }

  Serial.print("ENGINEERING_PREVIEW:utc=");
  Serial.print(rep.utcSynced ? "OK" : "FAIL");
  Serial.print(",tls=");
  Serial.print(rep.tlsVerified ? "VERIFIED" : "FAIL");
  Serial.print(",http=");
  Serial.print(rep.httpStatus);
  Serial.print(",receipt=");
  Serial.print(rep.receiptVerified ? "VERIFIED" : "FAIL");
  Serial.print(",err=");
  Serial.print(lg22::modemStatusName(rep.status));
  Serial.print(",ldr=");
  Serial.print(static_cast<unsigned>(sample.ambientLight));
  Serial.print(",vEst=");
  if (sample.voltageEstimateValid) {
    Serial.print(static_cast<float>(sample.estCentiVolts) / 100.0f, 2);
  } else {
    Serial.print("UNAVAILABLE");
  }
  Serial.print(",iEst=");
  if (sample.currentEstimateValid) {
    Serial.print(static_cast<float>(sample.estMilliAmps) / 1000.0f, 3);
  } else {
    Serial.print("UNZEROED_RAW_ONLY");
  }
  Serial.print(",wEst=");
  if (sample.currentEstimateValid && sample.voltageEstimateValid) {
    Serial.print(static_cast<float>(sample.estCentiWatts) / 100.0f, 2);
  } else {
    Serial.print("UNZEROED_RAW_ONLY");
  }
  Serial.print(",vRaw=");
  Serial.print(sample.voltageAdcRaw);
  Serial.print(",vMv=");
  Serial.print(static_cast<float>(sample.voltageAdcDeciMv) / 10.0f, 1);
  Serial.print(",iRaw=");
  Serial.print(sample.currentAdcRaw);
  Serial.print(",iMv=");
  Serial.print(static_cast<float>(sample.currentAdcDeciMv) / 10.0f, 1);
  Serial.print(",zeroMode=");
  Serial.print(sample.currentEstimateValid
                   ? (sample.sessionZeroCalibrated ? "SESSION_BULB_OFF_CAL" : "PROVISIONAL_833MV")
                   : "UNZEROED_RAW_ONLY");
  Serial.println(",cal=UNCALIBRATED_ESTIMATE,benchVerified=false");
  Serial.flush();
  return ok;
}

float readMedianVoltageAdc() {
  uint16_t samples[5]{};
  for (int i = 0; i < 5; ++i) {
    samples[i] = static_cast<uint16_t>(analogRead(gProfile.pins.voltageAdcPin));
  }
  return lg22::median5Adc(samples);
}

bool captureLiveProductionMeasuredTelemetry(lg22::MeasuredTelemetry &out) {
  out = lg22::MeasuredTelemetry{};
  serviceLocalLdrAndRelay();

  const uint16_t targetSamples =
      gProfile.calibration.currentReadSamples > 0 ? gProfile.calibration.currentReadSamples : 300;
  uint32_t currentSum = 0;
  for (uint16_t i = 0; i < targetSamples; ++i) {
    currentSum += static_cast<uint32_t>(analogRead(gProfile.pins.currentAdcPin));
    if ((i + 1) % ADC_SLICE_SAMPLES == 0) {
      serviceLocalLdrAndRelay();
    }
  }
  const float currentAdcAvg = static_cast<float>(currentSum) / static_cast<float>(targetSamples);
  const float voltageAdcRaw = readMedianVoltageAdc();
  serviceLocalLdrAndRelay();

  const lg22::RawSensorInput raw{voltageAdcRaw, currentAdcAvg, gLatestStableAmbient};
  if (lg22::acquireAndValidate(gProfile.calibration, raw, out) != lg22::SensorError::OK) {
    return false;
  }
  gLastVoltageAdcAvg = voltageAdcRaw;
  gLastCurrentAdcAvg = currentAdcAvg;
  gLastMeasured = out;
  gHasMeasured = true;
  return true;
}

// Manual TELEM_ONCE captures a fresh sample; the armed Node 1 scheduler supplies its completed ADC window.
// Uses the proven 7-stage cellular path (STAGE_BUDGET_HTTP_MS = 20 s, clean closeSession + detachGprs)
// while keeping flag_gprs DISARMED by default (autonomous sends require explicit GPRS arming).
bool executeOneProductionTelemetryTransmission(const lg22::MeasuredTelemetry *scheduledSample = nullptr) {
  if (scheduledSample && !gPrivateConfig.isGprsStageReady(gProfile)) {
    return false;
  }
  if (!gPrivateConfig.hasHmacKey || !gPrivateConfig.endpoint.valid()) {
    if (!scheduledSample) Serial.println("ERR:TELEM_ONCE_NO_HMAC_OR_ENDPOINT");
    return false;
  }
  if (!gProfile.calibration.benchVerified || !gBootZeroCalibrated) {
    if (!scheduledSample) Serial.println("ERR:TELEM_ONCE_UNCALIBRATED");
    return false;
  }
  if (gUartArbitrator.owner() != lg22::UartOwner::NONE) {
    if (!scheduledSample) Serial.println("ERR:TELEM_ONCE_UART_BUSY");
    return false;
  }

  lg22::MeasuredTelemetry measured{};
  if (scheduledSample) {
    measured = *scheduledSample;
  } else if (!captureLiveProductionMeasuredTelemetry(measured)) {
    Serial.println("ERR:TELEM_ONCE_SENSOR_INVALID");
    return false;
  }

  class SerialTelemStagePrinter : public lg22::StagingStageListener {
  public:
    void onStageComplete(const lg22::StagingStageRecord &rec) override {
      Serial.print("TELEM_STAGE:stage=");
      Serial.print(lg22::stagingStageName(rec.stage));
      Serial.print(",ok=");
      Serial.print(rec.ok ? "YES" : "NO");
      Serial.print(",ms=");
      Serial.print(rec.elapsedMs);
      Serial.print(",budgetMs=");
      Serial.print(rec.timeoutBudgetMs);
      Serial.print(",err=");
      Serial.print(lg22::modemStatusName(rec.status));
      Serial.print(",code=");
      Serial.print(rec.detailCode);
      Serial.print(",detail=");
      Serial.println(rec.detail[0] ? rec.detail : "NONE");
      Serial.flush();
    }
    void onTlsEnter(const lg22::StagingTlsEnterRecord &rec) override {
      Serial.print("TELEM_TLS_ENTER:cfg=");
      Serial.print(rec.configOk ? "OK" : "FAIL");
      Serial.print(",ta=");
      Serial.print(rec.trustAnchorCount);
      Serial.print(",tcpConnected=");
      Serial.print(rec.tcpConnected ? "YES" : "NO");
      Serial.print(",redialGuard=");
      Serial.print(rec.redialGuardArmed ? "ARMED" : "UNARMED");
      Serial.print(",budgetMs=");
      Serial.print(rec.timeoutBudgetMs);
      Serial.print(",heap=");
      Serial.print(rec.freeHeapBytes);
      Serial.print(",detail=");
      Serial.println(rec.detail[0] ? rec.detail : "NONE");
      Serial.flush();
    }
    void onTlsExit(const lg22::StagingTlsExitRecord &rec) override {
      Serial.print("TELEM_TLS_EXIT:ok=");
      Serial.print(rec.ok ? "YES" : "NO");
      Serial.print(",ms=");
      Serial.print(rec.elapsedMs);
      Serial.print(",tx=");
      Serial.print(rec.txBytes);
      Serial.print(",rx=");
      Serial.print(rec.rxBytes);
      Serial.print(",urc=");
      Serial.print(rec.rxUrcCount);
      Serial.print(",parseErr=");
      Serial.print(rec.parseErrorCount);
      Serial.print(",parseDetail=");
      Serial.print(rec.parseErrorDetail[0] ? rec.parseErrorDetail : "NONE");
      Serial.print(",tcpClosed=");
      Serial.print(rec.tcpClosedObserved ? "YES" : "NO");
      printSim800ControlDiagnostics(rec.control);
      Serial.print(",tcpUpAtTimeout=");
      Serial.print(rec.tcpConnectedAtTimeout ? "YES" : "NO");
      Serial.print(",sslErr=");
      Serial.print(rec.bearSslError);
      Serial.print(",writeErr=");
      Serial.print(rec.writeError);
      Serial.print(",tcpConnected=");
      Serial.print(rec.tcpConnected ? "YES" : "NO");
      Serial.print(",timedOut=");
      Serial.print(rec.timedOut ? "YES" : "NO");
      Serial.print(",detail=");
      Serial.println(rec.detail[0] ? rec.detail : "NONE");
      Serial.flush();
    }
  } stagePrinter;

  char readingId[40]{};
  char nonceHex[33]{};
  char reqIdHex[33]{};
  createReadingId(millis(), readingId);
  randomHex32(nonceHex);
  randomHex32(reqIdHex);
  static lg22::StagingProbeReport rep{};
  rep = lg22::StagingProbeReport{};

  const uint32_t startedMs = millis();
  if (gProfile.slot >= 1 && gProfile.slot <= 4 && !gNode1UploadCadence.tryBegin(startedMs)) {
    if (!scheduledSample) Serial.println("ERR:TELEM_ONCE_IN_FLIGHT");
    return false;
  }

  const bool ok = lg22::runOneShotProductionTelemetry(
      gModemDriver, gUartArbitrator, gUtcClock, gProfile,
      gPrivateConfig.endpoint, gPrivateConfig.hmacKey,
      measured, readingId, nonceHex, reqIdHex,
      startedMs, gCrypto, &gKeepAlive, rep, &stagePrinter);

  if (gProfile.slot >= 1 && gProfile.slot <= 4) {
    const uint32_t finishedMs = millis();
    if (rep.uartAcquired) {
      gNode1UploadCadence.recordCompletion(finishedMs, ok);
      if (rep.stageCount && rep.stages[0].stage == lg22::StagingStageId::NTP) {
        gClockBootstrapBackoff.recordResult(rep.stages[0].status, finishedMs);
      }
    } else {
      gNode1UploadCadence.cancelAttempt();
    }
  }

  Serial.print(scheduledSample ? "TELEM_AUTO:utc=" : "TELEM_ONCE:utc=");
  Serial.print(rep.utcSynced ? "OK" : "FAIL");
  Serial.print(",tls=");
  Serial.print(rep.tlsVerified ? "VERIFIED" : "FAIL");
  Serial.print(",http=");
  Serial.print(rep.httpStatus);
  Serial.print(",receipt=");
  Serial.print(rep.receiptVerified ? "VERIFIED" : "FAIL");
  Serial.print(",err=");
  Serial.print(lg22::modemStatusName(rep.status));
  Serial.print(",rid=");
  Serial.print(rep.readingId[0] ? rep.readingId : readingId);
  Serial.print(",ts=");
  Serial.print(rep.timestampIso[0] ? rep.timestampIso : "UNAVAILABLE");
  Serial.print(",reqId=");
  Serial.print(reqIdHex);
  Serial.print(",ldr=");
  Serial.print(static_cast<unsigned>(measured.ambientLight));
  Serial.print(",v=");
  Serial.print(static_cast<float>(measured.centiVolts) / 100.0f, 2);
  Serial.print(",i=");
  Serial.print(static_cast<float>(measured.milliAmps) / 1000.0f, 3);
  Serial.print(",w=");
  Serial.print(static_cast<float>(measured.centiWatts) / 100.0f, 2);
  Serial.print(",light=");
  Serial.print(measured.lightOn ? "ON" : "OFF");
  Serial.print(",gprs=");
  Serial.println(gPrivateConfig.isGprsStageReady(gProfile) ? "ARMED" : "DISARMED");
  Serial.flush();
  return ok;
}

void servicePeriodicEngineeringPreview(uint32_t nowMs) {
  if (!gEngineeringPreviewEnabled) return;
  if (gEngineeringPreviewSentCount >= ENGINEERING_PREVIEW_MAX_PACKETS) {
    gEngineeringPreviewEnabled = false;
    Serial.print("ENGINEERING_PREVIEW_AUTO_STOP:maxPackets=");
    Serial.println(ENGINEERING_PREVIEW_MAX_PACKETS);
    return;
  }
  if (gEngineeringPreviewHasAttempted &&
      uint32_t(nowMs - gEngineeringPreviewLastDoneMs) < ENGINEERING_PREVIEW_INTERVAL_MS) {
    return;
  }
  const bool ok = executeOneEngineeringPreviewTransmission();
  gEngineeringPreviewHasAttempted = true;
  gEngineeringPreviewLastDoneMs = millis();
  if (ok) {
    gEngineeringPreviewSentCount++;
  }
  if (gEngineeringPreviewSentCount >= ENGINEERING_PREVIEW_MAX_PACKETS) {
    gEngineeringPreviewEnabled = false;
    Serial.print("ENGINEERING_PREVIEW_AUTO_STOP:maxPackets=");
    Serial.println(ENGINEERING_PREVIEW_MAX_PACKETS);
  }
}

void handleSerialCommand(const char *line) {
  if (!line || !line[0]) return;

  // Multi-line Root CA PEM provisioning capture mode (secret-safe, zero PEM echo).
  if (gCapturingCaPem) {
    if (strcmp(line, "PROV_CA_END") == 0) {
      gCapturingCaPem = false;
      const bool ok = lg22::provisionRootCaPemAndApprove(gNvsStore, gProvCaBuf);
      memset(gProvCaBuf, 0, sizeof(gProvCaBuf));
      gProvCaLen = 0;
      if (ok) {
        gProfile = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
        lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
        applyLoadedRuntimeControls();
        Serial.println("OK:PROV_CA=VERIFIED_AND_APPROVED");
      } else {
        Serial.println("ERR:PROV_CA_INVALID");
      }
      return;
    }
    if (strcmp(line, "PROV_CA_ABORT") == 0) {
      gCapturingCaPem = false;
      memset(gProvCaBuf, 0, sizeof(gProvCaBuf));
      gProvCaLen = 0;
      Serial.println("OK:PROV_CA_ABORTED");
      return;
    }
    const size_t lineLen = strlen(line);
    if (gProvCaLen + lineLen + 2 < sizeof(gProvCaBuf)) {
      memcpy(gProvCaBuf + gProvCaLen, line, lineLen);
      gProvCaLen += lineLen;
      gProvCaBuf[gProvCaLen++] = '\n';
      gProvCaBuf[gProvCaLen] = 0;
    } else {
      gCapturingCaPem = false;
      memset(gProvCaBuf, 0, sizeof(gProvCaBuf));
      gProvCaLen = 0;
      Serial.println("ERR:PROV_CA_OVERFLOW");
    }
    return;
  }

  if (strcmp(line, "STATUS") == 0) {
    printStatusBanner();
    return;
  }
  if (strcmp(line, "MODEM_CHECK") == 0) {
    lg22::ModemHealthReport rep{};
    lg22::runReadOnlyModemHealthCheck(gModemDriver, gUartArbitrator, millis(), &gKeepAlive, rep);
    printReadableModemCheck(rep);
    Serial.print("MODEM_CHECK_RAW_CCLK:");
    Serial.println(rep.clockRawPresent && rep.rawCclk[0] ? rep.rawCclk : "UNAVAILABLE");
    Serial.print("MODEM_CHECK_CLTS:");
    Serial.println(rep.cltsState[0] ? rep.cltsState : "UNAVAILABLE");
    Serial.print("MODEM_CHECK_CNTP:");
    Serial.println(rep.cntpConfig[0] ? rep.cntpConfig : "UNAVAILABLE");
    Serial.print("MODEM_CHECK_CNTP_CAPS:");
    Serial.println(rep.cntpCaps[0] ? rep.cntpCaps : "UNAVAILABLE");
    Serial.print("MODEM_CHECK_FW:");
    Serial.println(rep.modemFwRev[0] ? rep.modemFwRev : "UNAVAILABLE");
    Serial.print("MODEM_CHECK:uart=");
    Serial.print(rep.uartAcquired ? "OK" : "BUSY");
    Serial.print(",at=");
    Serial.print(!rep.atAttempted ? "SKIPPED" : (rep.atOk ? "OK" : "TIMEOUT"));
    Serial.print(",sim=");
    Serial.print((!rep.simAttempted || !rep.atOk) ? "SKIPPED" : (rep.simReady ? "READY" : "NOT_READY"));
    Serial.print(",creg=");
    Serial.print(!rep.regAttempted ? "SKIPPED" : (rep.registered ? "REGISTERED" : "NOT_REGISTERED"));
    Serial.print(",csq=");
    Serial.print(rep.csq);
    Serial.print(",cclk=");
    Serial.print(!rep.clockAttempted
                     ? "SKIPPED"
                     : (rep.clockValidUtc ? "PARSED_UNVERIFIED"
                                          : (rep.clockRawPresent ? "INVALID_EPOCH" : "UNAVAILABLE")));
    Serial.print(",utc=");
    Serial.print(rep.clockValidUtc ? rep.utcIso : "UNAVAILABLE");
    Serial.print(",err=");
    Serial.print(lg22::modemStatusName(rep.firstError));
    Serial.print(",cops=");
    Serial.print(rep.carrier[0] ? rep.carrier : "UNAVAILABLE");
    Serial.print(",cgreg=");
    Serial.print(!rep.gprsStatusAttempted ? "SKIPPED" : (rep.gprsRegistered ? "REGISTERED" : "NOT_REGISTERED"));
    Serial.print(",cgatt=");
    Serial.print(!rep.gprsStatusAttempted ? "SKIPPED" : (rep.gprsAttached ? "ATTACHED" : "DETACHED"));
    Serial.print(",apn=");
    Serial.println((gProfile.cellularApn && gProfile.cellularApn[0]) ? gProfile.cellularApn : "UNSET");
    return;
  }
  if (strcmp(line, "NTP_TEST") == 0 || strcmp(line, "NTP_TEST POOL") == 0 ||
      strcmp(line, "NTP_TEST CLOUDFLARE") == 0) {
    const bool alternate = strcmp(line, "NTP_TEST CLOUDFLARE") == 0;
    gModemDriver.setNtpSelection(alternate ? lg22::NtpServerSelection::CLOUDFLARE_ONLY :
                                            lg22::NtpServerSelection::POOL_ONLY);
    lg22::NtpTestReport rep{};
    lg22::runOneShotNtpTest(
        gModemDriver, gUartArbitrator, gUtcClock, gProfile.cellularApn, millis(), &gKeepAlive, rep);
    gModemDriver.setNtpSelection(lg22::NtpServerSelection::PRIMARY_WITH_FALLBACK);
    if (gProfile.slot >= 1 && gProfile.slot <= 4 && rep.uartAcquired) gNode1UploadCadence.recordModemQuiet(millis());
    Serial.println("--- NTP TEST (ISOLATED SNTP ONLY; NO TLS/HTTP/SMS/FIREBASE) ---");
    Serial.print("APN              : ");
    Serial.println((gProfile.cellularApn && gProfile.cellularApn[0]) ? gProfile.cellularApn : "UNSET");
    Serial.print("Policy TZ (15m)  : ");
    Serial.println(rep.policyTzQuarters);
    Serial.print("Raw CCLK Before  : ");
    Serial.println(rep.rawCclkBefore);
    Serial.print("CNTP Result      : ");
    Serial.println(rep.rawCntpResult);
    Serial.print("Raw CCLK After   : ");
    Serial.println(rep.rawCclkAfter);
    Serial.print("Parsed UTC       : ");
    Serial.println(rep.utcSynced ? rep.utcIso : "UNAVAILABLE");
    Serial.print("Result           : ");
    Serial.println(lg22::modemStatusName(rep.status));
    Serial.println("---------------------------------------------------------------");
    Serial.print("NTP_TEST_POLICY_TZ:");
    Serial.println(rep.policyTzQuarters);
    Serial.print("NTP_TEST_RAW_CCLK_BEFORE:");
    Serial.println(rep.rawCclkBefore);
    Serial.print("NTP_TEST_CNTP_RESULT:");
    Serial.println(rep.rawCntpResult);
    Serial.print("NTP_TEST_SERVER:");
    Serial.println(alternate ? lg22::SIM800_NTP_ALTERNATE : lg22::SIM800_NTP_SERVER);
    Serial.print("NTP_TEST_SAPBR_CLOSED:");
    Serial.println(rep.uartAcquired && strcmp(rep.rawCntpResult, "NOT_ATTEMPTED") != 0 &&
                   gModemDriver.lastNtpReport().bearerClosed ? "YES" : "UNCONFIRMED");
    Serial.print("NTP_TEST_RAW_CCLK_AFTER:");
    Serial.println(rep.rawCclkAfter);
    Serial.print("NTP_TEST:uart=");
    Serial.print(rep.uartAcquired ? "OK" : "BUSY");
    Serial.print(",sim=");
    Serial.print(rep.simReady ? "READY" : "FAIL");
    Serial.print(",creg=");
    Serial.print(rep.registered ? "REGISTERED" : "FAIL");
    Serial.print(",csq=");
    Serial.print(rep.csq);
    Serial.print(",apn=");
    Serial.print((gProfile.cellularApn && gProfile.cellularApn[0]) ? gProfile.cellularApn : "UNSET");
    Serial.print(",policyTz=");
    Serial.print(rep.policyTzQuarters);
    Serial.print(",utcSynced=");
    Serial.print(rep.utcSynced ? "YES" : "NO");
    Serial.print(",utc=");
    Serial.print(rep.utcSynced ? rep.utcIso : "UNAVAILABLE");
    Serial.print(",err=");
    Serial.println(lg22::modemStatusName(rep.status));
    return;
  }
  if (strcmp(line, "GPRS_TEST") == 0) {
    lg22::GprsTestReport rep{};
    const lg8::Endpoint *optEp = gPrivateConfig.endpoint.valid() ? &gPrivateConfig.endpoint : nullptr;
    lg22::runOneShotGprsTest(
        gModemDriver, gUartArbitrator, gUtcClock, gProfile.cellularApn,
        optEp, optEp ? &gCrypto : nullptr, millis(), &gKeepAlive, rep);
    Serial.println("--- GPRS TEST (NO TELEMETRY SENT) ---");
    Serial.print("APN              : ");
    Serial.println((gProfile.cellularApn && gProfile.cellularApn[0]) ? gProfile.cellularApn : "UNSET");
    Serial.print("GPRS Attach / IP : ");
    Serial.print(rep.gprsConnected ? "CONNECTED (" : "FAILED (");
    Serial.print(rep.ipAddr);
    Serial.println(")");
    Serial.print("Trusted UTC Sync : ");
    if (rep.utcSynced) {
      Serial.print(rep.utcSource);
      Serial.print(" (");
      Serial.print(rep.utcIso);
      Serial.println(")");
    } else {
      Serial.println("UNAVAILABLE");
    }
    Serial.print("TLS 1.2 Probe    : ");
    Serial.println(!rep.tlsAttempted ? "SKIPPED_NO_ENDPOINT" : (rep.tlsVerified ? "VERIFIED" : "FAILED"));
    Serial.print("Result           : ");
    Serial.println(lg22::modemStatusName(rep.status));
    Serial.println("-------------------------------------");
    Serial.print("GPRS_TEST_RAW_CCLK:");
    Serial.println(rep.rawNtpCclk[0] ? rep.rawNtpCclk : "UNAVAILABLE");
    Serial.print("GPRS_TEST:uart=");
    Serial.print(rep.uartAcquired ? "OK" : "BUSY");
    Serial.print(",sim=");
    Serial.print(rep.simReady ? "READY" : "FAIL");
    Serial.print(",creg=");
    Serial.print(rep.registered ? "REGISTERED" : "FAIL");
    Serial.print(",csq=");
    Serial.print(rep.csq);
    Serial.print(",apn=");
    Serial.print((gProfile.cellularApn && gProfile.cellularApn[0]) ? gProfile.cellularApn : "UNSET");
    Serial.print(",gprs=");
    Serial.print(rep.gprsConnected ? "CONNECTED" : "FAILED");
    Serial.print(",ip=");
    Serial.print(rep.ipAddr);
    Serial.print(",utcSrc=");
    Serial.print(rep.utcSource);
    Serial.print(",utc=");
    Serial.print(rep.utcSynced ? rep.utcIso : "UNAVAILABLE");
    Serial.print(",tls=");
    Serial.print(!rep.tlsAttempted ? "SKIPPED" : (rep.tlsVerified ? "VERIFIED" : "FAILED"));
    Serial.print(",err=");
    Serial.println(lg22::modemStatusName(rep.status));
    return;
  }
  if (strcmp(line, "STAGING_PROBE") == 0) {
    class SerialStagingStagePrinter : public lg22::StagingStageListener {
    public:
      void onStageComplete(const lg22::StagingStageRecord &rec) override {
        Serial.print("STAGING_STAGE:stage=");
        Serial.print(lg22::stagingStageName(rec.stage));
        Serial.print(",ok=");
        Serial.print(rec.ok ? "YES" : "NO");
        Serial.print(",ms=");
        Serial.print(rec.elapsedMs);
        Serial.print(",budgetMs=");
        Serial.print(rec.timeoutBudgetMs);
        Serial.print(",err=");
        Serial.print(lg22::modemStatusName(rec.status));
        Serial.print(",code=");
        Serial.print(rec.detailCode);
        Serial.print(",detail=");
        Serial.println(rec.detail[0] ? rec.detail : "NONE");
        Serial.flush();
      }
      void onTlsEnter(const lg22::StagingTlsEnterRecord &rec) override {
        Serial.print("STAGING_TLS_ENTER:cfg=");
        Serial.print(rec.configOk ? "OK" : "FAIL");
        Serial.print(",ta=");
        Serial.print(rec.trustAnchorCount);
        Serial.print(",tcpConnected=");
        Serial.print(rec.tcpConnected ? "YES" : "NO");
        Serial.print(",redialGuard=");
        Serial.print(rec.redialGuardArmed ? "ARMED" : "UNARMED");
        Serial.print(",budgetMs=");
        Serial.print(rec.timeoutBudgetMs);
        Serial.print(",heap=");
        Serial.print(rec.freeHeapBytes);
        Serial.print(",detail=");
        Serial.println(rec.detail[0] ? rec.detail : "NONE");
        Serial.flush();
      }
      void onTlsExit(const lg22::StagingTlsExitRecord &rec) override {
        Serial.print("STAGING_TLS_EXIT:ok=");
        Serial.print(rec.ok ? "YES" : "NO");
        Serial.print(",ms=");
        Serial.print(rec.elapsedMs);
        Serial.print(",tx=");
        Serial.print(rec.txBytes);
        Serial.print(",rx=");
        Serial.print(rec.rxBytes);
        Serial.print(",urc=");
        Serial.print(rec.rxUrcCount);
        Serial.print(",parseErr=");
        Serial.print(rec.parseErrorCount);
        Serial.print(",parseDetail=");
        Serial.print(rec.parseErrorDetail[0] ? rec.parseErrorDetail : "NONE");
        Serial.print(",tcpClosed=");
        Serial.print(rec.tcpClosedObserved ? "YES" : "NO");
        printSim800ControlDiagnostics(rec.control);
        Serial.print(",tcpUpAtTimeout=");
        Serial.print(rec.tcpConnectedAtTimeout ? "YES" : "NO");
        Serial.print(",sslErr=");
        Serial.print(rec.bearSslError);
        Serial.print(",writeErr=");
        Serial.print(rec.writeError);
        Serial.print(",tcpConnected=");
        Serial.print(rec.tcpConnected ? "YES" : "NO");
        Serial.print(",redialRejected=");
        Serial.print(rec.redialRejected ? "YES" : "NO");
        Serial.print(",timedOut=");
        Serial.print(rec.timedOut ? "YES" : "NO");
        Serial.print(",detail=");
        Serial.println(rec.detail[0] ? rec.detail : "NONE");
        Serial.flush();
      }
      void onPreCleanup(const lg22::StagingProbeReport &r) override {
        Serial.print("STAGING_PROBE_PRE_CLEANUP:utc=");
        Serial.print(r.utcSynced ? "OK" : "FAIL");
        Serial.print(",gprs=");
        Serial.print(r.gprsInitialized ? "OK" : "FAIL");
        Serial.print(",dns=");
        Serial.print(r.dnsResolved ? "OK" : "FAIL");
        Serial.print(",tcp=");
        Serial.print(r.tcpConnected ? "OK" : "FAIL");
        Serial.print(",tls=");
        Serial.print(r.tlsVerified ? "VERIFIED" : "FAIL");
        Serial.print(",http=");
        Serial.print(r.httpStatus);
        Serial.print(",receipt=");
        Serial.print(r.receiptVerified ? "VERIFIED" : "FAIL");
        Serial.print(",err=");
        Serial.println(lg22::modemStatusName(r.status));
        Serial.flush();
      }
    } stagePrinter;

    char nonceHex[33]{};
    char reqIdHex[33]{};
    randomHex32(nonceHex);
    randomHex32(reqIdHex);
    static lg22::StagingProbeReport rep{};
    rep = lg22::StagingProbeReport{};
    lg22::runOneShotStagingProbe(
        gModemDriver, gUartArbitrator, gUtcClock, gProfile,
        gPrivateConfig.endpoint, gPrivateConfig.hasHmacKey ? gPrivateConfig.hmacKey : nullptr,
        nonceHex, reqIdHex, millis(), gCrypto, &gKeepAlive, rep, &stagePrinter);
    if (gProfile.slot >= 1 && gProfile.slot <= 4 && rep.uartAcquired) {
      gNode1UploadCadence.recordModemQuiet(millis());
    }
    Serial.println("--- STAGING PROBE (NO RTDB WRITE) ---");
    Serial.print("UTC Synced       : ");
    Serial.println(rep.utcSynced ? "YES" : "NO");
    Serial.print("GPRS Initialized : ");
    Serial.println(rep.gprsInitialized ? "YES" : "NO");
    Serial.print("DNS Resolved     : ");
    Serial.println(rep.dnsResolved ? "YES" : "NO");
    Serial.print("TCP Connected    : ");
    Serial.println(rep.tcpConnected ? "YES" : "NO");
    Serial.print("TLS 1.2 Verified : ");
    Serial.println(rep.tlsVerified ? "YES" : "NO");
    Serial.print("HTTP Status      : ");
    Serial.println(rep.httpStatus);
    Serial.print("Receipt Verified : ");
    Serial.println(rep.receiptVerified ? "YES" : "NO");
    Serial.print("Result           : ");
    Serial.println(lg22::modemStatusName(rep.status));
    Serial.println("-------------------------------------");
    Serial.print("STAGING_PROBE_RAW_CCLK:");
    Serial.println(rep.rawNtpCclk[0] ? rep.rawNtpCclk : (rep.utcSynced ? "CACHED_VERIFIED" : "UNAVAILABLE"));
    Serial.print("STAGING_PROBE:utc=");
    Serial.print(rep.utcSynced ? "OK" : "FAIL");
    Serial.print(",tls=");
    Serial.print(rep.tlsVerified ? "VERIFIED" : "FAIL");
    Serial.print(",http=");
    Serial.print(rep.httpStatus);
    Serial.print(",receipt=");
    Serial.print(rep.receiptVerified ? "VERIFIED" : "FAIL");
    Serial.print(",err=");
    Serial.println(lg22::modemStatusName(rep.status));
    return;
  }
  if (strcmp(line, "PREVIEW_ONCE") == 0) {
    (void)executeOneEngineeringPreviewTransmission();
    return;
  }
  if (strcmp(line, "TELEM_ONCE") == 0) {
    (void)executeOneProductionTelemetryTransmission(nullptr);
    return;
  }
  if (strcmp(line, "PREVIEW ON") == 0) {
    if (!gPrivateConfig.hasHmacKey || !gPrivateConfig.endpoint.valid()) {
      Serial.println("ERR:PREVIEW_REQUIRES_HMAC_AND_ENDPOINT");
      return;
    }
    gEngineeringPreviewEnabled = true;
    gEngineeringPreviewSentCount = 0;
    gEngineeringPreviewHasAttempted = false;
    gEngineeringPreviewLastDoneMs = 0;
    Serial.print("OK:ENGINEERING_PREVIEW=ON,intervalMs=");
    Serial.print(ENGINEERING_PREVIEW_INTERVAL_MS);
    Serial.print(",maxPackets=");
    Serial.print(ENGINEERING_PREVIEW_MAX_PACKETS);
    Serial.println(",benchVerified=false");
    return;
  }
  if (strcmp(line, "PREVIEW OFF") == 0) {
    gEngineeringPreviewEnabled = false;
    Serial.println("OK:ENGINEERING_PREVIEW=OFF");
    return;
  }
  if (strncmp(line, "PROV_APN ", 9) == 0) {
    if (lg22::provisionApn(gNvsStore, line + 9)) {
      gProfile = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
      lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
      applyLoadedRuntimeControls();
      Serial.println("OK:PROV_APN=SET");
    } else {
      Serial.println("ERR:PROV_APN_INVALID");
    }
    return;
  }
  if (strncmp(line, "PROV_SMS ", 9) == 0) {
    // Secret-safe E.164 recipient provisioning; NEVER echoes phone number and NEVER auto-arms flag_sms.
    if (lg22::provisionSmsRecipientE164(gNvsStore, line + 9)) {
      gProfile = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
      lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
      applyLoadedRuntimeControls();
      Serial.println("OK:PROV_SMS=SET");
    } else {
      Serial.println("ERR:PROV_SMS_INVALID");
    }
    return;
  }
  if (strcmp(line, "CLEAR_SMS") == 0) {
    if (lg22::clearSmsRecipient(gNvsStore)) {
      gProfile = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
      lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
      applyLoadedRuntimeControls();
      Serial.println("OK:PROV_SMS=CLEARED");
    } else {
      Serial.println("ERR:PROV_SMS_CLEAR_FAILED");
    }
    return;
  }
  if (strcmp(line, "SMS_TEST") == 0) {
    if (!gPrivateConfig.hasSmsRecipient) {
      Serial.println("ERR:SMS_TEST_NO_RECIPIENT");
      return;
    }
    lg22::SmsTestReport rep{};
    const bool ok = lg22::runOneShotSmsTest(
        gModemDriver, gUartArbitrator, gProfile,
        gPrivateConfig.smsRecipientE164, millis(), &gKeepAlive, rep);
    if (gProfile.slot >= 1 && gProfile.slot <= 4 && rep.uartAcquired) {
      gNode1UploadCadence.recordModemQuiet(millis());
    }
    Serial.print("SMS_TEST:ok=");
    Serial.print(ok ? "YES" : "NO");
    Serial.print(",mr=");
    Serial.print(rep.messageRef);
    Serial.print(",esc=");
    Serial.print(rep.escCleanupInvoked ? "YES" : "NO");
    Serial.print(",err=");
    Serial.print(lg22::modemStatusName(rep.status));
    Serial.print(",sms=");
    Serial.println(gPrivateConfig.isSmsStageReady() ? "ARMED" : "DISARMED");
    return;
  }
  if (strncmp(line, "PROV_HMAC ", 10) == 0) {
    if (lg22::provisionHmacKeyHex(gNvsStore, line + 10)) {
      gProfile = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
      lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
      applyLoadedRuntimeControls();
      Serial.println("OK:PROV_HMAC=SET");
    } else {
      Serial.println("ERR:PROV_HMAC_INVALID");
    }
    return;
  }
  if (strncmp(line, "PROV_ENDPOINT ", 14) == 0) {
    const char *args = line + 14;
    const char *sp = strchr(args, ' ');
    if (!sp || sp == args || sp[1] == 0) {
      Serial.println("ERR:PROV_ENDPOINT_USAGE_HOST_SHA256");
      return;
    }
    char hostBuf[128]{};
    const size_t hostLen = static_cast<size_t>(sp - args);
    if (hostLen >= sizeof(hostBuf)) {
      Serial.println("ERR:PROV_ENDPOINT_HOST_TOO_LONG");
      return;
    }
    memcpy(hostBuf, args, hostLen);
    hostBuf[hostLen] = 0;
    if (lg22::provisionEndpointHostAndSha256(gNvsStore, hostBuf, sp + 1)) {
      gProfile = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
      lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
      applyLoadedRuntimeControls();
      Serial.println("OK:PROV_ENDPOINT=SET_AWAITING_CA_PEM");
    } else {
      Serial.println("ERR:PROV_ENDPOINT_INVALID");
    }
    return;
  }
  if (strcmp(line, "PROV_CA_BEGIN") == 0) {
    memset(gProvCaBuf, 0, sizeof(gProvCaBuf));
    gProvCaLen = 0;
    gCapturingCaPem = true;
    Serial.println("OK:PROV_CA_SEND_PEM_THEN_PROV_CA_END");
    return;
  }
  if (strcmp(line, "PROV_CLEAR") == 0) {
    lg22::clearProvisionedCredentials(gNvsStore);
    gProfile = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
    lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
    applyLoadedRuntimeControls();
    Serial.println("OK:PROV_CLEARED");
    return;
  }
  if (strcmp(line, "DIAG ON") == 0) {
    gPrivateConfig.flags.localDiagnosticsEnabled = true;
    Serial.println("OK:DIAG=ON");
    return;
  }
  if (strcmp(line, "DIAG OFF") == 0) {
    gPrivateConfig.flags.localDiagnosticsEnabled = false;
    Serial.println("OK:DIAG=OFF");
    return;
  }
  if (strcmp(line, "DIAG RAW ON") == 0) {
    gRawAdcDiagEnabled = true;
    gLastRawDiagPrintMs = 0;
    Serial.println("OK:DIAG_RAW=ON,cal=UNVERIFIED,benchVerified=false");
    return;
  }
  if (strcmp(line, "DIAG RAW OFF") == 0) {
    gRawAdcDiagEnabled = false;
    Serial.println("OK:DIAG_RAW=OFF");
    return;
  }
  if (strcmp(line, "CAL_UNLOCK CONFIRM_MAINTENANCE") == 0) {
    const bool gprsReady = gPrivateConfig.isGprsStageReady(gProfile);
    const bool smsReady = gPrivateConfig.isSmsStageReady();
    if (!gCalLock.unlock(millis(), gProfile.calibration, gprsReady, smsReady)) {
      Serial.println("ERR:CAL_UNLOCK_REQUIRES_GPRS_AND_SMS_DISARMED");
      return;
    }
    gDraftZeroCaptureActive = false;
    gSessionCalZeroDone = false;
    gSessionCalVoltDone = false;
    gSessionCalCurrDone = false;
    Serial.print("OK:CAL_LOCK=UNLOCKED,windowSec=");
    Serial.println(gCalLock.remainingMs(millis()) / 1000UL);
    return;
  }
  if (strcmp(line, "CAL_EXTEND") == 0) {
    if (!gCalLock.extend(millis())) {
      Serial.println("ERR:CAL_EXTEND_DENIED_LOCKED_OR_MAX_REACHED");
      return;
    }
    Serial.print("OK:CAL_LOCK=EXTENDED,remainingSec=");
    Serial.print(gCalLock.remainingMs(millis()) / 1000UL);
    Serial.print(",extensionsLeft=");
    Serial.println(static_cast<unsigned>(gCalLock.extensionsRemaining()));
    return;
  }
  if (strcmp(line, "CAL_LOCK") == 0) {
    gCalLock.lock();
    gDraftZeroCaptureActive = false;
    gHumanConfirmedBulbOffForZeroCal = false;
    gSessionCalZeroDone = false;
    gSessionCalVoltDone = false;
    gSessionCalCurrDone = false;
    Serial.println("OK:CAL_LOCK=LOCKED,draftDiscarded=true");
    return;
  }
  if (strcmp(line, "CAL_ZERO") == 0) {
    Serial.println("ERR:HUMAN_BULB_OFF_CONFIRMATION_REQUIRED_USE_CAL_ZERO_CONFIRM_OFF");
    return;
  }
  if (strcmp(line, "CAL_ZERO CONFIRM_OFF") == 0) {
    if (!gCalLock.isUnlocked(millis())) {
      Serial.println("ERR:CALIBRATION_LOCKED_USE_CAL_UNLOCK_CONFIRM_MAINTENANCE");
      return;
    }
    if (!lg22::isBulbSafelyOffForZeroCalibration(
            gLatestStableAmbient, gLatestLdrTransitioning, gLatestElectricalSettling, true)) {
      Serial.println("ERR:LDR_NOT_SETTLED_DAYLIGHT_CONFIRM_RELAY_AND_BULB_OFF");
      return;
    }
    gBootZeroAccum.reset();
    gDraftZeroCaptureActive = true;
    gHumanConfirmedBulbOffForZeroCal = true;
    gSessionCalZeroDone = false;
    Serial.println("OK:CAL_ZERO_DRAFT_STARTED_HUMAN_CONFIRMED_BULB_OFF");
    return;
  }
  if (strncmp(line, "CAL_VOLT ", 9) == 0) {
    if (!gCalLock.isUnlocked(millis())) {
      Serial.println("ERR:CALIBRATION_LOCKED_USE_CAL_UNLOCK_CONFIRM_MAINTENANCE");
      return;
    }
    const float mmV = strtof(line + 9, nullptr);
    float newRatio = 0.0f;
    if (!gHasMeasured ||
        !lg22::computeCalibratedDividerRatio(mmV, gLastVoltageAdcAvg, gCalLock.draft(), newRatio)) {
      Serial.println("ERR:CAL_VOLT_INVALID_OR_NO_SAMPLE");
      return;
    }
    gCalLock.markVoltDone(newRatio);
    gSessionCalVoltDone = true;
    Serial.print("OK:CAL_VOLT_DRAFT_RATIO=");
    Serial.println(newRatio, 4);
    return;
  }
  if (strncmp(line, "CAL_CURR ", 9) == 0) {
    if (!gCalLock.isUnlocked(millis())) {
      Serial.println("ERR:CALIBRATION_LOCKED_USE_CAL_UNLOCK_CONFIRM_MAINTENANCE");
      return;
    }
    if (gLatestStableAmbient != 1 || gLatestLdrTransitioning || gLatestElectricalSettling) {
      Serial.println("ERR:BULB_MUST_BE_ON_AND_SETTLED_COVER_LDR");
      return;
    }
    if (!gCalLock.hasDraftZero()) {
      Serial.println("ERR:RUN_CAL_ZERO_WITH_BULB_OFF_FIRST");
      return;
    }
    const float mmA = strtof(line + 9, nullptr);
    float newSens = 0.0f;
    if (!gHasMeasured ||
        !lg22::computeCalibratedAcsSensitivityMvPerA(
            mmA, gLastCurrentAdcAvg, gCalLock.draft().acs712ZeroMv, gCalLock.draft(), newSens)) {
      Serial.println("ERR:CAL_CURR_INVALID_OR_NO_DELTA");
      return;
    }
    gCalLock.markCurrDone(newSens);
    gSessionCalCurrDone = true;
    Serial.print("OK:CAL_CURR_DRAFT_SENS_MVA=");
    Serial.println(newSens, 3);
    return;
  }
  if (strcmp(line, "SAVE_CAL") == 0) {
    if (!gCalLock.isUnlocked(millis())) {
      Serial.println("ERR:CALIBRATION_LOCKED_USE_CAL_UNLOCK_CONFIRM_MAINTENANCE");
      return;
    }
    if (!gCalLock.isDraftComplete()) {
      Serial.println("ERR:COMPLETE_CAL_ZERO_CAL_VOLT_AND_CAL_CURR_BEFORE_SAVE_CAL");
      return;
    }
    lg22::NodeProfile candidate = gProfile;
    candidate.calibration = gCalLock.draft();
    candidate.calibration.benchVerified = true;
    if (lg22::saveVerifiedCalibration(gNvsStore, candidate)) {
      // Atomic read-back verification from NVS before updating active RAM profile
      lg22::NodeProfile reloaded = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
      lg22::PrivateRuntimeConfig reloadedCfg{};
      lg22::loadPrivateRuntimeConfig(gNvsStore, reloaded, reloadedCfg);
      if (reloadedCfg.hasVerifiedCalibration && reloaded.calibration.benchVerified) {
        gProfile = reloaded;
        gPrivateConfig = reloadedCfg;
        gBootZeroCalibrated = true;
        applyLoadedRuntimeControls();
        gCalLock.lock();
        gDraftZeroCaptureActive = false;
        gSessionCalZeroDone = false;
        gSessionCalVoltDone = false;
        gSessionCalCurrDone = false;
        Serial.println("OK:CALIBRATION_SAVED_BENCH_VERIFIED=true,calLock=LOCKED");
      } else {
        gCalLock.lock();
        Serial.println("ERR:SAVE_CAL_NVS_VERIFY_FAILED");
      }
    } else {
      Serial.println("ERR:SAVE_CAL_NVS_FAILED");
    }
    return;
  }
  if (strcmp(line, "RELOAD_CFG") == 0) {
    gProfile = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
    lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
    applyLoadedRuntimeControls();
    printStatusBanner();
    return;
  }
  if (strcmp(line, "GPRS ARM") == 0 || strcmp(line, "GPRS DISARM") == 0 ||
      strcmp(line, "SMS ARM") == 0 || strcmp(line, "SMS DISARM") == 0) {
    const bool arming = (strcmp(line, "GPRS ARM") == 0 || strcmp(line, "SMS ARM") == 0);
    if (arming && gCalLock.isUnlocked(millis())) {
      Serial.println("ERR:CALIBRATION_UNLOCKED_LOCK_BEFORE_ARMING");
      return;
    }
    if (strncmp(line, "GPRS ", 5) == 0) gNvsStore.writeBool("flag_gprs", arming);
    else gNvsStore.writeBool("flag_sms", arming);
    lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
    applyLoadedRuntimeControls();
    printStatusBanner();
    return;
  }
  if (strncmp(line, "SET_FLAG ", 9) == 0) {
    const char *arg = line + 9;
    if (strcmp(arg, "DIAG 1") == 0 || strcmp(arg, "DIAG 0") == 0) {
      gNvsStore.writeBool("flag_diag", arg[5] == '1');
    } else if (strcmp(arg, "SMS 1") == 0 || strcmp(arg, "SMS 0") == 0) {
      if (arg[4] == '1' && gCalLock.isUnlocked(millis())) {
        Serial.println("ERR:CALIBRATION_UNLOCKED_LOCK_BEFORE_ARMING");
        return;
      }
      gNvsStore.writeBool("flag_sms", arg[4] == '1');
    } else if (strcmp(arg, "GPRS 1") == 0 || strcmp(arg, "GPRS 0") == 0) {
      if (arg[5] == '1' && gCalLock.isUnlocked(millis())) {
        Serial.println("ERR:CALIBRATION_UNLOCKED_LOCK_BEFORE_ARMING");
        return;
      }
      gNvsStore.writeBool("flag_gprs", arg[5] == '1');
    } else {
      Serial.println("ERR:UNKNOWN_FLAG");
      return;
    }
    lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
    applyLoadedRuntimeControls();
    printStatusBanner();
    return;
  }
  Serial.println("ERR:UNKNOWN_CMD");
}

void pollSerialConsole() {
  while (Serial.available() > 0) {
    const int c = Serial.read();
    if (c < 0) break;
    if (c == '\r' || c == '\n') {
      if (gSerialLineLen > 0) {
        gSerialLineBuf[gSerialLineLen] = 0;
        handleSerialCommand(gSerialLineBuf);
        gSerialLineLen = 0;
      }
    } else if (gSerialLineLen + 1 < sizeof(gSerialLineBuf)) {
      gSerialLineBuf[gSerialLineLen++] = static_cast<char>(c);
    }
  }
}

} // namespace

void setup() {
  Serial.begin(115200);
  delay(50);

  // Load private runtime configuration & independent stage flags from NVS ("lg22_cfg").
  lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);

  const lg22::ProfileStatus status = lg22::validateHardwareProfile(gProfile);
  if (status != lg22::ProfileStatus::OK) {
    gHardwareValid = false;
    Serial.print("PHASE22D_BOOT_BLOCKED:");
    Serial.println(lg22::profileStatusText(status));
    return;
  }

  analogReadResolution(12);
  // Explicit ADC_11db attenuation (150..2450 mV linear zone on ESP32-D0WD-V3):
  // covers GPIO34 (~2.40 V @ 12 V supply) and GPIO35 (~833.3 mV zero, 525..1142 mV over +/-5 A
  // with physical 20k/10k divider) without clipping during cold-filament turn-on inrush.
  analogSetPinAttenuation(gProfile.pins.voltageAdcPin, ADC_11db);
  analogSetPinAttenuation(gProfile.pins.currentAdcPin, ADC_11db);
  pinMode(gProfile.pins.voltageAdcPin, INPUT);
  pinMode(gProfile.pins.currentAdcPin, INPUT);
  pinMode(gProfile.pins.ldrDigitalPin, INPUT);

  // HARDWARE_LDR_CONTROL mode on Node 1: relay IN is wired directly to LDR DO; GPIO26 is left unused.
  gRelay.begin(
      gProfile.relayControlMode,
      gProfile.relayPolarity,
      gProfile.relayPolarityVerified,
      gRelayHw);

  const uint8_t rawPin = digitalRead(gProfile.pins.ldrDigitalPin) == HIGH ? 1 : 0;
  const uint8_t initialAmbient =
      gProfile.calibration.ldrNightIsHigh ? rawPin : static_cast<uint8_t>(1 - rawPin);
  gLdr.begin(
      initialAmbient,
      millis(),
      gProfile.calibration.ldrDebounceMs,
      gProfile.calibration.electricalSettlingMs);
  gFaultMonitor.reset(lg22::StreetlightStatus::DAYLIGHT);

  // Non-blocking incremental accumulators.
  // If physically verified calibration was loaded from NVS, reuse saved bulb-OFF zero immediately
  // so night-time reboots do not block waiting for daylight; otherwise require bulb-OFF zero cal.
  gBootZeroAccum.configure(gProfile.calibration.zeroCalibSamples);
  gCurrentAccum.configure(gProfile.calibration.currentReadSamples);
  gBootZeroCalibrated = !gProfile.calibration.dynamicBootZeroCalib || gPrivateConfig.hasVerifiedCalibration;

  gUtcClock.reset();
  gClockBootstrapBackoff.reset();
  gNode1UploadCadence.reset();
  applyLoadedRuntimeControls();
  gModemDriver.beginUart(gProfile);
  gHardwareValid = true;

  printStartupBanner();
  printStatusBanner();
}

void loop() {
  if (!gHardwareValid) {
    delay(250);
    return;
  }

  // 1. Always monitor GPIO27 LDR DO + optical debounce + 1500ms electrical settling FIRST.
  serviceLocalLdrAndRelay();
  pollSerialConsole();
  const uint32_t nowMs = millis();
  gUtcClock.service(nowMs);
  gNode1UploadCadence.service(nowMs);
  if (gCalLock.service(nowMs)) {
    gDraftZeroCaptureActive = false;
    gHumanConfirmedBulbOffForZeroCal = false;
    gSessionCalZeroDone = false;
    gSessionCalVoltDone = false;
    gSessionCalCurrDone = false;
    Serial.println("INFO:CAL_LOCK=AUTO_RELOCKED_TIMEOUT");
  }

  // 2. Human-confirmed bulb-OFF guarded non-blocking zero-calibration (20 samples/slice).
  // When unlocked in maintenance mode, writes strictly to isolated gCalLock.draft() so live RAM stays untouched!
  if (gDraftZeroCaptureActive && gCalLock.isUnlocked(nowMs)) {
    if (!lg22::isBulbSafelyOffForZeroCalibration(
            gLatestStableAmbient, gLatestLdrTransitioning, gLatestElectricalSettling, gHumanConfirmedBulbOffForZeroCal)) {
      gBootZeroAccum.reset();
      gDraftZeroCaptureActive = false;
      gHumanConfirmedBulbOffForZeroCal = false;
      Serial.println("ERR:CAL_ZERO_DRAFT_ABORTED_LDR_MOVED");
    } else {
      float zeroAvg = 0.0f;
      for (uint16_t i = 0; i < ADC_SLICE_SAMPLES; ++i) {
        const uint16_t raw = static_cast<uint16_t>(analogRead(gProfile.pins.currentAdcPin));
        if (gBootZeroAccum.pushSample(raw, zeroAvg)) {
          float calibratedMv = 0.0f;
          if (lg22::computeBootZeroMv(zeroAvg, gCalLock.draft(), calibratedMv)) {
            gCalLock.markZeroDone(calibratedMv);
            gSessionCalZeroDone = true;
            Serial.print("OK:ZERO_CAL_DRAFT_DONE_MV=");
            Serial.println(calibratedMv, 2);
          }
          gDraftZeroCaptureActive = false;
          gHumanConfirmedBulbOffForZeroCal = false;
          break;
        }
      }
    }
  }
  if (!gBootZeroCalibrated) {
    if (!lg22::isBulbSafelyOffForZeroCalibration(
            gLatestStableAmbient,
            gLatestLdrTransitioning,
            gLatestElectricalSettling,
            gHumanConfirmedBulbOffForZeroCal)) {
      gBootZeroAccum.reset();
      gHumanConfirmedBulbOffForZeroCal = false;
      if (uint32_t(nowMs - gLastMonitorPrintMs) >= 1000) {
        gLastMonitorPrintMs = nowMs;
        printLegacyMonitorLine(gFaultMonitor.status(), false);
      }
      if (uint32_t(nowMs - gLastZeroWaitLogMs) >= 5000) {
        gLastZeroWaitLogMs = nowMs;
        Serial.println("PHASE22D_ZERO_CAL_WAIT:confirm_bulb_OFF_visually_and_by_meter_then_send_CAL_ZERO_CONFIRM_OFF");
      }
      serviceRawAdcDiagnostics(nowMs);
      servicePeriodicEngineeringPreview(nowMs);
      delay(gProfile.timing.loopYieldMs);
      return;
    }
    float zeroAvg = 0.0f;
    for (uint16_t i = 0; i < ADC_SLICE_SAMPLES; ++i) {
      const uint16_t raw = static_cast<uint16_t>(analogRead(gProfile.pins.currentAdcPin));
      if (gBootZeroAccum.pushSample(raw, zeroAvg)) {
        float calibratedMv = 0.0f;
        if (lg22::computeBootZeroMv(zeroAvg, gProfile.calibration, calibratedMv)) {
          gProfile.calibration.acs712ZeroMv = calibratedMv;
          gBootZeroCalibrated = true;
          gHumanConfirmedBulbOffForZeroCal = false;
          gSessionCalZeroDone = true;
          Serial.print("OK:ZERO_CAL_DONE_MV=");
          Serial.println(calibratedMv, 2);
        }
        break;
      }
    }
    serviceLocalLdrAndRelay();
    delay(gProfile.timing.loopYieldMs);
    return;
  }

  // 3. Non-blocking incremental 300-sample ACS712 current slice (20 samples/tick).
  float currentAdcAvg = 0.0f;
  bool windowComplete = false;
  for (uint16_t i = 0; i < ADC_SLICE_SAMPLES; ++i) {
    const uint16_t raw = static_cast<uint16_t>(analogRead(gProfile.pins.currentAdcPin));
    if (gCurrentAccum.pushSample(raw, currentAdcAvg)) {
      windowComplete = true;
      break;
    }
  }

  // 4. Advance non-blocking SIM800L SMS state machine by one bounded step (Stage 2 independent).
  if (gPrivateConfig.isSmsStageReady()) {
    gSmsController.tick(nowMs, gUartArbitrator, gModemDriver, &gKeepAlive);
    lg22::SmsDispatchOutcome smsOut{};
    if (gSmsController.consumeLastOutcome(smsOut)) {
      Serial.print("SMS_ALERT:ok=");
      Serial.print(smsOut.ok ? "YES" : "NO");
      Serial.print(",mr=");
      Serial.print(smsOut.messageRef);
      Serial.print(",daily=");
      Serial.print(smsOut.dailyCount);
      Serial.print("/");
      Serial.print(smsOut.dailyCap);
      Serial.print(",err=");
      Serial.println(lg22::modemStatusName(smsOut.status));
      if (gProfile.slot >= 1 && gProfile.slot <= 4 &&
          smsOut.status != lg22::ModemStatus::DISARMED &&
          smsOut.status != lg22::ModemStatus::UART_BUSY &&
          smsOut.status != lg22::ModemStatus::SMS_RATE_LIMITED &&
          smsOut.status != lg22::ModemStatus::SMS_DAILY_CAP_REACHED) {
        gNode1UploadCadence.recordModemQuiet(millis());
      }
    }
  }

  if (windowComplete) {
    const float vAdc = readMedianVoltageAdc();
    gLastVoltageAdcAvg = vAdc;
    gLastCurrentAdcAvg = currentAdcAvg;

    lg22::RawSensorInput raw{vAdc, currentAdcAvg, gLatestStableAmbient};
    lg22::MeasuredTelemetry measured{};
    if (lg22::acquireAndValidate(gProfile.calibration, raw, measured) == lg22::SensorError::OK) {
      gLastMeasured = measured;
      gHasMeasured = true;

      // 5. Evaluate 4-state fault status (holding status during 2000ms debounce + 1500ms settling).
      const lg22::StreetlightStatus prevStatus = gFaultMonitor.status();
      const lg22::StreetlightStatus st = gFaultMonitor.evaluate(
          gLatestStableAmbient,
          gLatestLdrTransitioning,
          measured,
          gProfile.calibration,
          gLatestElectricalSettling);
      gFaultMonitor.processTransition(
          st, measured, gPrivateConfig.isSmsStageReady() && !gCalLock.isUnlockedReadOnly(), &gSmsEnqueueAdapter, gProfile.sid);

      // Legacy single-line Serial Monitor output at controlled 1000 ms interval (zero UART flood).
      if (uint32_t(nowMs - gLastMonitorPrintMs) >= 1000) {
        gLastMonitorPrintMs = nowMs;
        printLegacyMonitorLine(st, true);
      }

      if (st != prevStatus) {
        Serial.println();
        Serial.print("STATUS CHANGED: ");
        Serial.print(lg22::streetlightStatusName(prevStatus));
        Serial.print(" -> ");
        Serial.println(lg22::streetlightStatusName(st));
        Serial.println();
      }

      // Independent Stage 1 Serial diagnostics output (every 1000 ms when DIAG ON).
      if (gPrivateConfig.flags.localDiagnosticsEnabled && uint32_t(nowMs - gLastDiagPrintMs) >= 1000) {
        gLastDiagPrintMs = nowMs;
        const float iAdcMv =
            (currentAdcAvg / static_cast<float>(gProfile.calibration.adcMaxCounts)) *
            gProfile.calibration.adcReferenceVolts * 1000.0f;
        Serial.print("DIAG:vRaw=");
        Serial.print(vAdc, 1);
        Serial.print(",iRaw=");
        Serial.print(currentAdcAvg, 1);
        Serial.print(",iMv=");
        Serial.print(iAdcMv, 1);
        Serial.print(",V=");
        Serial.print(static_cast<float>(measured.centiVolts) / 100.0f, 2);
        Serial.print(",I=");
        Serial.print(static_cast<float>(measured.milliAmps) / 1000.0f, 3);
        Serial.print(",W=");
        Serial.print(static_cast<float>(measured.centiWatts) / 100.0f, 2);
        Serial.print(",LDR=");
        Serial.print(gLatestStableAmbient);
        Serial.print(",settling=");
        Serial.print((gLatestLdrTransitioning || gLatestElectricalSettling) ? 1 : 0);
        Serial.print(",status=");
        Serial.println(lg22::streetlightStatusName(st));
      }

      // 6. Stage 3 independent GPRS upload (armed ONLY when flag_gprs + key + endpoint + benchVerified + calLock=LOCKED).
      if (gProfile.slot >= 1 && gProfile.slot <= 4) {
        const uint32_t attemptMs = millis();
        if (gPrivateConfig.isGprsStageReady(gProfile) && gBootZeroCalibrated &&
            !gCalLock.isUnlockedReadOnly() &&
            !gEngineeringPreviewEnabled &&
            gUartArbitrator.owner() == lg22::UartOwner::NONE &&
            gNode1UploadCadence.due(attemptMs) &&
            (gUtcClock.isSynchronized(attemptMs) || gClockBootstrapBackoff.canAttempt(attemptMs))) {
          (void)executeOneProductionTelemetryTransmission(&measured);
        }
      } else if (gPrivateConfig.isGprsStageReady(gProfile) && gUploader.canAttemptNow(nowMs)) {
        uint32_t uploadNowMs = nowMs;
        char isoUtc[25]{};
        bool hasTrustedUtc = gUtcClock.nowIsoUtc(uploadNowMs, isoUtc);
        if (!hasTrustedUtc && gClockBootstrapBackoff.canAttempt(uploadNowMs)) {
          const lg22::ModemStatus bootSt = lg22::bootstrapUtcClockFromModem(
              gModemDriver, gUartArbitrator, gUtcClock, uploadNowMs, &gKeepAlive, gProfile.cellularApn);
          uploadNowMs = millis();
          gClockBootstrapBackoff.recordResult(bootSt, uploadNowMs);
          hasTrustedUtc = gUtcClock.nowIsoUtc(uploadNowMs, isoUtc);
        }
        char readingId[40]{};
        char nonceHex[33]{};
        char reqIdHex[33]{};
        createReadingId(uploadNowMs, readingId);
        randomHex32(nonceHex);
        randomHex32(reqIdHex);
        gUploader.tryUploadSample(
            gProfile, gPrivateConfig.endpoint, gPrivateConfig.hmacKey, measured,
            hasTrustedUtc ? isoUtc : "",
            readingId,
            nonceHex,
            reqIdHex,
            uploadNowMs, gCrypto, gGprsSink);
      }
    }
  }

  serviceRawAdcDiagnostics(nowMs);
  servicePeriodicEngineeringPreview(nowMs);
  delay(gProfile.timing.loopYieldMs);
}
