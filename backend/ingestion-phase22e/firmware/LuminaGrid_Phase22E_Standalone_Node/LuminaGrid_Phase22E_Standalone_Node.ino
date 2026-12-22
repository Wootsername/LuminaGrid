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

#if defined(ESP_SSLCLIENT_VERSION_MAJOR)
#if ESP_SSLCLIENT_VERSION_MAJOR != 3 || ESP_SSLCLIENT_VERSION_MINOR != 1 || ESP_SSLCLIENT_VERSION_PATCH != 3
#error "Pin reviewed ESP_SSLClient 3.1.3"
#endif
#endif
#if defined(SSLCLIENT_INSECURE_ONLY) || defined(TINY_GSM_SSL_CLIENT_AUTHENTICATION) || defined(TINY_GSM_DEBUG)
#error "CA validation and silent plain TCP transport required"
#endif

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
    return n > 0 && n < outCap;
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

class Esp32Sim800lDriver : public lg22::Sim800lModemDriver {
  HardwareSerial &serial_;
  TinyGsm modem_;
  TinyGsmClient tcpClient_;
  ESP_SSLClient sslClient_;
  bssl::X509List trustAnchors_;
  bool uartInitialized_ = false;
  bool trustInitialized_ = false;
  bool rngEnabled_ = false;

  void drainRx() {
    while (serial_.available()) serial_.read();
  }

  bool transactAt(
      const char *cmd,
      const char *requiredToken,
      char *captureBuf,
      size_t captureCap,
      uint32_t timeoutMs,
      lg22::LocalControlKeepAlive *keepAlive) {
    if (!uartInitialized_) return false;
    drainRx();
    if (cmd && cmd[0]) {
      serial_.print(cmd);
      serial_.print("\r\n");
    }
    if (captureBuf && captureCap > 0) captureBuf[0] = 0;
    size_t used = 0;
    const uint32_t start = millis();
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
        if (requiredToken && strstr(captureBuf, requiredToken)) {
          return true;
        }
      }
      if (keepAlive) keepAlive->onModemWaitSlice(millis());
      delay(2);
    }
    return false;
  }

  bool ensureVerifiedTrustAnchor(const lg8::Endpoint &endpoint, lg8::Crypto &crypto) {
    if (trustInitialized_) return ESP.getFreeHeap() >= 100000;
    if (!endpoint.valid() || ESP.getFreeHeap() < 100000) return false;
    if (!trustAnchors_.append(endpoint.rootPem) || trustAnchors_.getCount() != 1) return false;
    const auto *certs = trustAnchors_.getX509Certs();
    const auto *ta = trustAnchors_.getTrustAnchors();
    if (!certs || !certs[0].data || !ta || !(ta[0].flags & BR_X509_TA_CA)) return false;
    uint8_t digest[32]{};
    char hexDigest[65]{};
    if (!crypto.hash(certs[0].data, certs[0].data_len, digest)) return false;
    lg8::hex(digest, 32, hexDigest);
    if (strcmp(hexDigest, endpoint.rootSha256) != 0) return false;
    trustInitialized_ = true;
    return true;
  }

public:
  explicit Esp32Sim800lDriver(HardwareSerial &serial)
      : serial_(serial), modem_(serial_), tcpClient_(modem_, 0) {
    sslClient_.setClient(&tcpClient_);
  }

  void beginUart(const lg22::NodeProfile &profile) {
    if (lg22::validateHardwareProfile(profile) != lg22::ProfileStatus::OK) return;
    serial_.begin(profile.sim800Baud, SERIAL_8N1, profile.pins.sim800RxPin, profile.pins.sim800TxPin);
    serial_.setTimeout(100);
    uartInitialized_ = true;
  }

  lg22::ModemStatus checkSimReady(uint32_t /*nowMs*/, lg22::LocalControlKeepAlive *keepAlive) override {
    char buf[192]{};
    if (!transactAt("AT", "OK", buf, sizeof(buf), 1000, keepAlive)) return lg22::ModemStatus::AT_TIMEOUT;
    transactAt("ATE0", "OK", buf, sizeof(buf), 1000, keepAlive);
    if (!transactAt("AT+CPIN?", "+CPIN: READY", buf, sizeof(buf), 1500, keepAlive)) {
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
    if (!regHomeOrRoam) return lg22::ModemStatus::NOT_REGISTERED;

    if (transactAt("AT+CSQ", "OK", buf, sizeof(buf), 1000, keepAlive)) {
      const char *p = strstr(buf, "+CSQ:");
      int rssi = -1, ber = -1;
      if (p && sscanf(p + 5, " %d , %d", &rssi, &ber) == 2 && rssi >= 0 && rssi <= 31) {
        csqOut = rssi;
      }
    }
    if (csqOut <= 0 || csqOut == 99) return lg22::ModemStatus::LOW_SIGNAL;
    return lg22::ModemStatus::OK;
  }

  lg22::ModemStatus attachGprs(
      const char *apn, uint32_t /*nowMs*/, lg22::LocalControlKeepAlive *keepAlive) override {
    if (!apn || !apn[0]) return lg22::ModemStatus::APN_MISMATCH;
    if (keepAlive) keepAlive->onModemWaitSlice(millis());
    if (!modem_.isGprsConnected()) {
      if (!modem_.gprsConnect(apn, "", "")) {
        return lg22::ModemStatus::GPRS_ATTACH_FAILED;
      }
    }
    if (keepAlive) keepAlive->onModemWaitSlice(millis());
    return modem_.isGprsConnected() ? lg22::ModemStatus::OK : lg22::ModemStatus::GPRS_ATTACH_FAILED;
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

  lg22::ModemStatus connectVerifiedTls(
      const lg8::Endpoint &endpoint,
      uint32_t currentUtcEpoch,
      lg8::Crypto &crypto,
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    if (!ensureVerifiedTrustAnchor(endpoint, crypto)) {
      return lg22::ModemStatus::TLS_VERIFY_FAILED;
    }
    if (keepAlive) keepAlive->onModemWaitSlice(millis());
    tcpClient_.setTimeout(50);
    if (tcpClient_.connect(endpoint.host, 443, 15) != 1) {
      return lg22::ModemStatus::TCP_CONNECT_FAILED;
    }
    if (keepAlive) keepAlive->onModemWaitSlice(millis());

    useRealRandomGenerator(true);
    bootloader_random_enable();
    rngEnabled_ = true;

    sslClient_.setClient(&tcpClient_, true);
    sslClient_.setDebugLevel(0);
    sslClient_.setTrustAnchors(&trustAnchors_);
    sslClient_.setX509Time(currentUtcEpoch);
    sslClient_.setBufferSizes(16384, 16384);
    sslClient_.setTimeout(10);
    sslClient_.setHandshakeTimeout(30);
    if (!sslClient_.setSSLVersion(BR_TLS12, BR_TLS12)) {
      return lg22::ModemStatus::TLS_VERIFY_FAILED;
    }
    const bool ok = sslClient_.connect(endpoint.host, 443) == 1;
    if (keepAlive) keepAlive->onModemWaitSlice(millis());
    return ok ? lg22::ModemStatus::OK : lg22::ModemStatus::TLS_VERIFY_FAILED;
  }

  lg22::ModemStatus writeAndReadHttp(
      const char *wireRequest,
      size_t requestLen,
      lg8::HttpResponse &responseOut,
      uint32_t timeoutMs,
      uint32_t /*nowMs*/,
      lg22::LocalControlKeepAlive *keepAlive) override {
    const uint32_t start = millis();
    size_t sent = 0;
    while (sent < requestLen && uint32_t(millis() - start) < timeoutMs) {
      const size_t chunk = (requestLen - sent > 128) ? 128 : (requestLen - sent);
      const size_t n = sslClient_.write(reinterpret_cast<const uint8_t *>(wireRequest) + sent, chunk);
      if (keepAlive) keepAlive->onModemWaitSlice(millis());
      if (n == 0 || n > chunk) return lg22::ModemStatus::HTTP_WRITE_FAILED;
      sent += n;
    }
    if (sent != requestLen) return lg22::ModemStatus::HTTP_WRITE_FAILED;
    sslClient_.flush();

    const uint32_t readStart = millis();
    while (!responseOut.complete && !responseOut.invalid && uint32_t(millis() - readStart) < timeoutMs) {
      while (sslClient_.available() > 0 && !responseOut.complete && !responseOut.invalid) {
        const int c = sslClient_.read();
        if (c < 0) break;
        responseOut.feed(static_cast<char>(c));
      }
      if (keepAlive) keepAlive->onModemWaitSlice(millis());
      if (!responseOut.complete && !responseOut.invalid) delay(2);
    }
    return (responseOut.complete && !responseOut.invalid)
               ? lg22::ModemStatus::OK
               : lg22::ModemStatus::HTTP_READ_TIMEOUT;
  }

  void closeSession(uint32_t /*nowMs*/, lg22::LocalControlKeepAlive *keepAlive) override {
    sslClient_.stop();
    tcpClient_.stop(1000);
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
    if (!uartInitialized_ || !body) return lg22::ModemStatus::SMS_SEND_FAILED;
    drainRx();
    serial_.print(body);
    serial_.write(0x1A); // Ctrl-Z
    char buf[256]{};
    if (!transactAt("", "+CMGS:", buf, sizeof(buf), timeoutMs, keepAlive)) {
      return lg22::ModemStatus::SMS_SEND_FAILED;
    }
    return lg22::ModemStatus::OK;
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
lg22::IncrementalAdcAccumulator gVoltageAccum;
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
    return gSmsController.enqueueAlert(message);
  }
} gSmsEnqueueAdapter;

bool gHardwareValid = false;
uint8_t gLatestStableAmbient = 0;
bool gLatestLdrTransitioning = false;
bool gLatestElectricalSettling = false;
float gLastVoltagePinMv = 0.0f;
float gLastCurrentPinMv = 0.0f;
lg22::MeasuredTelemetry gLastMeasured{};
bool gHasMeasured = false;
uint32_t gLastDiagPrintMs = 0;

// Session physical calibration progress (all 3 required before SAVE_CAL marks benchVerified=true)
bool gSessionCalZeroDone = false;
bool gSessionCalVoltDone = false;
bool gSessionCalCurrDone = false;

char gSerialLineBuf[256]{};
size_t gSerialLineLen = 0;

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
    gVoltageAccum.reset();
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

void printStatusBanner() {
  Serial.print("PHASE22E_STATUS:node=");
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
  Serial.print(",gprs=");
  Serial.print(gPrivateConfig.isGprsStageReady(gProfile) ? "ARMED" : "DISARMED");
  Serial.print(",hmacKey=");
  Serial.print(gPrivateConfig.hasHmacKey ? "SET" : "UNSET");
  Serial.print(",endpoint=");
  Serial.print(gPrivateConfig.endpoint.valid() ? "VALID" : "UNSET");
  Serial.print(",calScheme=");
  Serial.print(lg22::CAL_ADC_SCHEME_ID);
  Serial.print(",legacyCalIgnored=");
  Serial.print(gPrivateConfig.rejectedLegacyCalibration ? "true" : "false");
  Serial.print(",benchVerified=");
  Serial.print(gProfile.calibration.benchVerified ? "true" : "false");
  Serial.print(",zeroCal=");
  Serial.print(gBootZeroCalibrated ? "DONE" : "WAIT_BULB_OFF");
  Serial.print(",vDiv=");
  Serial.print(gProfile.calibration.voltageDividerRatio, 4);
  Serial.print(",zeroMv=");
  Serial.print(gProfile.calibration.acs712ZeroMv, 2);
  Serial.print(",sensMvA=");
  Serial.println(gProfile.calibration.acs712SensitivityMvPerA, 3);
}

void handleSerialCommand(const char *line) {
  if (!line || !line[0]) return;

  if (strcmp(line, "STATUS") == 0) {
    printStatusBanner();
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
  if (strcmp(line, "CAL_ZERO") == 0) {
    Serial.println("ERR:HUMAN_BULB_OFF_CONFIRMATION_REQUIRED_USE_CAL_ZERO_CONFIRM_OFF");
    return;
  }
  if (strcmp(line, "CAL_ZERO CONFIRM_OFF") == 0) {
    if (!lg22::isBulbSafelyOffForZeroCalibration(
            gLatestStableAmbient, gLatestLdrTransitioning, gLatestElectricalSettling, true)) {
      Serial.println("ERR:LDR_NOT_SETTLED_DAYLIGHT_CONFIRM_RELAY_AND_BULB_OFF");
      return;
    }
    gBootZeroAccum.reset();
    gBootZeroCalibrated = false;
    gHumanConfirmedBulbOffForZeroCal = true;
    gSessionCalZeroDone = false;
    Serial.println("OK:CAL_ZERO_STARTED_HUMAN_CONFIRMED_BULB_OFF");
    return;
  }
  if (strncmp(line, "CAL_VOLT ", 9) == 0) {
    const float mmV = strtof(line + 9, nullptr);
    float newRatio = 0.0f;
    if (!gHasMeasured ||
        !lg22::computeCalibratedDividerRatio(mmV, gLastVoltagePinMv, gProfile.calibration, newRatio)) {
      Serial.println("ERR:CAL_VOLT_INVALID_OR_NO_SAMPLE");
      return;
    }
    gProfile.calibration.voltageDividerRatio = newRatio;
    gSessionCalVoltDone = true;
    Serial.print("OK:CAL_VOLT_RATIO=");
    Serial.println(newRatio, 4);
    return;
  }
  if (strncmp(line, "CAL_CURR ", 9) == 0) {
    if (gLatestStableAmbient != 1 || gLatestLdrTransitioning || gLatestElectricalSettling) {
      Serial.println("ERR:BULB_MUST_BE_ON_AND_SETTLED_COVER_LDR");
      return;
    }
    if (!gBootZeroCalibrated) {
      Serial.println("ERR:RUN_CAL_ZERO_WITH_BULB_OFF_FIRST");
      return;
    }
    const float mmA = strtof(line + 9, nullptr);
    float newSens = 0.0f;
    if (!gHasMeasured ||
        !lg22::computeCalibratedAcsSensitivityMvPerA(
            mmA, gLastCurrentPinMv, gProfile.calibration.acs712ZeroMv, gProfile.calibration, newSens)) {
      Serial.println("ERR:CAL_CURR_INVALID_OR_NO_DELTA");
      return;
    }
    gProfile.calibration.acs712SensitivityMvPerA = newSens;
    gSessionCalCurrDone = true;
    Serial.print("OK:CAL_CURR_SENS_MVA=");
    Serial.println(newSens, 3);
    return;
  }
  if (strcmp(line, "SAVE_CAL") == 0) {
    if (!gSessionCalZeroDone || !gSessionCalVoltDone || !gSessionCalCurrDone) {
      Serial.println("ERR:COMPLETE_CAL_ZERO_CAL_VOLT_AND_CAL_CURR_BEFORE_SAVE_CAL");
      return;
    }
    gProfile.calibration.benchVerified = true;
    if (lg22::saveVerifiedCalibration(gNvsStore, gProfile)) {
      gPrivateConfig.hasVerifiedCalibration = true;
      gPrivateConfig.rejectedLegacyCalibration = false;
      applyLoadedRuntimeControls();
      Serial.println("OK:CALIBRATION_SAVED_BENCH_VERIFIED=true");
    } else {
      gProfile.calibration.benchVerified = false;
      Serial.println("ERR:SAVE_CAL_NVS_FAILED");
    }
    return;
  }
  if (strcmp(line, "RELOAD_CFG") == 0) {
    gProfile = lg22::profileForSlot(LUMINAGRID_NODE_SLOT);
    lg22::loadPrivateRuntimeConfig(gNvsStore, gProfile, gPrivateConfig);
    gBootZeroCalibrated = !gProfile.calibration.dynamicBootZeroCalib || gPrivateConfig.hasVerifiedCalibration;
    if (!gPrivateConfig.hasVerifiedCalibration) {
      gSessionCalZeroDone = false;
      gSessionCalVoltDone = false;
      gSessionCalCurrDone = false;
      gHasMeasured = false;
    }
    applyLoadedRuntimeControls();
    printStatusBanner();
    return;
  }
  if (strncmp(line, "SET_FLAG ", 9) == 0) {
    const char *arg = line + 9;
    if (strcmp(arg, "DIAG 1") == 0 || strcmp(arg, "DIAG 0") == 0) {
      gNvsStore.writeBool("flag_diag", arg[5] == '1');
    } else if (strcmp(arg, "SMS 1") == 0 || strcmp(arg, "SMS 0") == 0) {
      gNvsStore.writeBool("flag_sms", arg[4] == '1');
    } else if (strcmp(arg, "GPRS 1") == 0 || strcmp(arg, "GPRS 0") == 0) {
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
    Serial.print("PHASE22E_BOOT_BLOCKED:");
    Serial.println(lg22::profileStatusText(status));
    return;
  }

  // Supported Arduino-ESP32 3.3.12 ADC calibration setup:
  // - analogSetAttenuation(ADC_11db) configures the unit-wide attenuation and ESP-IDF line-fitting
  //   calibration handle (using ESP32-D0WD-V3 factory eFuse Vref).
  // - Do NOT call pinMode(..., INPUT) on ADC pins after ADC init (avoids periman ADC bus detach).
  // - Warm up both ADC1 channels via analogReadMilliVolts() so oneshot & cali handles init cleanly.
  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);
  (void)analogReadMilliVolts(gProfile.pins.voltageAdcPin);
  (void)analogReadMilliVolts(gProfile.pins.currentAdcPin);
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

  // Non-blocking incremental calibrated-mV accumulators:
  // - gBootZeroAccum: 1000 calibrated mV samples on GPIO35 (20/slice)
  // - gCurrentAccum:  300 calibrated mV samples on GPIO35 (20/slice -> 15 slices)
  // - gVoltageAccum:  15 calibrated mV samples on GPIO34 (1/slice, synchronized with current window)
  // If physically verified calibration with matching CAL_ADC_SCHEME_ID was loaded from NVS, reuse
  // saved bulb-OFF zero immediately; legacy/unversioned NVS calibration is rejected fail-closed.
  gBootZeroAccum.configure(gProfile.calibration.zeroCalibSamples);
  gCurrentAccum.configure(gProfile.calibration.currentReadSamples);
  const uint16_t voltageWindowSamples = static_cast<uint16_t>(
      (gProfile.calibration.currentReadSamples + ADC_SLICE_SAMPLES - 1) / ADC_SLICE_SAMPLES);
  gVoltageAccum.configure(voltageWindowSamples > 0 ? voltageWindowSamples : 1);
  gBootZeroCalibrated = !gProfile.calibration.dynamicBootZeroCalib || gPrivateConfig.hasVerifiedCalibration;

  gUtcClock.reset();
  applyLoadedRuntimeControls();
  gModemDriver.beginUart(gProfile);
  gHardwareValid = true;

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

  // 2. Human-confirmed bulb-OFF guarded non-blocking zero-calibration (20 calibrated-mV samples/slice).
  // Never assume LDR == 0 alone guarantees the bulb is OFF; require explicit CAL_ZERO CONFIRM_OFF.
  if (!gBootZeroCalibrated) {
    if (!lg22::isBulbSafelyOffForZeroCalibration(
            gLatestStableAmbient,
            gLatestLdrTransitioning,
            gLatestElectricalSettling,
            gHumanConfirmedBulbOffForZeroCal)) {
      gBootZeroAccum.reset();
      gHumanConfirmedBulbOffForZeroCal = false;
      if (uint32_t(nowMs - gLastZeroWaitLogMs) >= 5000) {
        gLastZeroWaitLogMs = nowMs;
        Serial.println("PHASE22E_ZERO_CAL_WAIT:confirm_bulb_OFF_visually_and_by_meter_then_send_CAL_ZERO CONFIRM_OFF");
      }
      delay(gProfile.timing.loopYieldMs);
      return;
    }
    float zeroAvgMv = 0.0f;
    for (uint16_t i = 0; i < ADC_SLICE_SAMPLES; ++i) {
      const uint32_t sampleMv = analogReadMilliVolts(gProfile.pins.currentAdcPin);
      if (gBootZeroAccum.pushSample(sampleMv, zeroAvgMv)) {
        float calibratedMv = 0.0f;
        if (lg22::computeBootZeroMv(zeroAvgMv, gProfile.calibration, calibratedMv)) {
          gProfile.calibration.acs712ZeroMv = calibratedMv;
          gBootZeroCalibrated = true;
          gHumanConfirmedBulbOffForZeroCal = false;
          gSessionCalZeroDone = true;
          gCurrentAccum.reset();
          gVoltageAccum.reset();
          Serial.print("OK:ZERO_CAL_DONE_MV=");
          Serial.println(calibratedMv, 2);
        } else {
          gHumanConfirmedBulbOffForZeroCal = false;
          Serial.print("ERR:ZERO_CAL_SATURATED_OR_INVALID_MV=");
          Serial.println(zeroAvgMv, 2);
        }
        break;
      }
    }
    serviceLocalLdrAndRelay();
    delay(gProfile.timing.loopYieldMs);
    return;
  }

  // 3. Non-blocking synchronized calibrated-mV slices:
  //    20 GPIO35 current mV samples + 1 GPIO34 voltage mV sample per loop tick.
  float currentPinMvAvg = 0.0f;
  float voltagePinMvAvg = 0.0f;
  bool windowComplete = false;
  bool voltageWindowComplete = gVoltageAccum.pushSample(
      analogReadMilliVolts(gProfile.pins.voltageAdcPin), voltagePinMvAvg);
  for (uint16_t i = 0; i < ADC_SLICE_SAMPLES; ++i) {
    const uint32_t sampleMv = analogReadMilliVolts(gProfile.pins.currentAdcPin);
    if (gCurrentAccum.pushSample(sampleMv, currentPinMvAvg)) {
      windowComplete = true;
      break;
    }
  }

  // 4. Advance non-blocking SIM800L SMS state machine by one bounded step (Stage 2 independent).
  if (gPrivateConfig.isSmsStageReady()) {
    gSmsController.tick(nowMs, gUartArbitrator, gModemDriver, &gKeepAlive);
  }

  if (windowComplete) {
    const float vPinMv = voltageWindowComplete
        ? voltagePinMvAvg
        : (gVoltageAccum.hasValue()
               ? gVoltageAccum.lastAverage()
               : static_cast<float>(analogReadMilliVolts(gProfile.pins.voltageAdcPin)));
    gLastVoltagePinMv = vPinMv;
    gLastCurrentPinMv = currentPinMvAvg;

    lg22::RawSensorInput raw{vPinMv, currentPinMvAvg, gLatestStableAmbient};
    lg22::MeasuredTelemetry measured{};
    const lg22::SensorError sensorErr = lg22::acquireAndValidate(gProfile.calibration, raw, measured);
    if (sensorErr == lg22::SensorError::OK) {
      gLastMeasured = measured;
      gHasMeasured = true;

      // 5. Evaluate 4-state fault status (holding status during 2000ms debounce + 1500ms settling).
      const lg22::StreetlightStatus st = gFaultMonitor.evaluate(
          gLatestStableAmbient,
          gLatestLdrTransitioning,
          measured,
          gProfile.calibration,
          gLatestElectricalSettling);
      gFaultMonitor.processTransition(
          st, measured, gPrivateConfig.isSmsStageReady(), &gSmsEnqueueAdapter);

      // Independent Stage 1 Serial diagnostics output (every 1000 ms when DIAG ON, calibrated mV).
      if (gPrivateConfig.flags.localDiagnosticsEnabled && uint32_t(nowMs - gLastDiagPrintMs) >= 1000) {
        gLastDiagPrintMs = nowMs;
        Serial.print("DIAG:vPinMv=");
        Serial.print(vPinMv, 1);
        Serial.print(",iPinMv=");
        Serial.print(currentPinMvAvg, 1);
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

      // 6. Stage 3 independent GPRS upload (armed ONLY when flag_gprs + key + endpoint + benchVerified).
      if (gPrivateConfig.isGprsStageReady(gProfile) && gUploader.canAttemptNow(nowMs)) {
        char isoUtc[25]{};
        const bool hasTrustedUtc = gUtcClock.nowIsoUtc(nowMs, isoUtc);
        char readingId[40]{};
        char nonceHex[33]{};
        char reqIdHex[33]{};
        createReadingId(nowMs, readingId);
        randomHex32(nonceHex);
        randomHex32(reqIdHex);
        gUploader.tryUploadSample(
            gProfile, gPrivateConfig.endpoint, gPrivateConfig.hmacKey, measured,
            hasTrustedUtc ? isoUtc : "",
            readingId,
            nonceHex,
            reqIdHex,
            nowMs, gCrypto, gGprsSink);
      }
    } else if (gPrivateConfig.flags.localDiagnosticsEnabled && uint32_t(nowMs - gLastDiagPrintMs) >= 1000) {
      gLastDiagPrintMs = nowMs;
      Serial.print("DIAG_ERR:code=");
      Serial.print(static_cast<unsigned>(sensorErr));
      Serial.print(",vPinMv=");
      Serial.print(vPinMv, 1);
      Serial.print(",iPinMv=");
      Serial.println(currentPinMvAvg, 1);
    }
  }

  delay(gProfile.timing.loopYieldMs);
}
