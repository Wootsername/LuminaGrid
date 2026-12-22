'use strict';

// Offline model of the proposed one-shot gate. This file has no HTTP listener,
// production profile, DB, device uploader, operational credential issuer or field entry point.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const p = require('../../ingestion-phase7/src/protocol.cjs');
const { createReceiptEvaluator, publicFixtureKey } = require('../../ingestion-phase10/src/receipt.cjs');
const { decisionLog } = require('../../ingestion-phase10/src/logging.cjs');

const wall = Date.parse('2026-11-18T00:00:00.000Z');
const reference = Object.freeze({
  deviceId: 'isolated-node1-lab-test', keyId: 'disposable-key', version: '1', reference: 'memory-fixture',
});

function fixture({ suppliedKey, beforeLease } = {}) {
  // Process-local test data only. No identity eligible for a real public run.
  const key = Buffer.from(suppliedKey ?? randomBytes(32));
  const expectedRequestId = randomBytes(16).toString('hex');
  const events = [];
  let tick = 0;
  let state = 'idle';
  let busy = false;
  let lookups = 0;
  const reject = (status, code) => ({ status, body: { code } });

  function close() {
    state = 'closed';
    key.fill(0);
  }
  function isOpen() {
    if (tick >= 60000) close();
    return state === 'armed';
  }

  const row = Object.freeze({
    device_id: reference.deviceId, logical_node: 'node001', sid: '1',
    key_id: reference.keyId, version: reference.version, active: 1,
  });
  const store = Object.freeze({
    lookupDevice: deviceId => isOpen() && deviceId === reference.deviceId ? row : null,
    lookupReceipt() { lookups += 1; return null; },
  });
  const provider = Object.freeze({
    async readKey(_reference, { signal }) {
      await beforeLease?.();
      if (signal.aborted || !isOpen()) return { state: 'revoked' };
      const lease = Buffer.from(key);
      setImmediate(() => lease.fill(0));
      return { ...reference, state: 'active', key: lease };
    },
  });

  const evaluator = createReceiptEvaluator({
    store, provider, keyReferences: [reference], scope: 'staging-review', providerMs: 500,
    clock: () => wall,
  });

  async function submit(meta, raw) {
    if (!isOpen()) return reject(401, 'authentication_failed');
    if (meta.requestId !== expectedRequestId) return reject(401, 'authentication_failed');
    if (busy) return reject(429, 'concurrency_limited');
    busy = true;
    try {
      const result = await evaluator.evaluate(meta, raw);
      // Recheck after asynchronous verification so a revoked or expired window
      // cannot emit a successful receipt decision from an earlier lease.
      if (!isOpen()) return reject(401, 'authentication_failed');
      if (result.decision === 'authenticated_receipt_not_found') close();
      decisionLog(event => events.push(event), result.decision, result.status);
      return { status: result.status, body: result.body };
    } finally { busy = false; }
  }
  function arm() {
    if (state !== 'idle' || tick >= 60000 || publicFixtureKey(key) || key.length !== 32) {
      close();
      return false;
    }
    state = 'armed';
    return true;
  }
  function packet({ sid = 1, stamp = wall, patch = {}, wrongKey = false } = {}) {
    const timestamp = new Date(stamp).toISOString();
    const raw = Buffer.from(p.canonicalPayload({
      current: 1.8, voltage: 12, power_consumption: 21.6, ambient_light: 1, light_status: 'ON',
      timestamp, reading_id: 'r_17_a1b2', streetlight_id: sid,
    }));
    const meta = {
      method: 'POST', path: p.PATH, audience: p.AUDIENCE, ...reference, timestamp,
      requestId: expectedRequestId, nonce: randomBytes(16).toString('hex'), ...patch,
    };
    const keyToUse = wrongKey ? randomBytes(32) : key;
    try { meta.signature = p.mac(keyToUse, meta, p.sha(raw)); }
    finally { if (wrongKey) keyToUse.fill(0); }
    return { meta, raw };
  }

  return {
    arm, close, packet, submit, events, store,
    tick: value => { tick = value; },
    lookupCount: () => lookups,
    wasWiped: () => key.every(byte => byte === 0),
  };
}

test('signed Node 1 can receive one authenticated receipt miss with no storage writes', async t => {
  const f = fixture();
  t.after(f.close);
  assert.equal(f.arm(), true);
  const r = f.packet();
  assert.deepEqual(await f.submit(r.meta, r.raw), {
    status: 404, body: { code: 'receipt_not_found', request_id: r.meta.requestId },
  });
  assert.deepEqual(f.events, [{ event: 'receipt_decision', decision: 'authenticated_receipt_not_found', status: 404 }]);
  assert.deepEqual(Object.keys(f.store).sort(), ['lookupDevice', 'lookupReceipt']);
  assert.equal(f.lookupCount(), 1);
  assert.equal(f.wasWiped(), true);
  assert.equal((await f.submit(r.meta, r.raw)).status, 401);
  assert.equal(f.arm(), false);
});

test('wrong credential, cross-node body and different operation ID fail before receipt lookup', async t => {
  const f = fixture();
  t.after(f.close);
  assert.equal(f.arm(), true);
  for (const [options, expected] of [
    [{ wrongKey: true }, 401], [{ sid: 3 }, 403], [{ patch: { deviceId: 'isolated-node3-test' } }, 401],
    [{ patch: { requestId: 'f'.repeat(32) } }, 401],
  ]) {
    const r = f.packet(options);
    assert.equal((await f.submit(r.meta, r.raw)).status, expected);
  }
  assert.equal(f.lookupCount(), 0);
  assert.ok(!f.events.some(event => event.decision === 'authenticated_receipt_not_found'));
});

test('modified canonical body, stale timestamp and wrong audience cannot authenticate', async t => {
  const f = fixture();
  t.after(f.close);
  assert.equal(f.arm(), true);
  const signed = f.packet();
  assert.equal((await f.submit(signed.meta, Buffer.concat([signed.raw, Buffer.from(' ')]))).status, 401);
  const stale = f.packet({ stamp: wall - 121000 });
  assert.equal((await f.submit(stale.meta, stale.raw)).status, 422);
  const wrongAudience = f.packet({ patch: { audience: 'different-audience' } });
  assert.deepEqual((await f.submit(wrongAudience.meta, wrongAudience.raw)).body, { code: 'contract_rejected' });
  assert.equal(f.lookupCount(), 0);
});

test('default idle, deadline and logical revocation all refuse a signed request', async t => {
  const f = fixture();
  t.after(f.close);
  const r = f.packet();
  assert.equal((await f.submit(r.meta, r.raw)).status, 401);
  assert.equal(f.arm(), true);
  f.tick(60000);
  assert.equal((await f.submit(r.meta, r.raw)).status, 401);
  assert.equal(f.wasWiped(), true);
  assert.equal(f.arm(), false);
  const restarted = fixture();
  t.after(restarted.close);
  assert.equal(restarted.arm(), true);
  assert.equal((await restarted.submit(r.meta, r.raw)).status, 401);
});

test('concurrent completion emits at most one successful event', async t => {
  const f = fixture();
  t.after(f.close);
  assert.equal(f.arm(), true);
  const r = f.packet();
  const responses = await Promise.all([f.submit(r.meta, r.raw), f.submit(r.meta, r.raw)]);
  assert.deepEqual(responses.map(response => response.status), [404, 429]);
  assert.equal(f.events.filter(event => event.decision === 'authenticated_receipt_not_found').length, 1);
});

test('revocation or expiry during asynchronous key lookup invalidates acceptance', async t => {
  for (const invalidate of [model => model.close(), model => model.tick(60000)]) {
    let continueLookup, entered;
    const held = new Promise(resolve => { continueLookup = resolve; });
    const began = new Promise(resolve => { entered = resolve; });
    const f = fixture({ beforeLease: () => { entered(); return held; } });
    t.after(f.close);
    assert.equal(f.arm(), true);
    const r = f.packet();
    const attempt = f.submit(r.meta, r.raw);
    await began;
    invalidate(f);
    continueLookup();
    assert.equal((await attempt).status, 401);
    assert.equal(f.wasWiped(), true);
    assert.equal(f.lookupCount(), 0);
    assert.equal(f.events.length, 0);
  }
});

test('the known public fixture keys and wrong key sizes cannot arm the lab model', t => {
  for (const key of [Buffer.alloc(32), Buffer.alloc(32, 0x11), Buffer.alloc(32, 0x33), Buffer.alloc(31, 55)]) {
    const f = fixture({ suppliedKey: key });
    t.after(f.close);
    assert.equal(f.arm(), false);
    assert.equal(f.wasWiped(), true);
  }
});
