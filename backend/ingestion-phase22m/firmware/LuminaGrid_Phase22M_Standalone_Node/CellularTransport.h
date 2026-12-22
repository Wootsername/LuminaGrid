#pragma once
// Phase 22B: Complete Standalone SIM800L GPRS + BearSSL TLS 1.2 + UTC Clock + Non-Blocking SMS
// Transport Coordinator (DEFAULT-DISABLED / OFFLINE-VERIFIED).
//
// KEY GUARANTEES:
// 1. Default-disabled: both GPRS telemetry and SMS transmission ship DISARMED (armed = false)
//    with ZERO hardcoded endpoints, ZERO Firebase URLs, ZERO keys, and ZERO phone numbers.
// 2. Cooperative responsiveness: every modem wait/step invokes LocalControlKeepAlive so
//    local digital-LDR sampling and GPIO26 relay control remain responsive even during SIM
//    registration failure, GPRS attach, TLS failure, HTTP timeout, or SMS transmission.
// 3. Trustworthy UTC time only: parses SIM800L NITZ (+CCLK) or verified HTTPS server UTC epoch
//    within [2026-01-01, 2031-01-01). NEVER emits uptime-* timestamps; fails closed when
//    trusted time is unavailable or stale.
// 4. Shared UART2 arbitration: coordinates GPRS TCP/TLS and AT+CMGF/AT+CMGS SMS on GPIO16/17
//    so SMS and GPRS never collide on the SIM800L UART.

#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include "NodeProfiles.h"
#include "SensorCalibration.h"
#include "ClientCore.h"

namespace lg22 {

// Plausible UTC window: 2026-01-01T00:00:00Z .. 2031-01-01T00:00:00Z (exclusive)
constexpr uint32_t UTC_EPOCH_MIN = 1767225600UL;
constexpr uint32_t UTC_EPOCH_MAX = 1924992000UL;
constexpr uint32_t DEFAULT_CLOCK_MAX_AGE_MS = 3600000UL; // 1 hour max without refresh

class LocalControlKeepAlive {
public:
  virtual void onModemWaitSlice(uint32_t nowMs) = 0;
  virtual ~LocalControlKeepAlive() {}
};

// Pure portable civil-date <-> UTC epoch helpers (no OS timezone dependency).
inline bool isLeapYear(unsigned y) {
  return (y % 4U == 0U) && ((y % 100U != 0U) || (y % 400U == 0U));
}

inline unsigned daysInMonth(unsigned y, unsigned m) {
  static const unsigned kDays[12] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
  if (m < 1U || m > 12U) return 0U;
  return kDays[m - 1U] + (m == 2U && isLeapYear(y) ? 1U : 0U);
}

inline bool civilToEpochUtc(
    unsigned year, unsigned month, unsigned day,
    unsigned hour, unsigned minute, unsigned second,
    int64_t &epochOut) {
  if (year < 1970U || year > 2099U || month < 1U || month > 12U) return false;
  const unsigned dim = daysInMonth(year, month);
  if (day < 1U || day > dim || hour > 23U || minute > 59U || second > 59U) return false;
  uint64_t days = 0;
  for (unsigned y = 1970U; y < year; ++y) {
    days += isLeapYear(y) ? 366ULL : 365ULL;
  }
  for (unsigned m = 1U; m < month; ++m) {
    days += daysInMonth(year, m);
  }
  days += (day - 1U);
  epochOut = static_cast<int64_t>(days * 86400ULL + hour * 3600ULL + minute * 60ULL + second);
  return true;
}

inline bool epochUtcToIso(uint32_t epoch, char out[25]) {
  if (!out || epoch < UTC_EPOCH_MIN || epoch >= UTC_EPOCH_MAX) return false;
  uint32_t rem = epoch;
  const unsigned second = rem % 60U; rem /= 60U;
  const unsigned minute = rem % 60U; rem /= 60U;
  const unsigned hour = rem % 24U;   rem /= 24U;

  unsigned year = 1970U;
  for (;;) {
    const unsigned diy = isLeapYear(year) ? 366U : 365U;
    if (rem < diy) break;
    rem -= diy;
    ++year;
  }
  unsigned month = 1U;
  for (; month <= 12U; ++month) {
    const unsigned dim = daysInMonth(year, month);
    if (rem < dim) break;
    rem -= dim;
  }
  const unsigned day = rem + 1U;
  const int n = snprintf(
      out, 25, "%04u-%02u-%02uT%02u:%02u:%02u.000Z",
      year, month, day, hour, minute, second);
  return n == 24 && lg7::utc(out);
}

// Safe UTC clock synchronizer (Task 3):
// Accepts verified SIM800L NITZ (+CCLK: "YY/MM/DD,HH:MM:SS+-ZZ") or approved HTTPS server epoch.
// Rejects uninitialized modem clocks (e.g. 04/01/01) and NEVER emits uptime-* timestamps.
class UtcClockSynchronizer {
  uint32_t baseUtcEpoch_ = 0;
  uint32_t syncedAtMs_ = 0;
  uint32_t maxAgeMs_ = DEFAULT_CLOCK_MAX_AGE_MS;
  bool synchronized_ = false;

public:
  void reset(uint32_t maxAgeMs = DEFAULT_CLOCK_MAX_AGE_MS) {
    baseUtcEpoch_ = 0;
    syncedAtMs_ = 0;
    maxAgeMs_ = maxAgeMs;
    synchronized_ = false;
  }

  bool syncFromVerifiedEpoch(uint32_t utcEpoch, uint32_t nowMs) {
    if (utcEpoch < UTC_EPOCH_MIN || utcEpoch >= UTC_EPOCH_MAX) {
      return false;
    }
    baseUtcEpoch_ = utcEpoch;
    syncedAtMs_ = nowMs;
    synchronized_ = true;
    return true;
  }

  // Parses SIM800L AT+CCLK? response, e.g. +CCLK: "26/11/21,11:30:00+32" (UTC+8 -> +32 quarter-hours).
  bool syncFromSim800Cclk(const char *rawLine, uint32_t nowMs) {
    if (!rawLine) return false;
    const char *q1 = strchr(rawLine, '"');
    const char *start = q1 ? (q1 + 1) : rawLine;
    if (strlen(start) < 17) return false;
    if (!lg7::digits(start, 0, 2) || start[2] != '/' ||
        !lg7::digits(start, 3, 2) || start[5] != '/' ||
        !lg7::digits(start, 6, 2) || start[8] != ',' ||
        !lg7::digits(start, 9, 2) || start[11] != ':' ||
        !lg7::digits(start, 12, 2) || start[14] != ':' ||
        !lg7::digits(start, 15, 2)) {
      return false;
    }
    const unsigned yy = lg7::decimal(start, 0, 2);
    const unsigned mm = lg7::decimal(start, 3, 2);
    const unsigned dd = lg7::decimal(start, 6, 2);
    const unsigned hh = lg7::decimal(start, 9, 2);
    const unsigned mi = lg7::decimal(start, 12, 2);
    const unsigned ss = lg7::decimal(start, 15, 2);

    int tzQuarters = 0;
    if (start[17] == '+' || start[17] == '-') {
      if (!lg7::digits(start, 18, 2)) return false;
      const int mag = static_cast<int>(lg7::decimal(start, 18, 2));
      if (mag > 56) return false;
      tzQuarters = (start[17] == '-') ? -mag : mag;
    }

    int64_t localEpoch = 0;
    if (!civilToEpochUtc(2000U + yy, mm, dd, hh, mi, ss, localEpoch)) {
      return false;
    }
    const int64_t utcEpoch = localEpoch - static_cast<int64_t>(tzQuarters) * 900LL;
    if (utcEpoch < static_cast<int64_t>(UTC_EPOCH_MIN) ||
        utcEpoch >= static_cast<int64_t>(UTC_EPOCH_MAX)) {
      return false;
    }
    return syncFromVerifiedEpoch(static_cast<uint32_t>(utcEpoch), nowMs);
  }

  bool currentEpoch(uint32_t nowMs, uint32_t &epochOut) const {
    if (!synchronized_) return false;
    const uint32_t elapsedMs = uint32_t(nowMs - syncedAtMs_);
    if (elapsedMs > maxAgeMs_) return false;
    const uint64_t cur = static_cast<uint64_t>(baseUtcEpoch_) + (elapsedMs / 1000ULL);
    if (cur < UTC_EPOCH_MIN || cur >= UTC_EPOCH_MAX) return false;
    epochOut = static_cast<uint32_t>(cur);
    return true;
  }

  bool nowIsoUtc(uint32_t nowMs, char out[25]) const {
    uint32_t ep = 0;
    if (!currentEpoch(nowMs, ep)) {
      if (out) out[0] = 0;
      return false;
    }
    return epochUtcToIso(ep, out);
  }

  bool isSynchronized(uint32_t nowMs) const {
    uint32_t ep = 0;
    return currentEpoch(nowMs, ep);
  }
};

// Shared UART2 ownership arbitrator so GPRS data, SMS, and read-only modem diagnostics never collide on GPIO16/17.
enum class UartOwner : uint8_t {
  NONE = 0,
  GPRS_DATA = 1,
  SMS_ALERT = 2,
  MODEM_DIAG = 3,
};

class Sim800lUartArbitrator {
  UartOwner owner_ = UartOwner::NONE;
public:
  bool acquire(UartOwner requester) {
    if (owner_ == UartOwner::NONE || owner_ == requester) {
      owner_ = requester;
      return true;
    }
    return false;
  }
  void release(UartOwner holder) {
    if (owner_ == holder) owner_ = UartOwner::NONE;
  }
  UartOwner owner() const { return owner_; }
  bool isBusyFor(UartOwner requester) const {
    return owner_ != UartOwner::NONE && owner_ != requester;
  }
};

enum class ModemStatus : uint8_t {
  OK = 0,
  DISARMED,
  UART_BUSY,
  AT_TIMEOUT,
  SIM_NOT_READY,
  NOT_REGISTERED,
  LOW_SIGNAL,
  GPRS_ATTACH_FAILED,
  APN_MISMATCH,
  CLOCK_UNAVAILABLE,
  TCP_CONNECT_FAILED,
  TLS_VERIFY_FAILED,
  HTTP_WRITE_FAILED,
  HTTP_READ_TIMEOUT,
  SMS_MODE_FAILED,
  SMS_PROMPT_TIMEOUT,
  SMS_SEND_FAILED,
};

// Low-level SIM800L hardware/mock driver contract.
// Implemented by Esp32Sim800lDriver in .ino (TinyGSM + ESP_SSLClient) and by
// SimulatedSim800lDriver in offline native tests.
class Sim800lModemDriver {
public:
  virtual ModemStatus checkSimReady(uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;
  virtual ModemStatus checkNetworkRegistration(int &csqOut, uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;
  virtual ModemStatus attachGprs(const char *apn, uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;
  virtual ModemStatus queryCclk(char cclkOut[64], uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;
  virtual ModemStatus connectVerifiedTls(
      const lg8::Endpoint &endpoint,
      uint32_t currentUtcEpoch,
      lg8::Crypto &crypto,
      uint32_t nowMs,
      LocalControlKeepAlive *keepAlive) = 0;
  virtual ModemStatus writeAndReadHttp(
      const char *wireRequest,
      size_t requestLen,
      lg8::HttpResponse &responseOut,
      uint32_t timeoutMs,
      uint32_t nowMs,
      LocalControlKeepAlive *keepAlive) = 0;
  virtual void closeSession(uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;

  // Non-blocking / bounded step-by-step SMS primitives (AT+CMGF=1, AT+CMGS, body + Ctrl-Z).
  virtual ModemStatus smsEnterTextMode(uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;
  virtual ModemStatus smsBeginSend(const char *recipientE164, uint32_t timeoutMs, uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;
  virtual ModemStatus smsFinishSend(const char *body, uint32_t timeoutMs, uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;
  virtual ~Sim800lModemDriver() {}
};

// Bounded non-blocking SIM800L SMS State Machine (Additional Phase 22B Requirement).
// Coordinates with Sim800lUartArbitrator on shared UART2 and keeps local LDR->relay control responsive.
enum class SmsState : uint8_t {
  DISARMED = 0,
  IDLE,
  QUEUED_WAIT_UART,
  STEP_TEXT_MODE,
  STEP_PROMPT,
  STEP_SUBMIT_BODY,
  BACKOFF_RETRY,
};

class NonBlockingSmsController {
  SmsState state_ = SmsState::DISARMED;
  PrivateSmsConfig config_{};
  char pendingMessage_[200]{};
  bool hasPending_ = false;
  uint8_t attempts_ = 0;
  uint8_t maxAttempts_ = 3;
  uint32_t nextRetryMs_ = 0;
  uint32_t retryBackoffMs_ = 5000;
  uint32_t sentCount_ = 0;
  uint32_t failedCount_ = 0;
  ModemStatus lastError_ = ModemStatus::OK;

public:
  void configure(const PrivateSmsConfig &cfg, uint8_t maxAttempts = 3, uint32_t retryBackoffMs = 5000) {
    config_ = cfg;
    maxAttempts_ = maxAttempts > 0 ? maxAttempts : 1;
    retryBackoffMs_ = retryBackoffMs;
    hasPending_ = false;
    attempts_ = 0;
    state_ = config_.valid() ? SmsState::IDLE : SmsState::DISARMED;
  }

  // Enqueues a fault/restoration SMS alert (never blocks; safe to call on status change).
  bool enqueueAlert(const char *message) {
    if (!config_.valid() || !message || !message[0]) {
      lastError_ = ModemStatus::DISARMED;
      return false;
    }
    snprintf(pendingMessage_, sizeof(pendingMessage_), "%s", message);
    hasPending_ = true;
    attempts_ = 0;
    if (state_ == SmsState::IDLE || state_ == SmsState::BACKOFF_RETRY) {
      state_ = SmsState::QUEUED_WAIT_UART;
    }
    return true;
  }

  // Advances exactly ONE bounded SMS step per call so main loop & local relay stay responsive.
  ModemStatus tick(
      uint32_t nowMs,
      Sim800lUartArbitrator &uart,
      Sim800lModemDriver &driver,
      LocalControlKeepAlive *keepAlive) {
    if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
    if (!config_.valid() || state_ == SmsState::DISARMED) {
      state_ = SmsState::DISARMED;
      return ModemStatus::DISARMED;
    }
    if (!hasPending_) {
      uart.release(UartOwner::SMS_ALERT);
      state_ = SmsState::IDLE;
      return ModemStatus::OK;
    }

    if (state_ == SmsState::BACKOFF_RETRY) {
      if (int32_t(nowMs - nextRetryMs_) < 0) {
        return ModemStatus::OK;
      }
      state_ = SmsState::QUEUED_WAIT_UART;
    }

    if (state_ == SmsState::QUEUED_WAIT_UART) {
      if (!uart.acquire(UartOwner::SMS_ALERT)) {
        return ModemStatus::UART_BUSY;
      }
      state_ = SmsState::STEP_TEXT_MODE;
      return ModemStatus::OK;
    }

    if (state_ == SmsState::STEP_TEXT_MODE) {
      const ModemStatus st = driver.smsEnterTextMode(nowMs, keepAlive);
      if (st != ModemStatus::OK) return handleStepFailure(st, nowMs, uart);
      state_ = SmsState::STEP_PROMPT;
      return ModemStatus::OK;
    }

    if (state_ == SmsState::STEP_PROMPT) {
      const ModemStatus st = driver.smsBeginSend(config_.recipientE164, 10000, nowMs, keepAlive);
      if (st != ModemStatus::OK) return handleStepFailure(st, nowMs, uart);
      state_ = SmsState::STEP_SUBMIT_BODY;
      return ModemStatus::OK;
    }

    if (state_ == SmsState::STEP_SUBMIT_BODY) {
      const ModemStatus st = driver.smsFinishSend(pendingMessage_, 30000, nowMs, keepAlive);
      if (st != ModemStatus::OK) return handleStepFailure(st, nowMs, uart);
      hasPending_ = false;
      pendingMessage_[0] = 0;
      attempts_ = 0;
      sentCount_++;
      lastError_ = ModemStatus::OK;
      uart.release(UartOwner::SMS_ALERT);
      state_ = SmsState::IDLE;
      return ModemStatus::OK;
    }

    return ModemStatus::OK;
  }

  SmsState state() const { return state_; }
  bool hasPending() const { return hasPending_; }
  uint32_t sentCount() const { return sentCount_; }
  uint32_t failedCount() const { return failedCount_; }
  ModemStatus lastError() const { return lastError_; }

private:
  ModemStatus handleStepFailure(ModemStatus err, uint32_t nowMs, Sim800lUartArbitrator &uart) {
    uart.release(UartOwner::SMS_ALERT);
    lastError_ = err;
    attempts_++;
    if (attempts_ >= maxAttempts_) {
      hasPending_ = false;
      pendingMessage_[0] = 0;
      failedCount_++;
      state_ = SmsState::IDLE;
    } else {
      nextRetryMs_ = nowMs + retryBackoffMs_ * attempts_;
      state_ = SmsState::BACKOFF_RETRY;
    }
    return err;
  }
};

enum class TransportState : uint8_t {
  DISARMED = 0,
  IDLE,
  CONNECTING_MODEM,
  SENDING,
  BACKOFF,
};

enum class SendOutcome : uint8_t {
  DISARMED = 0,
  COMMITTED,
  PENDING_ACCEPTED,
  TRANSIENT_FAILURE,
  REJECTED,
  BLOCKED_UNCONFIGURED,
  BLOCKED_UNCALIBRATED,
  BLOCKED_NO_TRUSTED_TIME,
  DEFERRED_UART_BUSY,
  TLS_VALIDATION_FAILED,
};

struct SignedTelemetryEnvelope {
  char body[520]{};
  char wireRequest[lg8::REQUEST_MAX + 1]{};
  char requestId[33]{};
  char readingId[65]{};
  uint32_t streetlightId = 0;
  uint32_t sampleNowMs = 0;
};

class TelemetryTransportSink {
public:
  virtual SendOutcome transmit(const NodeProfile &profile, const SignedTelemetryEnvelope &env, uint32_t maxBudgetMs) = 0;
  virtual ~TelemetryTransportSink() {}
};

// Complete SIM800L GPRS + BearSSL TLS 1.2 + Phase 7 HMAC HTTP Transport Sink.
// Bridges BoundedTelemetryUploader to Sim800lModemDriver with shared UART arbitration,
// verified UTC clock sync, CA/hostname validation, HTTP response parsing, and cleanup.
class Sim800lGprsTelemetrySink : public TelemetryTransportSink {
  Sim800lModemDriver &driver_;
  Sim800lUartArbitrator &uart_;
  UtcClockSynchronizer &clock_;
  const lg8::Endpoint &endpoint_;
  lg8::Crypto &crypto_;
  LocalControlKeepAlive *keepAlive_ = nullptr;
  ModemStatus lastModemStatus_ = ModemStatus::DISARMED;
  int lastHttpStatus_ = -1;
  int lastCsq_ = -1;

public:
  Sim800lGprsTelemetrySink(
      Sim800lModemDriver &driver,
      Sim800lUartArbitrator &uart,
      UtcClockSynchronizer &clock,
      const lg8::Endpoint &endpoint,
      lg8::Crypto &crypto,
      LocalControlKeepAlive *keepAlive = nullptr)
      : driver_(driver),
        uart_(uart),
        clock_(clock),
        endpoint_(endpoint),
        crypto_(crypto),
        keepAlive_(keepAlive) {}

  ModemStatus lastModemStatus() const { return lastModemStatus_; }
  int lastHttpStatus() const { return lastHttpStatus_; }
  int lastCsq() const { return lastCsq_; }

  SendOutcome transmit(
      const NodeProfile &profile,
      const SignedTelemetryEnvelope &env,
      uint32_t maxBudgetMs) override {
    const uint32_t nowMs = env.sampleNowMs;
    if (keepAlive_) keepAlive_->onModemWaitSlice(nowMs);

    if (!endpoint_.valid()) {
      lastModemStatus_ = ModemStatus::DISARMED;
      return SendOutcome::BLOCKED_UNCONFIGURED;
    }
    if (!uart_.acquire(UartOwner::GPRS_DATA)) {
      lastModemStatus_ = ModemStatus::UART_BUSY;
      return SendOutcome::DEFERRED_UART_BUSY;
    }

    SendOutcome outcome = SendOutcome::TRANSIENT_FAILURE;
    do {
      lastModemStatus_ = driver_.checkSimReady(nowMs, keepAlive_);
      if (lastModemStatus_ != ModemStatus::OK) break;

      lastModemStatus_ = driver_.checkNetworkRegistration(lastCsq_, nowMs, keepAlive_);
      if (lastModemStatus_ != ModemStatus::OK) break;

      lastModemStatus_ = driver_.attachGprs(profile.cellularApn, nowMs, keepAlive_);
      if (lastModemStatus_ != ModemStatus::OK) break;

      // Refresh UTC clock from cellular NITZ if not already freshly synchronized.
      uint32_t currentUtc = 0;
      if (!clock_.currentEpoch(nowMs, currentUtc)) {
        char cclk[64]{};
        if (driver_.queryCclk(cclk, nowMs, keepAlive_) == ModemStatus::OK) {
          clock_.syncFromSim800Cclk(cclk, nowMs);
        }
      }
      if (!clock_.currentEpoch(nowMs, currentUtc)) {
        lastModemStatus_ = ModemStatus::CLOCK_UNAVAILABLE;
        outcome = SendOutcome::BLOCKED_NO_TRUSTED_TIME;
        break;
      }

      lastModemStatus_ = driver_.connectVerifiedTls(endpoint_, currentUtc, crypto_, nowMs, keepAlive_);
      if (lastModemStatus_ != ModemStatus::OK) {
        outcome = (lastModemStatus_ == ModemStatus::TLS_VERIFY_FAILED)
                      ? SendOutcome::TLS_VALIDATION_FAILED
                      : SendOutcome::TRANSIENT_FAILURE;
        break;
      }

      lg8::HttpResponse httpResp;
      lastModemStatus_ = driver_.writeAndReadHttp(
          env.wireRequest, strlen(env.wireRequest), httpResp, maxBudgetMs, nowMs, keepAlive_);
      lastHttpStatus_ = httpResp.status;

      if (lastModemStatus_ != ModemStatus::OK) {
        outcome = SendOutcome::TRANSIENT_FAILURE;
        break;
      }
      if (httpResp.committed(env.requestId)) {
        outcome = SendOutcome::COMMITTED;
      } else {
        lg8::Receipt r;
        if (httpResp.complete && !httpResp.invalid && lg8::receiptJson(httpResp.body, r)) {
          if (httpResp.status == 202 && r.code == "pending_not_committed" && r.id == env.requestId) {
            outcome = SendOutcome::PENDING_ACCEPTED;
          } else if (httpResp.status == 429 || httpResp.status == 503) {
            outcome = SendOutcome::TRANSIENT_FAILURE;
          } else {
            outcome = SendOutcome::REJECTED;
          }
        } else {
          outcome = SendOutcome::TRANSIENT_FAILURE;
        }
      }
    } while (false);

    // Always clean up TLS/TCP socket and release shared UART2 ownership.
    driver_.closeSession(nowMs, keepAlive_);
    uart_.release(UartOwner::GPRS_DATA);
    if (keepAlive_) keepAlive_->onModemWaitSlice(nowMs);
    return outcome;
  }
};

class BoundedTelemetryUploader {
  TransportState state_ = TransportState::DISARMED;
  bool requireBenchCalibration_ = false;
  uint32_t nextAllowedAttemptMs_ = 0;
  uint32_t backoffMs_ = 10000;
  uint32_t consecutiveFailures_ = 0;
  uint32_t sentCount_ = 0;
  uint32_t blockedCount_ = 0;
  uint32_t maxStepBudgetMs_ = 2500;
  uint32_t minIntervalMs_ = 15000;

public:
  void configure(
      bool armed,
      uint32_t minIntervalMs = 15000,
      uint32_t maxStepBudgetMs = 2500,
      bool requireBenchCalibration = false) {
    minIntervalMs_ = minIntervalMs;
    maxStepBudgetMs_ = maxStepBudgetMs;
    requireBenchCalibration_ = requireBenchCalibration;
    state_ = armed ? TransportState::IDLE : TransportState::DISARMED;
    nextAllowedAttemptMs_ = 0;
    backoffMs_ = 10000;
    consecutiveFailures_ = 0;
  }

  TransportState state() const { return state_; }
  uint32_t sentCount() const { return sentCount_; }
  uint32_t blockedCount() const { return blockedCount_; }
  uint32_t consecutiveFailures() const { return consecutiveFailures_; }

  bool canAttemptNow(uint32_t nowMs) const {
    if (state_ == TransportState::DISARMED) return false;
    return int32_t(nowMs - nextAllowedAttemptMs_) >= 0;
  }

  // Builds, signs (Phase 7 HMAC-SHA256), and attempts one bounded send via sink.
  // Fails closed if profile, calibration gate, trusted UTC timestamp, endpoint, or key is invalid.
  SendOutcome tryUploadSample(
      const NodeProfile &profile,
      const lg8::Endpoint &endpoint,
      const uint8_t *hmacKey32,
      const MeasuredTelemetry &measured,
      const char *utcTimestamp,
      const char *readingId,
      const char *nonceHex32,
      const char *requestIdHex32,
      uint32_t nowMs,
      lg8::Crypto &crypto,
      TelemetryTransportSink &sink) {
    if (state_ == TransportState::DISARMED) {
      blockedCount_++;
      return SendOutcome::DISARMED;
    }
    if (!canAttemptNow(nowMs)) {
      return SendOutcome::TRANSIENT_FAILURE;
    }
    if (requireBenchCalibration_ && !sensorCalibrationVerified(profile)) {
      blockedCount_++;
      return SendOutcome::BLOCKED_UNCALIBRATED;
    }
    if (!utcTimestamp || !lg7::utc(utcTimestamp)) {
      // Never permit uptime-* or malformed timestamps!
      blockedCount_++;
      return SendOutcome::BLOCKED_NO_TRUSTED_TIME;
    }
    if (!cellularProfileReady(profile) || !endpoint.valid() || !hmacKey32) {
      blockedCount_++;
      state_ = TransportState::BACKOFF;
      nextAllowedAttemptMs_ = nowMs + backoffMs_;
      return SendOutcome::BLOCKED_UNCONFIGURED;
    }

    lg7::Sample sample{};
    if (!buildPhase7Sample(profile, measured, utcTimestamp, readingId, sample)) {
      blockedCount_++;
      return SendOutcome::REJECTED;
    }

    SignedTelemetryEnvelope env{};
    env.streetlightId = profile.streetlightId;
    env.sampleNowMs = nowMs;
    snprintf(env.requestId, sizeof(env.requestId), "%s", requestIdHex32 ? requestIdHex32 : "");
    snprintf(env.readingId, sizeof(env.readingId), "%s", readingId ? readingId : "");

    if (!lg7::payload(sample, env.body, sizeof(env.body))) {
      blockedCount_++;
      return SendOutcome::REJECTED;
    }
    const lg7::Meta meta{
      profile.deviceId,
      profile.keyId,
      profile.keyVersion,
      utcTimestamp,
      nonceHex32,
      requestIdHex32,
    };
    if (!lg8::signedRequest(endpoint, meta, hmacKey32, env.body, crypto, env.wireRequest, sizeof(env.wireRequest))) {
      blockedCount_++;
      return SendOutcome::REJECTED;
    }

    state_ = TransportState::SENDING;
    const SendOutcome outcome = sink.transmit(profile, env, maxStepBudgetMs_);
    memset(env.wireRequest, 0, sizeof(env.wireRequest));

    if (outcome == SendOutcome::DEFERRED_UART_BUSY) {
      // Shared UART busy with SMS: retry promptly on next tick without incrementing failure backoff.
      state_ = TransportState::IDLE;
      nextAllowedAttemptMs_ = nowMs + 250;
      return outcome;
    }

    if (outcome == SendOutcome::COMMITTED) {
      sentCount_++;
      consecutiveFailures_ = 0;
      backoffMs_ = 10000;
      state_ = TransportState::IDLE;
      nextAllowedAttemptMs_ = nowMs + minIntervalMs_;
    } else {
      consecutiveFailures_++;
      state_ = TransportState::BACKOFF;
      nextAllowedAttemptMs_ = nowMs + backoffMs_;
      backoffMs_ = backoffMs_ < 60000 ? backoffMs_ * 2 : 60000;
    }
    return outcome;
  }
};

inline const char *modemStatusName(ModemStatus st) {
  switch (st) {
    case ModemStatus::OK: return "NONE";
    case ModemStatus::DISARMED: return "DISARMED";
    case ModemStatus::UART_BUSY: return "UART_BUSY";
    case ModemStatus::AT_TIMEOUT: return "AT_TIMEOUT";
    case ModemStatus::SIM_NOT_READY: return "SIM_NOT_READY";
    case ModemStatus::NOT_REGISTERED: return "NOT_REGISTERED";
    case ModemStatus::LOW_SIGNAL: return "LOW_SIGNAL";
    case ModemStatus::GPRS_ATTACH_FAILED: return "GPRS_ATTACH_FAILED";
    case ModemStatus::APN_MISMATCH: return "APN_MISMATCH";
    case ModemStatus::CLOCK_UNAVAILABLE: return "CLOCK_UNAVAILABLE";
    case ModemStatus::TCP_CONNECT_FAILED: return "TCP_CONNECT_FAILED";
    case ModemStatus::TLS_VERIFY_FAILED: return "TLS_VERIFY_FAILED";
    case ModemStatus::HTTP_WRITE_FAILED: return "HTTP_WRITE_FAILED";
    case ModemStatus::HTTP_READ_TIMEOUT: return "HTTP_READ_TIMEOUT";
    case ModemStatus::SMS_MODE_FAILED: return "SMS_MODE_FAILED";
    case ModemStatus::SMS_PROMPT_TIMEOUT: return "SMS_PROMPT_TIMEOUT";
    case ModemStatus::SMS_SEND_FAILED: return "SMS_SEND_FAILED";
  }
  return "UNKNOWN";
}

struct ModemHealthReport {
  bool uartAcquired = false;
  bool atAttempted = false;
  bool atOk = false;
  bool simAttempted = false;
  bool simReady = false;
  bool regAttempted = false;
  bool registered = false;
  bool signalOk = false;
  int csq = -1;
  bool clockAttempted = false;
  bool clockRawPresent = false;
  bool clockValidUtc = false;
  char utcIso[25]{};
  ModemStatus firstError = ModemStatus::OK;
};

// Strictly read-only, non-transmitting SIM800L diagnostic over existing UART2.
// Queries AT, AT+CPIN?, AT+CREG?, AT+CSQ, and AT+CCLK? without SMS, GPRS, Firebase, or NVS writes.
// Works regardless of benchVerified/calibration state and keeps local LDR control serviced via keepAlive.
inline bool runReadOnlyModemHealthCheck(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    uint32_t nowMs,
    LocalControlKeepAlive *keepAlive,
    ModemHealthReport &out) {
  out = ModemHealthReport{};
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  if (!uart.acquire(UartOwner::MODEM_DIAG)) {
    out.firstError = ModemStatus::UART_BUSY;
    return false;
  }
  out.uartAcquired = true;

  out.atAttempted = true;
  out.simAttempted = true;
  const ModemStatus simSt = driver.checkSimReady(nowMs, keepAlive);
  if (simSt == ModemStatus::OK) {
    out.atOk = true;
    out.simReady = true;
  } else if (simSt == ModemStatus::SIM_NOT_READY) {
    out.atOk = true;
    out.simReady = false;
    out.firstError = ModemStatus::SIM_NOT_READY;
  } else {
    out.atOk = false;
    out.simReady = false;
    out.firstError = simSt;
    uart.release(UartOwner::MODEM_DIAG);
    if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
    return false;
  }

  out.regAttempted = true;
  const ModemStatus regSt = driver.checkNetworkRegistration(out.csq, nowMs, keepAlive);
  if (regSt == ModemStatus::OK) {
    out.registered = true;
    out.signalOk = true;
  } else if (regSt == ModemStatus::LOW_SIGNAL) {
    out.registered = true;
    out.signalOk = false;
    if (out.firstError == ModemStatus::OK) out.firstError = ModemStatus::LOW_SIGNAL;
  } else {
    out.registered = false;
    out.signalOk = false;
    if (out.firstError == ModemStatus::OK) out.firstError = regSt;
  }

  out.clockAttempted = true;
  char rawCclk[64]{};
  if (driver.queryCclk(rawCclk, nowMs, keepAlive) == ModemStatus::OK) {
    out.clockRawPresent = true;
    UtcClockSynchronizer tmpClock;
    if (tmpClock.syncFromSim800Cclk(rawCclk, nowMs) && tmpClock.nowIsoUtc(nowMs, out.utcIso)) {
      out.clockValidUtc = true;
    } else if (out.firstError == ModemStatus::OK) {
      out.firstError = ModemStatus::CLOCK_UNAVAILABLE;
    }
  } else if (out.firstError == ModemStatus::OK) {
    out.firstError = ModemStatus::CLOCK_UNAVAILABLE;
  }

  uart.release(UartOwner::MODEM_DIAG);
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  return out.firstError == ModemStatus::OK;
}

// Fixes the Phase 22D GPRS UTC bootstrap deadlock: synchronizes UtcClockSynchronizer from SIM800L
// AT+CCLK? BEFORE BoundedTelemetryUploader::tryUploadSample() validates utcTimestamp.
// Called ONLY when GPRS is explicitly armed (never runs while GPRS is disarmed).
inline ModemStatus bootstrapUtcClockFromModem(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    UtcClockSynchronizer &clock,
    uint32_t nowMs,
    LocalControlKeepAlive *keepAlive) {
  if (clock.isSynchronized(nowMs)) return ModemStatus::OK;
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  if (!uart.acquire(UartOwner::GPRS_DATA)) return ModemStatus::UART_BUSY;

  ModemStatus st = driver.checkSimReady(nowMs, keepAlive);
  if (st == ModemStatus::OK) {
    char rawCclk[64]{};
    st = driver.queryCclk(rawCclk, nowMs, keepAlive);
    if (st == ModemStatus::OK) {
      st = clock.syncFromSim800Cclk(rawCclk, nowMs)
               ? ModemStatus::OK
               : ModemStatus::CLOCK_UNAVAILABLE;
    }
  }
  uart.release(UartOwner::GPRS_DATA);
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  return st;
}

} // namespace lg22
