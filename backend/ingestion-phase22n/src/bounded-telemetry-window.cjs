'use strict';

const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const { deny } = require('../../ingestion-phase7/src/protocol.cjs');

const MAX_WINDOW_MS = 180_000;
const MAX_ADMISSIONS = 2;

function createTelemetryWindow({
  expiresAt, targetCommits = MAX_ADMISSIONS, wall = Date.now, monotonic = () => performance.now(), stopRequested = () => false,
  report = () => {},
}) {
  if (!Number.isInteger(targetCommits) || targetCommits < 1 || targetCommits > MAX_ADMISSIONS) {
    throw new Error('Invalid bounded telemetry commit limit');
  }
  const remaining = expiresAt - wall();
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > MAX_WINDOW_MS) {
    throw new Error('Invalid bounded telemetry deadline');
  }
  const monotonicDeadline = monotonic() + remaining;
  let admitted = 0;
  let committed = 0;
  let active = null;
  let closedReason = null;

  function close(reason) {
    if (closedReason) return;
    closedReason = reason;
    report({ event: 'bounded_writer_closed', reason, admitted, committed, inFlight: active !== null });
  }

  function refresh() {
    if (wall() >= expiresAt || monotonic() >= monotonicDeadline) close('deadline');
    else if (stopRequested()) close('supervisor_stop');
  }

  return Object.freeze({
    canAdmit() {
      refresh();
      return !closedReason && active === null && admitted < targetCommits;
    },
    admit(record) {
      if (!this.canAdmit()) deny('bounded_admission_closed', 403);
      if (record.sid !== '1' || record.device_id !== 'lg22-node001') deny('node1_only_restricted', 403);
      active = record.request_id;
      admitted++;
      report({ event: 'bounded_writer_admitted', ordinal: admitted, requestId: active, readingId: record.reading_id });
      return success => {
        const requestId = active;
        active = null;
        if (success) committed++;
        report({ event: 'bounded_writer_settled', requestId, success, admitted, committed });
        refresh();
        if (!success) close('unconfirmed_delivery');
        else if (admitted === targetCommits) close('commit_limit');
      };
    },
    assertLeafWrite() {
      refresh();
      if (closedReason || active === null) deny('bounded_admission_closed', 403);
    },
    refresh,
    close,
    state() {
      return { expiresAt, targetCommits, admitted, committed, inFlight: active !== null, closedReason };
    },
  });
}

function claimTelemetryWindow(file, report) {
  const lease = JSON.parse(fs.readFileSync(file, 'utf8'));
  const window = createTelemetryWindow({
    expiresAt: lease.expiresAt,
    targetCommits: lease.targetCommits,
    stopRequested: () => fs.existsSync(file + '.stop'),
    report,
  });
  // A process restart cannot open a second window or reset its write count.
  fs.writeFileSync(file + '.claimed', String(process.pid), { flag: 'wx' });
  return window;
}

module.exports = { createTelemetryWindow, claimTelemetryWindow };
