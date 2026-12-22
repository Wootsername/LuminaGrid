'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');
const { Stage10Store } = require('./four-node-store.cjs');
const { regular, getJson, RULE_DIGEST } = require('./production-readiness-four-node.cjs');
const { createStage10AdminReader } = require('./production-firebase-four-node.cjs');
const { openTrustedFirebase } = require('../stage7-runtime/qualification-firebase.cjs');
const { loadTargetReceipt, reconcileConfirmedWorkerReceipt } = require('../stage10-runtime/reconcile-stage10-worker.cjs');
const { stableJson } = require('../multi-node-write-guard.cjs');
const { planIntervals } = require('../../../../backend/energy-service.js');

const ref = 'NODE4-WORKER-RECONCILIATION-20261130-04';
const target = { runId: 'four-node-node4-20261130-03', seq: 3, sid: '4',
  requestId: '242b091faac37a61c7d633668cbd0cf8', readingId: 'r_3384212_ac59a3f2' };
const cursorPath = 'backend_state/energy/4';
const timestamp = '2026-11-29T17:53:45.000Z';
const digest = value => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => assert.equal(stableJson(a), stableJson(b));
function preservationDigest(root) {
  const copy = structuredClone(root);
  delete copy.backend_state.energy['4'];
  return digest(stableJson(copy));
}

async function run() {
  assert.deepEqual(process.argv.slice(2), [ref]);
  for (const name of ['FIREBASE_DATABASE_EMULATOR_HOST','FIREBASE_AUTH_EMULATOR_HOST','FIREBASE_DATABASE_URL',
    'GOOGLE_APPLICATION_CREDENTIALS','GCLOUD_PROJECT','NODE_OPTIONS','NODE_TLS_REJECT_UNAUTHORIZED','NODE_EXTRA_CA_CERTS']) {
    assert.ok(!process.env[name], 'Unexpected environment override');
  }
  const base = path.join(process.env.LOCALAPPDATA, 'LuminaGrid');
  const dir = path.join(base, 'phase60-four-node');
  assert.equal(fs.realpathSync(dir).toLowerCase(), dir.toLowerCase());
  const lock = path.join(dir, 'origin.lock');
  const owner = JSON.stringify({ pid: process.pid, runId: target.runId, purpose: ref });
  fs.writeFileSync(lock, owner, { flag: 'wx' });
  let store, trusted, writes = 0;
  try {
    for (const marker of ['phase59/active-session.json','phase60-stage8/origin.lock','phase60-stage10/origin.lock']) {
      assert.ok(!fs.existsSync(path.join(base, marker)), 'Another runtime owns admission');
    }
    const file = regular(path.join(dir, 'four-node.sqlite'));
    const evidence = suffix => path.join(dir, `${ref}.${suffix}`);
    assert.ok(!fs.existsSync(evidence('write-intent.json')), 'The approved write was already attempted');
    const original = new DatabaseSync(file, { readOnly: true });
    const backupFile = evidence('before.sqlite');
    try {
      assert.ok(!fs.existsSync(backupFile));
      await backup(original, backupFile);
    } finally { original.close(); }
    const source = new DatabaseSync(backupFile, { readOnly: true });
    let nonce;
    try {
      assert.equal(source.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      nonce = source.prepare('SELECT nonce FROM nonces WHERE device_id=? AND request_id=?')
        .all('lg22-node004', target.requestId);
      assert.equal(nonce.length, 1);
    } finally { source.close(); }
    const backupSha256 = digest(fs.readFileSync(backupFile));
    store = new Stage10Store(file);
    const entry = loadTargetReceipt(store, target);
    assert.equal(entry.device_id, 'lg22-node004');
    assert.equal(entry.worker, 'STARTED');
    assert.equal(entry.row.timestamp, timestamp);
    assert.equal(entry.plan, null);
    assert.equal(entry.proof, null);
    assert.deepEqual(store.unfinishedAll().map(r => r.seq), [3]);
    assert.equal(store.isHalted(target.runId, '4'), 'worker_unverified');

    trusted = openTrustedFirebase(regular(path.join(base, 'credentials', 'luminagrid-workers-sa.json')));
    const {access_token: token} = await trusted.app.options.credential.getAccessToken();
    const rules = await getJson('.settings/rules', { trusted: token });
    assert.equal(rules.http, 200);
    assert.equal(digest(stableJson(rules.value)), RULE_DIGEST);
    const read = createStage10AdminReader(trusted.db);
    const before = await read('');
    equal(before.sensor_reading['4'][target.readingId], entry.row);
    assert.equal(before.streetlight['4'].last_seen, timestamp);
    assert.equal(before.streetlight['4'].status, 'Active');
    assert.equal(before.backend_state.fault.nodes['4'].phase, 'applied');
    assert.equal(before.backend_state.fault.nodes['4'].sequence, 2);
    assert.ok(!before.backend_state.fault.events?.['4|3']);
    assert.ok(!Object.values(before.fault_report || {}).some(f => String(f.streetlight_id) === '4' && f.status === 'Pending'));
    assert.equal(Object.keys(before.backend_state.energy.processed?.['4'] || {}).length, 0);
    const old = before.backend_state.energy['4'];
    assert.equal(old.last_reading_id, 'r_689545_21de7ba7');
    assert.equal(Date.parse(timestamp) - Date.parse(old.last_timestamp), 2_689_000);
    const planned = planIntervals(old, [{key: target.readingId, ...entry.row}], Date.parse(timestamp));
    assert.equal(planned.intervals.length, 0);
    assert.equal(planned.newState.last_reading_id, target.readingId);
    assert.equal(planned.newState.last_timestamp, timestamp);
    const preserved = preservationDigest(before);
    fs.writeFileSync(evidence('baseline.json'), JSON.stringify({ backupSha256, preserved, old, cursor: planned.newState }),
      { flag: 'wx' });
    const normalized = name => typeof name === 'string' ? name.replace(/^\/+|\/+$/g, '') : '';
    function restrict(firebaseRef, name) {
      return {
        key: firebaseRef.key,
        once: event => firebaseRef.once(event),
        orderByChild: value => restrict(firebaseRef.orderByChild(value), name),
        startAt: value => restrict(firebaseRef.startAt(value), name),
        endAt: value => restrict(firebaseRef.endAt(value), name),
        limitToLast: value => restrict(firebaseRef.limitToLast(value), name),
        transaction() { throw new Error('Reconciliation transactions are outside the approval'); },
        async set(value) {
          assert.equal(name, cursorPath);
          assert.equal(writes, 0);
          equal(value, planned.newState);
          equal(await read(cursorPath), old);
          assert.equal(fs.readFileSync(lock, 'utf8'), owner);
          fs.writeFileSync(evidence('write-intent.json'), JSON.stringify({ path: name, value }), { flag: 'wx' });
          writes++;
          return firebaseRef.set(value);
        },
      };
    }
    // Explicitly deny transaction-related methods before the qualified worker can reach a transaction.
    const db = { goOffline: () => trusted.db.goOffline(), ref(name) {
      const key = normalized(name);
      return restrict(key ? trusted.db.ref(key) : trusted.db.ref(), key);
    } };
    const first = await reconcileConfirmedWorkerReceipt({ ...target, store, firebase: { db, read },
      signal: AbortSignal.timeout(30_000) });
    assert.equal(writes, 1);
    assert.equal(first.alreadyQualified, false);
    assert.equal(first.unresolved, 0);
    equal(first.proof, { status:'Active', faultEvent:null, resolved:[], notices:[], intervalKey:null, months:{} });
    const after = await read('');
    assert.equal(preservationDigest(after), preserved);
    equal(after.backend_state.energy['4'], planned.newState);
    const ledgerDigest = () => digest(stableJson({
      receipt: loadTargetReceipt(store, target), pending: store.unfinishedAll(),
      halt: store.isHalted(target.runId, '4'),
      replay: store.db.prepare('SELECT nonce FROM nonces WHERE device_id=? AND request_id=?')
        .all(entry.device_id, target.requestId),
    }));
    equal(store.db.prepare('SELECT nonce FROM nonces WHERE device_id=? AND request_id=?')
      .all(entry.device_id, target.requestId), nonce);
    const afterLedger = ledgerDigest();
    const second = await reconcileConfirmedWorkerReceipt({ ...target, store, firebase: { read,
      get db() { throw new Error('Database writes disabled during idempotency verification'); } } });
    assert.equal(second.alreadyQualified, true);
    assert.equal(second.unresolved, 0);
    assert.equal(ledgerDigest(), afterLedger);
    equal(await read(''), after);
    const result = { reference: ref, ...target, productionWrites: writes, idempotencyWrites: 0,
      unresolved: second.unresolved, backupSha256, preserved, afterLedger, proof: second.proof };
    fs.writeFileSync(evidence('result.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(JSON.stringify({ phase: 'reconciliation', category: error.code || error.name, writes }));
    process.exitCode = 1;
  } finally {
    try { store?.close(); await trusted?.close(); }
    finally {
      if (fs.readFileSync(lock, 'utf8') === owner) fs.unlinkSync(lock);
    }
  }
}
run().catch(error => { console.error(error.code || error.name); process.exitCode = 1; });
