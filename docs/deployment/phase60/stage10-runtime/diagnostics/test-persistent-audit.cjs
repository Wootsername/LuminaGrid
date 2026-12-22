'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openAudit } = require('./persistent-audit.cjs');
const { Ledger } = require('../../../../../backend/ingestion-phase7/src/ledger.cjs');
const { Engine } = require('../../../../../backend/ingestion-phase7/src/engine.cjs');
const protocol = require('../../../../../backend/ingestion-phase7/src/protocol.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stage10-audit-test-'));
  const file = path.join(directory, 'diagnostic.jsonl');
  const audit = openAudit(file, 'stage10-offline-diagnostics');
  const cleanup = [];
  t.after(() => {
    for (const close of cleanup) close();
    audit.close();
    assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(directory), /^stage10-audit-test-[a-zA-Z0-9]+$/);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, file, audit, cleanup, rows: () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) };
}

test('actual protocol authentication and denial survive durable logging with shared correlation', async t => {
  const f = fixture(t);
  const ledger = new Ledger(path.join(f.directory, 'synthetic.sqlite'));
  f.cleanup.push(() => ledger.close());
  const node = { deviceId: 'lg22-node002', logicalNode: 'node002', sid: '2', keyId: 'k_node002_v1', version: '1' };
  ledger.provision(node);
  const key = Buffer.alloc(32, 42);
  const engine = new Engine({ ledger, secrets: { get: () => key } });
  const now = new Date().toISOString();
  const row = { streetlight_id: 2, reading_id: 'r_123_abcd', timestamp: now, voltage: 12,
    current: 1, power_consumption: 12, ambient_light: 1, light_status: 'ON' };
  const body = Buffer.from(protocol.canonicalPayload(row));
  const meta = { ...node, method: 'POST', path: protocol.PATH, audience: protocol.AUDIENCE, timestamp: now,
    requestId: 'a'.repeat(32), nonce: 'b'.repeat(32) };
  meta.signature = protocol.mac(key, meta, protocol.sha(body));
  const authenticate = f.audit.authentication(engine.authenticate.bind(engine));
  const submit = f.audit.request(async (headers, raw) => {
    try {
      const identity = await authenticate(headers, raw);
      f.audit.record({ kind: 'gateway', event: 'writer_admitted', sid: identity.sid, requestId: headers.requestId });
      return { status: 200, body: { code: 'committed' } };
    } catch (error) { return { status: error.status, body: { code: error.code } }; }
  });
  assert.equal((await submit(meta, body)).status, 200);
  const invalid = { ...meta, requestId: 'c'.repeat(32), signature: '0'.repeat(64) };
  assert.equal((await submit(invalid, body)).status, 401);
  f.audit.summary({ receipts: [{ seq: 7, sid: '2', request_id: meta.requestId, readingId: row.reading_id }] });
  f.audit.record({ kind: 'worker_verified', seq: 7 });
  f.audit.record({ kind: 'gateway', event: 'phase22n_ingress_result', requestId: 'f'.repeat(32),
    status: 403, code: 'cross_node_denied' });
  f.audit.close({ reason: 'operator_stop', admitted: 1, qualified: 1, unresolved: 0 });
  const rows = f.rows();
  assert.deepEqual(rows.filter(r => r.requestId === invalid.requestId).map(r => r.kind),
    ['request_received','authentication_rejected','request_rejected']);
  assert.equal(rows.find(r => r.kind === 'worker_verified').requestId, meta.requestId);
  assert.equal(rows.find(r => r.requestId === 'f'.repeat(32)).kind, 'request_rejected');
  assert.equal(rows.at(-1).kind, 'session_terminated');
  assert.deepEqual(rows.map(r => r.sequence), rows.map((_, i) => i + 1));
});

test('sensitive fields, unknown text and nested secrets are dropped instead of serialized', t => {
  const f = fixture(t);
  const secret = 'SENSITIVE_FIXTURE_VALUE';
  f.audit.record({ kind: 'worker_failed', seq: 4, detail: secret, token: secret, signature: secret,
    hmac: secret, devicePassword: secret, recipient: secret, proof: { secret }, reason: secret, code: secret });
  f.audit.record({ kind: 'gateway', event: secret, requestId: secret });
  f.audit.close();
  const text = fs.readFileSync(f.file, 'utf8');
  assert.equal(text.includes(secret), false);
  assert.equal(/signature|devicePassword|recipient|proof|token|hmac/.test(text), false);
  assert.equal(f.rows().length, 3);
  assert.throws(() => openAudit(f.file, 'stage10-offline-diagnostics'), { code: 'EEXIST' });
});

test('uncertain processing and abrupt end never manufacture successful worker completion', async t => {
  const f = fixture(t);
  const error = new Error('fixture-token-that-must-not-leak');
  const submit = f.audit.request(async () => { throw error; });
  await assert.rejects(submit({ requestId: 'd'.repeat(32) }, Buffer.from('private-body')), error);
  assert.equal(f.rows().some(row => row.kind === 'request_completed' || row.kind === 'worker_verified'), false);
  assert.equal(fs.readFileSync(f.file, 'utf8').includes(error.message), false);
  f.audit.close({ unresolved: 1, qualified: 0 });
  assert.equal(f.rows().at(-1).unresolved, 1);
  assert.throws(() => f.audit.record({ kind: 'request_received' }), /closed/);
});

test('process termination preserves the last correlated event without inventing a closeout', t => {
  const f = fixture(t);
  const file = path.join(f.directory, 'crashed.jsonl');
  const code = `
    const { openAudit } = require(process.argv[1]);
    const audit = openAudit(process.argv[2], 'stage10-crash-fixture');
    audit.record({kind:'request_received', requestId:'e'.repeat(32)});
    process.exit(9);
  `;
  const result = spawnSync(process.execPath, ['-e', code, require.resolve('./persistent-audit.cjs'), file], {
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 9);
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.at(-1).kind, 'request_received');
  assert.equal(rows.at(-1).requestId, 'e'.repeat(32));
  assert.equal(rows.some(row => row.kind === 'session_terminated'), false);
});
