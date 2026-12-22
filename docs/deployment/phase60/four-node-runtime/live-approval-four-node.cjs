'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { HISTORY_SOURCES, LIMITS, OPERATING_LIMITS, integrity } = require('./four-node-store.cjs');
const { isOrderedPhysicalSidSet } = require('../multi-node-registry.cjs');

const REQUIRED = Object.freeze(['launcher', 'windowsWatchdog', 'replayCoverage', 'regressions', 'firebase', 'preview', 'physical']);
const PROFILES = Object.freeze({
  'four-node-production': Object.freeze({ perNode: 2, total: 8, activeSids: ['1','2','3','4'] }),
  'node34-production': Object.freeze({ perNode: 2, total: 4, activeSids: ['3','4'] }),
  'node34-sequential': Object.freeze({ perNode: 1, total: 2, activeSids: ['3','4'] }),
  'node4-receipt': Object.freeze({ perNode: 1, total: 1, activeSids: ['4'] }),
  'four-node-operation': Object.freeze({ perNode: null, total: null }),
});
const operationReference = /^FOUR-NODE-OPERATE-\d{8}-[A-Z0-9-]{3,32}$/;
const sequentialReference = /^NODE34-SEQUENTIAL-PRODUCTION-\d{8}-[0-9]{2}$/;
const node4Reference = /^NODE4-RECEIPT-PRODUCTION-20261130-03$/;
const legacyReference = /^FOUR-NODE-LIVE-\d{8}-[A-Z0-9-]{3,32}$/;

function validateLiveApproval(document, runId, approvalReference, now = Date.now()) {
  const issued = Date.parse(document?.issuedUtc);
  const expiry = Date.parse(document?.expiresUtc);
  const profile = Object.hasOwn(PROFILES, document?.scope ?? '') ? PROFILES[document.scope] : null;
  const operating = document?.scope === 'four-node-operation';
  const validSms = document?.sms === 'DISARMED' ||
    (operating && document?.sms === 'ARMED' && Array.isArray(document.sids) &&
      (document.sids.join(',') === '3,4' || document?.smsAuthorized === true));
  const validSids = isOrderedPhysicalSidSet(document?.sids) &&
    (operating || document.sids.join(',') === profile?.activeSids.join(','));
  const referencePattern = operating ? operationReference : document?.scope === 'node4-receipt' ? node4Reference :
    document?.scope === 'node34-sequential' ? sequentialReference : legacyReference;
  if (!/^four-node-[a-z0-9-]{4,39}$/.test(runId || '') || !referencePattern.test(approvalReference || '') ||
      document?.approvalReference !== approvalReference || document.runId !== runId || !profile ||
      !validSids ||
      document.total !== profile.total || document.perSid !== profile.perNode ||
      document.admissionSeconds !== (operating ? null : LIMITS.admissionMs / 1000) || document.drainSeconds !== LIMITS.drainMs / 1000 ||
      document.gprs !== (operating ? 'ARMED' : 'DISARMED') || !validSms ||
      !Number.isFinite(issued) || !Number.isFinite(expiry) || issued > now || expiry - now < (operating ? 1 : LIMITS.admissionMs) ||
      expiry - issued > 600_000 || !REQUIRED.every(gate => document.gates?.[gate] === 'PASS') ||
      !/^history-[a-f0-9]{32}$/.test(document.replayFolder || '')) {
    throw integrity('Current, separately authorized four-node production approval with all gates is required');
  }
  return expiry;
}

function readLiveApproval(base, runId, approvalReference, now = Date.now()) {
  if (!/^four-node-[a-z0-9-]{4,39}$/.test(runId || '') ||
      !(legacyReference.test(approvalReference || '') || sequentialReference.test(approvalReference || '') ||
        node4Reference.test(approvalReference || '') || operationReference.test(approvalReference || ''))) {
    throw integrity('Readiness authorization cannot open production admission');
  }
  const directory = path.join(base, 'phase60-four-node');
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
    [path.join(base, 'phase60-stage8', 'node2-qualification.sqlite'), original.sourceNode2],
    [path.join(base, 'phase60-stage10', 'stage10.sqlite'), original.sourceStage10]]) {
    if (!record || !/^[a-f0-9]{64}$/.test(record.main || '') || digest(source) !== record.main ||
        digest(`${source}-wal`) !== (record.wal ?? null) || fs.existsSync(`${source}-journal`)) {
      throw integrity('Original historical source changed after capture');
    }
  }
  const profile = PROFILES[document.scope];
  const operating = document.scope === 'four-node-operation';
  return { directory, expires, history, activeSids: operating ? document.sids : profile.activeSids, operating,
    limits: operating ? OPERATING_LIMITS : { ...LIMITS, perNode: profile.perNode, total: profile.total } };
}

module.exports = { validateLiveApproval, readLiveApproval, REQUIRED, PROFILES };
