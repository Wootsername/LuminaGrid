'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');
const { createNodeRegistry } = require('../multi-node-registry.cjs');
const { Stage10Store, HISTORY_SOURCES } = require('./four-node-store.cjs');

const fileHash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function check(db) {
  const result = db.prepare('PRAGMA integrity_check').all();
  if (result.length !== 1 || result[0].integrity_check !== 'ok') throw new Error('SQLite integrity check failed');
}

function inventory(db, sids) {
  const marks = sids.map(() => '?').join(',');
  const request = db.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN state='COMPLETE' THEN 1 ELSE 0 END) AS complete FROM requests WHERE sid IN (${marks})`).get(...sids);
  const nonce = db.prepare(`SELECT COUNT(*) AS n FROM nonces n JOIN requests r USING (device_id, request_id) WHERE r.sid IN (${marks})`).get(...sids);
  const missing = db.prepare(`SELECT COUNT(*) AS n FROM requests r WHERE r.sid IN (${marks}) AND NOT EXISTS
    (SELECT 1 FROM nonces n WHERE n.device_id=r.device_id AND n.request_id=r.request_id)`).get(...sids);
  return { requests: request.n, complete: request.complete || 0, nonces: nonce.n, missing: missing.n };
}

async function normalize(input, file, sids) {
  const copy = new DatabaseSync(input, { readOnly: true });
  let counts;
  try { check(copy); counts = inventory(copy, sids); await backup(copy, file); }
  finally { copy.close(); }
  const output = new DatabaseSync(file);
  try {
    output.exec('PRAGMA journal_mode=DELETE');
    check(output);
    if (JSON.stringify(counts) !== JSON.stringify(inventory(output, sids))) throw new Error('SQLite backup changed replay inventory');
  } finally { output.close(); }
  return { ...counts, hash: fileHash(file) };
}

async function capture(folder) {
  const history = [];
  for (const [index, name] of HISTORY_SOURCES.entries()) {
    const file = path.join(folder, `${name}.sqlite`);
    const input = path.join(folder, `${name}.input.sqlite`);
    const data = await normalize(input, file, index === 2 ? ['1', '2'] : [String(index + 1)]);
    history.push({ name, file, ...data });
    for (const base of [input, `${input}-wal`, `${input}-shm`]) if (fs.existsSync(base)) fs.unlinkSync(base);
  }
  const uids = { '3': 'DMSNaGGlVlXi9YEfSQ6LuSIIqBv1', '4': 'zT8cq05weaPxqYiXUla4QxhVwRZ2' };
  const auth = createNodeRegistry(['1','2','3','4'].map(sid => ({ sid, expectedUid: uids[sid],
    hmacKey: Buffer.alloc(32, Number(sid)) })));
  const testFile = path.join(folder, 'replay-verification.sqlite');
  const store = new Stage10Store(testFile);
  let failure = null;
  try {
    const imported = store.importHistory(history, auth);
    if (history[0].requests < 101 || history[1].complete < 2 || history[2].complete < 3 ||
        imported.some((entry, i) => entry.count !== history[i].requests || history[i].missing !== 0)) {
      throw new Error('Replay coverage below the historical evidence floor');
    }
    const stage8 = new DatabaseSync(history[1].file, { readOnly: true });
    try {
      const requestIds = ['18d5e2fcd9656ab30e4d317b781c9882', '95bef8887e5ae75b5a17cef878e64fd7'];
      const verify = stage8.prepare(`SELECT 1 FROM requests r JOIN phase60_receipts p USING(device_id,request_id)
        JOIN phase60_qualification_proof q USING(seq) JOIN nonces n USING(device_id,request_id)
        WHERE r.request_id=? AND r.sid='2' AND r.state='COMPLETE' AND p.worker='DONE'
        AND q.fault_proof IS NOT NULL AND q.energy_proof IS NOT NULL`);
      if (!requestIds.every(id => verify.get(id))) throw new Error('Documented Stage 8 receipts missing from snapshot');
    } finally { stage8.close(); }
  } catch (error) { failure = error.message; }
  finally {
    store.close();
    auth.zeroSecrets();
    for (const file of [testFile, `${testFile}-wal`, `${testFile}-shm`]) if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  const report = { pass: !failure, observedUtc: new Date().toISOString(), history: history.map(({ file, ...metadata }) => metadata), failure };
  fs.writeFileSync(path.join(folder, 'replay-audit.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  return report;
}

if (require.main === module) {
  const folder = process.argv[2];
  if (!folder || !/^history-[a-f0-9]{32}$/.test(path.basename(folder)) ||
      path.dirname(path.resolve(folder)) !== path.join(process.env.LOCALAPPDATA, 'LuminaGrid', 'phase60-four-node')) {
    throw new Error('Protected four-node snapshot path required');
  }
  capture(folder).then(report => {
    console.log(JSON.stringify({ ...report, folder: path.basename(folder) }, null, 2));
    if (!report.pass) process.exitCode = 1;
  }).catch(error => { console.error(error.code || error.name); process.exitCode = 1; });
}
module.exports = { normalize };
