'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openTrustedFirebase } = require('../stage7-runtime/qualification-firebase.cjs');
const { createStage10AdminReader } = require('./production-firebase-four-node.cjs');

async function verify(run, sid, requestId, readingId, timestamp) {
  assert.match(sid, /^[34]$/);
  assert.ok(run === 'four-node-node34-20261130-02' ||
    (run === 'four-node-node4-20261130-03' && sid === '4'));
  assert.match(requestId, /^[a-f0-9]{32}$/);
  assert.match(readingId, /^r_\d+_[a-f0-9]+$/);
  assert.ok(Number.isFinite(Date.parse(timestamp)));
  const base = path.join(process.env.LOCALAPPDATA, 'LuminaGrid');
  const audit = path.join(base, 'phase60-four-node', `${run}.ingress.jsonl`);
  const text = fs.readFileSync(audit, 'utf8');
  const trace = text.slice(0, text.lastIndexOf('\n')).split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(event => event.runId === run && event.requestId === requestId);
  const arrived = trace.find(e => e.kind === 'request_received' && e.deviceId === `lg22-node00${sid}` &&
    e.path === '/v1/device/telemetry' && e.cfRay);
  const authenticated = trace.find(e => e.kind === 'authentication_passed' && e.sid === sid);
  const confirmed = trace.find(e => e.kind === 'receipt_confirmed' && e.sid === sid && e.readingId === readingId);
  const finished = trace.find(e => e.kind === 'response_finished' && e.http === 200 &&
    e.deviceId === arrived?.deviceId && e.cfRay === arrived?.cfRay);
  assert.ok(arrived && authenticated && confirmed && finished && arrived.sequence < authenticated.sequence &&
    authenticated.sequence < confirmed.sequence && confirmed.sequence < finished.sequence);
  assert.equal(trace.filter(e => e.kind === 'request_received').length, 1);
  assert.ok(!trace.some(e => ['request_aborted','response_closed_early','request_rejected'].includes(e.kind)));

  const firebase = openTrustedFirebase(path.join(base, 'credentials', 'luminagrid-workers-sa.json'));
  try {
    const read = createStage10AdminReader(firebase.db);
    const [row, heartbeat, cursor] = await Promise.all([
      read(`sensor_reading/${sid}/${readingId}`),
      read(`streetlight/${sid}/last_seen`),
      read(`backend_state/energy/${sid}`),
    ]);
    assert.equal(String(row?.streetlight_id), sid);
    assert.equal(row?.reading_id, readingId);
    assert.equal(row?.timestamp, timestamp);
    assert.equal(heartbeat, timestamp);
    assert.equal(cursor?.last_reading_id, readingId);
    console.log(JSON.stringify({ sid, requestId, readingId, timestamp, cfRay: arrived.cfRay,
      originMs: finished.elapsedMs - arrived.elapsedMs, confirmMs: confirmed.elapsedMs - arrived.elapsedMs,
      originHttp: finished.http, reading: 'MATCH', heartbeat: 'MATCH', energyCursor: 'MATCH' }));
  } finally {
    await firebase.close();
  }
}

verify(...process.argv.slice(2)).catch(() => {
  console.error('Receipt evidence gates failed');
  process.exitCode = 1;
});
