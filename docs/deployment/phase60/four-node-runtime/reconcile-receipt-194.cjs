'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');
const { bounded } = require('../../phase58b/pilot-firebase.cjs');
const { openTrustedFirebase } = require('../stage7-runtime/qualification-firebase.cjs');
const { loadTargetReceipt } = require('../stage10-runtime/reconcile-stage10-worker.cjs');
const { stableJson } = require('../multi-node-write-guard.cjs');
const { faultNotificationRecipientIds } = require('../../../../backend/fault-worker.js');
const { MAX_ENERGY_GAP_MS, effectiveEnergyPowerW, planIntervals } = require('../../../../backend/energy-service.js');
const { utc } = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { Stage10Store } = require('./four-node-store.cjs');
const { getJson, ORIGIN, regular, RULE_DIGEST } = require('./production-readiness-four-node.cjs');
const { createStage10AdminReader } = require('./production-firebase-four-node.cjs');

const approval = 'RECEIPT-194-WORKER-RECOVERY-20261204';
const target = { seq: 194, sid: '2', runId: 'four-node-verify-20261204-n23b',
  requestId: 'bf60cf9c7cf1fb68b8a3a92cf1c3f8c8', readingId: 'r_1589704_a9853207' };
const cursorPath = 'backend_state/energy/2';
const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => hash(stableJson(value));
const equal = (a, b, message) => assert.ok(stableJson(a) === stableJson(b), message);

function preservationDigest(root) {
  const copy = structuredClone(root);
  delete copy.backend_state.energy['2'];
  if (copy.backend_health) delete copy.backend_health.api_server;
  return digest(copy);
}

function prove(root, entry) {
  const readings = root.sensor_reading['2'];
  const node = root.streetlight['2'];
  equal(readings[target.readingId], entry.row, 'Committed reading changed');
  assert.equal(node.last_seen, entry.row.timestamp);
  const plan = entry.plan;
  assert.equal(plan.event, '2|41');
  assert.equal(plan.noticeType, 'Resolution');
  assert.equal(plan.desired, 'Active');
  assert.equal(plan.create, null);
  assert.equal(plan.interval, null);
  assert.equal(plan.intervalKey, null);
  const fault = root.backend_state.fault;
  const event = fault.events[plan.event];
  assert.ok(event.sid === '2' && event.status === 'applied' && event.desired_status === 'Active' && !event.outcome);
  assert.equal((event.faults || []).length, 0);
  equal([...(event.resolve_ids || [])].sort(), plan.resolved, 'Resolved fault list changed');
  assert.ok(plan.resolved.every(id => root.fault_report[id]?.status === 'Resolved' &&
    String(root.fault_report[id].streetlight_id) === '2'));
  assert.ok(fault.nodes['2'].event_key === '2|42' && fault.nodes['2'].phase === 'applied' &&
    fault.events['2|42'].status === 'applied' && node.status === 'Offline');
  const recipients = event.notifications.map(item => item.user_id).sort();
  assert.equal(recipients.length, 5);
  assert.equal(plan.recipients.length, 9);
  assert.ok(recipients.every(id => plan.recipients.includes(id)));
  equal(recipients, faultNotificationRecipientIds(root.user).sort(), 'Role policy recipients changed');
  for (const notice of event.notifications) {
    const saved = root.notification[notice.notification_id];
    assert.ok(saved && notice.notification_type === 'Resolution' && ['Read', 'Unread'].includes(saved.status));
    equal({ ...saved, status: 'Unread' }, notice, 'Persisted notice differs from journal');
  }

  const old = root.backend_state.energy['2'];
  const from = utc(old.last_timestamp);
  const to = utc(entry.row.timestamp);
  assert.equal(old.last_reading_id, 'r_9069553_5fd05b8d');
  assert.ok(to - from > MAX_ENERGY_GAP_MS);
  const prior = readings[old.last_reading_id];
  assert.equal(utc(prior.timestamp), from);
  assert.equal(effectiveEnergyPowerW(prior), old.last_power_w);
  // The energy worker excludes legacy uptime timestamps from its UTC window.
  assert.equal(readings.r_41311_2dbbf78b?.timestamp, 'uptime-41311');
  const samples = Object.entries(readings).filter(([key]) => key !== 'r_41311_2dbbf78b')
    .map(([key, row]) => ({ ...row, key }));
  assert.ok(samples.every(row => Number.isFinite(utc(row.timestamp)) && utc(row.timestamp) <= to));
  const gap = samples.filter(row => utc(row.timestamp) > from);
  equal(gap.map(row => row.key), [target.readingId], 'Intervening readings require processing');
  const next = planIntervals(old, gap, to);
  assert.ok(!next.bootstrap && next.intervals.length === 0);
  equal(next.newState, plan.cursor, 'Recomputed cursor differs from the saved plan');
  const overlaps = key => {
    const [sid, start, end] = key.split(':');
    return sid === '2' && Number(start) < to && Number(end) > from;
  };
  const claims = root.backend_state.energy.processed?.['2'] || {};
  assert.ok(!Object.entries(claims).some(([key, claim]) => overlaps(key) || claim.status !== 'applied'),
    'Overlapping or unsettled energy claim');
  const months = root.energy_monthly || {};
  assert.ok(!Object.values(months).some(month => Object.keys(month._applied || {}).some(overlaps)),
    'Overlapping daily or monthly energy contribution');
  return { old, cursor: next.newState, gapMs: to - from, noticeIds: event.notifications.map(n => n.notification_id) };
}

async function run() {
  const [mode, reference] = process.argv.slice(2);
  assert.ok(['inspect', 'verify'].includes(mode) || (mode === 'apply' && reference === approval));
  for (const key of ['FIREBASE_DATABASE_URL', 'FIREBASE_DATABASE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST',
    'GOOGLE_APPLICATION_CREDENTIALS', 'FIREBASE_SERVICE_ACCOUNT', 'NODE_OPTIONS', 'NODE_TLS_REJECT_UNAUTHORIZED']) {
    assert.ok(!process.env[key], 'Unexpected environment override');
  }
  const base = path.join(process.env.LOCALAPPDATA, 'LuminaGrid');
  const dir = path.join(base, 'phase60-four-node');
  assert.equal(fs.realpathSync(dir).toLowerCase(), dir.toLowerCase());
  const file = regular(path.join(dir, 'four-node.sqlite'));
  const lock = path.join(dir, 'origin.lock');
  const owner = JSON.stringify({ pid: process.pid, runId: target.runId, token: randomUUID() });
  const apply = mode === 'apply';
  if (apply) fs.writeFileSync(lock, owner, { flag: 'wx' });
  let source, trusted, store, journal;
  try {
    if (apply) {
      for (const marker of ['phase59/active-session.json', 'phase60-stage8/origin.lock', 'phase60-stage10/origin.lock']) {
        assert.ok(!fs.existsSync(path.join(base, marker)), 'Another runtime owns admission');
      }
      assert.ok(fs.existsSync(path.join(dir, target.runId + '.release')), 'Previous origin has not been released');
    }
    source = new DatabaseSync(file, { readOnly: true });
    assert.equal(source.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const entry = loadTargetReceipt({ db: source }, target);
    assert.equal(entry.device_id, 'lg22-node002');
    assert.equal(entry.worker, mode === 'verify' ? 'DONE' : 'STARTED');
    assert.ok(entry.plan && (mode === 'verify' ? entry.proof : !entry.proof));
    const preservedLedger = db => digest({
      nonces: db.prepare('SELECT * FROM nonces ORDER BY device_id, nonce').all(),
      requests: db.prepare('SELECT * FROM requests ORDER BY device_id, request_id').all(),
      plans: db.prepare('SELECT seq, sent, plan FROM stage10_progress ORDER BY seq').all(),
    });
    const ledgerDigest = preservedLedger(source);
    assert.equal(source.prepare('SELECT count(*) AS n FROM nonces WHERE device_id=? AND request_id=?')
      .get(entry.device_id, entry.request_id).n, 1);
    trusted = openTrustedFirebase(regular(path.join(base, 'credentials', 'luminagrid-workers-sa.json')));
    const { access_token: token } = await bounded(() => trusted.app.options.credential.getAccessToken(), 7000);
    const rules = await getJson('.settings/rules', { trusted: token });
    assert.ok(rules.http === 200 && digest(rules.value) === RULE_DIGEST && rules.value.rules['.write'] === false);
    const read = createStage10AdminReader(trusted.db);
    const before = await read('');
    if (mode === 'verify') {
      const evidence = name => JSON.parse(fs.readFileSync(path.join(dir, approval, name), 'utf8'));
      const intent = evidence('write-intent.json');
      const audited = evidence('verified-worker-proof.json');
      const verdict = evidence('verdict.json');
      equal(entry.proof, audited.workerProof, 'Stored proof differs from journal');
      equal(before.backend_state.energy['2'], audited.cursor, 'Cursor differs from journal');
      assert.equal(preservationDigest(before), intent.preservationDigest);
      assert.equal(ledgerDigest, verdict.replayDigest);
      const { pending } = require('./four-node-store.cjs').inspectRecoveryLedger(file, target.runId);
      assert.equal(pending.length, 0);
      const baseline = structuredClone(before);
      baseline.backend_state.energy['2'] = intent.proof.old;
      equal(prove(baseline, entry), intent.proof, 'Independent recovery proof failed');
      console.log(JSON.stringify({ mode, seq: target.seq, sqliteIntegrity: 'ok',
        unresolved: pending.length, replayDigest: ledgerDigest, firebaseEvidenceMatches: true }));
      return;
    }
    const proof = prove(before, entry);
    console.log(JSON.stringify({ mode, seq: target.seq, gapSeconds: proof.gapMs / 1000, energyIntervals: 0,
      recipients: proof.noticeIds.length, firebaseWritePath: cursorPath }));
    if (!apply) return;

    store = new Stage10Store(file);
    equal(store.unfinishedAll().map(r => r.seq), [target.seq], 'Receipt #194 must be the only unfinished receipt');
    assert.ok(Number.isFinite(store.lookupRun(target.runId)?.stopped));
    assert.equal(store.isHalted(target.runId, '2'), 'worker_unverified');
    journal = path.join(dir, approval);
    fs.mkdirSync(journal);
    const save = (name, data) => {
      const output = path.join(journal, name);
      const text = JSON.stringify(data, null, 2);
      fs.writeFileSync(output, text, { flag: 'wx' });
      equal(JSON.parse(fs.readFileSync(output, 'utf8')), data, 'Failed evidence readback');
      return hash(text);
    };
    const snapshot = path.join(journal, 'before.sqlite');
    await backup(source, snapshot);
    const backupDb = new DatabaseSync(snapshot, { readOnly: true });
    try {
      assert.equal(backupDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(preservedLedger(backupDb), ledgerDigest);
    } finally { backupDb.close(); }
    const affected = {
      entry, streetlight: before.streetlight['2'], readings: before.sensor_reading['2'],
      fault: before.backend_state.fault.nodes['2'], events: ['2|41','2|42'].map(key => before.backend_state.fault.events[key]),
      notifications: [...(before.backend_state.fault.events['2|41'].notifications || []),
        ...(before.backend_state.fault.events['2|42'].notifications || [])].map(item => before.notification[item.notification_id]),
      faults: Object.values(before.fault_report).filter(item => String(item.streetlight_id) === '2'),
      energy: proof.old, energyClaims: before.backend_state.energy.processed?.['2'] || {}, aggregates: before.energy_monthly || {},
    };
    const backupHash = save('firebase-before.json', affected);
    const kept = preservationDigest(before);
    const url = new URL('/' + cursorPath + '.json', ORIGIN);
    const headers = { Authorization: 'Bearer ' + token };
    const current = await fetch(url, { headers: { ...headers, 'X-Firebase-ETag': 'true' }, signal: AbortSignal.timeout(7000) });
    assert.equal(current.status, 200);
    const tag = current.headers.get('etag');
    assert.ok(tag);
    equal(await current.json(), proof.old, 'Cursor drift before write');
    const recheck = await read('');
    assert.equal(preservationDigest(recheck), kept);
    equal(prove(recheck, entry), proof, 'Recovery proof drift before write');
    save('write-intent.json', { approval, target, cursorPath, proof, backupHash,
      sqliteSha256: hash(fs.readFileSync(snapshot)), preservationDigest: kept, at: new Date().toISOString() });
    assert.equal(fs.readFileSync(lock, 'utf8'), owner);
    const result = await fetch(url, { method: 'PUT', headers: { ...headers, 'If-Match': tag, 'Content-Type': 'application/json' },
      body: JSON.stringify(proof.cursor), signal: AbortSignal.timeout(7000) });
    assert.equal(result.status, 200, 'Cursor write must be independently inspected after any failure');
    await result.body?.cancel();
    const after = await read('');
    equal(after.backend_state.energy['2'], proof.cursor, 'New cursor did not read back');
    assert.equal(preservationDigest(after), kept, 'Unexpected concurrent Firebase change');
    assert.equal(preservedLedger(store.db), ledgerDigest, 'Replay ledger or original plans changed');
    const workerProof = { status: 'Active', faultEvent: '2|41', resolved: entry.plan.resolved,
      notices: proof.noticeIds, intervalKey: null, months: {}, recovery: approval, preservedLaterEvent: '2|42' };
    save('verified-worker-proof.json', { workerProof, cursor: proof.cursor, preserved: kept });
    store.verifyWorker(target.seq, workerProof);
    store.db.prepare("DELETE FROM stage10_halts WHERE run_id=? AND sid=? AND reason='worker_unverified'").run(target.runId, '2');
    assert.equal(store.unfinishedAll().length, 0);
    assert.equal(preservedLedger(store.db), ledgerDigest);
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const verdict = { complete: true, unresolved: 0, firebaseWrites: 1, cursorPath, sqliteIntegrity: 'ok',
      replayDigest: ledgerDigest, at: new Date().toISOString() };
    save('verdict.json', verdict);
    console.log(JSON.stringify(verdict));
  } finally {
    source?.close();
    store?.close();
    await trusted?.close();
    if (apply && fs.readFileSync(lock, 'utf8') === owner) fs.unlinkSync(lock);
  }
}

run().catch(error => { console.error(error.name, error.message); process.exitCode = 1; });
