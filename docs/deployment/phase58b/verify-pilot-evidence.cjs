'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const protocol = require('../../../backend/ingestion-phase7/src/protocol.cjs');
const { getReader } = require('./pilot-firebase.cjs');
const { binding } = require('./pilot-store.cjs');

const [mode, directory] = process.argv.slice(2);
const runtime = path.join(process.env.LOCALAPPDATA, 'LuminaGrid/phase22n/runtime');
const json = filename => JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
const local = name => path.join(directory, name);

async function preflight(db) {
  const meta = db.prepare('SELECT * FROM devices WHERE device_id=?').get(binding.deviceId);
  assert.ok(meta?.sid === '1' && meta.active === 1 && meta.logical_node === binding.logicalNode &&
    meta.key_id === binding.keyId && meta.version === binding.version, 'node_binding');
  assert.match(fs.readFileSync(path.join(runtime, 'node1-hmac.hex'), 'ascii').trim(), /^[a-f0-9]{64}$/i, 'local_key_format');
  const { expectedUid } = json(path.join(runtime, 'node1-firebase-auth.json'));
  assert.ok(typeof expectedUid === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(expectedUid), 'local_uid_format');
  const count = db.prepare("SELECT count(*) AS n FROM requests WHERE state IN ('INFLIGHT','PENDING')").get().n;
  assert.equal(count, 0, 'legacy_replay_pending');
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='phase58b_receipts'").get()) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM phase58b_receipts
      WHERE outcome IN ('INTENT','HOLD') OR (outcome='CONFIRMED' AND worker NOT IN ('DONE','SKIPPED'))`).get().n, 0, 'pilot_replay_pending');
  }
  const reader = getReader({});
  try {
    const [device, faultJournal, heartbeat] = await Promise.all([
      reader.read('device_authz/' + expectedUid), reader.read('backend_state/fault/nodes/1'), reader.heartbeat(),
    ]);
    assert.ok(device?.status === 'Active' && device.streetlight_key === '1' &&
      device.node_id === binding.logicalNode, 'firebase_device_binding');
    assert.notEqual(faultJournal?.phase, 'pending', 'fault_journal_pending');
    assert.ok(Number.isFinite(protocol.utc(heartbeat)), 'production_heartbeat');
    if (directory) {
      assert.equal(json(local('firebase-before.json')).node1.last_seen, heartbeat);
    }
    return { readOnly: true, authorizationActive: true, identity: binding.logicalNode, sid: 1,
      replayJournalUnsettled: count, pendingFaultJournal: false, heartbeat };
  } finally { await reader.close(); }
}

function closeout(db) {
  const result = json(local('closeout.json'));
  const snap = json(local('firebase-after.json'));
  const before = json(local('firebase-before.json'));
  const diff = snap.diff;
  const lease = json(local('lease.json'));
  const rows = db.prepare(`SELECT p.outcome,p.worker,r.body FROM phase58b_receipts p
    JOIN requests r ON r.request_id=p.request_id AND r.device_id=? WHERE p.run_id=? ORDER BY p.seq`).all(binding.deviceId, lease.runId);
  const confirmed = rows.filter(x => x.outcome === 'CONFIRMED').map(x => JSON.parse(x.body));
  assert.ok(result.stagingPid && result.liveChildren === 0 && !result.reconciliationError && !result.unresolved.length);
  assert.ok(rows.length <= 40 && rows.every(x => ['ABSENT','CONFIRMED'].includes(x.outcome)));
  assert.ok(diff.priorReadingsUnchanged && diff.otherNodesUnchanged);
  assert.equal(snap.otherReadingsDigest, before.otherReadingsDigest);
  assert.equal(diff.readingDelta, confirmed.length);
  assert.deepEqual(diff.addedReadingKeys, confirmed.map(row => row.reading_id).sort());
  for (const row of confirmed) assert.equal(protocol.canonicalPayload(diff.addedReadings[row.reading_id]), protocol.canonicalPayload(row));
  if (confirmed.length) assert.equal(snap.node1.last_seen, confirmed.at(-1).timestamp);
  assert.ok(!diff.removedFaultIds.length && diff.priorNotificationsUnchanged);
  assert.ok([...Object.values(diff.addedFaults), ...Object.values(diff.modifiedFaults).map(x => x.after)]
    .every(x => String(x.streetlight_id) === '1'));
  for (const [month, old] of Object.entries(before.energyMonthly || {})) {
    assert.ok(snap.energyMonthly[month]);
    for (const [sid, previous] of Object.entries(old.nodes || {})) {
      if (sid !== '1' && previous != null) assert.deepEqual(snap.energyMonthly[month].nodes?.[sid], previous);
    }
  }
  return { readOnly: true, admitted: rows.length, confirmed: confirmed.length,
    workerCompleted: rows.filter(x => x.worker === 'DONE').length,
    workerSkipped: rows.filter(x => x.worker === 'SKIPPED' && x.outcome === 'CONFIRMED').length,
    previousReadingsPreserved: true, otherNodesPreserved: true, stagingRestored: true };
}

(async () => {
  assert.ok(!process.env.FIREBASE_DATABASE_EMULATOR_HOST && !process.env.FIREBASE_DATABASE_URL &&
    !process.env.FIREBASE_SERVICE_ACCOUNT);
  const db = new DatabaseSync(path.join(runtime, 'node1-ledger.sqlite'), { readOnly: true });
  try {
    assert.ok(mode === 'preflight' || mode === 'closeout');
    const result = mode === 'preflight' ? await preflight(db) : closeout(db);
    if (directory) fs.writeFileSync(local('receipt-' + mode + '.json'), JSON.stringify(result, null, 2) + '\n');
    else console.log(JSON.stringify(result));
  } finally { db.close(); }
})().catch(error => {
  const code = /^[a-z_]+$/.test(error.message) ? error.message : 'check_failed';
  console.error('Read-only pilot evidence check failed', code);
  process.exitCode = 1;
});
