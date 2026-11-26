'use strict';

const fs = require('node:fs');
const { performance } = require('node:perf_hooks');

const MAX_DURATION_MS = 30 * 60_000;
const MAX_SLOTS = 40;
const budgets = Object.freeze({ writer: 1, workers: 7 });

function createCutoff({
  role, startsAt, expiresAt, slots, wall = Date.now, monotonic = () => performance.now(),
  stopRequested = () => false,
}) {
  const now = wall();
  if (!Object.hasOwn(budgets, role) ||
      !Number.isSafeInteger(startsAt) || !Number.isSafeInteger(expiresAt) ||
      expiresAt - startsAt > MAX_DURATION_MS || startsAt > now || now >= expiresAt ||
      !Number.isSafeInteger(slots) || slots < 1 || slots > MAX_SLOTS) {
    throw new Error('Invalid pilot lease');
  }
  const deadline = monotonic() + expiresAt - now;
  let reserved = 0;
  let settled = 0;
  let operations = 0;
  let active = null;
  let closedReason = null;

  function close(reason = 'closed') {
    closedReason ??= reason;
  }

  function refresh() {
    if (wall() >= expiresAt || monotonic() >= deadline) close('deadline');
    else if (stopRequested()) close('operator_stop');
  }

  return Object.freeze({
    reserve({ sid, deviceId }) {
      refresh();
      if (sid !== '1' || deviceId !== 'lg22-node001') throw new Error('Node 1 only');
      if (closedReason || active) throw new Error('Pilot admission closed or busy');
      const grant = { operations: 0 };
      active = grant;
      reserved++;
      return Object.freeze({
        isOpen() {
          refresh();
          return !closedReason && active === grant;
        },
        startOperation() {
          refresh();
          if (closedReason || active !== grant) throw new Error('Pilot operation closed');
          if (grant.operations >= budgets[role]) {
            close('operation_limit');
            throw new Error('Pilot operation budget exhausted');
          }
          grant.operations++;
          operations++;
        },
        finish(outcome) {
          if (active !== grant) throw new Error('Pilot grant already settled');
          active = null;
          settled++;
          refresh();
          if (outcome !== 'confirmed') close('unconfirmed_operation');
          else if (reserved >= slots) close('slot_limit');
        },
      });
    },
    close,
    state() {
      refresh();
      return { role, expiresAt, slots, reserved, settled, operations, inFlight: active !== null, closedReason };
    },
  });
}

function claimCutoff(leasePath, role, clocks = {}) {
  const { startsAt, expiresAt, slots } = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
  // Writer and worker have separate persistent claims and share one emergency stop.
  const gate = createCutoff({
    role, startsAt, expiresAt, slots,
    wall: clocks.wall, monotonic: clocks.monotonic,
    stopRequested: () => fs.existsSync(leasePath + '.stop'),
  });
  fs.writeFileSync(leasePath + '.' + role + '.claimed', String(process.pid), { flag: 'wx' });
  return gate;
}

module.exports = { createCutoff, claimCutoff, MAX_DURATION_MS, MAX_SLOTS };
