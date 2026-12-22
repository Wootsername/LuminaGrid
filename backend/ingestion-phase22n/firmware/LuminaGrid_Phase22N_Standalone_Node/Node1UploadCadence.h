#pragma once
#include <stdint.h>

namespace lg22 {

// Node 1 autonomous production upload cadence scheduler:
// - Targets ~45 s start-to-start cadence on committed transmissions.
// - Always enforces >= 20 s quiet time after modem cleanup completes (including after
//   manual TELEM_ONCE or long cellular attempts > 25 s).
// - Applies exponential post-cleanup backoff (20 s -> 40 s -> 60 s cap) on failures.
// - Tracks 64-bit monotonic elapsed milliseconds so 32-bit millis() rollovers never alias.
// - Prevents overlapping telemetry attempts via an explicit in-flight guard.
class Node1UploadCadence {
public:
  static constexpr uint32_t TARGET_START_INTERVAL_MS = 45000UL;
  static constexpr uint32_t MIN_QUIET_AFTER_CLEANUP_MS = 20000UL;
  static constexpr uint32_t MAX_FAILURE_BACKOFF_MS = 60000UL;

private:
  bool clockAnchored_ = false;
  uint32_t lastObservedMs_ = 0;
  uint64_t monotonicMs_ = 0;

  bool hasCompleted_ = false;
  bool inFlight_ = false;
  uint64_t startedAtMs_ = 0;
  uint64_t nextDueAtMs_ = 0;
  uint32_t lastWaitAfterFinishMs_ = 0;
  uint32_t failureDelayMs_ = MIN_QUIET_AFTER_CLEANUP_MS;

  uint64_t projectMonotonic(uint32_t nowMs) const {
    if (!clockAnchored_) {
      return static_cast<uint64_t>(nowMs);
    }
    const uint32_t delta = uint32_t(nowMs - lastObservedMs_);
    return monotonicMs_ + static_cast<uint64_t>(delta);
  }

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

public:
  void reset() {
    clockAnchored_ = false;
    lastObservedMs_ = 0;
    monotonicMs_ = 0;
    hasCompleted_ = false;
    inFlight_ = false;
    startedAtMs_ = 0;
    nextDueAtMs_ = 0;
    lastWaitAfterFinishMs_ = 0;
    failureDelayMs_ = MIN_QUIET_AFTER_CLEANUP_MS;
  }

  // Call periodically from loop() so 32-bit millis() rollovers advance monotonicMs_ cleanly.
  void service(uint32_t nowMs) {
    (void)advanceMonotonic(nowMs);
  }

  bool inFlight() const { return inFlight_; }

  bool due(uint32_t nowMs) const {
    if (inFlight_) return false;
    if (!hasCompleted_) return true;
    return projectMonotonic(nowMs) >= nextDueAtMs_;
  }

  bool tryBegin(uint32_t startedMs) {
    if (inFlight_) return false;
    startedAtMs_ = advanceMonotonic(startedMs);
    inFlight_ = true;
    return true;
  }

  void cancelAttempt() {
    inFlight_ = false;
  }

  // Ensures at least MIN_QUIET_AFTER_CLEANUP_MS quiet time after other modem operations
  // (e.g., STAGING_PROBE, PREVIEW_ONCE, SMS) without resetting failure backoff.
  void recordModemQuiet(uint32_t finishedMs) {
    const uint64_t fin64 = advanceMonotonic(finishedMs);
    const uint64_t quietUntil = fin64 + static_cast<uint64_t>(MIN_QUIET_AFTER_CLEANUP_MS);
    if (!hasCompleted_ || quietUntil > nextDueAtMs_) {
      nextDueAtMs_ = quietUntil;
      lastWaitAfterFinishMs_ = MIN_QUIET_AFTER_CLEANUP_MS;
    }
    hasCompleted_ = true;
  }

  void recordCompletion(uint32_t finishedMs, bool committed) {
    const uint64_t fin64 = advanceMonotonic(finishedMs);
    const bool hadStart = inFlight_;
    const uint64_t duration64 = (hadStart && fin64 >= startedAtMs_) ? (fin64 - startedAtMs_) : 0ULL;
    inFlight_ = false;
    hasCompleted_ = true;

    if (committed) {
      uint32_t waitMs = MIN_QUIET_AFTER_CLEANUP_MS;
      if (hadStart && duration64 < static_cast<uint64_t>(TARGET_START_INTERVAL_MS)) {
        const uint32_t remMs =
            static_cast<uint32_t>(static_cast<uint64_t>(TARGET_START_INTERVAL_MS) - duration64);
        if (remMs > waitMs) waitMs = remMs;
      }
      lastWaitAfterFinishMs_ = waitMs;
      nextDueAtMs_ = fin64 + static_cast<uint64_t>(waitMs);
      failureDelayMs_ = MIN_QUIET_AFTER_CLEANUP_MS;
    } else {
      lastWaitAfterFinishMs_ = failureDelayMs_;
      nextDueAtMs_ = fin64 + static_cast<uint64_t>(failureDelayMs_);
      const uint32_t doubled = failureDelayMs_ * 2UL;
      failureDelayMs_ = (doubled < MAX_FAILURE_BACKOFF_MS) ? doubled : MAX_FAILURE_BACKOFF_MS;
    }
  }

  uint32_t lastWaitAfterFinishMs() const { return lastWaitAfterFinishMs_; }
  uint32_t currentFailureDelayMs() const { return failureDelayMs_; }
};

} // namespace lg22
