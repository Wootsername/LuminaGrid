'use strict';

const { createHash } = require('node:crypto');
const { bounded } = require('../../phase58b/pilot-firebase.cjs');
const { openTrustedFirebase, READ_MS } = require('../stage7-runtime/qualification-firebase.cjs');
const { stableJson } = require('../multi-node-write-guard.cjs');
const { openIdentity, getJson, regular, RULE_DIGEST, ORIGIN, historical } = require('./production-readiness-four-node.cjs');
const { atomicWriter } = require('../stage10-runtime/atomic-stage10-writer.cjs');
const { integrity } = require('./four-node-store.cjs');

function resolveAdminRef(db, name = '') {
  if (name === undefined || name === null || name === '' || name === '/') return db.ref();
  if (typeof name !== 'string') throw integrity('Firebase read path must be a string');
  const normalized = name.replace(/^\/+|\/+$/g, '');
  return normalized ? db.ref(normalized) : db.ref();
}

function createStage10AdminReader(db, timeoutMs = READ_MS) {
  return async function read(name = '') {
    const ref = resolveAdminRef(db, name);
    return bounded(async () => (await ref.once('value')).val(), timeoutMs);
  };
}

async function openProductionFirebase(files, registry) {
  const trusted = openTrustedFirebase(regular(files.worker));
  const devices = new Map();
  const close = async () => {
    await Promise.allSettled([...devices.values()].map(device => device.close()));
    await trusted.close();
  };
  const read = createStage10AdminReader(trusted.db);
  const heartbeat = sid => read(`streetlight/${sid}/last_seen`);
  const pair = async (sid, readingId) => {
    if (!registry.hasSid(sid) || !/^r_\d+_[a-f0-9]+$/.test(readingId)) throw integrity('Invalid qualification readback path');
    const [row, stamp] = await Promise.all([read(`sensor_reading/${sid}/${readingId}`), heartbeat(sid)]);
    return { row, heartbeat: stamp };
  };
  try {
    const { access_token: token } = await bounded(() => trusted.app.options.credential.getAccessToken(), 7_000);
    const rules = await getJson('.settings/rules', { trusted: token });
    const digest = createHash('sha256').update(stableJson(rules.value)).digest('hex');
    if (rules.http !== 200 || digest !== RULE_DIGEST || rules.value?.rules?.['.write'] !== false) throw integrity('Unapproved production rules');
    for (const node of registry.list()) devices.set(node.sid, await openIdentity(files.nodes[node.sid].auth, node, trusted));
    return {
      db: trusted.db, read, heartbeat, pair, close,
      async verifyRegistry() {
        for (const node of registry.list()) {
          const check = devices.get(node.sid);
          const authPath = `device_authz/${node.expectedUid}`;
          const [identity, mapping, role, pole, fault] = await Promise.all([bounded(check.identity, 7_000), read(authPath),
            read(`authz/${node.expectedUid}`), read(`streetlight/${node.sid}`), read(`backend_state/fault/nodes/${node.sid}`)]);
          const own = await getJson(authPath, { device: identity.token });
          if (own.http !== 200 || stableJson(own.value) !== stableJson(mapping) || identity.uid !== node.expectedUid ||
              mapping?.status !== 'Active' || mapping.node_id !== node.logicalNode || mapping.streetlight_key !== node.sid ||
              role !== null || Number(pole?.streetlight_id) !== node.streetlightId || pole.pole_number !== node.poleNumber ||
              fault?.phase === 'pending') throw integrity('Production SID binding or worker baseline failed');
        }
        if (!(await Promise.all(historical.map(id => read(`sensor_reading/2/${id}`)))).every(Boolean)) {
          throw integrity('Required historical records are absent');
        }
      },
      writer(node, markSent, signal, checkpoint) {
        return atomicWriter(node, { markSent, signal, checkpoint, identity: () => bounded(devices.get(node.sid).identity, 5_000),
          async patch(token, changes, abort) {
            const url = new URL('/.json', ORIGIN);
            url.searchParams.set('auth', token);
            url.searchParams.set('print', 'silent');
            const result = await fetch(url, { method: 'PATCH', redirect: 'error',
              signal: AbortSignal.any([abort, AbortSignal.timeout(7_000)]),
              headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes) });
            await result.body?.cancel();
            if (!result.ok) throw new Error(`Device PATCH HTTP ${result.status}`);
          },
        });
      },
    };
  } catch (error) { await close(); throw error; }
}

module.exports = { openProductionFirebase, resolveAdminRef, createStage10AdminReader };
