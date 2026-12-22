'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

// Milliseconds from the origin-ready event on one operator monotonic clock.
// Admission requires an exact board TLS-ready signal and actual host arm ACK.
const boundaries = { pipe: 240000, life: 300000, hello: 6500, socket: 18000,
  serial: 6000, grant: 60000, reserve: 1000 };
function plan({ tcp, tls, arm, send, accepted, alive = true, event = 'verified-tls', lost = false }) {
  const b = boundaries;
  if (!alive || event !== 'verified-tls' || tls < tcp || tls - tcp >= b.hello || tls >= b.pipe)
    return 'DO_NOT_ARM';
  if (tls > arm || arm >= b.pipe || arm + b.reserve >= Math.min(tls + b.serial, tcp + b.socket, b.life))
    return 'RETIRE_NO_SEND';
  const deadline = Math.min(tls + b.serial, tcp + b.socket, b.life, arm + b.grant);
  if (send < arm || send + b.reserve >= deadline) return 'RETIRE_NO_SEND';
  if (accepted != null && accepted >= arm + b.grant) return 'GRANT_EXPIRED_NO_RETRY';
  if (lost || accepted == null || accepted < send ||
      accepted >= Math.min(tcp + b.socket, b.life, arm + b.grant)) return 'AMBIGUOUS_NO_RETRY';
  return 'ONE_ATTEMPT';
}
const valid = { tcp: 190000, tls: 195000, arm: 195300, send: 195700, accepted: 196200 };
for (const [name, caseValues, result] of [
  ['long modem wait leaves the grant disarmed until real TLS', {}, 'ONE_ATTEMPT'],
  ['host handshake cap wins over modem TLS timeout', {tls: 196500}, 'DO_NOT_ARM'],
  ['wrong readiness signal never arms', {event: 'modem-ready'}, 'DO_NOT_ARM'],
  ['WSL origin gone never arms', {alive: false}, 'DO_NOT_ARM'],
  ['input pipe already expired before TLS', {tcp: 237000, tls: 240000}, 'DO_NOT_ARM'],
  ['host ack before board readiness is invalid', {arm: 194500}, 'RETIRE_NO_SEND'],
  ['late ack after pipe cutoff', {tcp: 235000, tls: 239000, arm: 240001}, 'RETIRE_NO_SEND'],
  ['slow USB handoff cannot use an expiring board frame window', {send: 200000}, 'RETIRE_NO_SEND'],
  ['lost response requires a new approval and no retry', {lost: true}, 'AMBIGUOUS_NO_RETRY'],
  ['late arrival after socket closure cannot succeed', {accepted: 208000}, 'AMBIGUOUS_NO_RETRY'],
  ['delay beyond grant cannot be rescued by signing time freshness', {accepted: 255301}, 'GRANT_EXPIRED_NO_RETRY'],
]) test(name, () => assert.equal(plan({...valid, ...caseValues}), result));
