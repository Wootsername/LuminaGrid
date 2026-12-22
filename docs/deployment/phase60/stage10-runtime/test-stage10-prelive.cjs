'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { validateLiveApproval, REQUIRED } = require('./live-approval.cjs');
const { normalize } = require('./snapshot-history.cjs');
const { atomicWriter } = require('./atomic-stage10-writer.cjs');
const { prepareNodeUpdate } = require('../multi-node-write-guard.cjs');

test('live permit is run-bound, time-bound, single-scope and gated on every readiness item', () => {
  const now = Date.parse('2026-11-27T21:00:00Z');
  const ref = 'STAGE10-LIVE-20261128-TEST';
  const runId = 'stage10-fixture';
  const record = { approvalReference: ref, runId, scope: 'stage10-production', sids: ['1','2'], total: 4,
    perSid: 2, admissionSeconds: 180, drainSeconds: 30, issuedUtc: new Date(now - 5_000).toISOString(),
    expiresUtc: new Date(now + 240_000).toISOString(), gprs: 'DISARMED', sms: 'DISARMED',
    gates: Object.fromEntries(REQUIRED.map(gate => [gate, 'PASS'])), replayFolder: 'history-' + '1'.repeat(32) };
  assert.equal(validateLiveApproval(record, runId, ref, now), now + 240_000);
  for (const wrong of [{ runId: 'stage10-wrong' }, { sids: ['1','2','3'] }, { total: 5 }, { perSid: 3 },
    { admissionSeconds: 181 }, { drainSeconds: 31 }, { gprs: 'ARMED' }, { sms: 'ARMED' },
    { expiresUtc: new Date(now + 1000).toISOString() }, { replayFolder: '../outside' },
    { gates: { ...record.gates, replayCoverage: 'FAIL' } }]) {
    assert.throws(() => validateLiveApproval({ ...record, ...wrong }, runId, ref, now), /separately authorized/);
  }
  assert.throws(() => validateLiveApproval(record, runId, 'STAGE10-PRELIVE-READINESS-20261128', now), /separately authorized/);
});

test('Windows launcher denies the pre-live approval and a nonexistent live permit before opening credentials', () => {
  const id = 'stage10-test-' + randomBytes(6).toString('hex');
  const launch = path.join(__dirname, 'activate-stage10.ps1');
  const run = ref => spawnSync('powershell.exe', ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',launch,
    '-Production','-ApproveStage10','-RunId',id,'-ApprovalReference',ref], { encoding: 'utf8', windowsHide: true });
  const prelive = run('STAGE10-PRELIVE-READINESS-20261128');
  assert.equal(prelive.status, 1);
  assert.match(prelive.stderr, /Separate live Stage 10 approval/);
  const missing = run('STAGE10-LIVE-20261128-NOFILE');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /does not exist|Cannot find path|Live approval file is missing/i);
  const direct = spawnSync(process.execPath, [path.join(__dirname, 'windows-stage10.cjs'), 'origin', id, 'STAGE10-LIVE-20261128-NOFILE'],
    { encoding: 'utf8', windowsHide: true });
  assert.equal(direct.status, 1);
  assert.match(direct.stderr, /launch gate/);
});

test('disconnected and cross-UID writer attempts do not reserve or write', async () => {
  const node = { sid: '2', expectedUid: 'synthetic-stage10-2' };
  const row = { streetlight_id: 2, reading_id: 'r_1_abcd', timestamp: '2026-11-27T21:00:00.000Z', current: 1,
    voltage: 12, power_consumption: 12, ambient_light: 1, light_status: 'ON' };
  const changes = prepareNodeUpdate('2', row, null);
  const counts = { attempted: 0, sent: 0, dispatch: 0 };
  const grant = { startOperation() { counts.attempted++; } };
  const abort = new AbortController();
  const deps = { signal: abort.signal, markSent: () => counts.sent++, patch: async () => { counts.dispatch++; }, checkpoint: async () => {} };
  const writer = uid => atomicWriter(node, { ...deps, identity: () => ({ uid, token: 'fixture-only' }) });
  await assert.rejects(writer('synthetic-stage10-1').dispatch(changes, grant), /UID mismatch/);
  await assert.rejects(writer(node.expectedUid).dispatch({ ...changes, 'streetlight/1/last_seen': row.timestamp }, grant), /atomic telemetry scope/);
  assert.deepEqual(counts, { attempted: 0, sent: 0, dispatch: 0 });
  await writer(node.expectedUid).dispatch(changes, grant);
  abort.abort();
  await assert.rejects(writer(node.expectedUid).dispatch(changes, grant), { name: 'AbortError' });
  assert.deepEqual(counts, { attempted: 1, sent: 1, dispatch: 1 });
});

test('normalizing a copied SQLite WAL retains the committed request and nonce without the uncommitted row', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-stage10-wal-'));
  const original = path.join(directory, 'original.sqlite');
  const input = path.join(directory, 'copied.sqlite');
  const output = path.join(directory, 'snapshot.sqlite');
  const fixture = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE requests(device_id TEXT,request_id TEXT,sid TEXT,state TEXT); CREATE TABLE nonces(device_id TEXT,request_id TEXT); BEGIN; INSERT INTO requests VALUES('fixture','accepted','1','COMPLETE'); INSERT INTO nonces VALUES('fixture','accepted'); COMMIT; BEGIN; INSERT INTO requests VALUES('fixture','uncommitted','1','PENDING')");
process.send('committed'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', fixture, original], { stdio: ['ignore','ignore','ignore','ipc'], windowsHide: true });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill('SIGKILL');
    await exited;
    assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(directory), /^lg-stage10-wal-[a-zA-Z0-9]+$/);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  assert.equal((await once(child, 'message', { signal: AbortSignal.timeout(5000) }))[0], 'committed');
  assert.ok(fs.statSync(`${original}-wal`).size > 0);
  fs.copyFileSync(original, input);
  fs.copyFileSync(`${original}-wal`, `${input}-wal`);
  const checked = await normalize(input, output, '1');
  assert.deepEqual([checked.requests, checked.complete, checked.nonces, checked.missing], [1, 1, 1, 0]);
  assert.equal(fs.existsSync(`${output}-wal`), false);
});
