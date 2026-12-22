'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { HISTORY_SOURCES, LIMITS, integrity } = require('./stage10-store.cjs');

const REQUIRED = Object.freeze(['launcher', 'windowsWatchdog', 'replayCoverage', 'regressions', 'firebase', 'preview', 'physical']);

function validateLiveApproval(document, runId, approvalReference, now = Date.now()) {
  const issued = Date.parse(document?.issuedUtc);
  const expiry = Date.parse(document?.expiresUtc);
  if (!/^stage10-[a-z0-9-]{4,39}$/.test(runId || '') || !/^STAGE10-LIVE-\d{8}-[A-Z0-9-]{3,32}$/.test(approvalReference || '') ||
      document?.approvalReference !== approvalReference || document.runId !== runId || document.scope !== 'stage10-production' ||
      document.sids?.join(',') !== '1,2' || document.total !== LIMITS.total || document.perSid !== LIMITS.perNode ||
      document.admissionSeconds !== LIMITS.admissionMs / 1000 || document.drainSeconds !== LIMITS.drainMs / 1000 ||
      document.gprs !== 'DISARMED' || document.sms !== 'DISARMED' ||
      !Number.isFinite(issued) || !Number.isFinite(expiry) || issued > now || expiry - now < LIMITS.admissionMs ||
      expiry - issued > 600_000 || !REQUIRED.every(gate => document.gates?.[gate] === 'PASS') ||
      !/^history-[a-f0-9]{32}$/.test(document.replayFolder || '')) {
    throw integrity('Current, separately authorized Stage 10 production approval with all gates is required');
  }
  return expiry;
}

function readLiveApproval(base, runId, approvalReference, now = Date.now()) {
  if (!/^stage10-[a-z0-9-]{4,39}$/.test(runId || '') || !/^STAGE10-LIVE-\d{8}-[A-Z0-9-]{3,32}$/.test(approvalReference || '')) {
    throw integrity('Readiness authorization cannot open production admission');
  }
  const directory = path.join(base, 'phase60-stage10');
  const file = path.join(directory, `${runId}.live-approval.json`);
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile() || fs.realpathSync(file).toLowerCase() !== file.toLowerCase()) {
    throw integrity('Live approval file is missing or invalid');
  }
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  const expires = validateLiveApproval(document, runId, approvalReference, now);
  const folder = path.join(directory, document.replayFolder);
  if (fs.realpathSync(folder).toLowerCase() !== folder.toLowerCase()) throw integrity('Unexpected historical snapshot directory');
  const report = JSON.parse(fs.readFileSync(path.join(folder, 'replay-audit.json'), 'utf8'));
  if (!report.pass || report.history?.length !== HISTORY_SOURCES.length) throw integrity('Historical replay inventory is incomplete');
  const history = HISTORY_SOURCES.map(name => {
    const entry = report.history.find(item => item.name === name);
    if (!entry || !/^[a-f0-9]{64}$/.test(entry.hash) || entry.requests !== entry.nonces || entry.missing !== 0) {
      throw integrity('Historical replay inventory is incomplete');
    }
    return { name, file: path.join(folder, `${name}.sqlite`), hash: entry.hash };
  });
  const original = JSON.parse(fs.readFileSync(path.join(folder, 'source-digests.json'), 'utf8'));
  const digest = file => fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
  for (const [source, record] of [[path.join(base, 'phase22n', 'runtime', 'node1-ledger.sqlite'), original.sourceNode1],
    [path.join(base, 'phase60-stage8', 'node2-qualification.sqlite'), original.sourceNode2]]) {
    if (!record || !/^[a-f0-9]{64}$/.test(record.main || '') || digest(source) !== record.main ||
        digest(`${source}-wal`) !== (record.wal ?? null) || fs.existsSync(`${source}-journal`)) {
      throw integrity('Original historical source changed after capture');
    }
  }
  return { directory, expires, history };
}

module.exports = { validateLiveApproval, readLiveApproval, REQUIRED };
