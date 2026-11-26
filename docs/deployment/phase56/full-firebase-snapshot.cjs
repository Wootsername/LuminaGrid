'use strict';

// Phase 56 Read-Only Complete Production RTDB Snapshot & Diff Helper.
// Uses scoped GOOGLE_APPLICATION_CREDENTIALS via backend/firebase-admin.js (ZERO writes).
// Never logs credentials, tokens, or user emails.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '../../..');

function stableJson(val) {
  if (val === undefined) return 'undefined';
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(stableJson).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableJson(val[k])).join(',') + '}';
}

function sha256(val) {
  return crypto.createHash('sha256').update(stableJson(val), 'utf8').digest('hex');
}

async function main() {
  const outPath = process.argv[2];
  const comparePath = process.argv[3] || null;
  assert.ok(outPath, 'Usage: node full-firebase-snapshot.cjs <out.json> [baseline.json]');

  const { admin, db } = require(path.join(REPO_ROOT, 'backend/firebase-admin.js'));
  try {
    const [srSnap, stSnap, frSnap, noSnap, emSnap, ctrSnap, bsSnap] = await Promise.all([
      db.ref('sensor_reading').once('value'),
      db.ref('streetlight').once('value'),
      db.ref('fault_report').once('value'),
      db.ref('notification').once('value'),
      db.ref('energy_monthly').once('value'),
      db.ref('counter').once('value'),
      db.ref('backend_state').once('value'),
    ]);

    const sr = srSnap.val() || {};
    const sr1 = sr['1'] || {};
    const st = stSnap.val() || {};
    const fr = frSnap.val() || {};
    const no = noSnap.val() || {};
    const em = emSnap.val() || {};
    const ctr = ctrSnap.val() || {};
    const bs = bsSnap.val() || {};

    const sr1Keys = Object.keys(sr1).sort();
    const otherNodesDigest = {};
    for (const sid of ['2', '3', '4', '5']) {
      otherNodesDigest[sid] = sha256({
        streetlight: st[sid] ?? null,
        faults: Object.fromEntries(Object.entries(fr).filter(([, f]) => String(f?.streetlight_id) === sid)),
        backendFaultNode: bs.fault?.nodes?.[sid] ?? null,
        backendEnergyNode: bs.energy?.[sid] ?? null,
      });
    }

    const snap = {
      observedUtc: new Date().toISOString(),
      readOnly: true,
      node1: {
        readingCount: sr1Keys.length,
        readingDigest: sha256(sr1),
        readingKeys: sr1Keys,
        status: st['1']?.status ?? null,
        last_seen: st['1']?.last_seen ?? null,
      },
      otherNodesDigest,
      otherReadingsDigest: sha256(Object.fromEntries(Object.entries(sr).filter(([sid]) => sid !== '1'))),
      energyStateDigest: sha256(bs.energy),
      notificationDigest: sha256(no),
      streetlights: Object.fromEntries(
        Object.entries(st).map(([sid, v]) => [sid, v ? { streetlight_id: v.streetlight_id, pole_number: v.pole_number, status: v.status, last_seen: v.last_seen ?? null } : null]),
      ),
      faultReportCount: Object.keys(fr).length,
      faultReports: fr,
      notificationCount: Object.keys(no).length,
      notificationIds: Object.keys(no).sort(),
      recentNotifications: Object.fromEntries(
        Object.entries(no).sort(([a], [b]) => a.localeCompare(b)).slice(-15),
      ),
      energyMonthly: em,
      counter: ctr,
      backendStateSummary: {
        faultNodes: bs.fault?.nodes ?? null,
        energyCursors: Object.fromEntries(
          Object.entries(bs.energy || {}).filter(([k]) => k !== 'processed'),
        ),
        energyProcessedNode1Count: Object.keys(bs.energy?.processed?.['1'] || {}).length,
      },
    };

    let diff = null;
    if (comparePath && fs.existsSync(comparePath)) {
      const base = JSON.parse(fs.readFileSync(comparePath, 'utf8'));
      const baseKeySet = new Set(base.node1.readingKeys || []);
      const curKeySet = new Set(sr1Keys);
      const addedReadingKeys = sr1Keys.filter(k => !baseKeySet.has(k));
      const removedReadingKeys = (base.node1.readingKeys || []).filter(k => !curKeySet.has(k));
      const addedReadings = {};
      for (const k of addedReadingKeys) addedReadings[k] = sr1[k];

      const baseNotifSet = new Set(base.notificationIds || []);
      const addedNotifIds = snap.notificationIds.filter(k => !baseNotifSet.has(k));
      const addedNotifications = {};
      for (const k of addedNotifIds) addedNotifications[k] = no[k];
      const originalNotifications = Object.fromEntries(Object.entries(no).filter(([k]) => baseNotifSet.has(k)));
      const priorNotificationsUnchanged = sha256(originalNotifications) === base.notificationDigest;
      const readStatusChanges = [];
      for (const [id, prior] of Object.entries(base.recentNotifications || {})) {
        const current = originalNotifications[id];
        if (prior.status !== 'Unread' || current?.status !== 'Read' ||
            String(fr[current.fault_id]?.streetlight_id) !== '1') continue;
        const candidate = { ...current, status: 'Unread' };
        if (stableJson(candidate) !== stableJson(prior)) continue;
        originalNotifications[id] = candidate;
        readStatusChanges.push(id);
      }
      const verifiedPriorReadStatusChanges = readStatusChanges.length && sha256(originalNotifications) === base.notificationDigest
        ? readStatusChanges : [];

      const baseFaultIds = new Set(Object.keys(base.faultReports || {}));
      const addedFaultIds = Object.keys(fr).filter(k => !baseFaultIds.has(k));
      const removedFaultIds = Object.keys(base.faultReports || {}).filter(k => !(k in fr));
      const modifiedFaults = {};
      for (const k of Object.keys(fr)) {
        if (baseFaultIds.has(k) && stableJson(base.faultReports[k]) !== stableJson(fr[k])) {
          modifiedFaults[k] = { before: base.faultReports[k], after: fr[k] };
        }
      }
      const addedFaults = {};
      for (const k of addedFaultIds) addedFaults[k] = fr[k];

      const otherNodesUnchanged = ['2', '3', '4', '5'].every(
        sid => base.otherNodesDigest?.[sid] === otherNodesDigest[sid],
      );

      diff = {
        baselineReadingCount: base.node1.readingCount,
        afterReadingCount: snap.node1.readingCount,
        readingDelta: snap.node1.readingCount - base.node1.readingCount,
        addedReadingKeys,
        removedReadingKeys,
        addedReadings,
        priorReadingsUnchanged: sha256(Object.fromEntries(Object.entries(sr1).filter(([k]) => baseKeySet.has(k)))) === base.node1.readingDigest,
        node1StatusTransition: `${base.node1.status} -> ${snap.node1.status}`,
        node1LastSeenTransition: `${base.node1.last_seen} -> ${snap.node1.last_seen}`,
        addedFaultIds,
        removedFaultIds,
        addedFaults,
        modifiedFaults,
        addedNotifCount: addedNotifIds.length,
        addedNotifIds,
        addedNotifications,
        priorNotificationsUnchanged,
        verifiedPriorReadStatusChanges,
        novemberEnergyAfter: em['2026-11'] || null,
        otherNodesUnchanged,
      };
    }

    const outObj = { ...snap, diff };
    fs.writeFileSync(outPath, JSON.stringify(outObj, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({
      outPath,
      observedUtc: snap.observedUtc,
      node1: { readingCount: snap.node1.readingCount, status: snap.node1.status, last_seen: snap.node1.last_seen },
      faultReportCount: snap.faultReportCount,
      notificationCount: snap.notificationCount,
      novemberEnergy: em['2026-11'] ? { total_kwh: em['2026-11'].total_kwh, cost: em['2026-11'].cost, node1Kwh: em['2026-11'].nodes?.['1']?.total_kwh ?? null, today: em['2026-11'].today ?? null } : null,
      diff: diff ? {
        readingDelta: diff.readingDelta,
        addedReadingKeys: diff.addedReadingKeys,
        removedReadingKeys: diff.removedReadingKeys,
        node1StatusTransition: diff.node1StatusTransition,
        addedFaultIds: diff.addedFaultIds,
        modifiedFaultIds: Object.keys(diff.modifiedFaults),
        addedNotifCount: diff.addedNotifCount,
        verifiedPriorReadStatusChanges: diff.verifiedPriorReadStatusChanges,
        otherNodesUnchanged: diff.otherNodesUnchanged,
      } : null,
    }, null, 2));
  } finally {
    await admin.app().delete();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
