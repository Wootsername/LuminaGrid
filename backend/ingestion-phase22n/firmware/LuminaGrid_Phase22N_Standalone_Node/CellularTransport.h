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
#include "LocalRelayController.h"
#include "ClientCore.h"

namespace lg22 {

// Plausible UTC window: 2026-01-01T00:00:00Z .. 2031-01-01T00:00:00Z (exclusive)
constexpr uint32_t UTC_EPOCH_MIN = 1767225600UL;
constexpr uint32_t UTC_EPOCH_MAX = 1924992000UL;
constexpr uint32_t DEFAULT_CLOCK_MAX_AGE_MS = 3600000UL; // 1 hour max without refresh

// Single authoritative SIM800L SNTP timezone policy (quarter-hours; 32 = UTC+08:00 PHT).
// Used BOTH to format AT+CNTP="<server>",<tz> AND to validate the post-NTP AT+CCLK?
// timezone suffix in syncFromNtpCclk(), so request and validation can never diverge.
// Matching timezone suffixes is necessary to detect representation mismatch, but is NOT
// sufficient by itself to prove absolute UTC accuracy without independent verification.
constexpr int SIM800_NTP_POLICY_TZ_QUARTERS = 32;
constexpr unsigned SIM800_NTP_BEARER_PROFILE = 1;
constexpr const char *SIM800_NTP_SERVER = "pool.ntp.org";
constexpr const char *SIM800_NTP_ALTERNATE = "time.cloudflare.com";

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

// Safe UTC clock helpers and synchronizer (Task 3):
// Strictly parses SIM800L AT+CCLK? ("YY/MM/DD,HH:MM:SS+-ZZ", 3GPP TS 27.007) with explicit
// quarter-hour timezone suffix and preserves exact local->UTC conversion (local - tz*900s).
// For operational trust, syncFromNtpCclk() requires the returned timezone suffix to match
// the timezone requested in AT+CNTP, preventing inconsistent modem RTC representations
// (e.g. UTC clock fields paired with a stale +32 suffix) from producing inaccurate UTC.
struct ParsedSim800Cclk {
  uint32_t utcEpoch = 0;
  int tzQuarters = 0;
};

inline void copySingleLineTrimmed(const char *src, char *dst, size_t dstCap) {
  if (!dst || dstCap == 0) return;
  if (!src) {
    dst[0] = 0;
    return;
  }
  while (*src == ' ' || *src == '\t' || *src == '\r' || *src == '\n') ++src;
  size_t outIdx = 0;
  while (*src && *src != '\r' && *src != '\n' && outIdx + 1 < dstCap) {
    const unsigned char uc = static_cast<unsigned char>(*src);
    if (uc >= 0x20 && uc < 0x7F) {
      dst[outIdx++] = *src;
    }
    ++src;
  }
  while (outIdx > 0 && (dst[outIdx - 1] == ' ' || dst[outIdx - 1] == '\t')) {
    --outIdx;
  }
  dst[outIdx] = 0;
}

inline bool parseSim800Cclk(const char *rawLine, ParsedSim800Cclk &out) {
  out = ParsedSim800Cclk{};
  if (!rawLine) return false;
  const char *q1 = strchr(rawLine, '"');
  const char *start = q1 ? (q1 + 1) : rawLine;
  const size_t len = strlen(start);
  if (q1) {
    if (len < 21 || start[20] != '"') return false;
  } else {
    if (len < 20) return false;
    if (start[20] != '\0' && start[20] != '\r' && start[20] != '\n') return false;
  }
  if (!lg7::digits(start, 0, 2) || start[2] != '/' ||
      !lg7::digits(start, 3, 2) || start[5] != '/' ||
      !lg7::digits(start, 6, 2) || start[8] != ',' ||
      !lg7::digits(start, 9, 2) || start[11] != ':' ||
      !lg7::digits(start, 12, 2) || start[14] != ':' ||
      !lg7::digits(start, 15, 2)) {
    return false;
  }
  if (start[17] != '+' && start[17] != '-') return false;
  if (!lg7::digits(start, 18, 2)) return false;

  const unsigned yy = lg7::decimal(start, 0, 2);
  const unsigned mm = lg7::decimal(start, 3, 2);
  const unsigned dd = lg7::decimal(start, 6, 2);
  const unsigned hh = lg7::decimal(start, 9, 2);
  const unsigned mi = lg7::decimal(start, 12, 2);
  const unsigned ss = lg7::decimal(start, 15, 2);
  const int mag = static_cast<int>(lg7::decimal(start, 18, 2));
  const int tzQuarters = (start[17] == '-') ? -mag : mag;
  if (tzQuarters < -48 || tzQuarters > 56) return false;

  int64_t localEpoch = 0;
  if (!civilToEpochUtc(2000U + yy, mm, dd, hh, mi, ss, localEpoch)) {
    return false;
  }
  const int64_t utcEpoch = localEpoch - static_cast<int64_t>(tzQuarters) * 900LL;
  if (utcEpoch < static_cast<int64_t>(UTC_EPOCH_MIN) ||
      utcEpoch >= static_cast<int64_t>(UTC_EPOCH_MAX)) {
    return false;
  }
  out.utcEpoch = static_cast<uint32_t>(utcEpoch);
  out.tzQuarters = tzQuarters;
  return true;
}

class UtcClockSynchronizer {
  uint32_t baseUtcEpoch_ = 0;
  uint32_t maxAgeMs_ = DEFAULT_CLOCK_MAX_AGE_MS;
  mutable uint32_t lastObservedMs_ = 0;
  mutable uint64_t totalElapsedMs_ = 0;
  mutable bool synchronized_ = false;

  void advanceMonotonic(uint32_t nowMs) const {
    if (!synchronized_) return;
    const uint32_t stepMs = uint32_t(nowMs - lastObservedMs_);
    lastObservedMs_ = nowMs;
    totalElapsedMs_ += static_cast<uint64_t>(stepMs);
    if (totalElapsedMs_ > static_cast<uint64_t>(maxAgeMs_)) {
      // Permanently invalidate stale clock so a full 49.71-day (2^32 ms) millis() rollover
      // can NEVER alias an expired timestamp back into validity.
      synchronized_ = false;
    }
  }

public:
  void reset(uint32_t maxAgeMs = DEFAULT_CLOCK_MAX_AGE_MS) {
    baseUtcEpoch_ = 0;
    maxAgeMs_ = maxAgeMs;
    lastObservedMs_ = 0;
    totalElapsedMs_ = 0;
    synchronized_ = false;
  }

  // Call periodically from loop() so monotonic elapsed time is tracked across 32-bit millis()
  // rollovers and stale clocks are permanently invalidated upon expiry.
  void service(uint32_t nowMs) {
    advanceMonotonic(nowMs);
  }

  bool syncFromVerifiedEpoch(uint32_t utcEpoch, uint32_t nowMs) {
    if (utcEpoch < UTC_EPOCH_MIN || utcEpoch >= UTC_EPOCH_MAX) {
      return false;
    }
    baseUtcEpoch_ = utcEpoch;
    lastObservedMs_ = nowMs;
    totalElapsedMs_ = 0;
    synchronized_ = true;
    return true;
  }

  // Parses SIM800L AT+CCLK? response, e.g. +CCLK: "26/11/21,23:06:10+32" (UTC+8 -> 15:06:10Z).
  // Preserves strict 3GPP TS 27.007 signed quarter-hour offset conversion.
  bool syncFromSim800Cclk(const char *rawLine, uint32_t nowMs) {
    ParsedSim800Cclk parsed{};
    if (!parseSim800Cclk(rawLine, parsed)) {
      return false;
    }
    return syncFromVerifiedEpoch(parsed.utcEpoch, nowMs);
  }

  // Validates a post-AT+CNTP AT+CCLK? response against expectedTzQuarters (the timezone offset
  // requested in AT+CNTP, e.g. 32 for UTC+08:00 or 0 for UTC). Fails closed on any mismatch so
  // an inconsistent RTC never becomes trusted UTC.
  bool syncFromNtpCclk(
      const char *rawLine,
      int expectedTzQuarters,
      uint32_t nowMs,
      bool *tzMismatchOut = nullptr) {
    if (tzMismatchOut) *tzMismatchOut = false;
    if (expectedTzQuarters < -48 || expectedTzQuarters > 56) {
      return false;
    }
    ParsedSim800Cclk parsed{};
    if (!parseSim800Cclk(rawLine, parsed)) {
      return false;
    }
    if (parsed.tzQuarters != expectedTzQuarters) {
      if (tzMismatchOut) *tzMismatchOut = true;
      return false;
    }
    return syncFromVerifiedEpoch(parsed.utcEpoch, nowMs);
  }

  bool currentEpoch(uint32_t nowMs, uint32_t &epochOut) const {
    advanceMonotonic(nowMs);
    if (!synchronized_) return false;
    const uint64_t cur = static_cast<uint64_t>(baseUtcEpoch_) + (totalElapsedMs_ / 1000ULL);
    if (cur < UTC_EPOCH_MIN || cur >= UTC_EPOCH_MAX) {
      synchronized_ = false;
      return false;
    }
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
  CLOCK_TZ_MISMATCH,
  DNS_RESOLVE_FAILED,
  TCP_CONNECT_FAILED,
  TLS_VERIFY_FAILED,
  HTTP_WRITE_FAILED,
  HTTP_READ_TIMEOUT,
  SMS_MODE_FAILED,
  SMS_PROMPT_TIMEOUT,
  SMS_SEND_FAILED,
  SMS_RATE_LIMITED,
  SMS_DAILY_CAP_REACHED,
};

// Bounded timeout budgets (milliseconds) for SIM800L 2G GPRS + BearSSL TLS 1.2 staging & transport stages.
static constexpr uint32_t STAGE_BUDGET_NTP_MS = 29500UL;
static constexpr uint32_t STAGE_BUDGET_GPRS_INIT_MS = 61500UL;
static constexpr uint32_t STAGE_BUDGET_DNS_MS = 15000UL;
static constexpr uint32_t STAGE_BUDGET_TCP_MS = 30000UL;
static constexpr uint32_t STAGE_BUDGET_TLS_MS = 60000UL;
static constexpr uint32_t STAGE_BUDGET_HTTP_MS = 20000UL;
static constexpr uint32_t STAGE_BUDGET_CLEANUP_MS = 6000UL;

enum class StagingStageId : uint8_t {
  NTP = 0,
  GPRS_INIT = 1,
  DNS = 2,
  TCP = 3,
  TLS = 4,
  HTTP = 5,
  CLEANUP = 6,
};

inline const char *stagingStageName(StagingStageId id) {
  switch (id) {
    case StagingStageId::NTP: return "NTP";
    case StagingStageId::GPRS_INIT: return "GPRS";
    case StagingStageId::DNS: return "DNS";
    case StagingStageId::TCP: return "TCP";
    case StagingStageId::TLS: return "TLS";
    case StagingStageId::HTTP: return "HTTP";
    case StagingStageId::CLEANUP: return "CLEANUP";
  }
  return "UNKNOWN";
}

struct StagingStageRecord {
  StagingStageId stage = StagingStageId::NTP;
  bool attempted = false;
  bool ok = false;
  uint32_t elapsedMs = 0;
  uint32_t timeoutBudgetMs = 0;
  ModemStatus status = ModemStatus::OK;
  int detailCode = 0;
  char detail[40]{};
};

struct StagingTlsEnterRecord {
  bool attempted = false;
  bool configOk = false;
  uint8_t trustAnchorCount = 0;
  bool tcpConnected = false;
  bool redialGuardArmed = false;
  uint32_t timeoutBudgetMs = 0;
  uint32_t freeHeapBytes = 0;
  char detail[40]{};
};

enum class Sim800SendPrompt : uint8_t {
  NONE, READY, TIMEOUT, SEND_FAIL, MUX_SEND_FAIL, MODEM_ERROR, CLOSED_URC, PDP_DEACT, DEADLINE
};

inline const char *sim800SendPromptName(Sim800SendPrompt result) {
  switch (result) {
    case Sim800SendPrompt::NONE: return "NONE";
    case Sim800SendPrompt::READY: return "READY";
    case Sim800SendPrompt::TIMEOUT: return "TIMEOUT";
    case Sim800SendPrompt::SEND_FAIL: return "SEND_FAIL";
    case Sim800SendPrompt::MUX_SEND_FAIL: return "MUX_SEND_FAIL";
    case Sim800SendPrompt::MODEM_ERROR: return "MODEM_ERROR";
    case Sim800SendPrompt::CLOSED_URC: return "CLOSED_URC";
    case Sim800SendPrompt::PDP_DEACT: return "PDP_DEACT";
    case Sim800SendPrompt::DEADLINE: return "DEADLINE";
  }
  return "UNKNOWN";
}

struct Sim800ControlDiagnostics {
  Sim800SendPrompt sendPrompt = Sim800SendPrompt::NONE;
  uint8_t sendMux = 0;
  uint16_t sendBytes = 0;
  uint32_t promptElapsedMs = 0;
  bool tcpClosedUrc = false;
  bool cipStatusUnknown = false;
};

struct StagingTlsExitRecord {
  Sim800ControlDiagnostics control{};
  bool attempted = false;
  bool ok = false;
  uint32_t elapsedMs = 0;
  int bearSslError = 0;
  int writeError = 0;
  bool tcpConnected = false;
  bool redialRejected = false;
  bool timedOut = false;
  uint32_t txBytes = 0;
  uint32_t rxBytes = 0;
  uint16_t rxUrcCount = 0;
  uint16_t parseErrorCount = 0;
  bool tcpClosedObserved = false;
  bool tcpConnectedAtTimeout = false;
  char parseErrorDetail[32]{};
  char detail[40]{};
};

struct StagingProbeReport;

class StagingStageListener {
public:
  virtual void onStageComplete(const StagingStageRecord &rec) = 0;
  virtual void onTlsEnter(const StagingTlsEnterRecord & /*rec*/) {}
  virtual void onTlsExit(const StagingTlsExitRecord & /*rec*/) {}
  virtual void onPreCleanup(const StagingProbeReport & /*rep*/) {}
  virtual ~StagingStageListener() {}
};

// Compile-time check for pinned TinyGSM 0.12.0 library version.
constexpr bool isPinnedTinyGsmVersion(const char *actual) {
  if (!actual) return false;
  const char *expected = "0.12.0";
  for (size_t i = 0;; ++i) {
    if (actual[i] != expected[i]) return false;
    if (expected[i] == '\0') return true;
  }
}

// Enforces the SIM800L plain-TCP to BearSSL TLS 1.2 handoff invariants:
//   1. Single-dial guard: permits AT+CIPSTART on mux 0 ONLY during the explicit Stage 4 (TCP) dial window.
//      Any hidden second connect() call from ESP_SSLClient::connectSSL() is rejected in 0 ms without
//      touching UART2 or issuing AT+CIPCLOSE / AT+CIPSTART.
//   2. Pre-ClientHello connected() short-circuit: after Stage 4 CIPSTART succeeds and before the first
//      TLS ClientHello record is written, reports connected() == true immediately without polling
//      TinyGsmClient::available() (which would otherwise run AT+CIPRXGET=4,0 == 0 -> AT+CIPSTATUS=0
//      and risk resetting sock_connected = false before BearSSL even sends ClientHello).
//   3. Bounded 64-byte receive chunking: caps every plain-socket read(buf, n) request to <= 64 bytes
//      so BearSSL never triggers multi-frame blocking TinyGsmClient::read() loops.
//   4. Hard millisecond operation deadline: enforced on every connected(), available(), read(), and
//      write() call inside BearSSL's mUpdateEngine() / mRunUntil() loops so a stalled modem or dropped
//      2G bearer cannot defeat the configured 60-second TLS handshake timeout.
struct Sim800PlainSocketGuard {
  static constexpr size_t MAX_READ_CHUNK_BYTES = 64;

  bool dialWindowOpen = false;
  bool dialConsumed = false;
  bool redialRejected = false;
  bool tcpEstablished = false;
  bool firstWriteCompleted = false;
  bool deadlineActive = false;
  bool deadlineTimedOut = false;
  uint32_t deadlineMs = 0;

  void reset() {
    dialWindowOpen = false;
    dialConsumed = false;
    redialRejected = false;
    tcpEstablished = false;
    firstWriteCompleted = false;
    deadlineActive = false;
    deadlineTimedOut = false;
    deadlineMs = 0;
  }

  void beginDialWindow() {
    reset();
    dialWindowOpen = true;
  }

  bool authorizeDial(const char *hostOrIp, uint16_t port) {
    if (!dialWindowOpen || dialConsumed || !hostOrIp || !hostOrIp[0] || port != 443) {
      redialRejected = true;
      dialWindowOpen = false;
      return false;
    }
    dialConsumed = true;
    dialWindowOpen = false;
    return true;
  }

  void recordDialOutcome(bool connectedOk) {
    tcpEstablished = connectedOk;
    firstWriteCompleted = false;
  }

  void armDeadline(uint32_t nowMs, uint32_t budgetMs) {
    dialWindowOpen = false;
    deadlineMs = nowMs + budgetMs;
    deadlineActive = true;
    deadlineTimedOut = false;
  }

  void disarmDeadline() {
    deadlineActive = false;
  }

  bool checkExpired(uint32_t nowMs) {
    if (deadlineActive && int32_t(nowMs - deadlineMs) >= 0) {
      deadlineTimedOut = true;
      tcpEstablished = false;
      return true;
    }
    return deadlineTimedOut;
  }

  bool shouldShortCircuitConnectedBeforeFirstWrite(uint32_t nowMs) {
    if (checkExpired(nowMs)) return false;
    return tcpEstablished && !firstWriteCompleted;
  }

  void noteWriteAttempt(uint32_t nowMs, size_t bytesWritten) {
    (void)checkExpired(nowMs);
    if (bytesWritten > 0) {
      firstWriteCompleted = true;
    }
  }

  static size_t clampReadSize(size_t requested) {
    return requested > MAX_READ_CHUNK_BYTES ? MAX_READ_CHUNK_BYTES : requested;
  }
};

// Portable byte-stream abstraction for SIM800L UART2 socket framing (ESP32 HardwareSerial
// in firmware; deterministic scripted byte-stream in native C++17 unit tests).
class Sim800ByteStream {
public:
  virtual int available() = 0;
  virtual int readByte() = 0;
  virtual size_t writeBytes(const uint8_t *buf, size_t len) = 0;
  virtual void flush() = 0;
  virtual uint32_t millisNow() = 0;
  virtual void sleepMs(uint32_t ms) = 0;
  virtual ~Sim800ByteStream() {}
};

// Bounded per-TLS-handshake / socket transport diagnostics distinguishing TX/RX counts,
// clean remote TCP closure, timeout with TCP up vs. down, and AT+CIPRXGET/URC framing errors.
struct Sim800TlsTransportDiagnostics {
  Sim800ControlDiagnostics control{};
  uint32_t txBytes = 0;
  uint32_t rxBytes = 0;
  uint16_t rxUrcCount = 0;
  uint16_t parseErrorCount = 0;
  bool tcpClosedObserved = false;
  bool deadlineTimedOut = false;
  bool tcpConnectedAtDeadline = false;
  bool fatalIoError = false;
  char parseErrorDetail[32]{};

  void reset() {
    control = {};
    txBytes = 0;
    rxBytes = 0;
    rxUrcCount = 0;
    parseErrorCount = 0;
    tcpClosedObserved = false;
    deadlineTimedOut = false;
    tcpConnectedAtDeadline = false;
    fatalIoError = false;
    parseErrorDetail[0] = 0;
  }

  void recordParseError(const char *tag, bool fatal) {
    if (parseErrorCount < 0xFFFFU) parseErrorCount++;
    if (!parseErrorDetail[0] && tag && tag[0]) {
      snprintf(parseErrorDetail, sizeof(parseErrorDetail), "%s", tag);
    }
    if (fatal) fatalIoError = true;
  }
};

// Pure strict SIM800L line parsers separating unsolicited +CIPRXGET: 1,<mux> URCs from
// AT+CIPRXGET=2,<mux>,<got>,<rem> and AT+CIPRXGET=4,<mux>,<avail> command responses.
inline bool parseUnsignedDecimalField(const char *&p, uint32_t &outVal) {
  while (*p == ' ' || *p == '\t') ++p;
  if (*p < '0' || *p > '9') return false;
  uint32_t val = 0;
  size_t digits = 0;
  while (*p >= '0' && *p <= '9') {
    if (++digits > 9) return false;
    val = val * 10U + static_cast<uint32_t>(*p - '0');
    ++p;
  }
  while (*p == ' ' || *p == '\t') ++p;
  outVal = val;
  return true;
}

// Matches strictly unsolicited "+CIPRXGET: 1,<mux>" (mode 1 ONLY, exactly 2 fields).
inline bool parseSim800CipRxGetUrc(const char *line, uint8_t &muxOut) {
  if (!line) return false;
  while (*line == ' ' || *line == '\t') ++line;
  if (strncmp(line, "+CIPRXGET:", 10) != 0) return false;
  const char *p = line + 10;
  uint32_t mode = 0, mux = 0;
  if (!parseUnsignedDecimalField(p, mode) || mode != 1U || *p != ',') return false;
  ++p;
  if (!parseUnsignedDecimalField(p, mux) || mux > 7U || *p != '\0') return false;
  muxOut = static_cast<uint8_t>(mux);
  return true;
}

// Matches strictly "+CIPRXGET: 4,<expectedMux>,<avail>" (mode 4 ONLY, exactly 3 fields).
inline bool parseSim800CipRxGetAvail(const char *line, uint8_t expectedMux, uint16_t &availOut) {
  if (!line) return false;
  while (*line == ' ' || *line == '\t') ++line;
  if (strncmp(line, "+CIPRXGET:", 10) != 0) return false;
  const char *p = line + 10;
  uint32_t mode = 0, mux = 0, avail = 0;
  if (!parseUnsignedDecimalField(p, mode) || mode != 4U || *p != ',') return false;
  ++p;
  if (!parseUnsignedDecimalField(p, mux) || mux != expectedMux || *p != ',') return false;
  ++p;
  if (!parseUnsignedDecimalField(p, avail) || avail > 65535U || *p != '\0') return false;
  availOut = static_cast<uint16_t>(avail);
  return true;
}

// Matches strictly "+CIPRXGET: 2,<expectedMux>,<readLen>,<remainLen>" (mode 2 ONLY, 4 fields).
inline bool parseSim800CipRxGetReadHeader(
    const char *line,
    uint8_t expectedMux,
    uint16_t maxRequested,
    uint16_t &readLenOut,
    uint16_t &remainLenOut) {
  if (!line) return false;
  while (*line == ' ' || *line == '\t') ++line;
  if (strncmp(line, "+CIPRXGET:", 10) != 0) return false;
  const char *p = line + 10;
  uint32_t mode = 0, mux = 0, readLen = 0, remainLen = 0;
  if (!parseUnsignedDecimalField(p, mode) || mode != 2U || *p != ',') return false;
  ++p;
  if (!parseUnsignedDecimalField(p, mux) || mux != expectedMux || *p != ',') return false;
  ++p;
  if (!parseUnsignedDecimalField(p, readLen) || readLen > maxRequested || *p != ',') return false;
  ++p;
  if (!parseUnsignedDecimalField(p, remainLen) || remainLen > 65535U || *p != '\0') return false;
  readLenOut = static_cast<uint16_t>(readLen);
  remainLenOut = static_cast<uint16_t>(remainLen);
  return true;
}

// Matches "DATA ACCEPT:<expectedMux>,<accepted>" (from AT+CIPQSEND=1).
inline bool parseSim800DataAccept(const char *line, uint8_t expectedMux, uint16_t &acceptedOut) {
  if (!line) return false;
  while (*line == ' ' || *line == '\t') ++line;
  if (strncmp(line, "DATA ACCEPT:", 12) != 0) return false;
  const char *p = line + 12;
  uint32_t mux = 0, accepted = 0;
  if (!parseUnsignedDecimalField(p, mux) || mux != expectedMux || *p != ',') return false;
  ++p;
  if (!parseUnsignedDecimalField(p, accepted) || accepted > 65535U || *p != '\0') return false;
  acceptedOut = static_cast<uint16_t>(accepted);
  return true;
}

// Matches "<expectedMux>, CLOSED", "CLOSED", or "+PDP: DEACT" unsolicited socket/bearer closures.
inline bool parseSim800ClosedUrc(const char *line, uint8_t expectedMux) {
  if (!line) return false;
  while (*line == ' ' || *line == '\t') ++line;
  if (strcmp(line, "CLOSED") == 0 || strcmp(line, "+PDP: DEACT") == 0) return true;
  const char *p = line;
  uint32_t mux = 0;
  if (parseUnsignedDecimalField(p, mux) && mux == expectedMux && *p == ',') {
    ++p;
    while (*p == ' ' || *p == '\t') ++p;
    if (strcmp(p, "CLOSED") == 0) return true;
  }
  return false;
}

// Matches "+CIPSTATUS: <expectedMux>,..." and extracts whether socket is still connected.
inline bool parseSim800CipStatusLine(const char *line, uint8_t expectedMux, bool &connectedOut) {
  if (!line) return false;
  while (*line == ' ' || *line == '\t') ++line;
  if (strncmp(line, "+CIPSTATUS:", 11) != 0) return false;
  const char *p = line + 11;
  uint32_t mux = 0;
  if (!parseUnsignedDecimalField(p, mux) || mux != expectedMux || *p != ',') return false;
  if (strstr(p, ",\"CONNECTED\"") != nullptr || strstr(p, ",\"OPENING\"") != nullptr) {
    connectedOut = true;
    return true;
  }
  if (strstr(p, ",\"CLOSED\"") != nullptr ||
      strstr(p, ",\"CLOSING\"") != nullptr ||
      strstr(p, ",\"REMOTE CLOSING\"") != nullptr ||
      strstr(p, ",\"INITIAL\"") != nullptr) {
    connectedOut = false;
    return true;
  }
  return false;
}

// Reproducible, in-project URC-safe SIM800L manual-RX buffered socket transport for BearSSL.
// Replaces TinyGSM 0.12.0's buggy modemGetAvailable()/modemRead()/modemSend() calls without
// modifying any global Arduino library installation:
//   - Strictly separates unsolicited "+CIPRXGET: 1,<mux>" URCs from mode-2 and mode-4 responses.
//   - Never stuffs 0xFF into the TLS byte stream on per-byte UART read timeout.
//   - Pulls <= 64-byte chunks into a 512-byte FIFO inside available(), guaranteeing byte ordering
//     and preventing spurious rlen==0 aborts inside ESP_SSLClient::mUpdateEngine().
//   - Signals clean EOF (available()->1, read()->-1) to ESP_SSLClient::mUpdateEngine() immediately
//     after confirmed remote TCP closure (and draining any remaining modem-buffered bytes) or
//     fatal framing error, eliminating unexplained 60-second stalls when the peer closes early.
class Sim800BufferedSocket {
  static constexpr size_t RX_CAP = 512;
  static constexpr uint16_t MAX_PULL_CHUNK = 64;
  static constexpr uint16_t MAX_SEND_CHUNK = 512;
  static constexpr uint32_t PER_BYTE_TIMEOUT_MS = 500UL;
  static constexpr uint32_t POLL_INTERVAL_MS = 250UL;
  static constexpr uint32_t STATUS_CHECK_COOLDOWN_MS = 500UL;

  Sim800ByteStream &stream_;
  uint8_t mux_ = 0;
  Sim800PlainSocketGuard guard_{};
  Sim800TlsTransportDiagnostics diag_{};
  LocalControlKeepAlive *keepAlive_ = nullptr;

  uint8_t rxBuf_[RX_CAP]{};
  size_t rxHead_ = 0;
  size_t rxTail_ = 0;
  size_t rxCount_ = 0;

  bool tcpOpen_ = false;
  bool remoteClosed_ = false;
  bool finalDrainCheckedAfterClose_ = false;
  bool modemDataHint_ = false;
  uint16_t modemPendingBytes_ = 0;
  uint32_t lastPollMs_ = 0;
  uint32_t lastStatusCheckMs_ = 0;
  bool eofSignalArmed_ = false;
  bool eofSignaled_ = false;

  void clearRx() {
    rxHead_ = 0;
    rxTail_ = 0;
    rxCount_ = 0;
  }

  size_t rxFree() const { return RX_CAP - rxCount_; }

  void pushRxByte(uint8_t b) {
    if (rxCount_ >= RX_CAP) return;
    rxBuf_[rxTail_] = b;
    rxTail_ = (rxTail_ + 1U) % RX_CAP;
    rxCount_++;
  }

  size_t popRxBytes(uint8_t *dst, size_t maxLen) {
    size_t n = 0;
    while (n < maxLen && rxCount_ > 0) {
      dst[n++] = rxBuf_[rxHead_];
      rxHead_ = (rxHead_ + 1U) % RX_CAP;
      rxCount_--;
    }
    return n;
  }

  uint32_t remainingBudgetMs(uint32_t stepCapMs) const {
    if (!guard_.deadlineActive) return stepCapMs;
    const int32_t rem = int32_t(guard_.deadlineMs - stream_.millisNow());
    if (rem <= 0) return 0;
    return static_cast<uint32_t>(rem) < stepCapMs ? static_cast<uint32_t>(rem) : stepCapMs;
  }

  bool checkDeadline() {
    const uint32_t now = stream_.millisNow();
    if (keepAlive_) keepAlive_->onModemWaitSlice(now);
    const bool wasExpired = guard_.deadlineTimedOut;
    if (guard_.checkExpired(now)) {
      if (!wasExpired) {
        diag_.deadlineTimedOut = true;
        diag_.tcpConnectedAtDeadline = (tcpOpen_ && !remoteClosed_);
      }
      return true;
    }
    return false;
  }

  void sendRawLine(const char *cmd) {
    if (!cmd || !cmd[0]) return;
    stream_.writeBytes(reinterpret_cast<const uint8_t *>(cmd), strlen(cmd));
    const uint8_t crlf[2] = {'\r', '\n'};
    stream_.writeBytes(crlf, 2);
    stream_.flush();
  }

  bool readExactByte(uint8_t &outByte, uint32_t timeoutMs) {
    const uint32_t start = stream_.millisNow();
    while (true) {
      if (stream_.available() > 0) {
        const int c = stream_.readByte();
        if (c >= 0) {
          outByte = static_cast<uint8_t>(c);
          return true;
        }
      }
      if (checkDeadline()) return false;
      if (uint32_t(stream_.millisNow() - start) >= timeoutMs) return false;
      stream_.sleepMs(1);
    }
  }

  // Reads one CR/LF-terminated ASCII line into outLine (trimmed of CR/LF).
  // Returns true if a complete line (terminated by '\n') was read before timeout.
  bool readLineBounded(char *outLine, size_t cap, uint32_t timeoutMs) {
    if (!outLine || cap < 2) return false;
    outLine[0] = 0;
    size_t len = 0;
    const uint32_t start = stream_.millisNow();
    while (true) {
      while (stream_.available() > 0) {
        const int c = stream_.readByte();
        if (c < 0) break;
        if (c == '\r') continue;
        if (c == '\n') {
          outLine[len] = 0;
          return true;
        }
        if (len + 1 < cap) {
          outLine[len++] = static_cast<char>(c);
          outLine[len] = 0;
        }
      }
      if (checkDeadline()) return false;
      if (uint32_t(stream_.millisNow() - start) >= timeoutMs) return false;
      stream_.sleepMs(2);
    }
  }

  // Handles any unsolicited SIM800L URC line. Returns true if recognized & consumed as URC.
  bool handleUnsolicitedLine(const char *line) {
    if (!line || !line[0]) return true; // blank line
    uint8_t urcMux = 0;
    if (parseSim800CipRxGetUrc(line, urcMux)) {
      if (urcMux == mux_) {
        modemDataHint_ = true;
        if (diag_.rxUrcCount < 0xFFFFU) diag_.rxUrcCount++;
      }
      return true;
    }
    if (parseSim800ClosedUrc(line, mux_)) {
      if (strcmp(line, "+PDP: DEACT") != 0) diag_.control.tcpClosedUrc = true;
      remoteClosed_ = true;
      tcpOpen_ = false;
      diag_.tcpClosedObserved = true;
      return true;
    }
    if (strncmp(line, "*PSNWID:", 8) == 0 ||
        strncmp(line, "*PSUTTZ:", 8) == 0 ||
        strncmp(line, "+CTZV:", 6) == 0 ||
        strncmp(line, "DST:", 4) == 0 ||
        strncmp(line, "+CGREG:", 7) == 0 ||
        strncmp(line, "+CREG:", 6) == 0 ||
        strcmp(line, "RDY") == 0 ||
        strcmp(line, "Call Ready") == 0 ||
        strcmp(line, "SMS Ready") == 0) {
      return true;
    }
    return false;
  }

  // Drains any already-arrived unsolicited URC lines before issuing an AT command so
  // in-flight URCs cannot collide with command responses.
  void drainUnsolicitedLines() {
    char line[128]{};
    uint8_t safety = 0;
    while (stream_.available() > 0 && safety < 16 && !checkDeadline()) {
      safety++;
      const uint32_t waitMs = remainingBudgetMs(40UL);
      if (waitMs == 0) break;
      if (!readLineBounded(line, sizeof(line), waitMs)) break;
      (void)handleUnsolicitedLine(line);
    }
  }

  bool waitForTrailingOk(uint32_t timeoutMs) {
    char line[128]{};
    const uint32_t start = stream_.millisNow();
    while (!checkDeadline()) {
      const uint32_t elapsed = uint32_t(stream_.millisNow() - start);
      if (elapsed >= timeoutMs) return false;
      const uint32_t step = remainingBudgetMs(timeoutMs - elapsed);
      if (step == 0) return false;
      if (!readLineBounded(line, sizeof(line), step)) return false;
      if (strcmp(line, "OK") == 0) return true;
      if (strcmp(line, "ERROR") == 0 || strncmp(line, "+CME ERROR:", 11) == 0) return false;
      (void)handleUnsolicitedLine(line);
    }
    return false;
  }

  // Queries AT+CIPSTATUS=<mux> cleanly (ignoring interleaved URCs) to confirm live TCP state.
  bool queryModemSocketStatus() {
    if (checkDeadline()) return false;
    drainUnsolicitedLines();
    char cmd[24]{};
    snprintf(cmd, sizeof(cmd), "AT+CIPSTATUS=%u", static_cast<unsigned>(mux_));
    sendRawLine(cmd);

    char line[128]{};
    const uint32_t start = stream_.millisNow();
    bool gotStatus = false;
    bool statusConnected = tcpOpen_;
    while (!checkDeadline()) {
      const uint32_t elapsed = uint32_t(stream_.millisNow() - start);
      if (elapsed >= 1500UL) break;
      const uint32_t step = remainingBudgetMs(1500UL - elapsed);
      if (step == 0) break;
      if (!readLineBounded(line, sizeof(line), step)) break;
      if (handleUnsolicitedLine(line)) continue;
      if (parseSim800CipStatusLine(line, mux_, statusConnected)) {
        gotStatus = true;
        (void)waitForTrailingOk(500UL);
        break;
      }
      if (strcmp(line, "ERROR") == 0 || strncmp(line, "+CME ERROR:", 11) == 0) break;
    }
    lastStatusCheckMs_ = stream_.millisNow();
    if (!gotStatus) diag_.control.cipStatusUnknown = true;
    if (gotStatus) {
      if (!statusConnected) {
        remoteClosed_ = true;
        tcpOpen_ = false;
        diag_.tcpClosedObserved = true;
      }
      return statusConnected;
    }
    return tcpOpen_ && !remoteClosed_;
  }

  // Queries AT+CIPRXGET=4,<mux> strictly requiring mode 4 (never confused by +CIPRXGET: 1,<mux>).
  bool queryModemAvailable(bool allowStatusCheck) {
    if (checkDeadline()) return false;
    drainUnsolicitedLines();
    char cmd[24]{};
    snprintf(cmd, sizeof(cmd), "AT+CIPRXGET=4,%u", static_cast<unsigned>(mux_));
    sendRawLine(cmd);

    char line[128]{};
    const uint32_t start = stream_.millisNow();
    while (!checkDeadline()) {
      const uint32_t elapsed = uint32_t(stream_.millisNow() - start);
      if (elapsed >= 1500UL) break;
      const uint32_t step = remainingBudgetMs(1500UL - elapsed);
      if (step == 0) break;
      if (!readLineBounded(line, sizeof(line), step)) break;
      if (handleUnsolicitedLine(line)) continue;

      uint16_t avail = 0;
      if (parseSim800CipRxGetAvail(line, mux_, avail)) {
        (void)waitForTrailingOk(500UL);
        modemPendingBytes_ = avail;
        if (avail == 0 && allowStatusCheck && !remoteClosed_ &&
            uint32_t(stream_.millisNow() - lastStatusCheckMs_) >= STATUS_CHECK_COOLDOWN_MS) {
          (void)queryModemSocketStatus();
        }
        return true;
      }
      if (strncmp(line, "+CIPRXGET:", 10) == 0) {
        diag_.recordParseError("CIPRXGET4_BAD_HEADER", false);
        continue;
      }
      if (strcmp(line, "ERROR") == 0 || strncmp(line, "+CME ERROR:", 11) == 0) {
        if (!remoteClosed_) {
          (void)queryModemSocketStatus();
        }
        if (!remoteClosed_) {
          diag_.recordParseError("CIPRXGET4_ERROR", false);
        }
        modemPendingBytes_ = 0;
        return false;
      }
    }
    if (!guard_.deadlineTimedOut && !remoteClosed_) {
      diag_.recordParseError("CIPRXGET4_TIMEOUT", false);
    }
    return false;
  }

  // Pulls <= 64 raw bytes via AT+CIPRXGET=2,<mux>,<req> strictly verifying mode 2 and exact length.
  // Never injects 0xFF on byte timeout; sets fatalIoError on framing corruption/truncation.
  int pullFromModem(uint16_t maxBytes) {
    if (checkDeadline()) return -1;
    uint16_t req = maxBytes;
    if (req > MAX_PULL_CHUNK) req = MAX_PULL_CHUNK;
    if (req > rxFree()) req = static_cast<uint16_t>(rxFree());
    if (req == 0) return 0;

    drainUnsolicitedLines();
    char cmd[32]{};
    snprintf(cmd, sizeof(cmd), "AT+CIPRXGET=2,%u,%u", static_cast<unsigned>(mux_), static_cast<unsigned>(req));
    sendRawLine(cmd);

    char line[128]{};
    const uint32_t start = stream_.millisNow();
    while (!checkDeadline()) {
      const uint32_t elapsed = uint32_t(stream_.millisNow() - start);
      if (elapsed >= 2000UL) break;
      const uint32_t step = remainingBudgetMs(2000UL - elapsed);
      if (step == 0) break;
      if (!readLineBounded(line, sizeof(line), step)) break;
      if (handleUnsolicitedLine(line)) continue;

      if (strncmp(line, "+CIPRXGET:", 10) == 0) {
        uint16_t readLen = 0;
        uint16_t remainLen = 0;
        if (!parseSim800CipRxGetReadHeader(line, mux_, req, readLen, remainLen)) {
          diag_.recordParseError("CIPRXGET2_BAD_HEADER", true);
          return -1;
        }
        uint8_t temp[MAX_PULL_CHUNK]{};
        for (uint16_t i = 0; i < readLen; ++i) {
          const uint32_t byteBudget = remainingBudgetMs(PER_BYTE_TIMEOUT_MS);
          if (byteBudget == 0 || !readExactByte(temp[i], byteBudget)) {
            if (!guard_.deadlineTimedOut) {
              diag_.recordParseError("CIPRXGET2_BYTE_TIMEOUT", true);
            }
            return -1;
          }
        }
        for (uint16_t i = 0; i < readLen; ++i) {
          pushRxByte(temp[i]);
        }
        diag_.rxBytes += readLen;
        modemPendingBytes_ = remainLen;
        (void)waitForTrailingOk(500UL);
        return static_cast<int>(readLen);
      }
      if (strcmp(line, "ERROR") == 0 || strncmp(line, "+CME ERROR:", 11) == 0) {
        if (!remoteClosed_) {
          (void)queryModemSocketStatus();
        }
        if (!remoteClosed_) {
          diag_.recordParseError("CIPRXGET2_ERROR", true);
          return -1;
        }
        modemPendingBytes_ = 0;
        return 0;
      }
    }
    if (!guard_.deadlineTimedOut) {
      diag_.recordParseError("CIPRXGET2_TIMEOUT", true);
    }
    return -1;
  }

  Sim800SendPrompt classifySendError(const char *line) const {
    if (strcmp(line, "SEND FAIL") == 0) return Sim800SendPrompt::SEND_FAIL;
    char prefix[8]{};
    snprintf(prefix, sizeof(prefix), "%u,", static_cast<unsigned>(mux_));
    const size_t prefixLen = strlen(prefix);
    if (strncmp(line, prefix, prefixLen) == 0) {
      const char *result = line + prefixLen;
      while (*result == ' ') ++result;
      if (strcmp(result, "SEND FAIL") == 0) return Sim800SendPrompt::MUX_SEND_FAIL;
    }
    if (strcmp(line, "ERROR") == 0 || strncmp(line, "+CME ERROR:", 11) == 0) {
      return Sim800SendPrompt::MODEM_ERROR;
    }
    return Sim800SendPrompt::NONE;
  }

  Sim800SendPrompt waitForSendPrompt(uint32_t timeoutMs) {
    char line[128]{};
    size_t len = 0;
    const uint32_t start = stream_.millisNow();
    while (!checkDeadline()) {
      while (stream_.available() > 0) {
        const int c = stream_.readByte();
        if (c < 0) break;
        // Leave the optional prompt space in RX so a following URC byte is never discarded.
        if (c == '>' && len == 0) return Sim800SendPrompt::READY;
        if (c == '\r') continue;
        if (c == '\n') {
          line[len] = 0;
          len = 0;
          const auto failure = classifySendError(line);
          if (failure != Sim800SendPrompt::NONE) return failure;
          if (handleUnsolicitedLine(line) && remoteClosed_) {
            return strcmp(line, "+PDP: DEACT") == 0
                ? Sim800SendPrompt::PDP_DEACT : Sim800SendPrompt::CLOSED_URC;
          }
          continue;
        }
        if (len + 1 < sizeof(line)) {
          line[len++] = static_cast<char>(c);
          line[len] = 0;
        }
      }
      if (uint32_t(stream_.millisNow() - start) >= timeoutMs) {
        return checkDeadline() ? Sim800SendPrompt::DEADLINE : Sim800SendPrompt::TIMEOUT;
      }
      stream_.sleepMs(2);
    }
    return Sim800SendPrompt::DEADLINE;
  }

  size_t sendSingleChunk(const uint8_t *buf, uint16_t chunkLen) {
    if (checkDeadline() || remoteClosed_) return 0;
    drainUnsolicitedLines();
    if (remoteClosed_) return 0;

    char cmd[32]{};
    snprintf(cmd, sizeof(cmd), "AT+CIPSEND=%u,%u", static_cast<unsigned>(mux_), static_cast<unsigned>(chunkLen));
    sendRawLine(cmd);

    const uint32_t promptStart = stream_.millisNow();
    const uint32_t promptBudget = remainingBudgetMs(5000UL);
    diag_.control.sendMux = mux_;
    diag_.control.sendBytes = chunkLen;
    diag_.control.sendPrompt = waitForSendPrompt(promptBudget);
    diag_.control.promptElapsedMs = uint32_t(stream_.millisNow() - promptStart);
    if (diag_.control.sendPrompt != Sim800SendPrompt::READY) {
      if (!guard_.deadlineTimedOut && !remoteClosed_) {
        diag_.recordParseError("CIPSEND_NO_PROMPT", true);
      }
      return 0;
    }

    stream_.writeBytes(buf, chunkLen);
    stream_.flush();

    char line[128]{};
    const uint32_t start = stream_.millisNow();
    while (!checkDeadline()) {
      const uint32_t elapsed = uint32_t(stream_.millisNow() - start);
      if (elapsed >= 10000UL) break;
      const uint32_t step = remainingBudgetMs(10000UL - elapsed);
      if (step == 0) break;
      if (!readLineBounded(line, sizeof(line), step)) break;

      // The first response line can start with the optional space after the prompt.
      const char *reply = line[0] == ' ' ? line + 1 : line;
      uint16_t accepted = 0;
      if (parseSim800DataAccept(reply, mux_, accepted)) {
        if (accepted == 0 || accepted > chunkLen) {
          diag_.recordParseError("CIPSEND_BAD_ACCEPT", true);
          return 0;
        }
        return accepted;
      }
      // Fallback if quick-send was not active
      char sendOkExpected[16]{};
      snprintf(sendOkExpected, sizeof(sendOkExpected), "%u, SEND OK", static_cast<unsigned>(mux_));
      if (strcmp(reply, sendOkExpected) == 0 || strcmp(reply, "SEND OK") == 0) {
        return chunkLen;
      }
      const auto failure = classifySendError(reply);
      if (failure != Sim800SendPrompt::NONE) {
        if (!remoteClosed_) {
          (void)queryModemSocketStatus();
        }
        if (!remoteClosed_) {
          diag_.recordParseError(sim800SendPromptName(failure), true);
        }
        return 0;
      }
      if (handleUnsolicitedLine(reply)) {
        if (remoteClosed_) return 0;
      }
    }
    if (!guard_.deadlineTimedOut && !remoteClosed_) {
      diag_.recordParseError("CIPSEND_NO_ACCEPT", true);
    }
    return 0;
  }

public:
  Sim800BufferedSocket(Sim800ByteStream &stream, uint8_t mux = 0)
      : stream_(stream), mux_(mux) {}

  void beginDialWindow(LocalControlKeepAlive *keepAlive) {
    keepAlive_ = keepAlive;
    clearRx();
    tcpOpen_ = false;
    remoteClosed_ = false;
    finalDrainCheckedAfterClose_ = false;
    modemDataHint_ = false;
    modemPendingBytes_ = 0;
    lastPollMs_ = 0;
    lastStatusCheckMs_ = 0;
    eofSignalArmed_ = false;
    eofSignaled_ = false;
    diag_.reset();
    guard_.beginDialWindow();
  }

  bool authorizeDial(const char *host, uint16_t port) {
    return guard_.authorizeDial(host, port);
  }

  void recordDialOutcome(bool connectedOk) {
    guard_.recordDialOutcome(connectedOk);
    clearRx();
    tcpOpen_ = connectedOk;
    remoteClosed_ = !connectedOk;
    finalDrainCheckedAfterClose_ = false;
    modemDataHint_ = false;
    modemPendingBytes_ = 0;
    eofSignaled_ = false;
    const uint32_t now = stream_.millisNow();
    lastPollMs_ = now;
    lastStatusCheckMs_ = now;
  }

  void resetTlsDiagnostics() {
    diag_.reset();
    eofSignaled_ = false;
  }

  void armDeadline(uint32_t nowMs, uint32_t budgetMs, LocalControlKeepAlive *keepAlive, bool abortOnClosure = true) {
    keepAlive_ = keepAlive;
    eofSignalArmed_ = abortOnClosure;
    eofSignaled_ = false;
    guard_.armDeadline(nowMs, budgetMs);
  }

  void disarmDeadline() {
    guard_.disarmDeadline();
    eofSignalArmed_ = false;
    keepAlive_ = nullptr;
  }

  const Sim800PlainSocketGuard &guard() const { return guard_; }
  const Sim800TlsTransportDiagnostics &diagnostics() const { return diag_; }
  bool redialRejected() const { return guard_.redialRejected; }
  bool deadlineTimedOut() const { return guard_.deadlineTimedOut; }
  bool tcpEstablished() const { return guard_.tcpEstablished && tcpOpen_ && !remoteClosed_; }

  bool isConnected() {
    if (checkDeadline()) return false;
    if (guard_.shouldShortCircuitConnectedBeforeFirstWrite(stream_.millisNow())) {
      return tcpOpen_ && !remoteClosed_;
    }
    if (rxCount_ > 0 || modemPendingBytes_ > 0) return true;
    drainUnsolicitedLines();
    if (remoteClosed_) return false;
    const uint32_t now = stream_.millisNow();
    if (uint32_t(now - lastStatusCheckMs_) >= STATUS_CHECK_COOLDOWN_MS) {
      (void)queryModemAvailable(true);
    }
    return (rxCount_ > 0 || modemPendingBytes_ > 0 || (tcpOpen_ && !remoteClosed_));
  }

  int available() {
    if (checkDeadline()) {
      if (eofSignalArmed_) {
        eofSignaled_ = true;
        return 1;
      }
      return 0;
    }
    if (!guard_.firstWriteCompleted) {
      return 0;
    }
    if (diag_.fatalIoError) {
      if (eofSignalArmed_) {
        eofSignaled_ = true;
        return 1;
      }
      return 0;
    }
    if (rxCount_ > 0) {
      return static_cast<int>(rxCount_);
    }

    drainUnsolicitedLines();

    // If modem already confirmed remaining bytes, pull one bounded chunk into rxBuf_ now
    // so read() is guaranteed to return > 0 bytes without tripping BearSSL rlen<=0 aborts.
    if (modemPendingBytes_ > 0) {
      const int pulled = pullFromModem(modemPendingBytes_);
      if (pulled > 0) return static_cast<int>(rxCount_);
      if (pulled < 0 || diag_.fatalIoError || guard_.deadlineTimedOut) {
        if (eofSignalArmed_) {
          eofSignaled_ = true;
          return 1;
        }
        return 0;
      }
    }

    const uint32_t now = stream_.millisNow();
    const bool needFinalCloseDrain = remoteClosed_ && !finalDrainCheckedAfterClose_;
    const bool shouldPoll = modemDataHint_ || needFinalCloseDrain ||
                            (!remoteClosed_ && uint32_t(now - lastPollMs_) >= POLL_INTERVAL_MS);
    if (shouldPoll) {
      modemDataHint_ = false;
      lastPollMs_ = now;
      (void)queryModemAvailable(!remoteClosed_);
      if (needFinalCloseDrain) {
        finalDrainCheckedAfterClose_ = true;
      }
      if (modemPendingBytes_ > 0) {
        const int pulled = pullFromModem(modemPendingBytes_);
        if (pulled > 0) return static_cast<int>(rxCount_);
        if (pulled < 0 || diag_.fatalIoError || guard_.deadlineTimedOut) {
          if (eofSignalArmed_) {
            eofSignaled_ = true;
            return 1;
          }
          return 0;
        }
      }
    }

    // Confirmed remote TCP closure with 0 bytes remaining in both local FIFO and modem buffer:
    // signal immediate EOF to ESP_SSLClient::mUpdateEngine() instead of spinning for 60 s!
    if (remoteClosed_ && finalDrainCheckedAfterClose_ && rxCount_ == 0 && modemPendingBytes_ == 0) {
      if (eofSignalArmed_) {
        eofSignaled_ = true;
        return 1;
      }
      return 0;
    }

    if (guard_.deadlineTimedOut || diag_.fatalIoError) {
      if (eofSignalArmed_) {
        eofSignaled_ = true;
        return 1;
      }
      return 0;
    }

    // Bounded short sleep so tight BearSSL polling yields cleanly and services keepAlive.
    const uint32_t slice = remainingBudgetMs(8UL);
    if (slice > 0) {
      stream_.sleepMs(slice);
      if (checkDeadline() && eofSignalArmed_) {
        eofSignaled_ = true;
        return 1;
      }
    }
    return 0;
  }

  int read(uint8_t *buffer, size_t n) {
    if (!buffer || n == 0) return 0;
    if (checkDeadline()) return -1;
    if (eofSignaled_ && rxCount_ == 0) return -1;
    if (diag_.fatalIoError && rxCount_ == 0) return -1;

    const size_t clamped = Sim800PlainSocketGuard::clampReadSize(n);
    if (rxCount_ == 0 && modemPendingBytes_ > 0) {
      const int pulled = pullFromModem(static_cast<uint16_t>(clamped));
      if (pulled < 0) return -1;
    }
    if (rxCount_ > 0) {
      return static_cast<int>(popRxBytes(buffer, clamped));
    }
    if (remoteClosed_ && finalDrainCheckedAfterClose_ && modemPendingBytes_ == 0) {
      return -1;
    }
    return 0;
  }

  size_t write(const uint8_t *buf, size_t size) {
    if (!buf || size == 0) return 0;
    if (checkDeadline() || remoteClosed_ || diag_.fatalIoError) return 0;
    size_t totalSent = 0;
    while (totalSent < size) {
      const size_t rem = size - totalSent;
      const uint16_t chunk = rem > MAX_SEND_CHUNK ? MAX_SEND_CHUNK : static_cast<uint16_t>(rem);
      const size_t sent = sendSingleChunk(buf + totalSent, chunk);
      const uint32_t now = stream_.millisNow();
      guard_.noteWriteAttempt(now, sent);
      if (sent == 0) break;
      totalSent += sent;
      diag_.txBytes += static_cast<uint32_t>(sent);
      lastPollMs_ = now;
      if (checkDeadline()) break;
    }
    return totalSent;
  }

  void closeTcp(uint32_t maxWaitMs) {
    clearRx();
    modemPendingBytes_ = 0;
    modemDataHint_ = false;
    eofSignaled_ = false;
    const uint32_t waitCap = maxWaitMs > 1000UL ? 1000UL : maxWaitMs;
    if (tcpOpen_ || guard_.tcpEstablished) {
      char cmd[24]{};
      snprintf(cmd, sizeof(cmd), "AT+CIPCLOSE=%u,1", static_cast<unsigned>(mux_));
      sendRawLine(cmd);
      char line[96]{};
      const uint32_t start = stream_.millisNow();
      while (uint32_t(stream_.millisNow() - start) < waitCap) {
        if (!readLineBounded(line, sizeof(line), 200UL)) continue;
        if (strstr(line, "CLOSE OK") != nullptr || strcmp(line, "ERROR") == 0) break;
      }
    }
    tcpOpen_ = false;
    remoteClosed_ = true;
    guard_.tcpEstablished = false;
  }
};

// Portable AT command channel abstraction for SIM800L TCP/IP toolkit & DNS state machine.
class Sim800lAtChannel {
public:
  virtual bool transactAt(
      const char *cmd,
      const char *requiredToken,
      char *captureBuf,
      size_t captureCap,
      uint32_t timeoutMs,
      LocalControlKeepAlive *keepAlive) = 0;
  virtual ~Sim800lAtChannel() {}
};

// Validates a public/routable or carrier-assigned non-zero IPv4 address ("a.b.c.d").
inline bool parseValidSim800Ipv4(const char *s, bool requirePublicRoutable, char normalizedOut[24] = nullptr) {
  if (normalizedOut) normalizedOut[0] = 0;
  if (!s || !s[0]) return false;
  unsigned octets[4]{};
  size_t part = 0;
  size_t digits = 0;
  for (size_t i = 0; s[i] != '\0'; ++i) {
    const char ch = s[i];
    if (ch == '.') {
      if (digits == 0 || part >= 3) return false;
      ++part;
      digits = 0;
      continue;
    }
    if (ch < '0' || ch > '9' || ++digits > 3) return false;
    octets[part] = octets[part] * 10U + static_cast<unsigned>(ch - '0');
    if (octets[part] > 255U) return false;
  }
  if (part != 3 || digits == 0) return false;
  const unsigned a = octets[0], b = octets[1], c = octets[2], d = octets[3];
  if (a == 0 || a >= 224 || a == 127) return false;
  if (a == 169 && b == 254) return false;
  if (requirePublicRoutable) {
    if (a == 10) return false;
    if (a == 172 && b >= 16 && b <= 31) return false;
    if (a == 192 && b == 168) return false;
    if (a == 100 && b >= 64 && b <= 127) return false;
  }
  if (normalizedOut) {
    snprintf(normalizedOut, 24, "%u.%u.%u.%u", a, b, c, d);
  }
  return true;
}

// Extracts the first valid carrier-assigned local IPv4 address from a multi-line AT+CIFSR response.
inline bool extractSim800CifsrIpv4(const char *rawBuf, char ipOut[24]) {
  if (ipOut) ipOut[0] = 0;
  if (!rawBuf || !rawBuf[0]) return false;
  const char *cur = rawBuf;
  while (*cur) {
    while (*cur == '\r' || *cur == '\n' || *cur == ' ' || *cur == '\t') ++cur;
    if (!*cur) break;
    const char *eol = cur;
    while (*eol && *eol != '\r' && *eol != '\n') ++eol;
    char line[64]{};
    size_t n = static_cast<size_t>(eol - cur);
    if (n >= sizeof(line)) n = sizeof(line) - 1;
    memcpy(line, cur, n);
    line[n] = 0;
    copySingleLineTrimmed(line, line, sizeof(line));
    if (parseValidSim800Ipv4(line, false, ipOut)) {
      return true;
    }
    cur = eol;
  }
  return false;
}

// Queries SIM800L TCP/IP toolkit state via AT+CIPSTATUS ("STATE: <state>").
inline bool querySim800CipState(
    Sim800lAtChannel &at,
    char stateOut[24],
    uint32_t timeoutMs,
    LocalControlKeepAlive *keepAlive) {
  if (stateOut) stateOut[0] = 0;
  char buf[256]{};
  if (!at.transactAt("AT+CIPSTATUS", "STATE:", buf, sizeof(buf), timeoutMs, keepAlive)) {
    return false;
  }
  const char *p = strstr(buf, "STATE:");
  if (!p) return false;
  p += 6;
  while (*p == ' ' || *p == '\t') ++p;
  char line[32]{};
  size_t i = 0;
  while (p[i] && p[i] != '\r' && p[i] != '\n' && i + 1 < sizeof(line)) {
    line[i] = p[i];
    ++i;
  }
  line[i] = 0;
  copySingleLineTrimmed(line, line, sizeof(line));
  static const char *const KNOWN_STATES[] = {
    "IP INITIAL", "IP START", "IP CONFIG", "IP GPRSACT", "IP STATUS",
    "TCP CONNECTING", "CONNECT OK", "TCP CLOSING", "TCP CLOSED", "IP PROCESSING", "PDP DEACT"
  };
  for (size_t k = 0; k < sizeof(KNOWN_STATES) / sizeof(KNOWN_STATES[0]); ++k) {
    if (strcmp(line, KNOWN_STATES[k]) == 0) {
      if (stateOut) snprintf(stateOut, 24, "%s", KNOWN_STATES[k]);
      return true;
    }
  }
  return false;
}

enum class NtpServerSelection : uint8_t { PRIMARY_WITH_FALLBACK, POOL_ONLY, CLOUDFLARE_ONLY };

struct SapbrNtpReport {
  int poolCode = -1;
  int cloudflareCode = -1;
  bool bearerClosed = false;
  uint32_t sampledAtMs = 0;
  char detail[64]{};
};

inline int parseSim800CntpResult(const char *reply) {
  const char *line = strstr(reply, "+CNTP:");
  if (!line || (line != reply && line[-1] != '\n') || strstr(line + 6, "+CNTP:")) return -1;
  const char *p = line + 6;
  while (*p == ' ' || *p == '\t') ++p;
  if (*p < '0' || *p > '9') return -1;
  int code = *p++ - '0';
  if (*p >= '0' && *p <= '9') code = code * 10 + (*p++ - '0');
  while (*p == ' ' || *p == '\t') ++p;
  if (*p == '\r') ++p;
  return *p == '\n' ? code : -1;
}

inline bool sim800SapbrStateIs(const char *reply, unsigned profile, char state) {
  const char *line = strstr(reply, "+SAPBR:");
  if (!line || (line != reply && line[-1] != '\n') || strstr(line + 7, "+SAPBR:") ||
      strstr(reply, "DEACT")) return false;
  const char *p = line + 7;
  const auto skipSpace = [&]() { while (*p == ' ' || *p == '\t') ++p; };
  skipSpace();
  if (profile < 1 || profile > 3 || *p != static_cast<char>('0' + profile)) return false;
  ++p;
  skipSpace();
  if (*p++ != ',') return false;
  skipSpace();
  if (*p++ != state) return false;
  skipSpace();
  if (*p++ != ',') return false;
  skipSpace();
  const bool quoted = *p == '"';
  if (quoted) ++p;
  char ip[16]{};
  size_t length = 0;
  while ((*p >= '0' && *p <= '9') || *p == '.') {
    if (length + 1 >= sizeof(ip)) return false;
    ip[length++] = *p++;
  }
  if (quoted && *p++ != '"') return false;
  skipSpace();
  if (*p == '\r') ++p;
  if (*p++ != '\n') return false;
  while (*p == '\r' || *p == '\n') ++p;
  if (strncmp(p, "OK\r\n", 4) != 0 && strncmp(p, "OK\n", 3) != 0) return false;
  if (state == '1') return parseValidSim800Ipv4(ip, false);
  return strcmp(ip, "0.0.0.0") == 0 || parseValidSim800Ipv4(ip, false);
}

// One exclusive SAPBR operation. A terminal server-path result can select one alternate
// query. A host timeout or ambiguous response ends the operation, since a late URC could
// otherwise be mistaken for the alternate server's result.
template <typename MonotonicNow>
inline ModemStatus syncSim800SapbrNtp(
    Sim800lAtChannel &at, const char *apn, NtpServerSelection selection, MonotonicNow now,
    LocalControlKeepAlive *keepAlive, char cclkOut[64], SapbrNtpReport &out) {
  out = SapbrNtpReport{};
  if (cclkOut) cclkOut[0] = 0;
  const auto detail = [&](const char *value) { snprintf(out.detail, sizeof(out.detail), "%s", value); };
  if (!apn || !apn[0] || strlen(apn) > 50 || strpbrk(apn, "\"\\\r\n")) {
    detail("SAPBR_APN_INVALID");
    return ModemStatus::APN_MISMATCH;
  }

  const uint32_t start = now();
  constexpr uint32_t workBudget = STAGE_BUDGET_NTP_MS - 6000UL; // reserve restore, close and status query
  constexpr uint32_t shortCommandMs = 1500UL;
  constexpr uint32_t minimumFallbackResponseMs = 5000UL;
  constexpr uint32_t minimumFallbackWorkMs = 2 * shortCommandMs + minimumFallbackResponseMs;
  constexpr unsigned profile = SIM800_NTP_BEARER_PROFILE;
  char reply[192]{};
  char command[112]{};
  char bearerStatus[24]{};
  snprintf(bearerStatus, sizeof(bearerStatus), "AT+SAPBR=2,%u", profile);
  char sampledClock[64]{};
  bool closeRequired = false;
  bool restorePrimary = false;
  const auto transact = [&](const char *cmd, const char *token, uint32_t stepMs, uint32_t limit) {
    const uint32_t elapsed = uint32_t(now() - start);
    if (elapsed >= limit) return false;
    const uint32_t remaining = limit - elapsed;
    return at.transactAt(cmd, token, reply, sizeof(reply), stepMs < remaining ? stepMs : remaining, keepAlive);
  };
  const auto configure = [&](const char *server, uint32_t limit) {
    snprintf(command, sizeof(command), "AT+CNTP=\"%s\",%d", server, SIM800_NTP_POLICY_TZ_QUARTERS);
    return transact(command, "OK", shortCommandMs, limit);
  };
  const auto sync = [&](const char *server, int &code, bool automaticFallback) {
    const uint32_t deadline = automaticFallback ? workBudget - shortCommandMs : workBudget;
    if (!configure(server, deadline)) {
      detail("CNTP_CONFIG_FAILED");
      return false;
    }
    if (automaticFallback && uint32_t(now() - start) > deadline - minimumFallbackResponseMs) {
      detail("CNTP_FALLBACK_INSUFFICIENT_TIME");
      return false;
    }
    if (!transact("AT+CNTP", "+CNTP:", 12000, deadline)) {
      detail("CNTP_AT_TIMEOUT_OR_ERROR");
      return false;
    }
    code = parseSim800CntpResult(reply);
    if (code < 0) {
      detail("CNTP_RESULT_AMBIGUOUS");
      return false;
    }
    snprintf(out.detail, sizeof(out.detail), "+CNTP: %d", code);
    return true;
  };

  ModemStatus result = ModemStatus::CLOCK_UNAVAILABLE;
  do {
    if (!transact(bearerStatus, "OK", shortCommandMs, workBudget)) {
      detail("SAPBR_PRECHECK_UNCONFIRMED");
      break;
    }
    if (!sim800SapbrStateIs(reply, profile, '3')) {
      closeRequired = sim800SapbrStateIs(reply, profile, '0') || sim800SapbrStateIs(reply, profile, '1') ||
                      sim800SapbrStateIs(reply, profile, '2');
      detail("SAPBR_NOT_CLOSED_AT_ENTRY");
      break;
    }
    out.bearerClosed = true;
    snprintf(command, sizeof(command), "AT+SAPBR=3,%u,\"Contype\",\"GPRS\"", profile);
    if (!transact(command, "OK", shortCommandMs, workBudget)) {
      detail("SAPBR_CONTYPE_FAILED");
      break;
    }
    snprintf(command, sizeof(command), "AT+SAPBR=3,%u,\"APN\",\"%s\"", profile, apn);
    if (!transact(command, "OK", shortCommandMs, workBudget)) {
      detail("SAPBR_APN_FAILED");
      break;
    }
    closeRequired = true;
    out.bearerClosed = false;
    snprintf(command, sizeof(command), "AT+SAPBR=1,%u", profile);
    (void)transact(command, "OK", 10000, workBudget);
    if (!transact(bearerStatus, "OK", shortCommandMs, workBudget) || !sim800SapbrStateIs(reply, profile, '1')) {
      detail("SAPBR_OPEN_UNCONFIRMED");
      result = ModemStatus::GPRS_ATTACH_FAILED;
      break;
    }
    snprintf(command, sizeof(command), "AT+CNTPCID=%u", profile);
    if (!transact(command, "OK", shortCommandMs, workBudget)) {
      detail("CNTPCID_FAILED");
      break;
    }

    if (selection != NtpServerSelection::CLOUDFLARE_ONLY && !sync(SIM800_NTP_SERVER, out.poolCode, false)) break;
    const bool fallback = selection == NtpServerSelection::PRIMARY_WITH_FALLBACK &&
                          out.poolCode >= 62 && out.poolCode <= 65;
    if (selection == NtpServerSelection::CLOUDFLARE_ONLY || fallback) {
      restorePrimary = true;
      if (fallback) {
        if (uint32_t(now() - start) >= workBudget - minimumFallbackWorkMs) {
          detail("CNTP_FALLBACK_INSUFFICIENT_TIME");
          break;
        }
        if (!transact(bearerStatus, "OK", shortCommandMs, workBudget) ||
            !sim800SapbrStateIs(reply, profile, '1')) {
          detail("CNTP_FALLBACK_BEARER_UNCONFIRMED");
          break;
        }
        if (uint32_t(now() - start) > workBudget - minimumFallbackWorkMs) {
          detail("CNTP_FALLBACK_INSUFFICIENT_TIME");
          break;
        }
      }
      if (!sync(SIM800_NTP_ALTERNATE, out.cloudflareCode, fallback)) break;
    }
    if (out.poolCode != 1 && out.cloudflareCode != 1) break;

    if (!transact("AT+CCLK?", "OK", shortCommandMs, workBudget)) {
      detail("NTP_CCLK_UNAVAILABLE");
      break;
    }
    const char *cclk = strstr(reply, "+CCLK:");
    if (!cclk) {
      detail("NTP_CCLK_UNAVAILABLE");
      break;
    }
    copySingleLineTrimmed(cclk, sampledClock, sizeof(sampledClock));
    out.sampledAtMs = now();
    result = ModemStatus::OK;
  } while (false);

  const bool restored = !restorePrimary || configure(SIM800_NTP_SERVER, STAGE_BUDGET_NTP_MS);
  if (closeRequired) {
    snprintf(command, sizeof(command), "AT+SAPBR=0,%u", profile);
    (void)transact(command, "OK", 3000, STAGE_BUDGET_NTP_MS);
    out.bearerClosed = transact(bearerStatus, "OK", shortCommandMs, STAGE_BUDGET_NTP_MS) &&
                       sim800SapbrStateIs(reply, profile, '3');
    if (!out.bearerClosed) {
      detail("SAPBR_CLOSE_UNCONFIRMED");
      return ModemStatus::CLOCK_UNAVAILABLE;
    }
  }
  if (!restored) {
    detail("CNTP_PRIMARY_RESTORE_FAILED");
    return ModemStatus::CLOCK_UNAVAILABLE;
  }
  if (result == ModemStatus::OK && cclkOut) copySingleLineTrimmed(sampledClock, cclkOut, 64);
  return result;
}

// Initializes the SIM800L TCP/IP toolkit cleanly for TinyGSM socket operations (GsmClientSim800 mux=0):
//   1. Ensures SAPBR bearer 1 (used only for SNTP) is closed so it never conflicts with AT+CIICR.
//   2. Verifies AT+CGATT? == 1 (attaching via AT+CGATT=1 only if detached; NEVER sends AT+CGATT=0).
//   3. Verifies or resets TCP/IP toolkit state to "IP INITIAL" via AT+CIPSHUT (never assuming CGATT=1
//      means the TCP/IP toolkit is initialized).
//   4. Configures TinyGSM-required socket framing: AT+CIPMUX=1, AT+CIPQSEND=1, AT+CIPRXGET=1, AT+CIPSSL=0.
//   5. Executes AT+CSTT="<apn>","","" (verifying "IP START"), AT+CIICR, AT+CIFSR;E0 (verifying valid
//      local IPv4 and "IP STATUS"), and AT+CDNSCFG="8.8.8.8","8.8.4.4".
inline ModemStatus initializeSim800TcpIpToolkit(
    Sim800lAtChannel &at,
    const char *apn,
    char ipOut[24],
    char detailOut[40],
    LocalControlKeepAlive *keepAlive) {
  if (ipOut) snprintf(ipOut, 24, "NONE");
  if (detailOut) snprintf(detailOut, 40, "NOT_STARTED");
  if (!apn || !apn[0]) {
    if (detailOut) snprintf(detailOut, 40, "APN_EMPTY");
    return ModemStatus::APN_MISMATCH;
  }
  const size_t apnLen = strlen(apn);
  if (apnLen > 50) {
    if (detailOut) snprintf(detailOut, 40, "APN_TOO_LONG");
    return ModemStatus::APN_MISMATCH;
  }
  for (size_t i = 0; i < apnLen; ++i) {
    const unsigned char c = static_cast<unsigned char>(apn[i]);
    if (c < 0x20 || c >= 0x7F || c == '"' || c == '\\') {
      if (detailOut) snprintf(detailOut, 40, "APN_INVALID_CHARS");
      return ModemStatus::APN_MISMATCH;
    }
  }

  char buf[256]{};
  char cmd[112]{};

  // 1. Ensure SAPBR bearer 1 is closed (status 3 = closed) so SAPBR never conflicts with AT+CIICR.
  if (at.transactAt("AT+SAPBR=2,1", "OK", buf, sizeof(buf), 1500, keepAlive)) {
    if (strstr(buf, "+SAPBR: 1,1") != nullptr || strstr(buf, "+SAPBR: 1,0") != nullptr ||
        strstr(buf, "+SAPBR: 1,2") != nullptr) {
      at.transactAt("AT+SAPBR=0,1", "OK", buf, sizeof(buf), 3000, keepAlive);
    }
  }

  // 2. Verify GPRS packet domain attachment (AT+CGATT? == 1). Only attach if currently detached.
  bool attached = false;
  if (at.transactAt("AT+CGATT?", "OK", buf, sizeof(buf), 2000, keepAlive) &&
      strstr(buf, "+CGATT: 1") != nullptr) {
    attached = true;
  } else {
    if (at.transactAt("AT+CGATT=1", "OK", buf, sizeof(buf), 15000, keepAlive) &&
        at.transactAt("AT+CGATT?", "OK", buf, sizeof(buf), 2000, keepAlive) &&
        strstr(buf, "+CGATT: 1") != nullptr) {
      attached = true;
    }
  }
  if (!attached) {
    if (detailOut) snprintf(detailOut, 40, "CGATT_ATTACH_FAILED");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }

  // 3. Establish clean "IP INITIAL" TCP/IP toolkit state (never assume CGATT=1 means TCP/IP is ready).
  char cipState[24]{};
  if (!querySim800CipState(at, cipState, 2000, keepAlive) || strcmp(cipState, "IP INITIAL") != 0) {
    if (!at.transactAt("AT+CIPSHUT", "SHUT OK", buf, sizeof(buf), 10000, keepAlive)) {
      if (detailOut) snprintf(detailOut, 40, "CIPSHUT_FAILED");
      return ModemStatus::GPRS_ATTACH_FAILED;
    }
    if (!querySim800CipState(at, cipState, 2000, keepAlive) || strcmp(cipState, "IP INITIAL") != 0) {
      if (detailOut) snprintf(detailOut, 40, "STATE_NOT_IP_INITIAL");
      return ModemStatus::GPRS_ATTACH_FAILED;
    }
  }

  // 4. Configure TinyGSM-required nontransparent multi-socket modes while in IP INITIAL.
  if (!at.transactAt("AT+CIPMUX=1", "OK", buf, sizeof(buf), 1500, keepAlive)) {
    if (detailOut) snprintf(detailOut, 40, "CIPMUX_FAILED");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }
  if (!at.transactAt("AT+CIPQSEND=1", "OK", buf, sizeof(buf), 1500, keepAlive)) {
    if (detailOut) snprintf(detailOut, 40, "CIPQSEND_FAILED");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }
  if (!at.transactAt("AT+CIPRXGET=1", "OK", buf, sizeof(buf), 1500, keepAlive)) {
    if (detailOut) snprintf(detailOut, 40, "CIPRXGET_FAILED");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }
  if (!at.transactAt("AT+CIPSSL=0", "OK", buf, sizeof(buf), 1500, keepAlive)) {
    if (detailOut) snprintf(detailOut, 40, "CIPSSL0_FAILED");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }

  // 5. Start task (AT+CSTT -> IP START), bring up wireless link (AT+CIICR), and read local IP (AT+CIFSR -> IP STATUS).
  snprintf(cmd, sizeof(cmd), "AT+CSTT=\"%s\",\"\",\"\"", apn);
  if (!at.transactAt(cmd, "OK", buf, sizeof(buf), 3000, keepAlive)) {
    if (detailOut) snprintf(detailOut, 40, "CSTT_FAILED");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }
  if (!querySim800CipState(at, cipState, 2000, keepAlive) || strcmp(cipState, "IP START") != 0) {
    if (detailOut) snprintf(detailOut, 40, "STATE_NOT_IP_START");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }
  if (!at.transactAt("AT+CIICR", "OK", buf, sizeof(buf), 30000, keepAlive)) {
    if (detailOut) snprintf(detailOut, 40, "CIICR_FAILED");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }

  // Query assigned IPv4 via AT+CIFSR;E0 (accepting valid IPv4 even if bare CIFSR response omits OK).
  char parsedIp[24]{};
  (void)at.transactAt("AT+CIFSR;E0", "OK", buf, sizeof(buf), 5000, keepAlive);
  if (!extractSim800CifsrIpv4(buf, parsedIp)) {
    if (detailOut) snprintf(detailOut, 40, "CIFSR_NO_VALID_IP");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }
  if (!querySim800CipState(at, cipState, 2000, keepAlive) || strcmp(cipState, "IP STATUS") != 0) {
    if (detailOut) snprintf(detailOut, 40, "STATE_NOT_IP_STATUS");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }
  if (!at.transactAt("AT+CDNSCFG=\"8.8.8.8\",\"8.8.4.4\"", "OK", buf, sizeof(buf), 1500, keepAlive)) {
    if (detailOut) snprintf(detailOut, 40, "CDNSCFG_FAILED");
    return ModemStatus::GPRS_ATTACH_FAILED;
  }

  if (ipOut) snprintf(ipOut, 24, "%s", parsedIp);
  if (detailOut) snprintf(detailOut, 40, "IP_STATUS_READY");
  return ModemStatus::OK;
}

// Parses SIM800L AT+CDNSGIP response:
//   Success: +CDNSGIP: 1,"<host>","<publicIpv4>"[,"<publicIpv4_2>"]
//   Failure: +CDNSGIP: 0,<dnsErrCode>
inline bool parseSim800CdnsgipResponse(
    const char *rawBuf,
    const char *expectedHost,
    char resolvedIpOut[24],
    int &dnsCodeOut,
    char detailOut[40]) {
  if (resolvedIpOut) resolvedIpOut[0] = 0;
  dnsCodeOut = -1;
  if (detailOut) snprintf(detailOut, 40, "CDNSGIP_MALFORMED");
  if (!rawBuf || !expectedHost || !expectedHost[0]) return false;

  const char *p = strstr(rawBuf, "+CDNSGIP:");
  if (!p) {
    if (detailOut) snprintf(detailOut, 40, "CDNSGIP_MISSING");
    return false;
  }
  p += 9;
  while (*p == ' ' || *p == '\t') ++p;
  if (*p == '0') {
    const char *q = p + 1;
    while (*q == ' ' || *q == '\t') ++q;
    int errCode = 0;
    if (*q == ',') {
      ++q;
      while (*q == ' ' || *q == '\t') ++q;
      while (*q >= '0' && *q <= '9' && errCode < 10000) {
        errCode = errCode * 10 + (*q - '0');
        ++q;
      }
    }
    dnsCodeOut = errCode;
    if (detailOut) snprintf(detailOut, 40, "CDNSGIP_ERR_%d", errCode);
    return false;
  }
  if (*p != '1') return false;

  const char *qHost1 = strchr(p, '"');
  const char *qHost2 = qHost1 ? strchr(qHost1 + 1, '"') : nullptr;
  if (!qHost1 || !qHost2 || qHost2 <= qHost1 + 1) return false;
  const size_t hostLen = static_cast<size_t>(qHost2 - (qHost1 + 1));
  if (hostLen != strlen(expectedHost) || strncmp(qHost1 + 1, expectedHost, hostLen) != 0) {
    if (detailOut) snprintf(detailOut, 40, "CDNSGIP_HOST_MISMATCH");
    return false;
  }

  const char *qIp1 = strchr(qHost2 + 1, '"');
  const char *qIp2 = qIp1 ? strchr(qIp1 + 1, '"') : nullptr;
  if (!qIp1 || !qIp2 || qIp2 <= qIp1 + 1) return false;
  const size_t ipLen = static_cast<size_t>(qIp2 - (qIp1 + 1));
  if (ipLen >= 24) return false;
  char ipCandidate[24]{};
  memcpy(ipCandidate, qIp1 + 1, ipLen);
  ipCandidate[ipLen] = 0;
  if (!parseValidSim800Ipv4(ipCandidate, true, resolvedIpOut)) {
    if (detailOut) snprintf(detailOut, 40, "CDNSGIP_NONPUBLIC_IP");
    return false;
  }
  dnsCodeOut = 1;
  if (detailOut) snprintf(detailOut, 40, "CDNSGIP_OK");
  return true;
}

// Resolves a hostname to a verified public IPv4 address using SIM800L AT+CDNSGIP.
inline ModemStatus resolveSim800Dns(
    Sim800lAtChannel &at,
    const char *host,
    char resolvedIpOut[24],
    int &dnsCodeOut,
    char detailOut[40],
    uint32_t timeoutMs,
    LocalControlKeepAlive *keepAlive) {
  if (resolvedIpOut) resolvedIpOut[0] = 0;
  dnsCodeOut = -1;
  if (!host || !host[0] || strlen(host) > 120) {
    if (detailOut) snprintf(detailOut, 40, "DNS_HOST_INVALID");
    return ModemStatus::DNS_RESOLVE_FAILED;
  }
  char cmd[160]{};
  snprintf(cmd, sizeof(cmd), "AT+CDNSGIP=\"%s\"", host);
  char buf[256]{};
  const bool gotToken = at.transactAt(cmd, "+CDNSGIP:", buf, sizeof(buf), timeoutMs, keepAlive);
  if (!gotToken && strstr(buf, "+CDNSGIP:") == nullptr) {
    if (strstr(buf, "ERROR") != nullptr) {
      if (detailOut) snprintf(detailOut, 40, "CDNSGIP_AT_ERROR");
    } else {
      if (detailOut) snprintf(detailOut, 40, "CDNSGIP_TIMEOUT");
    }
    return ModemStatus::DNS_RESOLVE_FAILED;
  }
  if (!parseSim800CdnsgipResponse(buf, host, resolvedIpOut, dnsCodeOut, detailOut)) {
    return ModemStatus::DNS_RESOLVE_FAILED;
  }
  return ModemStatus::OK;
}

// Bounded teardown of the SIM800L TCP/IP toolkit context via AT+CIPSHUT (without AT+CGATT=0).
inline bool shutdownSim800TcpIpToolkit(
    Sim800lAtChannel &at,
    char detailOut[40],
    uint32_t timeoutMs,
    LocalControlKeepAlive *keepAlive) {
  char buf[128]{};
  if (at.transactAt("AT+CIPSHUT", "SHUT OK", buf, sizeof(buf), timeoutMs, keepAlive)) {
    if (detailOut) snprintf(detailOut, 40, "CIPSHUT_OK");
    return true;
  }
  if (detailOut) snprintf(detailOut, 40, "CIPSHUT_TIMEOUT_OR_ERR");
  return false;
}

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

  // Non-blocking / bounded step-by-step SMS primitives (AT+CMGF=1, AT+CMGS, body + Ctrl-Z, ESC abort).
  virtual ModemStatus smsEnterTextMode(uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;
  virtual ModemStatus smsBeginSend(const char *recipientE164, uint32_t timeoutMs, uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;
  virtual ModemStatus smsFinishSend(const char *body, uint32_t timeoutMs, uint32_t nowMs, LocalControlKeepAlive *keepAlive) = 0;
  virtual void smsAbortPendingPrompt(uint32_t /*nowMs*/, LocalControlKeepAlive * /*keepAlive*/) {}
  virtual int lastSmsMessageRef() const { return -1; }

  // Phase 22N read-only carrier/GPRS status, bounded SNTP UTC sync, and one-shot GPRS attach test.
  virtual ModemStatus queryGprsStatus(
      char carrierOut[32],
      bool &gprsRegOut,
      bool &gprsAttachedOut,
      uint32_t /*nowMs*/,
      LocalControlKeepAlive * /*keepAlive*/) {
    if (carrierOut) snprintf(carrierOut, 32, "UNAVAILABLE");
    gprsRegOut = false;
    gprsAttachedOut = false;
    return ModemStatus::NOT_REGISTERED;
  }
  virtual ModemStatus syncClockViaGprsNtp(
      const char * /*apn*/,
      char cclkOut[64],
      uint32_t /*nowMs*/,
      LocalControlKeepAlive * /*keepAlive*/) {
    if (cclkOut) cclkOut[0] = 0;
    return ModemStatus::CLOCK_UNAVAILABLE;
  }
  // Expected quarter-hour timezone suffix in AT+CCLK? immediately after syncClockViaGprsNtp()
  // (matches the single authoritative timezone policy used in AT+CNTP).
  virtual int ntpExpectedTzQuarters() const { return SIM800_NTP_POLICY_TZ_QUARTERS; }
  virtual uint32_t ntpClockSampleMs(uint32_t fallback) const { return fallback; }
  virtual bool ntpFallbackSucceeded() const { return false; }
  // Full sanitized +CNTP: status line captured during the most recent syncClockViaGprsNtp() call.
  virtual void lastCntpResult(char out[64]) const {
    if (out) snprintf(out, 64, "UNAVAILABLE");
  }
  // Strictly read-only modem clock configuration & firmware diagnostics (AT+CLTS?, AT+CNTP?, AT+CNTP=?, AT+GMR).
  virtual void queryClockDiagnostics(
      char cltsOut[24],
      char cntpOut[48],
      char cntpCapsOut[48],
      char fwRevOut[40],
      uint32_t /*nowMs*/,
      LocalControlKeepAlive * /*keepAlive*/) {
    if (cltsOut) snprintf(cltsOut, 24, "UNAVAILABLE");
    if (cntpOut) snprintf(cntpOut, 48, "UNAVAILABLE");
    if (cntpCapsOut) snprintf(cntpCapsOut, 48, "UNAVAILABLE");
    if (fwRevOut) snprintf(fwRevOut, 40, "UNAVAILABLE");
  }
  virtual ModemStatus testGprsAttachAndIp(
      const char * /*apn*/,
      char ipOut[24],
      uint32_t /*nowMs*/,
      LocalControlKeepAlive * /*keepAlive*/) {
    if (ipOut) ipOut[0] = 0;
    return ModemStatus::GPRS_ATTACH_FAILED;
  }
  virtual void detachGprs(uint32_t /*nowMs*/, LocalControlKeepAlive * /*keepAlive*/) {}

  // Monotonic millisecond clock query for stage timing (returns real millis() on ESP32; fallbackNowMs in mocks).
  virtual uint32_t monotonicMs(uint32_t fallbackNowMs) const { return fallbackNowMs; }

  // Granular DNS, plain TCP, and BearSSL TLS 1.2 handshake hooks for stage-by-stage STAGING_PROBE diagnostics.
  // Default implementations preserve 100% compatibility with existing mock drivers that override connectVerifiedTls().
  virtual ModemStatus resolveDns(
      const char *host,
      char resolvedIpOut[24],
      uint32_t /*nowMs*/,
      LocalControlKeepAlive * /*keepAlive*/) {
    if (!host || !host[0]) return ModemStatus::DNS_RESOLVE_FAILED;
    if (resolvedIpOut) snprintf(resolvedIpOut, 24, "203.0.113.10");
    return ModemStatus::OK;
  }
  virtual ModemStatus connectTcp(
      const char * /*hostOrIp*/,
      uint16_t /*port*/,
      uint32_t /*timeoutMs*/,
      uint32_t /*nowMs*/,
      LocalControlKeepAlive * /*keepAlive*/) {
    return ModemStatus::OK;
  }
  virtual ModemStatus handshakeVerifiedTls(
      const lg8::Endpoint &endpoint,
      uint32_t currentUtcEpoch,
      lg8::Crypto &crypto,
      uint32_t handshakeTimeoutMs,
      uint32_t nowMs,
      LocalControlKeepAlive *keepAlive) {
    StagingTlsEnterRecord enterRec{};
    enterRec.configOk = endpoint.valid();
    enterRec.trustAnchorCount = endpoint.valid() ? 1 : 0;
    enterRec.tcpConnected = true;
    enterRec.redialGuardArmed = true;
    enterRec.timeoutBudgetMs = handshakeTimeoutMs;
    enterRec.freeHeapBytes = 180000;
    snprintf(enterRec.detail, sizeof(enterRec.detail), endpoint.valid() ? "READY_FOR_BEARSSL" : "INVALID_ENDPOINT");
    emitTlsEnter(enterRec);

    const ModemStatus st = connectVerifiedTls(endpoint, currentUtcEpoch, crypto, nowMs, keepAlive);

    StagingTlsExitRecord exitRec{};
    exitRec.ok = (st == ModemStatus::OK);
    exitRec.elapsedMs = 0;
    exitRec.bearSslError = (st == ModemStatus::OK) ? 0 : lastStageCode();
    exitRec.writeError = 0;
    exitRec.tcpConnected = (st == ModemStatus::OK);
    exitRec.redialRejected = false;
    exitRec.timedOut = false;
    lastStageDetail(exitRec.detail);
    if (!exitRec.detail[0] || strcmp(exitRec.detail, "OK") == 0) {
      snprintf(exitRec.detail, sizeof(exitRec.detail), st == ModemStatus::OK ? "BEARSSL_TLS12_VERIFIED" : "BEARSSL_HANDSHAKE_FAILED");
    }
    emitTlsExit(exitRec);
    return st;
  }
  virtual int lastStageCode() const { return 0; }
  virtual void lastStageDetail(char out[40]) const {
    if (out) snprintf(out, 40, "OK");
  }

  void setStageListener(StagingStageListener *listener) {
    stageListener_ = listener;
  }
  void resetTlsDiagnostics() {
    lastTlsEnter_ = StagingTlsEnterRecord{};
    lastTlsExit_ = StagingTlsExitRecord{};
  }
  const StagingTlsEnterRecord &lastTlsEnter() const { return lastTlsEnter_; }
  const StagingTlsExitRecord &lastTlsExit() const { return lastTlsExit_; }

  virtual ~Sim800lModemDriver() {}

protected:
  StagingStageListener *stageListener_ = nullptr;
  StagingTlsEnterRecord lastTlsEnter_{};
  StagingTlsExitRecord lastTlsExit_{};

  void emitTlsEnter(const StagingTlsEnterRecord &rec) {
    lastTlsEnter_ = rec;
    lastTlsEnter_.attempted = true;
    if (stageListener_) {
      stageListener_->onTlsEnter(lastTlsEnter_);
    }
  }
  void emitTlsExit(const StagingTlsExitRecord &rec) {
    lastTlsExit_ = rec;
    lastTlsExit_.attempted = true;
    if (stageListener_) {
      stageListener_->onTlsExit(lastTlsExit_);
    }
  }
};

// Parses SIM800L SMSC submission reference "+CMGS: <mr>" (0..255). Returns true on valid integer.
inline bool parseSim800CmgsReference(const char *rawBuf, int &mrOut) {
  mrOut = -1;
  if (!rawBuf || !rawBuf[0]) return false;
  const char *p = strstr(rawBuf, "+CMGS:");
  if (!p) return false;
  p += 6;
  while (*p == ' ' || *p == '\t') ++p;
  if (*p < '0' || *p > '9') return false;
  int val = 0;
  int digits = 0;
  while (*p >= '0' && *p <= '9' && digits < 4) {
    val = val * 10 + (*p - '0');
    ++p;
    ++digits;
  }
  if (digits == 0 || val < 0 || val > 255) return false;
  mrOut = val;
  return true;
}

inline bool isValidSmsRecipientE164(const char *e164) {
  if (!e164) return false;
  const size_t n = strlen(e164);
  if (n < 11 || n > 16 || e164[0] != '+') return false;
  for (size_t i = 1; i < n; ++i) {
    if (e164[i] < '0' || e164[i] > '9') return false;
  }
  return true;
}

// Bounded non-blocking SIM800L SMS State Machine (Phase 22B + Phase 24 Rate-Limit & ESC Cleanup).
// Coordinates with Sim800lUartArbitrator on shared UART2 and keeps local LDR->relay control responsive.
// Enforces:
//   - Per-fault-category cooldown (default 5 min) preventing oscillation spam
//   - Rolling 24-hour daily SMS cap (default 10 automatic alerts / 24 h)
//   - Explicit ESC (0x1B) cleanup via driver.smsAbortPendingPrompt() after failed AT+CMGS steps
enum class SmsState : uint8_t {
  DISARMED = 0,
  IDLE,
  QUEUED_WAIT_UART,
  STEP_TEXT_MODE,
  STEP_PROMPT,
  STEP_SUBMIT_BODY,
  BACKOFF_RETRY,
};

struct SmsDispatchOutcome {
  bool ready = false;
  bool ok = false;
  SmsAlertCategory category = SmsAlertCategory::GENERAL;
  int messageRef = -1;
  ModemStatus status = ModemStatus::OK;
  uint32_t dailyCount = 0;
  uint32_t dailyCap = 0;
};

class NonBlockingSmsController {
public:
  static constexpr uint32_t DEFAULT_COOLDOWN_MS = 300000UL;        // 5 min per-fault category cooldown
  static constexpr uint32_t DEFAULT_DAILY_WINDOW_MS = 86400000UL;  // 24 hours
  static constexpr uint8_t DEFAULT_DAILY_CAP = 10;
  static constexpr uint8_t MAX_DAILY_CAP_TRACKED = 32;

private:
  SmsState state_ = SmsState::DISARMED;
  PrivateSmsConfig config_{};
  char pendingMessage_[200]{};
  SmsAlertCategory pendingCategory_ = SmsAlertCategory::GENERAL;
  bool hasPending_ = false;
  uint8_t attempts_ = 0;
  uint8_t maxAttempts_ = 3;
  uint32_t nextRetryMs_ = 0;
  uint32_t retryBackoffMs_ = 5000;
  uint32_t sentCount_ = 0;
  uint32_t failedCount_ = 0;
  uint32_t rateLimitedCount_ = 0;
  uint32_t dailyCapBlockedCount_ = 0;
  int lastMessageRef_ = -1;
  ModemStatus lastError_ = ModemStatus::OK;

  // Rollover-safe monotonic 64-bit millisecond timeline for cooldown & rolling 24h cap
  bool clockAnchored_ = false;
  uint32_t lastObservedMs_ = 0;
  uint64_t monotonicMs_ = 0;

  uint32_t cooldownMs_ = DEFAULT_COOLDOWN_MS;
  uint32_t dailyWindowMs_ = DEFAULT_DAILY_WINDOW_MS;
  uint8_t dailyCap_ = DEFAULT_DAILY_CAP;

  bool hasCategorySent_[4]{};
  uint64_t lastCategorySentMs_[4]{};
  uint64_t dailySentMs_[MAX_DAILY_CAP_TRACKED]{};
  uint8_t dailySentCount_ = 0;
  SmsDispatchOutcome lastOutcome_{};

  uint64_t advanceMonotonic(uint32_t nowMs) {
    if (!clockAnchored_) {
      clockAnchored_ = true;
      lastObservedMs_ = nowMs;
      monotonicMs_ = static_cast<uint64_t>(nowMs);
      return monotonicMs_;
    }
    const uint32_t delta = uint32_t(nowMs - lastObservedMs_);
    lastObservedMs_ = nowMs;
    monotonicMs_ += static_cast<uint64_t>(delta);
    return monotonicMs_;
  }

  void pruneDailyWindow(uint64_t now64) {
    uint8_t keep = 0;
    for (uint8_t i = 0; i < dailySentCount_; ++i) {
      if (now64 >= dailySentMs_[i] && (now64 - dailySentMs_[i]) < static_cast<uint64_t>(dailyWindowMs_)) {
        dailySentMs_[keep++] = dailySentMs_[i];
      }
    }
    dailySentCount_ = keep;
  }

  static size_t categoryIndex(SmsAlertCategory cat) {
    const uint8_t idx = static_cast<uint8_t>(cat);
    return idx < 4U ? static_cast<size_t>(idx) : 0U;
  }

  void recordSentRateLimit(SmsAlertCategory cat, uint64_t now64) {
    const size_t idx = categoryIndex(cat);
    hasCategorySent_[idx] = true;
    lastCategorySentMs_[idx] = now64;
    pruneDailyWindow(now64);
    if (dailySentCount_ < MAX_DAILY_CAP_TRACKED) {
      dailySentMs_[dailySentCount_++] = now64;
    } else {
      for (uint8_t i = 1; i < MAX_DAILY_CAP_TRACKED; ++i) {
        dailySentMs_[i - 1] = dailySentMs_[i];
      }
      dailySentMs_[MAX_DAILY_CAP_TRACKED - 1] = now64;
    }
  }

  bool isRateLimitedLocked(SmsAlertCategory cat, uint64_t now64, ModemStatus &reasonOut) {
    pruneDailyWindow(now64);
    if (dailyCap_ > 0 && dailySentCount_ >= dailyCap_) {
      reasonOut = ModemStatus::SMS_DAILY_CAP_REACHED;
      return true;
    }
    const size_t idx = categoryIndex(cat);
    if (cooldownMs_ > 0 && hasCategorySent_[idx] &&
        now64 >= lastCategorySentMs_[idx] &&
        (now64 - lastCategorySentMs_[idx]) < static_cast<uint64_t>(cooldownMs_)) {
      reasonOut = ModemStatus::SMS_RATE_LIMITED;
      return true;
    }
    reasonOut = ModemStatus::OK;
    return false;
  }

public:
  void configure(
      const PrivateSmsConfig &cfg,
      uint8_t maxAttempts = 3,
      uint32_t retryBackoffMs = 5000,
      uint32_t cooldownMs = DEFAULT_COOLDOWN_MS,
      uint8_t dailyCap = DEFAULT_DAILY_CAP,
      uint32_t dailyWindowMs = DEFAULT_DAILY_WINDOW_MS) {
    config_ = cfg;
    maxAttempts_ = maxAttempts > 0 ? maxAttempts : 1;
    retryBackoffMs_ = retryBackoffMs;
    cooldownMs_ = cooldownMs;
    dailyCap_ = dailyCap <= MAX_DAILY_CAP_TRACKED ? dailyCap : MAX_DAILY_CAP_TRACKED;
    dailyWindowMs_ = dailyWindowMs > 0 ? dailyWindowMs : DEFAULT_DAILY_WINDOW_MS;
    hasPending_ = false;
    pendingMessage_[0] = 0;
    pendingCategory_ = SmsAlertCategory::GENERAL;
    attempts_ = 0;
    state_ = config_.valid() ? SmsState::IDLE : SmsState::DISARMED;
  }

  void resetRateLimitState() {
    clockAnchored_ = false;
    lastObservedMs_ = 0;
    monotonicMs_ = 0;
    for (size_t i = 0; i < 4; ++i) {
      hasCategorySent_[i] = false;
      lastCategorySentMs_[i] = 0;
    }
    dailySentCount_ = 0;
    rateLimitedCount_ = 0;
    dailyCapBlockedCount_ = 0;
  }

  // Enqueues a categorized fault/restoration SMS alert (never blocks; enforces cooldown & 24h cap).
  bool enqueueAlert(SmsAlertCategory category, const char *message, uint32_t nowMs) {
    if (!config_.valid() || !message || !message[0]) {
      lastError_ = ModemStatus::DISARMED;
      return false;
    }
    const uint64_t now64 = advanceMonotonic(nowMs);
    ModemStatus blockReason = ModemStatus::OK;
    if (isRateLimitedLocked(category, now64, blockReason)) {
      lastError_ = blockReason;
      if (blockReason == ModemStatus::SMS_DAILY_CAP_REACHED) {
        dailyCapBlockedCount_++;
      } else {
        rateLimitedCount_++;
      }
      lastOutcome_ = SmsDispatchOutcome{
        true, false, category, -1, blockReason, dailySentCount_, dailyCap_,
      };
      return false;
    }
    snprintf(pendingMessage_, sizeof(pendingMessage_), "%s", message);
    pendingCategory_ = category;
    hasPending_ = true;
    attempts_ = 0;
    if (state_ == SmsState::IDLE || state_ == SmsState::BACKOFF_RETRY) {
      state_ = SmsState::QUEUED_WAIT_UART;
    }
    return true;
  }

  // Backward-compatible 1-arg overload: infers alert category from message so distinct
  // fault vs restoration alerts never collide on per-fault cooldown.
  bool enqueueAlert(const char *message) {
    SmsAlertCategory cat = SmsAlertCategory::GENERAL;
    if (message) {
      if (strstr(message, "POWER FAULT") != nullptr) cat = SmsAlertCategory::POWER_FAULT;
      else if (strstr(message, "BULB FAULT") != nullptr) cat = SmsAlertCategory::BULB_FAULT;
      else if (strstr(message, "RESTORED") != nullptr) cat = SmsAlertCategory::RESTORED;
    }
    return enqueueAlert(cat, message, lastObservedMs_);
  }

  // Advances exactly ONE bounded SMS step per call so main loop & local relay stay responsive.
  ModemStatus tick(
      uint32_t nowMs,
      Sim800lUartArbitrator &uart,
      Sim800lModemDriver &driver,
      LocalControlKeepAlive *keepAlive) {
    if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
    const uint64_t now64 = advanceMonotonic(nowMs);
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
      ModemStatus blockReason = ModemStatus::OK;
      if (isRateLimitedLocked(pendingCategory_, now64, blockReason)) {
        hasPending_ = false;
        pendingMessage_[0] = 0;
        lastError_ = blockReason;
        if (blockReason == ModemStatus::SMS_DAILY_CAP_REACHED) dailyCapBlockedCount_++;
        else rateLimitedCount_++;
        state_ = SmsState::IDLE;
        return blockReason;
      }
      if (!uart.acquire(UartOwner::SMS_ALERT)) {
        return ModemStatus::UART_BUSY;
      }
      state_ = SmsState::STEP_TEXT_MODE;
      return ModemStatus::OK;
    }

    if (state_ == SmsState::STEP_TEXT_MODE) {
      const ModemStatus st = driver.smsEnterTextMode(nowMs, keepAlive);
      if (st != ModemStatus::OK) return handleStepFailure(st, nowMs, uart, driver, keepAlive, false);
      state_ = SmsState::STEP_PROMPT;
      return ModemStatus::OK;
    }

    if (state_ == SmsState::STEP_PROMPT) {
      const ModemStatus st = driver.smsBeginSend(config_.recipientE164, 10000, nowMs, keepAlive);
      if (st != ModemStatus::OK) return handleStepFailure(st, nowMs, uart, driver, keepAlive, true);
      state_ = SmsState::STEP_SUBMIT_BODY;
      return ModemStatus::OK;
    }

    if (state_ == SmsState::STEP_SUBMIT_BODY) {
      const ModemStatus st = driver.smsFinishSend(pendingMessage_, 30000, nowMs, keepAlive);
      if (st != ModemStatus::OK) return handleStepFailure(st, nowMs, uart, driver, keepAlive, true);
      const SmsAlertCategory sentCat = pendingCategory_;
      hasPending_ = false;
      pendingMessage_[0] = 0;
      attempts_ = 0;
      sentCount_++;
      lastMessageRef_ = driver.lastSmsMessageRef();
      lastError_ = ModemStatus::OK;
      recordSentRateLimit(sentCat, now64);
      lastOutcome_ = SmsDispatchOutcome{
        true, true, sentCat, lastMessageRef_, ModemStatus::OK, dailySentCount_, dailyCap_,
      };
      uart.release(UartOwner::SMS_ALERT);
      state_ = SmsState::IDLE;
      return ModemStatus::OK;
    }

    return ModemStatus::OK;
  }

  bool consumeLastOutcome(SmsDispatchOutcome &out) {
    if (!lastOutcome_.ready) return false;
    out = lastOutcome_;
    lastOutcome_.ready = false;
    return true;
  }

  SmsState state() const { return state_; }
  bool hasPending() const { return hasPending_; }
  uint32_t sentCount() const { return sentCount_; }
  uint32_t failedCount() const { return failedCount_; }
  uint32_t rateLimitedCount() const { return rateLimitedCount_; }
  uint32_t dailyCapBlockedCount() const { return dailyCapBlockedCount_; }
  uint8_t dailySentCount() const { return dailySentCount_; }
  uint8_t dailyCap() const { return dailyCap_; }
  uint32_t cooldownMs() const { return cooldownMs_; }
  int lastMessageRef() const { return lastMessageRef_; }
  ModemStatus lastError() const { return lastError_; }

private:
  ModemStatus handleStepFailure(
      ModemStatus err,
      uint32_t nowMs,
      Sim800lUartArbitrator &uart,
      Sim800lModemDriver &driver,
      LocalControlKeepAlive *keepAlive,
      bool abortCmgsPrompt) {
    if (abortCmgsPrompt) {
      driver.smsAbortPendingPrompt(nowMs, keepAlive);
    }
    uart.release(UartOwner::SMS_ALERT);
    lastError_ = err;
    attempts_++;
    if (attempts_ >= maxAttempts_) {
      const SmsAlertCategory failedCat = pendingCategory_;
      hasPending_ = false;
      pendingMessage_[0] = 0;
      failedCount_++;
      lastOutcome_ = SmsDispatchOutcome{
        true, false, failedCat, -1, err, dailySentCount_, dailyCap_,
      };
      state_ = SmsState::IDLE;
    } else {
      nextRetryMs_ = nowMs + retryBackoffMs_ * attempts_;
      state_ = SmsState::BACKOFF_RETRY;
    }
    return err;
  }
};

struct SmsTestReport {
  bool uartAcquired = false;
  bool simReady = false;
  bool registered = false;
  int csq = -1;
  bool sent = false;
  bool escCleanupInvoked = false;
  int messageRef = -1;
  ModemStatus status = ModemStatus::OK;
};

// Bounded operator-triggered one-shot SMS test that operates EVEN WHILE automatic fault SMS
// (flag_sms) remains DISARMED. Enforces strict E.164 recipient validation, shared UART2
// arbitration, SIM/network registration verification, SMSC +CMGS reference capture, and
// explicit 0x1B (ESC) cleanup on failed AT+CMGS operations before releasing UART2.
inline bool runOneShotSmsTest(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    const NodeProfile &profile,
    const char *recipientE164,
    uint32_t nowMs,
    LocalControlKeepAlive *keepAlive,
    SmsTestReport &out) {
  out = SmsTestReport{};
  if (!isValidSmsRecipientE164(recipientE164)) {
    out.status = ModemStatus::DISARMED;
    return false;
  }
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  if (!uart.acquire(UartOwner::MODEM_DIAG)) {
    out.status = ModemStatus::UART_BUSY;
    return false;
  }
  out.uartAcquired = true;

  do {
    out.status = driver.checkSimReady(nowMs, keepAlive);
    if (out.status != ModemStatus::OK) break;
    out.simReady = true;

    out.status = driver.checkNetworkRegistration(out.csq, nowMs, keepAlive);
    if (out.status != ModemStatus::OK) break;
    out.registered = true;

    out.status = driver.smsEnterTextMode(nowMs, keepAlive);
    if (out.status != ModemStatus::OK) break;

    out.status = driver.smsBeginSend(recipientE164, 10000, nowMs, keepAlive);
    if (out.status != ModemStatus::OK) {
      driver.smsAbortPendingPrompt(nowMs, keepAlive);
      out.escCleanupInvoked = true;
      break;
    }

    char body[128]{};
    snprintf(
        body, sizeof(body),
        "LUMINAGRID TEST\nNODE %u (%s)\nCONTROLLED SMS VERIFICATION",
        static_cast<unsigned>(profile.slot),
        profile.logicalNode ? profile.logicalNode : "node");
    out.status = driver.smsFinishSend(body, 30000, nowMs, keepAlive);
    if (out.status != ModemStatus::OK) {
      driver.smsAbortPendingPrompt(nowMs, keepAlive);
      out.escCleanupInvoked = true;
      break;
    }

    out.sent = true;
    out.messageRef = driver.lastSmsMessageRef();
  } while (false);

  uart.release(UartOwner::MODEM_DIAG);
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  return out.sent;
}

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
    // Fail closed unless UtcClockSynchronizer already holds a freshly verified UTC epoch.
    // Never fall back to an unverified AT+CCLK? RTC read during transmission.
    uint32_t currentUtc = 0;
    if (!clock_.currentEpoch(nowMs, currentUtc)) {
      lastModemStatus_ = ModemStatus::CLOCK_UNAVAILABLE;
      return SendOutcome::BLOCKED_NO_TRUSTED_TIME;
    }
    if (!uart_.acquire(UartOwner::GPRS_DATA)) {
      lastModemStatus_ = ModemStatus::UART_BUSY;
      return SendOutcome::DEFERRED_UART_BUSY;
    }

    SendOutcome outcome = SendOutcome::TRANSIENT_FAILURE;
    bool gprsAttempted = false;
    do {
      lastModemStatus_ = driver_.checkSimReady(nowMs, keepAlive_);
      if (lastModemStatus_ != ModemStatus::OK) break;

      lastModemStatus_ = driver_.checkNetworkRegistration(lastCsq_, nowMs, keepAlive_);
      if (lastModemStatus_ != ModemStatus::OK) break;

      gprsAttempted = true;
      lastModemStatus_ = driver_.attachGprs(profile.cellularApn, nowMs, keepAlive_);
      if (lastModemStatus_ != ModemStatus::OK) break;

      lastModemStatus_ = driver_.connectVerifiedTls(endpoint_, currentUtc, crypto_, nowMs, keepAlive_);
      if (lastModemStatus_ != ModemStatus::OK) {
        outcome = (lastModemStatus_ == ModemStatus::TLS_VERIFY_FAILED)
                      ? SendOutcome::TLS_VALIDATION_FAILED
                      : SendOutcome::TRANSIENT_FAILURE;
        break;
      }

      // Enforce at least STAGE_BUDGET_HTTP_MS (20 s) for 2G GPRS HTTPS + backend RTDB commit round-trip
      // so a small cooperative loop slice budget (e.g. 2500 ms) cannot abort reading a valid HTTP 200 receipt.
      const uint32_t effectiveHttpTimeoutMs =
          (maxBudgetMs >= STAGE_BUDGET_HTTP_MS) ? maxBudgetMs : STAGE_BUDGET_HTTP_MS;
      lg8::HttpResponse httpResp;
      lastModemStatus_ = driver_.writeAndReadHttp(
          env.wireRequest, strlen(env.wireRequest), httpResp, effectiveHttpTimeoutMs, nowMs, keepAlive_);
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

    // Always clean up TLS/TCP socket, tear down SIM800L TCP/IP toolkit if attached, and release UART2.
    driver_.closeSession(nowMs, keepAlive_);
    if (gprsAttempted) {
      driver_.detachGprs(nowMs, keepAlive_);
    }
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
    case ModemStatus::CLOCK_TZ_MISMATCH: return "CLOCK_TZ_MISMATCH";
    case ModemStatus::DNS_RESOLVE_FAILED: return "DNS_RESOLVE_FAILED";
    case ModemStatus::TCP_CONNECT_FAILED: return "TCP_CONNECT_FAILED";
    case ModemStatus::TLS_VERIFY_FAILED: return "TLS_VERIFY_FAILED";
    case ModemStatus::HTTP_WRITE_FAILED: return "HTTP_WRITE_FAILED";
    case ModemStatus::HTTP_READ_TIMEOUT: return "HTTP_READ_TIMEOUT";
    case ModemStatus::SMS_MODE_FAILED: return "SMS_MODE_FAILED";
    case ModemStatus::SMS_PROMPT_TIMEOUT: return "SMS_PROMPT_TIMEOUT";
    case ModemStatus::SMS_SEND_FAILED: return "SMS_SEND_FAILED";
    case ModemStatus::SMS_RATE_LIMITED: return "SMS_RATE_LIMITED";
    case ModemStatus::SMS_DAILY_CAP_REACHED: return "SMS_DAILY_CAP_REACHED";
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
  bool gprsStatusAttempted = false;
  char carrier[32]{};
  bool gprsRegistered = false;
  bool gprsAttached = false;
  bool clockAttempted = false;
  bool clockRawPresent = false;
  char rawCclk[64]{};
  bool clockHasTz = false;
  int clockTzQuarters = 0;
  bool clockValidUtc = false;
  char utcIso[25]{};
  bool clockDiagAttempted = false;
  char cltsState[24]{};
  char cntpConfig[48]{};
  char cntpCaps[48]{};
  char modemFwRev[40]{};
  ModemStatus firstError = ModemStatus::OK;
};

// Strictly read-only, non-transmitting SIM800L diagnostic over existing UART2.
// Queries AT, AT+CPIN?, AT+CREG?, AT+CSQ, AT+COPS?, AT+CGREG?, AT+CGATT?, AT+CCLK?,
// AT+CLTS?, AT+CNTP?, AT+CNTP=?, and AT+GMR without SMS, GPRS attach, Firebase, or NVS writes.
inline bool runReadOnlyModemHealthCheck(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    uint32_t nowMs,
    LocalControlKeepAlive *keepAlive,
    ModemHealthReport &out) {
  out = ModemHealthReport{};
  snprintf(out.carrier, sizeof(out.carrier), "SKIPPED");
  snprintf(out.cltsState, sizeof(out.cltsState), "SKIPPED");
  snprintf(out.cntpConfig, sizeof(out.cntpConfig), "SKIPPED");
  snprintf(out.cntpCaps, sizeof(out.cntpCaps), "SKIPPED");
  snprintf(out.modemFwRev, sizeof(out.modemFwRev), "SKIPPED");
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

  out.gprsStatusAttempted = true;
  snprintf(out.carrier, sizeof(out.carrier), "UNAVAILABLE");
  (void)driver.queryGprsStatus(out.carrier, out.gprsRegistered, out.gprsAttached, nowMs, keepAlive);

  out.clockDiagAttempted = true;
  snprintf(out.cltsState, sizeof(out.cltsState), "UNAVAILABLE");
  snprintf(out.cntpConfig, sizeof(out.cntpConfig), "UNAVAILABLE");
  snprintf(out.cntpCaps, sizeof(out.cntpCaps), "UNAVAILABLE");
  snprintf(out.modemFwRev, sizeof(out.modemFwRev), "UNAVAILABLE");
  driver.queryClockDiagnostics(
      out.cltsState, out.cntpConfig, out.cntpCaps, out.modemFwRev, nowMs, keepAlive);

  out.clockAttempted = true;
  char rawCclk[64]{};
  if (driver.queryCclk(rawCclk, nowMs, keepAlive) == ModemStatus::OK) {
    out.clockRawPresent = true;
    copySingleLineTrimmed(rawCclk, out.rawCclk, sizeof(out.rawCclk));
    ParsedSim800Cclk parsed{};
    if (parseSim800Cclk(out.rawCclk, parsed) && epochUtcToIso(parsed.utcEpoch, out.utcIso)) {
      out.clockHasTz = true;
      out.clockTzQuarters = parsed.tzQuarters;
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

// Acquires verified UTC exclusively via bounded SIM800L GPRS SNTP (AT+CNTP) and checks that
// the post-NTP AT+CCLK? timezone suffix matches driver.ntpExpectedTzQuarters().
// Never trusts an unverified pre-existing AT+CCLK? RTC reading ahead of or instead of NTP,
// because an inconsistent modem RTC (e.g. UTC clock fields with a stale +32 suffix) is
// syntactically identical to a legitimate local-time response.
inline ModemStatus acquireVerifiedUtcFromModem(
    Sim800lModemDriver &driver,
    UtcClockSynchronizer &clock,
    const char *apn,
    uint32_t nowMs,
    LocalControlKeepAlive *keepAlive,
    char rawCclkOut[64] = nullptr) {
  if (rawCclkOut) rawCclkOut[0] = 0;
  if (!apn || !apn[0]) {
    return ModemStatus::CLOCK_UNAVAILABLE;
  }
  char rawCclk[64]{};
  const ModemStatus ntpSt = driver.syncClockViaGprsNtp(apn, rawCclk, nowMs, keepAlive);
  if (rawCclkOut) {
    copySingleLineTrimmed(rawCclk, rawCclkOut, 64);
  }
  if (ntpSt != ModemStatus::OK) {
    return ntpSt;
  }
  bool tzMismatch = false;
  const uint32_t sampleMs = driver.ntpClockSampleMs(driver.monotonicMs(nowMs));
  if (!clock.syncFromNtpCclk(rawCclk, driver.ntpExpectedTzQuarters(), sampleMs, &tzMismatch)) {
    clock.reset();
    return tzMismatch ? ModemStatus::CLOCK_TZ_MISMATCH : ModemStatus::CLOCK_UNAVAILABLE;
  }
  return ModemStatus::OK;
}

// Synchronizes UtcClockSynchronizer via bounded SIM800L GPRS SNTP (AT+CNTP) with strict
// expected-timezone verification. Fails closed if APN is missing, NTP fails, or the modem's
// post-NTP AT+CCLK? timezone suffix does not match driver.ntpExpectedTzQuarters().
// Never fabricates timestamps, never trusts unverified AT+CCLK?, and never disables TLS.
inline ModemStatus bootstrapUtcClockFromModem(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    UtcClockSynchronizer &clock,
    uint32_t nowMs,
    LocalControlKeepAlive *keepAlive,
    const char *apn = nullptr) {
  if (clock.isSynchronized(nowMs)) return ModemStatus::OK;
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  if (!uart.acquire(UartOwner::GPRS_DATA)) return ModemStatus::UART_BUSY;

  ModemStatus st = driver.checkSimReady(nowMs, keepAlive);
  if (st == ModemStatus::OK) {
    st = acquireVerifiedUtcFromModem(driver, clock, apn, nowMs, keepAlive);
  }
  uart.release(UartOwner::GPRS_DATA);
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  return st;
}

// Bounded exponential backoff for automatic UTC bootstrap attempts when GPRS telemetry is armed.
// Prevents repetitive 60s cellular/NTP attempts during persistent modem clock faults
// (e.g. CLOCK_TZ_MISMATCH) while preserving bounded recovery on transient failures.
class ClockBootstrapBackoff {
  uint32_t minDelayMs_ = 60000UL;       // 1 min after first transient failure
  uint32_t maxDelayMs_ = 3600000UL;     // 60 min cap on repeated failures
  uint32_t tzMismatchMinMs_ = 900000UL; // 15 min minimum cooldown on CLOCK_TZ_MISMATCH
  uint32_t nextAllowedMs_ = 0;
  uint32_t currentDelayMs_ = 60000UL;
  uint32_t consecutiveFailures_ = 0;
  bool hasAttempted_ = false;
  ModemStatus lastStatus_ = ModemStatus::OK;

public:
  void reset(
      uint32_t minDelayMs = 60000UL,
      uint32_t maxDelayMs = 3600000UL,
      uint32_t tzMismatchMinMs = 900000UL) {
    minDelayMs_ = minDelayMs > 0 ? minDelayMs : 1000UL;
    maxDelayMs_ = maxDelayMs >= minDelayMs_ ? maxDelayMs : minDelayMs_;
    tzMismatchMinMs_ = tzMismatchMinMs >= minDelayMs_ ? tzMismatchMinMs : minDelayMs_;
    if (tzMismatchMinMs_ > maxDelayMs_) tzMismatchMinMs_ = maxDelayMs_;
    nextAllowedMs_ = 0;
    currentDelayMs_ = minDelayMs_;
    consecutiveFailures_ = 0;
    hasAttempted_ = false;
    lastStatus_ = ModemStatus::OK;
  }

  bool canAttempt(uint32_t nowMs) const {
    if (!hasAttempted_) return true;
    return int32_t(nowMs - nextAllowedMs_) >= 0;
  }

  void recordResult(ModemStatus st, uint32_t nowMs) {
    lastStatus_ = st;
    if (st == ModemStatus::OK) {
      hasAttempted_ = false;
      consecutiveFailures_ = 0;
      currentDelayMs_ = minDelayMs_;
      nextAllowedMs_ = nowMs;
      return;
    }
    hasAttempted_ = true;
    consecutiveFailures_++;
    if (st == ModemStatus::UART_BUSY) {
      // Shared UART busy with SMS: retry promptly without escalating failure backoff.
      nextAllowedMs_ = nowMs + 5000UL;
      return;
    }
    uint32_t waitMs = currentDelayMs_;
    if (st == ModemStatus::CLOCK_TZ_MISMATCH && waitMs < tzMismatchMinMs_) {
      waitMs = tzMismatchMinMs_;
    }
    if (waitMs > maxDelayMs_) waitMs = maxDelayMs_;
    nextAllowedMs_ = nowMs + waitMs;
    currentDelayMs_ = (waitMs <= maxDelayMs_ / 2U) ? (waitMs * 2U) : maxDelayMs_;
  }

  uint32_t consecutiveFailures() const { return consecutiveFailures_; }
  uint32_t currentDelayMs() const { return currentDelayMs_; }
  ModemStatus lastStatus() const { return lastStatus_; }
};

struct NtpTestReport {
  bool uartAcquired = false;
  bool simReady = false;
  bool registered = false;
  int csq = -1;
  int policyTzQuarters = SIM800_NTP_POLICY_TZ_QUARTERS;
  char rawCclkBefore[64]{};
  char rawCntpResult[64]{};
  char rawCclkAfter[64]{};
  bool utcSynced = false;
  char utcIso[25]{};
  ModemStatus status = ModemStatus::OK;
};

// Isolated, operator-triggered one-shot NTP-only diagnostic command.
// 1. Verifies SIM, GSM registration, and CSQ.
// 2. Captures raw AT+CCLK? BEFORE NTP synchronization.
// 3. Opens GPRS SAPBR bearer, executes exactly ONE AT+CNTP sync using the single configured
//    timezone policy, captures the full +CNTP result and immediate post-sync AT+CCLK?,
//    and ALWAYS closes the SAPBR bearer on success or failure.
// 4. Validates post-sync AT+CCLK? against driver.ntpExpectedTzQuarters() (failing closed on mismatch).
// 5. Performs ZERO TinyGSM TCP, TLS, HTTP, HMAC signing, SMS, or Firebase operations.
inline bool runOneShotNtpTest(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    UtcClockSynchronizer &clock,
    const char *apn,
    uint32_t nowMs,
    LocalControlKeepAlive *keepAlive,
    NtpTestReport &out) {
  out = NtpTestReport{};
  out.policyTzQuarters = driver.ntpExpectedTzQuarters();
  snprintf(out.rawCclkBefore, sizeof(out.rawCclkBefore), "UNAVAILABLE");
  snprintf(out.rawCntpResult, sizeof(out.rawCntpResult), "NOT_ATTEMPTED");
  snprintf(out.rawCclkAfter, sizeof(out.rawCclkAfter), "UNAVAILABLE");

  if (!apn || !apn[0]) {
    out.status = ModemStatus::APN_MISMATCH;
    return false;
  }
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  if (!uart.acquire(UartOwner::MODEM_DIAG)) {
    out.status = ModemStatus::UART_BUSY;
    return false;
  }
  out.uartAcquired = true;

  do {
    out.status = driver.checkSimReady(nowMs, keepAlive);
    if (out.status != ModemStatus::OK) break;
    out.simReady = true;

    out.status = driver.checkNetworkRegistration(out.csq, nowMs, keepAlive);
    if (out.status != ModemStatus::OK) break;
    out.registered = true;

    char rawBefore[64]{};
    if (driver.queryCclk(rawBefore, nowMs, keepAlive) == ModemStatus::OK) {
      copySingleLineTrimmed(rawBefore, out.rawCclkBefore, sizeof(out.rawCclkBefore));
      if (!out.rawCclkBefore[0]) snprintf(out.rawCclkBefore, sizeof(out.rawCclkBefore), "UNAVAILABLE");
    }

    char rawAfter[64]{};
    const ModemStatus utcSt = acquireVerifiedUtcFromModem(
        driver, clock, apn, nowMs, keepAlive, rawAfter);
    driver.lastCntpResult(out.rawCntpResult);
    if (!out.rawCntpResult[0]) snprintf(out.rawCntpResult, sizeof(out.rawCntpResult), "UNAVAILABLE");
    if (rawAfter[0]) {
      copySingleLineTrimmed(rawAfter, out.rawCclkAfter, sizeof(out.rawCclkAfter));
    }

    if (utcSt == ModemStatus::OK && clock.nowIsoUtc(driver.monotonicMs(nowMs), out.utcIso)) {
      out.utcSynced = true;
      out.status = ModemStatus::OK;
    } else {
      // A failed network diagnostic never reports fresh UTC. An older independently
      // verified anchor may still be usable until its normal monotonic expiration.
      // acquireVerifiedUtcFromModem already invalidates a contradictory or malformed RTC.
      out.status = (utcSt != ModemStatus::OK) ? utcSt : ModemStatus::CLOCK_UNAVAILABLE;
    }
  } while (false);

  uart.release(UartOwner::MODEM_DIAG);
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  return out.status == ModemStatus::OK;
}

struct GprsTestReport {
  bool uartAcquired = false;
  bool simReady = false;
  bool registered = false;
  int csq = -1;
  bool utcSynced = false;
  char utcSource[12]{}; // "NTP" or "NONE"
  char utcIso[25]{};
  char rawNtpCclk[64]{};
  bool gprsConnected = false;
  char ipAddr[24]{};
  bool tlsAttempted = false;
  bool tlsVerified = false;
  ModemStatus status = ModemStatus::OK;
};

// Separately operator-triggered one-shot GPRS connectivity test (NO telemetry sent, NO Firebase writes).
// 1. Verifies SIM, GSM registration, CSQ.
// 2. Syncs trusted UTC via SIM800L GPRS SNTP (AT+CNTP) with strict expected-timezone consistency
//    verification (never trusting unverified pre-existing AT+CCLK?), then closes SAPBR cleanly.
// 3. Attaches TinyGSM GPRS with configured APN and reads assigned IP address.
// 4. If a valid endpoint & verified UTC exist, verifies BearSSL TLS 1.2 handshake only (no HTTP POST).
// 5. Always closes TLS/TCP, detaches GPRS, and releases UART2.
inline bool runOneShotGprsTest(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    UtcClockSynchronizer &clock,
    const char *apn,
    const lg8::Endpoint *optionalEndpoint,
    lg8::Crypto *optionalCrypto,
    uint32_t nowMs,
    LocalControlKeepAlive *keepAlive,
    GprsTestReport &out) {
  out = GprsTestReport{};
  snprintf(out.utcSource, sizeof(out.utcSource), "NONE");
  snprintf(out.ipAddr, sizeof(out.ipAddr), "NONE");

  if (!apn || !apn[0]) {
    out.status = ModemStatus::APN_MISMATCH;
    return false;
  }
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  if (!uart.acquire(UartOwner::MODEM_DIAG)) {
    out.status = ModemStatus::UART_BUSY;
    return false;
  }
  out.uartAcquired = true;

  do {
    out.status = driver.checkSimReady(nowMs, keepAlive);
    if (out.status != ModemStatus::OK) break;
    out.simReady = true;

    out.status = driver.checkNetworkRegistration(out.csq, nowMs, keepAlive);
    if (out.status != ModemStatus::OK) break;
    out.registered = true;

    // Step A: Sync verified UTC exclusively via GPRS SNTP (AT+CNTP) with expected-timezone check.
    const ModemStatus utcSt = acquireVerifiedUtcFromModem(
        driver, clock, apn, nowMs, keepAlive, out.rawNtpCclk);
    if (utcSt == ModemStatus::OK && clock.nowIsoUtc(driver.monotonicMs(nowMs), out.utcIso)) {
      out.utcSynced = true;
      snprintf(out.utcSource, sizeof(out.utcSource), "NTP");
    } else {
      clock.reset();
    }

    // Step B: Attach GPRS and retrieve assigned IP address.
    out.status = driver.testGprsAttachAndIp(apn, out.ipAddr, nowMs, keepAlive);
    if (out.status != ModemStatus::OK) break;
    out.gprsConnected = true;

    if (!out.utcSynced) {
      out.status = (utcSt != ModemStatus::OK) ? utcSt : ModemStatus::CLOCK_UNAVAILABLE;
      break;
    }

    // Step C: Optional verified TLS 1.2 handshake-only probe (ZERO telemetry POST, ZERO RTDB writes).
    if (optionalEndpoint && optionalEndpoint->valid() && optionalCrypto) {
      uint32_t currentUtc = 0;
      if (clock.currentEpoch(driver.monotonicMs(nowMs), currentUtc)) {
        out.tlsAttempted = true;
        out.status = driver.connectVerifiedTls(*optionalEndpoint, currentUtc, *optionalCrypto, nowMs, keepAlive);
        driver.closeSession(nowMs, keepAlive);
        if (out.status == ModemStatus::OK) {
          out.tlsVerified = true;
        }
      }
    }
  } while (false);

  driver.detachGprs(nowMs, keepAlive);
  uart.release(UartOwner::MODEM_DIAG);
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  return out.status == ModemStatus::OK;
}

static const char *const STAGING_PROBE_PATH = "/v1/device/staging-probe";
static const char *const ENGINEERING_PREVIEW_PATH = "/v1/device/engineering-preview";

struct EngineeringPreviewSample {
  bool voltageEstimateValid = true;   // true iff estCentiVolts in [0..3000]
  uint32_t estCentiVolts = 0;         // Uncalibrated voltage estimate (0..3000 -> 0.00..30.00 V)
  bool currentEstimateValid = false;  // true ONLY when session zero-cal completed (else raw mV only, no fake A)
  uint32_t estMilliAmps = 0;          // Uncalibrated current estimate (0..10000 -> 0.000..10.000 A)
  uint32_t estCentiWatts = 0;         // Uncalibrated power estimate (0..30000 -> 0.00..300.00 W)
  uint8_t ambientLight = 0;           // Genuine GPIO27 stable digital LDR (0=Daylight, 1=Night)
  uint16_t voltageAdcRaw = 0;         // Genuine GPIO34 12-bit ADC count (0..4095)
  uint16_t currentAdcRaw = 0;         // Genuine GPIO35 12-bit averaged ADC count (0..4095)
  uint16_t voltageAdcDeciMv = 0;      // Genuine GPIO34 ADC millivolts * 10 (0..33000 -> 0.0..3300.0 mV)
  uint16_t currentAdcDeciMv = 0;      // Genuine GPIO35 ADC millivolts * 10 (0..33000 -> 0.0..3300.0 mV)
  bool sessionZeroCalibrated = false; // true only if CAL_ZERO CONFIRM_OFF completed in this session
  bool settling = false;              // true if LDR debounce or electrical settling active
};

// Builds a Phase 7 HMAC-SHA256 signed POST /v1/device/staging-probe request.
// Cryptographically domain-separated by path from /v1/device/telemetry so a staging probe
// can NEVER be replayed as production telemetry and can NEVER write to production Firebase RTDB.
inline bool buildSignedStagingProbeRequest(
    const lg8::Endpoint &e,
    const lg7::Meta &m,
    const uint8_t key[32],
    uint32_t streetlightId,
    lg8::Crypto &crypto,
    char *out,
    size_t capacity) {
  if (!e.valid() || !key || !out || capacity < 1 || streetlightId < 1 || streetlightId > 4) return false;
  if (!lg7::identifier(m.deviceId) || !lg7::identifier(m.keyId) || !lg7::version(m.version) ||
      !lg7::utc(m.timestamp) || !lg7::hex(m.nonce, 32) || !lg7::hex(m.requestId, 32)) {
    return false;
  }

  char body[256]{};
  const int bn = snprintf(
      body, sizeof(body),
      "{\"probe\":\"phase22n_connectivity\",\"streetlight_id\":%lu,\"timestamp\":\"%s\"}",
      static_cast<unsigned long>(streetlightId), m.timestamp);
  if (bn <= 0 || static_cast<size_t>(bn) >= sizeof(body)) return false;

  uint8_t digestBytes[32]{};
  uint8_t sigBytes[32]{};
  char digest[65]{};
  char sig[65]{};
  char canonical[768]{};
  if (!crypto.hash(reinterpret_cast<const uint8_t *>(body), strlen(body), digestBytes)) return false;
  lg8::hex(digestBytes, 32, digest);
  const int cn = snprintf(
      canonical, sizeof(canonical),
      "LUMINAGRID-HMAC-SHA256-V1\n%s\nPOST\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n",
      lg7::audience, STAGING_PROBE_PATH,
      m.deviceId, m.keyId, m.version, m.timestamp, m.nonce, m.requestId, digest);
  if (cn <= 0 || static_cast<size_t>(cn) >= sizeof(canonical)) return false;
  if (!crypto.hmac(key, reinterpret_cast<const uint8_t *>(canonical), strlen(canonical), sigBytes)) return false;
  lg8::hex(sigBytes, 32, sig);
  memset(sigBytes, 0, sizeof(sigBytes));

  const int n = snprintf(
      out, capacity,
      "POST %s HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %u\r\n"
      "Connection: close\r\nX-LG-Device-Id: %s\r\nX-LG-Key-Id: %s\r\nX-LG-Key-Version: %s\r\n"
      "X-LG-Timestamp: %s\r\nX-LG-Nonce: %s\r\nX-LG-Request-Id: %s\r\nX-LG-Signature: %s\r\n\r\n%s",
      STAGING_PROBE_PATH, e.host, static_cast<unsigned>(strlen(body)),
      m.deviceId, m.keyId, m.version, m.timestamp, m.nonce, m.requestId, sig, body);
  if (n < 0 || static_cast<size_t>(n) >= capacity || static_cast<size_t>(n) > lg8::REQUEST_MAX) {
    out[0] = 0;
    return false;
  }
  return true;
}

// Builds a Phase 7 HMAC-SHA256 signed POST /v1/device/engineering-preview request carrying
// genuine live GPIO27/GPIO34/GPIO35 sensor readings explicitly tagged UNCALIBRATED_ESTIMATE.
// Cryptographically domain-separated by path from /v1/device/telemetry and /v1/device/staging-probe
// so preview traffic can NEVER be replayed into production Firebase RTDB, fault watchers, or billing.
inline bool buildSignedEngineeringPreviewRequest(
    const lg8::Endpoint &e,
    const lg7::Meta &m,
    const uint8_t key[32],
    uint32_t streetlightId,
    const EngineeringPreviewSample &sample,
    lg8::Crypto &crypto,
    char *out,
    size_t capacity) {
  if (!e.valid() || !key || !out || capacity < 1 || streetlightId < 1 || streetlightId > 4) return false;
  if (!lg7::identifier(m.deviceId) || !lg7::identifier(m.keyId) || !lg7::version(m.version) ||
      !lg7::utc(m.timestamp) || !lg7::hex(m.nonce, 32) || !lg7::hex(m.requestId, 32)) {
    return false;
  }
  if (sample.ambientLight > 1 || sample.voltageAdcRaw > 4095 || sample.currentAdcRaw > 4095 ||
      sample.voltageAdcDeciMv > 33000 || sample.currentAdcDeciMv > 33000 ||
      sample.estCentiVolts > 3000 || sample.estMilliAmps > 10000 || sample.estCentiWatts > 30000) {
    return false;
  }

  char vEstJson[16]{};
  if (sample.voltageEstimateValid) {
    snprintf(
        vEstJson, sizeof(vEstJson), "%lu.%02lu",
        static_cast<unsigned long>(sample.estCentiVolts / 100U),
        static_cast<unsigned long>(sample.estCentiVolts % 100U));
  } else {
    snprintf(vEstJson, sizeof(vEstJson), "null");
  }

  char iEstJson[16]{};
  char wEstJson[16]{};
  const char *zeroModeStr = "UNZEROED_RAW_ONLY";
  if (sample.currentEstimateValid) {
    snprintf(
        iEstJson, sizeof(iEstJson), "%lu.%03lu",
        static_cast<unsigned long>(sample.estMilliAmps / 1000U),
        static_cast<unsigned long>(sample.estMilliAmps % 1000U));
    if (sample.voltageEstimateValid) {
      snprintf(
          wEstJson, sizeof(wEstJson), "%lu.%02lu",
          static_cast<unsigned long>(sample.estCentiWatts / 100U),
          static_cast<unsigned long>(sample.estCentiWatts % 100U));
    } else {
      snprintf(wEstJson, sizeof(wEstJson), "null");
    }
    zeroModeStr = sample.sessionZeroCalibrated ? "SESSION_BULB_OFF_CAL" : "PROVISIONAL_833MV";
  } else {
    snprintf(iEstJson, sizeof(iEstJson), "null");
    snprintf(wEstJson, sizeof(wEstJson), "null");
    zeroModeStr = "UNZEROED_RAW_ONLY";
  }

  char body[480]{};
  const int bn = snprintf(
      body, sizeof(body),
      "{\"preview\":true,\"calibration_status\":\"UNCALIBRATED_ESTIMATE\",\"bench_verified\":false,"
      "\"streetlight_id\":%lu,\"ambient_light\":%u,"
      "\"voltage_est_v\":%s,\"current_est_a\":%s,\"power_est_w\":%s,"
      "\"v_adc_raw\":%u,\"v_adc_mv\":%u.%u,\"i_adc_raw\":%u,\"i_adc_mv\":%u.%u,"
      "\"zero_mode\":\"%s\",\"settling\":%s,\"timestamp\":\"%s\"}",
      static_cast<unsigned long>(streetlightId),
      static_cast<unsigned>(sample.ambientLight),
      vEstJson,
      iEstJson,
      wEstJson,
      static_cast<unsigned>(sample.voltageAdcRaw),
      static_cast<unsigned>(sample.voltageAdcDeciMv / 10U),
      static_cast<unsigned>(sample.voltageAdcDeciMv % 10U),
      static_cast<unsigned>(sample.currentAdcRaw),
      static_cast<unsigned>(sample.currentAdcDeciMv / 10U),
      static_cast<unsigned>(sample.currentAdcDeciMv % 10U),
      zeroModeStr,
      sample.settling ? "true" : "false",
      m.timestamp);
  if (bn <= 0 || static_cast<size_t>(bn) >= sizeof(body) || static_cast<size_t>(bn) > 512) return false;

  uint8_t digestBytes[32]{};
  uint8_t sigBytes[32]{};
  char digest[65]{};
  char sig[65]{};
  char canonical[768]{};
  if (!crypto.hash(reinterpret_cast<const uint8_t *>(body), strlen(body), digestBytes)) return false;
  lg8::hex(digestBytes, 32, digest);
  const int cn = snprintf(
      canonical, sizeof(canonical),
      "LUMINAGRID-HMAC-SHA256-V1\n%s\nPOST\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n",
      lg7::audience, ENGINEERING_PREVIEW_PATH,
      m.deviceId, m.keyId, m.version, m.timestamp, m.nonce, m.requestId, digest);
  if (cn <= 0 || static_cast<size_t>(cn) >= sizeof(canonical)) return false;
  if (!crypto.hmac(key, reinterpret_cast<const uint8_t *>(canonical), strlen(canonical), sigBytes)) return false;
  lg8::hex(sigBytes, 32, sig);
  memset(sigBytes, 0, sizeof(sigBytes));

  const int n = snprintf(
      out, capacity,
      "POST %s HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %u\r\n"
      "Connection: close\r\nX-LG-Device-Id: %s\r\nX-LG-Key-Id: %s\r\nX-LG-Key-Version: %s\r\n"
      "X-LG-Timestamp: %s\r\nX-LG-Nonce: %s\r\nX-LG-Request-Id: %s\r\nX-LG-Signature: %s\r\n\r\n%s",
      ENGINEERING_PREVIEW_PATH, e.host, static_cast<unsigned>(strlen(body)),
      m.deviceId, m.keyId, m.version, m.timestamp, m.nonce, m.requestId, sig, body);
  if (n < 0 || static_cast<size_t>(n) >= capacity || static_cast<size_t>(n) > lg8::REQUEST_MAX) {
    out[0] = 0;
    return false;
  }
  return true;
}

struct StagingProbeReport {
  bool uartAcquired = false;
  bool utcSynced = false;
  char rawNtpCclk[64]{};
  bool gprsInitialized = false;
  bool dnsResolved = false;
  bool tcpConnected = false;
  bool tlsVerified = false;
  int httpStatus = -1;
  bool receiptVerified = false;
  bool cleanupCompleted = false;
  char readingId[40]{};
  char timestampIso[25]{};
  ModemStatus status = ModemStatus::OK;
  StagingTlsEnterRecord tlsEnter{};
  StagingTlsExitRecord tlsExit{};
  StagingStageRecord stages[7]{};
  uint8_t stageCount = 0;

  const StagingStageRecord *findStage(StagingStageId id) const {
    for (uint8_t i = 0; i < stageCount; ++i) {
      if (stages[i].stage == id) return &stages[i];
    }
    return nullptr;
  }
};

enum class OneShotPostKind : uint8_t {
  STAGING_PROBE = 0,
  ENGINEERING_PREVIEW = 1,
  PRODUCTION_TELEMETRY = 2,
};

inline void recordAndEmitStagingStage(
    StagingProbeReport &rep,
    StagingStageListener *listener,
    StagingStageId stage,
    uint32_t elapsedMs,
    uint32_t budgetMs,
    ModemStatus status,
    bool ok,
    int detailCode,
    const char *detail) {
  StagingStageRecord rec{};
  rec.stage = stage;
  rec.attempted = true;
  rec.ok = ok;
  rec.elapsedMs = elapsedMs;
  rec.timeoutBudgetMs = budgetMs;
  rec.status = status;
  rec.detailCode = detailCode;
  snprintf(rec.detail, sizeof(rec.detail), "%s", (detail && detail[0]) ? detail : "NONE");
  if (rep.stageCount < 7) {
    rep.stages[rep.stageCount++] = rec;
  }
  if (listener) {
    listener->onStageComplete(rec);
  }
}

// Shared 7-stage SIM800L cellular HTTPS transport helper (NTP -> GPRS -> DNS -> TCP -> TLS 1.2 -> HTTP -> CLEANUP)
// used by STAGING_PROBE, PREVIEW_ONCE (non-production), and operator-triggered one-shot TELEM_ONCE
// (production /v1/device/telemetry, strictly requiring benchVerified == true and valid HMAC/endpoint).
inline bool runSignedOneShotCellularPost(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    UtcClockSynchronizer &clock,
    const NodeProfile &profile,
    const lg8::Endpoint &endpoint,
    const uint8_t *hmacKey32,
    const char *nonceHex32,
    const char *requestIdHex32,
    OneShotPostKind kind,
    const EngineeringPreviewSample *previewSample,
    const MeasuredTelemetry *productionSample,
    const char *productionReadingId,
    uint32_t nowMs,
    lg8::Crypto &crypto,
    LocalControlKeepAlive *keepAlive,
    StagingProbeReport &out,
    StagingStageListener *stageListener = nullptr) {
  out = StagingProbeReport{};
  if (!endpoint.valid() || !hmacKey32 || !cellularProfileReady(profile)) {
    out.status = ModemStatus::DISARMED;
    return false;
  }
  if (kind == OneShotPostKind::ENGINEERING_PREVIEW && !previewSample) {
    out.status = ModemStatus::DISARMED;
    return false;
  }
  if (kind == OneShotPostKind::PRODUCTION_TELEMETRY) {
    if (!sensorCalibrationVerified(profile) || !productionSample ||
        !productionReadingId || !productionReadingId[0]) {
      out.status = ModemStatus::DISARMED;
      return false;
    }
  }
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  if (!uart.acquire(UartOwner::MODEM_DIAG)) {
    out.status = ModemStatus::UART_BUSY;
    return false;
  }
  out.uartAcquired = true;
  driver.resetTlsDiagnostics();
  driver.setStageListener(stageListener);

  bool sessionOpened = false;
  bool gprsAttempted = false;

  do {
    out.status = driver.checkSimReady(nowMs, keepAlive);
    if (out.status != ModemStatus::OK) break;

    int csq = -1;
    out.status = driver.checkNetworkRegistration(csq, nowMs, keepAlive);
    if (out.status != ModemStatus::OK) break;

    // Stage 1: Verified UTC (cached or fresh bounded SAPBR SNTP).
    char isoUtc[25]{};
    const uint32_t tNtp0 = driver.monotonicMs(nowMs);
    ModemStatus utcSt = ModemStatus::OK;
    bool usedCachedUtc = clock.nowIsoUtc(tNtp0, isoUtc);
    if (!usedCachedUtc) {
      utcSt = acquireVerifiedUtcFromModem(
          driver, clock, profile.cellularApn, tNtp0, keepAlive, out.rawNtpCclk);
    }
    const uint32_t tNtp1 = driver.monotonicMs(nowMs);
    uint32_t currentUtc = 0;
    const bool utcOk = (utcSt == ModemStatus::OK) &&
                       clock.currentEpoch(tNtp1, currentUtc) &&
                       clock.nowIsoUtc(tNtp1, isoUtc);
    char ntpDetail[40]{};
    if (usedCachedUtc && utcOk) {
      snprintf(ntpDetail, sizeof(ntpDetail), "CACHED_VERIFIED_UTC");
    } else if (utcOk) {
      snprintf(ntpDetail, sizeof(ntpDetail), "%s", driver.ntpFallbackSucceeded() ? "CNTP_FALLBACK_SYNC_OK" : "CNTP_SYNC_OK");
    } else {
      driver.lastCntpResult(ntpDetail);
      if (!ntpDetail[0] || strcmp(ntpDetail, "UNAVAILABLE") == 0) {
        snprintf(ntpDetail, sizeof(ntpDetail), "%s", modemStatusName(utcSt != ModemStatus::OK ? utcSt : ModemStatus::CLOCK_UNAVAILABLE));
      }
    }
    recordAndEmitStagingStage(
        out, stageListener, StagingStageId::NTP, uint32_t(tNtp1 - tNtp0), STAGE_BUDGET_NTP_MS,
        utcOk ? ModemStatus::OK : (utcSt != ModemStatus::OK ? utcSt : ModemStatus::CLOCK_UNAVAILABLE),
        utcOk, driver.ntpExpectedTzQuarters(), ntpDetail);
    if (!utcOk) {
      out.status = (utcSt != ModemStatus::OK) ? utcSt : ModemStatus::CLOCK_UNAVAILABLE;
      break;
    }
    out.utcSynced = true;

    // Stage 2: SIM800L TCP/IP toolkit initialization (no CGATT=0, no SAPBR/CGACT conflict).
    gprsAttempted = true;
    const uint32_t tGprs0 = driver.monotonicMs(nowMs);
    out.status = driver.attachGprs(profile.cellularApn, tGprs0, keepAlive);
    const uint32_t tGprs1 = driver.monotonicMs(nowMs);
    char gprsDetail[40]{};
    driver.lastStageDetail(gprsDetail);
    if (!gprsDetail[0] || strcmp(gprsDetail, "OK") == 0) {
      snprintf(gprsDetail, sizeof(gprsDetail), out.status == ModemStatus::OK ? "IP_STATUS_READY" : "GPRS_INIT_FAILED");
    }
    recordAndEmitStagingStage(
        out, stageListener, StagingStageId::GPRS_INIT, uint32_t(tGprs1 - tGprs0), STAGE_BUDGET_GPRS_INIT_MS,
        out.status, out.status == ModemStatus::OK, driver.lastStageCode(), gprsDetail);
    if (out.status != ModemStatus::OK) break;
    out.gprsInitialized = true;

    // Stage 3: Explicit SIM800L DNS resolution (AT+CDNSGIP) before TCP dial.
    char resolvedIp[24]{};
    const uint32_t tDns0 = driver.monotonicMs(nowMs);
    out.status = driver.resolveDns(endpoint.host, resolvedIp, tDns0, keepAlive);
    const uint32_t tDns1 = driver.monotonicMs(nowMs);
    char dnsDetail[40]{};
    driver.lastStageDetail(dnsDetail);
    if (!dnsDetail[0] || strcmp(dnsDetail, "OK") == 0) {
      snprintf(dnsDetail, sizeof(dnsDetail), out.status == ModemStatus::OK ? "CDNSGIP_OK" : "CDNSGIP_FAILED");
    }
    recordAndEmitStagingStage(
        out, stageListener, StagingStageId::DNS, uint32_t(tDns1 - tDns0), STAGE_BUDGET_DNS_MS,
        out.status, out.status == ModemStatus::OK, driver.lastStageCode(), dnsDetail);
    if (out.status != ModemStatus::OK) break;
    out.dnsResolved = true;

    // Stage 4: Plain TCP connection on mux 0 (AT+CIPSSL=0 + AT+CIPSTART=0,"TCP",...,443).
    sessionOpened = true;
    const char *dialTarget = resolvedIp[0] ? resolvedIp : endpoint.host;
    const uint32_t tTcp0 = driver.monotonicMs(nowMs);
    out.status = driver.connectTcp(dialTarget, 443, STAGE_BUDGET_TCP_MS, tTcp0, keepAlive);
    const uint32_t tTcp1 = driver.monotonicMs(nowMs);
    char tcpDetail[40]{};
    driver.lastStageDetail(tcpDetail);
    if (!tcpDetail[0] || strcmp(tcpDetail, "OK") == 0) {
      snprintf(tcpDetail, sizeof(tcpDetail), out.status == ModemStatus::OK ? "CIPSTART_CONNECT_OK" : "CIPSTART_FAILED");
    }
    recordAndEmitStagingStage(
        out, stageListener, StagingStageId::TCP, uint32_t(tTcp1 - tTcp0), STAGE_BUDGET_TCP_MS,
        out.status, out.status == ModemStatus::OK, driver.lastStageCode(), tcpDetail);
    if (out.status != ModemStatus::OK) break;
    out.tcpConnected = true;

    // Stage 5: BearSSL TLS 1.2 handshake with Root CA + DER SHA-256 + SNI/SAN hostname verification.
    const uint32_t tTls0 = driver.monotonicMs(nowMs);
    if (!clock.currentEpoch(tTls0, currentUtc)) {
      out.status = ModemStatus::CLOCK_UNAVAILABLE;
      recordAndEmitStagingStage(
          out, stageListener, StagingStageId::TLS, 0, STAGE_BUDGET_TLS_MS,
          out.status, false, -1, "CLOCK_EXPIRED_BEFORE_TLS");
      break;
    }
    out.status = driver.handshakeVerifiedTls(endpoint, currentUtc, crypto, STAGE_BUDGET_TLS_MS, tTls0, keepAlive);
    const uint32_t tTls1 = driver.monotonicMs(nowMs);
    out.tlsEnter = driver.lastTlsEnter();
    out.tlsExit = driver.lastTlsExit();
    if (out.tlsExit.attempted && out.tlsExit.elapsedMs == 0) {
      out.tlsExit.elapsedMs = uint32_t(tTls1 - tTls0);
    }
    char tlsDetail[40]{};
    driver.lastStageDetail(tlsDetail);
    if (!tlsDetail[0] || strcmp(tlsDetail, "OK") == 0) {
      snprintf(tlsDetail, sizeof(tlsDetail), out.status == ModemStatus::OK ? "BEARSSL_TLS12_VERIFIED" : "BEARSSL_HANDSHAKE_FAILED");
    }
    recordAndEmitStagingStage(
        out, stageListener, StagingStageId::TLS, uint32_t(tTls1 - tTls0), STAGE_BUDGET_TLS_MS,
        out.status, out.status == ModemStatus::OK, driver.lastStageCode(), tlsDetail);
    if (out.status != ModemStatus::OK) break;
    out.tlsVerified = true;

    // Refresh ISO-8601 UTC timestamp immediately after TLS handshake so X-LG-Timestamp reflects post-handshake UTC.
    const uint32_t tHttp0 = driver.monotonicMs(nowMs);
    if (!clock.nowIsoUtc(tHttp0, isoUtc)) {
      out.status = ModemStatus::CLOCK_UNAVAILABLE;
      recordAndEmitStagingStage(
          out, stageListener, StagingStageId::HTTP, 0, STAGE_BUDGET_HTTP_MS,
          out.status, false, -1, "CLOCK_EXPIRED_BEFORE_HTTP");
      break;
    }

    const lg7::Meta meta{
      profile.deviceId, profile.keyId, profile.keyVersion,
      isoUtc, nonceHex32, requestIdHex32,
    };
    snprintf(out.timestampIso, sizeof(out.timestampIso), "%s", isoUtc);
    static char wireReq[lg8::REQUEST_MAX + 1]{};
    memset(wireReq, 0, sizeof(wireReq));
    bool builtOk = false;
    if (kind == OneShotPostKind::PRODUCTION_TELEMETRY) {
      snprintf(out.readingId, sizeof(out.readingId), "%s", productionReadingId);
      lg7::Sample p7Sample{};
      char p7Body[520]{};
      builtOk = buildPhase7Sample(profile, *productionSample, isoUtc, productionReadingId, p7Sample) &&
                lg7::payload(p7Sample, p7Body, sizeof(p7Body)) &&
                lg8::signedRequest(endpoint, meta, hmacKey32, p7Body, crypto, wireReq, sizeof(wireReq));
    } else if (kind == OneShotPostKind::ENGINEERING_PREVIEW) {
      builtOk = buildSignedEngineeringPreviewRequest(
          endpoint, meta, hmacKey32, profile.streetlightId, *previewSample, crypto, wireReq, sizeof(wireReq));
    } else {
      builtOk = buildSignedStagingProbeRequest(
          endpoint, meta, hmacKey32, profile.streetlightId, crypto, wireReq, sizeof(wireReq));
    }
    if (!builtOk) {
      out.status = ModemStatus::HTTP_WRITE_FAILED;
      recordAndEmitStagingStage(
          out, stageListener, StagingStageId::HTTP, 0, STAGE_BUDGET_HTTP_MS,
          out.status, false, -1, "SIGN_BUILD_FAILED");
      break;
    }

    // Stage 6: Signed HTTP POST write, non-destructive BearSSL TX flush, and authenticated receipt verification.
    lg8::HttpResponse resp;
    out.status = driver.writeAndReadHttp(wireReq, strlen(wireReq), resp, STAGE_BUDGET_HTTP_MS, tHttp0, keepAlive);
    const uint32_t tHttp1 = driver.monotonicMs(nowMs);
    memset(wireReq, 0, sizeof(wireReq));
    out.httpStatus = resp.status;
    if (out.status == ModemStatus::OK && resp.committed(requestIdHex32)) {
      out.receiptVerified = true;
    }
    char httpDetail[40]{};
    if (out.receiptVerified) {
      snprintf(httpDetail, sizeof(httpDetail), "RECEIPT_COMMITTED");
    } else if (out.status == ModemStatus::OK) {
      snprintf(httpDetail, sizeof(httpDetail), "HTTP_%d_RECEIPT_MISMATCH", out.httpStatus);
    } else {
      driver.lastStageDetail(httpDetail);
      if (!httpDetail[0] || strcmp(httpDetail, "OK") == 0) {
        snprintf(httpDetail, sizeof(httpDetail), "%s", modemStatusName(out.status));
      }
    }
    recordAndEmitStagingStage(
        out, stageListener, StagingStageId::HTTP, uint32_t(tHttp1 - tHttp0), STAGE_BUDGET_HTTP_MS,
        out.status, out.receiptVerified, out.httpStatus, httpDetail);
  } while (false);

  driver.setStageListener(nullptr);

  // Requirement 6: Emit pre-cleanup diagnostic summary BEFORE running socket/bearer teardown.
  if (stageListener) {
    stageListener->onPreCleanup(out);
  }

  // Stage 7: Bounded cleanup (Esp32Sim800lDriver skips AT commands when session/toolkit was not touched).
  const uint32_t tClean0 = driver.monotonicMs(nowMs);
  driver.closeSession(tClean0, keepAlive);
  driver.detachGprs(tClean0, keepAlive);
  const uint32_t tClean1 = driver.monotonicMs(nowMs);
  out.cleanupCompleted = true;
  char cleanDetail[40]{};
  if (sessionOpened || gprsAttempted) {
    driver.lastStageDetail(cleanDetail);
    if (!cleanDetail[0] || strcmp(cleanDetail, "OK") == 0) {
      snprintf(cleanDetail, sizeof(cleanDetail), "CIPCLOSE_CIPSHUT_OK");
    }
  } else {
    snprintf(cleanDetail, sizeof(cleanDetail), "NO_BEARER_TOUCHED");
  }
  recordAndEmitStagingStage(
      out, stageListener, StagingStageId::CLEANUP, uint32_t(tClean1 - tClean0), STAGE_BUDGET_CLEANUP_MS,
      ModemStatus::OK, true, 0, cleanDetail);

  uart.release(UartOwner::MODEM_DIAG);
  if (keepAlive) keepAlive->onModemWaitSlice(nowMs);
  return out.receiptVerified;
}

// Distinct non-production signed connectivity test (works even with benchVerified=false;
// posts ONLY to /v1/device/staging-probe, which structurally cannot write to production RTDB).
// Emits real-time stage diagnostics (NTP, GPRS, DNS, TCP, TLS, HTTP, and pre-cleanup state)
// before running bounded cleanup so cleanup can never suppress the failure stage.
inline bool runOneShotStagingProbe(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    UtcClockSynchronizer &clock,
    const NodeProfile &profile,
    const lg8::Endpoint &endpoint,
    const uint8_t *hmacKey32,
    const char *nonceHex32,
    const char *requestIdHex32,
    uint32_t nowMs,
    lg8::Crypto &crypto,
    LocalControlKeepAlive *keepAlive,
    StagingProbeReport &out,
    StagingStageListener *stageListener = nullptr) {
  return runSignedOneShotCellularPost(
      driver, uart, clock, profile, endpoint, hmacKey32, nonceHex32, requestIdHex32,
      OneShotPostKind::STAGING_PROBE, nullptr /* previewSample */,
      nullptr /* productionSample */, nullptr /* productionReadingId */,
      nowMs, crypto, keepAlive, out, stageListener);
}

// Operator-controlled one-shot live uncalibrated sensor preview over the proven SIM800L TLS 1.2 + HMAC path.
// Works with benchVerified=false; posts ONLY to /v1/device/engineering-preview (never /v1/device/telemetry,
// never production Firebase RTDB). Always tags voltage/current/power as UNCALIBRATED_ESTIMATE.
inline bool runOneShotEngineeringPreview(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    UtcClockSynchronizer &clock,
    const NodeProfile &profile,
    const lg8::Endpoint &endpoint,
    const uint8_t *hmacKey32,
    const char *nonceHex32,
    const char *requestIdHex32,
    const EngineeringPreviewSample &sample,
    uint32_t nowMs,
    lg8::Crypto &crypto,
    LocalControlKeepAlive *keepAlive,
    StagingProbeReport &out,
    StagingStageListener *stageListener = nullptr) {
  return runSignedOneShotCellularPost(
      driver, uart, clock, profile, endpoint, hmacKey32, nonceHex32, requestIdHex32,
      OneShotPostKind::ENGINEERING_PREVIEW, &sample,
      nullptr /* productionSample */, nullptr /* productionReadingId */,
      nowMs, crypto, keepAlive, out, stageListener);
}

// Operator-controlled one-shot physical SIM800L production telemetry transmission (POST /v1/device/telemetry).
// Uses the proven 7-stage cellular path with STAGE_BUDGET_HTTP_MS (20 s) and clean closeSession + detachGprs.
// Strictly fails closed unless benchVerified == true, endpoint is valid, HMAC key is present, and trusted UTC
// is synchronized. Operates on demand while flag_gprs stays DISARMED (never enables continuous uploads).
inline bool runOneShotProductionTelemetry(
    Sim800lModemDriver &driver,
    Sim800lUartArbitrator &uart,
    UtcClockSynchronizer &clock,
    const NodeProfile &profile,
    const lg8::Endpoint &endpoint,
    const uint8_t *hmacKey32,
    const MeasuredTelemetry &measured,
    const char *readingId,
    const char *nonceHex32,
    const char *requestIdHex32,
    uint32_t nowMs,
    lg8::Crypto &crypto,
    LocalControlKeepAlive *keepAlive,
    StagingProbeReport &out,
    StagingStageListener *stageListener = nullptr) {
  return runSignedOneShotCellularPost(
      driver, uart, clock, profile, endpoint, hmacKey32, nonceHex32, requestIdHex32,
      OneShotPostKind::PRODUCTION_TELEMETRY, nullptr /* previewSample */,
      &measured, readingId,
      nowMs, crypto, keepAlive, out, stageListener);
}

} // namespace lg22
