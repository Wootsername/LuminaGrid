'use strict';

// LuminaGrid Phase 59 — Cold Startup, Bounded Pre-HTTP Transport Recovery,
// and SMS/GPRS Coexistence Policy Engine.
// Used directly by activate-phase59.ps1 (--stream NDJSON RPC) and by the
// isolated Phase 59 validation suite so test and production logic are identical.

const readline = require('node:readline');

const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
const MIN_MODEM_QUIET_SEC = 19.5; // 20 s firmware quiet interval with 0.5 s serial jitter allowance

// Exact Phase 49 firmware transport-only TLS failure codes (sslErr === 0, pre-HTTP):
//   -10005: TLS_TIMEOUT_TCP_UP_ERR_0
//   -10007: TLS_TCP_CLOSED_TX..._RX...
//   -10008: MODEM_PARSE_ERR (SIM800L UART RX framing error during TLS)
//   -10009: TLS_TIMEOUT_TCP_DOWN_ERR_0
// Positive BearSSL codes (cert/X.509/alert) and config/redial codes (-10001..-10004, -10006)
// are ALWAYS non-recoverable fail-closed errors.
const RECOVERABLE_TLS_TRANSPORT_CODES = new Set([-10005, -10007, -10008, -10009]);
const PRE_HTTP_TRANSPORT_STAGES = new Set(['GPRS', 'DNS', 'TCP']);

function parseKv(text) {
  const out = {};
  for (const part of String(text || '').split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

function evaluateModemCheck(line) {
  if (typeof line !== 'string' || !line.startsWith('MODEM_CHECK:')) {
    return { ok: false, coldStartClockUnavailable: false, reason: 'missing_modem_check_line' };
  }
  const kv = parseKv(line.slice('MODEM_CHECK:'.length));
  if (kv.uart !== 'OK') return { ok: false, coldStartClockUnavailable: false, reason: 'uart_not_ok' };
  if (kv.at !== 'OK') return { ok: false, coldStartClockUnavailable: false, reason: 'at_not_ok' };
  if (kv.sim !== 'READY') return { ok: false, coldStartClockUnavailable: false, reason: 'sim_not_ready' };
  if (kv.creg !== 'REGISTERED') return { ok: false, coldStartClockUnavailable: false, reason: 'creg_not_registered' };
  if (kv.cgreg && kv.cgreg !== 'REGISTERED') return { ok: false, coldStartClockUnavailable: false, reason: 'cgreg_not_registered' };
  if (kv.cgatt && kv.cgatt !== 'ATTACHED') return { ok: false, coldStartClockUnavailable: false, reason: 'cgatt_not_attached' };
  const csq = Number(kv.csq);
  if (!Number.isInteger(csq) || csq < 1 || csq > 31) {
    return { ok: false, coldStartClockUnavailable: false, reason: 'csq_invalid_or_no_signal' };
  }
  if (kv.err === 'NONE') {
    return { ok: true, coldStartClockUnavailable: false, csq, reason: 'modem_ready' };
  }
  if (kv.err === 'CLOCK_UNAVAILABLE') {
    return { ok: true, coldStartClockUnavailable: true, csq, reason: 'cold_start_clock_unavailable_requires_ntp' };
  }
  return { ok: false, coldStartClockUnavailable: false, csq, reason: 'modem_error_' + (kv.err || 'unknown') };
}

function evaluateNtpResult({ syncLine, sapbrClosed, nowMs = Date.now(), maxSkewSec = 15 }) {
  if (!sapbrClosed) {
    return { ok: false, reason: 'ntp_sapbr_not_closed' };
  }
  if (typeof syncLine !== 'string' || !syncLine.startsWith('NTP_TEST:')) {
    return { ok: false, reason: 'ntp_result_missing' };
  }
  const kv = parseKv(syncLine.slice('NTP_TEST:'.length));
  if (kv.uart !== 'OK' || kv.sim !== 'READY' || kv.creg !== 'REGISTERED') {
    return { ok: false, reason: 'ntp_modem_unhealthy' };
  }
  if (kv.utcSynced !== 'YES' || kv.err !== 'NONE') {
    return { ok: false, reason: 'ntp_sync_failed_' + (kv.err || 'unknown') };
  }
  const parsedMs = Date.parse(kv.utc || '');
  if (!Number.isFinite(parsedMs)) {
    return { ok: false, reason: 'ntp_utc_unparseable' };
  }
  const skewSec = Math.abs(nowMs - parsedMs) / 1000;
  if (skewSec > maxSkewSec) {
    return { ok: false, reason: `ntp_clock_skew_${skewSec.toFixed(1)}s` };
  }
  return { ok: true, utc: kv.utc, skewSec, reason: 'ntp_verified' };
}

function classifyTlsStageFailure({ code, detail, tlsExit }) {
  const numCode = Number(code);
  const d = String(detail || '');
  // Any positive BearSSL error code or explicit BEARSSL_ERR_ or non-zero sslErr is a real TLS/cert error.
  if (Number.isFinite(numCode) && numCode > 0) {
    return { recoverable: false, reason: 'tls_certificate_or_protocol_error_' + numCode };
  }
  if (/^BEARSSL_ERR_/i.test(d)) {
    return { recoverable: false, reason: 'tls_bearssl_error_' + d };
  }
  if (tlsExit && Number(tlsExit.sslErr) !== 0) {
    return { recoverable: false, reason: 'tls_exit_ssl_err_' + tlsExit.sslErr };
  }
  if (RECOVERABLE_TLS_TRANSPORT_CODES.has(numCode)) {
    return { recoverable: true, reason: 'pre_http_tls_transport_failure_' + (d || numCode) };
  }
  return { recoverable: false, reason: 'tls_non_recoverable_' + (d || numCode) };
}

class PilotRecoveryMonitor {
  constructor({ maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES } = {}) {
    this.maxConsecutiveFailures = maxConsecutiveFailures;
    this.consecutiveTransportFailures = 0;
    this.totalRecoverableFailures = 0;
    this.totalCommits = 0;
    this.modemOverlapCount = 0;
    this.smsEvents = [];

    this.gprsActive = false;
    this.previousStartSec = null;
    this.lastCleanupSec = null;
    this.lastSmsModemSec = null;
    this.resetAttempt();
  }

  resetAttempt() {
    this.attempt = {
      startedSec: null,
      httpStageSeen: false,
      tlsExit: null,
      cleanupOk: false,
      candidateRecoverable: false,
      recoverableReason: null,
      failedStage: null,
    };
  }

  lastModemActivitySec() {
    if (this.lastCleanupSec === null) return this.lastSmsModemSec;
    if (this.lastSmsModemSec === null) return this.lastCleanupSec;
    return Math.max(this.lastCleanupSec, this.lastSmsModemSec);
  }

  onLine(rawLine, nowSec, externalChecks = {}) {
    const line = String(rawLine || '').trim();
    if (!line) return { action: 'IGNORE' };

    // 1. Automatic SMS event + UART2 coexistence check
    const smsM = line.match(/SMS_ALERT:ok=(YES|NO),mr=([^,]+),daily=([^,]+),err=(.+)$/);
    if (smsM) {
      const [, ok, mr, daily, err] = smsM;
      const overlap = this.gprsActive;
      if (overlap) this.modemOverlapCount++;
      if (!['DISARMED', 'UART_BUSY', 'SMS_RATE_LIMITED', 'SMS_DAILY_CAP_REACHED'].includes(err)) {
        this.lastSmsModemSec = nowSec;
      }
      const ev = { ok, mr, daily, err, overlap, atSec: nowSec };
      this.smsEvents.push(ev);
      if (overlap) {
        return { action: 'FAIL_CLOSED', reason: 'modem_overlap_detected', smsEvent: ev };
      }
      return { action: 'SMS_EVENT', smsEvent: ev };
    }

    // 2. TLS exit diagnostics (captured before TELEM_STAGE:stage=TLS)
    const tlsExitIdx = line.indexOf('TELEM_TLS_EXIT:');
    if (tlsExitIdx >= 0) {
      const kv = parseKv(line.slice(tlsExitIdx + 'TELEM_TLS_EXIT:'.length));
      this.attempt.tlsExit = {
        ok: kv.ok === 'YES',
        ms: Number(kv.ms),
        tx: Number(kv.tx),
        rx: Number(kv.rx),
        urc: Number(kv.urc),
        sslErr: Number(kv.sslErr),
        writeErr: Number(kv.writeErr),
        timedOut: kv.timedOut === 'YES',
        tcpUpAtTimeout: kv.tcpUpAtTimeout === 'YES',
        detail: kv.detail || 'NONE',
      };
      return { action: 'TLS_EXIT_RECORDED', tlsExit: this.attempt.tlsExit };
    }

    // 3. Telemetry stage progression
    const stageIdx = line.indexOf('TELEM_STAGE:');
    if (stageIdx >= 0) {
      const kv = parseKv(line.slice(stageIdx + 'TELEM_STAGE:'.length));
      const stage = kv.stage || '';
      const ok = kv.ok === 'YES';

      if (stage === 'NTP') {
        if (!ok) {
          return { action: 'FAIL_CLOSED', reason: 'ntp_stage_failed_' + (kv.err || 'unknown') };
        }
        if (this.gprsActive) {
          return { action: 'FAIL_CLOSED', reason: 'overlapping_telemetry_attempt' };
        }
        const lastModem = this.lastModemActivitySec();
        if (lastModem !== null && (nowSec - lastModem) < MIN_MODEM_QUIET_SEC) {
          return {
            action: 'FAIL_CLOSED',
            reason: `modem_quiet_violation_${(nowSec - lastModem).toFixed(2)}s`,
          };
        }
        if (!String(kv.detail || '').includes('CACHED_VERIFIED_UTC')) {
          return { action: 'FAIL_CLOSED', reason: 'unexpected_ntp_detail_' + (kv.detail || 'none') };
        }
        const cadence = this.previousStartSec !== null ? {
          startToStartSeconds: Number((nowSec - this.previousStartSec).toFixed(3)),
          postModemQuietSeconds: lastModem !== null ? Number((nowSec - lastModem).toFixed(3)) : null,
        } : null;
        this.resetAttempt();
        this.attempt.startedSec = nowSec;
        this.previousStartSec = nowSec;
        this.gprsActive = true;
        return { action: 'ATTEMPT_STARTED', cadence };
      }

      if (PRE_HTTP_TRANSPORT_STAGES.has(stage)) {
        if (!ok) {
          this.attempt.candidateRecoverable = true;
          this.attempt.failedStage = stage;
          this.attempt.recoverableReason = `pre_http_${stage.toLowerCase()}_failure_${kv.detail || kv.err || kv.code}`;
          return { action: 'STAGE_DEFERRED_FOR_CLEANUP', stage, reason: this.attempt.recoverableReason };
        }
        return { action: 'STAGE_OK', stage };
      }

      if (stage === 'TLS') {
        if (!ok) {
          if (this.attempt.httpStageSeen) {
            return { action: 'FAIL_CLOSED', reason: 'tls_error_after_http' };
          }
          const cls = classifyTlsStageFailure({
            code: kv.code,
            detail: kv.detail,
            tlsExit: this.attempt.tlsExit,
          });
          if (!cls.recoverable) {
            return { action: 'FAIL_CLOSED', reason: cls.reason };
          }
          this.attempt.candidateRecoverable = true;
          this.attempt.failedStage = 'TLS';
          this.attempt.recoverableReason = cls.reason;
          return { action: 'STAGE_DEFERRED_FOR_CLEANUP', stage: 'TLS', reason: cls.reason };
        }
        return { action: 'STAGE_OK', stage: 'TLS' };
      }

      if (stage === 'HTTP') {
        this.attempt.httpStageSeen = true;
        if (!ok) {
          const httpCode = Number(kv.code);
          const reason = (httpCode === 401 || httpCode === 403)
            ? `http_auth_or_authorization_rejected_${httpCode}`
            : `http_stage_ambiguous_or_failed_${kv.detail || kv.err || kv.code}`;
          return { action: 'FAIL_CLOSED', reason };
        }
        return { action: 'STAGE_OK', stage: 'HTTP' };
      }

      if (stage === 'CLEANUP') {
        this.gprsActive = false;
        if (!ok) {
          this.attempt.cleanupOk = false;
          return { action: 'FAIL_CLOSED', reason: 'modem_cleanup_failed_' + (kv.detail || kv.err || 'unknown') };
        }
        this.attempt.cleanupOk = true;
        this.lastCleanupSec = nowSec;
        return { action: 'CLEANUP_OK' };
      }

      return { action: 'IGNORE' };
    }

    // 4. Final attempt summary (TELEM_AUTO)
    const autoIdx = line.indexOf('TELEM_AUTO:');
    if (autoIdx >= 0) {
      const kv = parseKv(line.slice(autoIdx + 'TELEM_AUTO:'.length));
      const committed =
        kv.utc === 'OK' &&
        kv.tls === 'VERIFIED' &&
        kv.http === '200' &&
        kv.receipt === 'VERIFIED' &&
        kv.err === 'NONE' &&
        kv.gprs === 'ARMED' &&
        this.attempt.cleanupOk === true &&
        /^r_\d+_[a-f0-9]+$/.test(kv.rid || '');

      if (committed) {
        const hadPriorFailures = this.consecutiveTransportFailures;
        this.consecutiveTransportFailures = 0;
        this.totalCommits++;
        const reading = {
          readingId: kv.rid,
          timestamp: kv.ts,
          requestId: kv.reqId,
          ldr: Number(kv.ldr),
          voltage: Number(kv.v),
          current: Number(kv.i),
          power: Number(kv.w),
          light: kv.light,
        };
        this.resetAttempt();
        return { action: 'COMMITTED', reading, resetFromFailures: hadPriorFailures };
      }

      // Failed TELEM_AUTO: permit bounded continuation ONLY if conclusively pre-HTTP & clean.
      const admitted = Boolean(externalChecks.admitted);
      const unresolvedCount = Number(externalChecks.unresolvedCount || 0);
      const servicesHealthy = externalChecks.servicesHealthy !== false;
      const authorizationValid = externalChecks.authorizationValid !== false;

      if (!this.attempt.cleanupOk) {
        return { action: 'FAIL_CLOSED', reason: 'cleanup_not_verified_before_telem_auto' };
      }
      if (this.attempt.httpStageSeen || kv.tls === 'VERIFIED' || Number(kv.http) > 0) {
        return { action: 'FAIL_CLOSED', reason: `ambiguous_or_post_tls_delivery_http_${kv.http}_err_${kv.err}` };
      }
      if (!this.attempt.candidateRecoverable) {
        return { action: 'FAIL_CLOSED', reason: 'non_recoverable_telem_auto_' + (kv.err || 'unknown') };
      }
      if (admitted || unresolvedCount > 0) {
        return { action: 'FAIL_CLOSED', reason: 'ambiguous_admission_or_unresolved_receipt' };
      }
      if (!servicesHealthy || !authorizationValid) {
        return { action: 'FAIL_CLOSED', reason: 'unhealthy_services_or_invalid_authorization' };
      }

      this.consecutiveTransportFailures++;
      this.totalRecoverableFailures++;
      const reason = this.attempt.recoverableReason || ('pre_http_' + (kv.err || 'transport_failure'));
      const count = this.consecutiveTransportFailures;
      this.resetAttempt();

      if (count >= this.maxConsecutiveFailures) {
        return {
          action: 'FAIL_CLOSED',
          reason: `consecutive_transport_failure_limit_${count}_of_${this.maxConsecutiveFailures}`,
          consecutiveFailures: count,
          lastFailureReason: reason,
        };
      }
      return {
        action: 'RECOVERABLE_TRANSPORT_FAILURE',
        reason,
        consecutiveFailures: count,
        maxConsecutiveFailures: this.maxConsecutiveFailures,
        totalRecoverableFailures: this.totalRecoverableFailures,
        expectedFirmwareBackoffSec: Math.min(60, 20 * Math.pow(2, count - 1)),
      };
    }

    return { action: 'IGNORE' };
  }

  snapshot() {
    return {
      totalCommits: this.totalCommits,
      consecutiveTransportFailures: this.consecutiveTransportFailures,
      totalRecoverableFailures: this.totalRecoverableFailures,
      maxConsecutiveFailures: this.maxConsecutiveFailures,
      modemOverlapCount: this.modemOverlapCount,
      smsEvents: this.smsEvents,
      gprsActive: this.gprsActive,
    };
  }
}

function runStreamCli() {
  const maxArgIdx = process.argv.indexOf('--max-consecutive-failures');
  const maxFailures = maxArgIdx >= 0 ? Number(process.argv[maxArgIdx + 1]) : DEFAULT_MAX_CONSECUTIVE_FAILURES;
  const monitor = new PilotRecoveryMonitor({ maxConsecutiveFailures: maxFailures });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', raw => {
    if (!raw.trim()) return;
    let res;
    try {
      const msg = JSON.parse(raw);
      if (msg.cmd === 'modem_check') res = evaluateModemCheck(msg.line);
      else if (msg.cmd === 'ntp_check') res = evaluateNtpResult(msg);
      else if (msg.cmd === 'serial_line') res = monitor.onLine(msg.line, Number(msg.nowSec || 0), msg.externalChecks || {});
      else if (msg.cmd === 'snapshot') res = monitor.snapshot();
      else res = { action: 'FAIL_CLOSED', reason: 'unknown_policy_cmd' };
    } catch (err) {
      res = { action: 'FAIL_CLOSED', reason: 'policy_parse_error_' + err.message };
    }
    process.stdout.write(JSON.stringify(res) + '\n');
  });
}

if (require.main === module) {
  if (process.argv.includes('--stream')) runStreamCli();
  else {
    console.error('Usage: node recovery-policy.cjs --stream [--max-consecutive-failures 3]');
    process.exit(1);
  }
}

module.exports = {
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  MIN_MODEM_QUIET_SEC,
  RECOVERABLE_TLS_TRANSPORT_CODES,
  evaluateModemCheck,
  evaluateNtpResult,
  classifyTlsStageFailure,
  PilotRecoveryMonitor,
};
