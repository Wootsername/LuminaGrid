'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { integrity } = require('./stage10-store.cjs');
const { atomicWriter } = require('./atomic-stage10-writer.cjs');

const sdk = createRequire(path.resolve(__dirname, '../../../../backend/ingestion-phase7/package.json'));
const PROJECT = 'demo-luminagrid-stage10';
const LOOPBACK = '127.0.0.1';
const ORIGIN_PORT = 8443;

function openEmulator(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === ORIGIN_PORT) throw integrity('A dedicated loopback emulator port is required');
  const firebase = sdk('firebase/compat/app');
  sdk('firebase/compat/database');
  const { createMockUserToken } = sdk('@firebase/util');
  const app = firebase.initializeApp({ projectId: PROJECT, databaseURL: `http://${LOOPBACK}:${port}?ns=${PROJECT}` }, `stage10-${randomUUID()}`);
  const db = app.database();
  db.useEmulator(LOOPBACK, port, { mockUserToken: 'owner' });

  async function request(pathname, { method = 'GET', auth = 'owner', body, signal, silent = false } = {}) {
    const url = new URL(`http://${LOOPBACK}:${port}/${pathname}.json`);
    url.searchParams.set('ns', PROJECT);
    if (auth !== 'owner') url.searchParams.set('auth', auth);
    if (silent) url.searchParams.set('print', 'silent');
    const timeout = AbortSignal.timeout(5_000);
    const response = await fetch(url, { method, redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { ...(auth === 'owner' && { Authorization: 'Bearer owner' }), ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }) });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error(`Loopback Firebase HTTP ${response.status}`), { status: response.status });
    }
    if (response.status === 204) return null;
    return response.json();
  }

  const read = name => request(name);
  const heartbeat = sid => read(`streetlight/${sid}/last_seen`);
  const pair = async (sid, id) => {
    if (!/^r_\d+_[a-f0-9]+$/.test(id)) throw integrity('Invalid readback path');
    const [row, stamp] = await Promise.all([read(`sensor_reading/${sid}/${id}`), heartbeat(sid)]);
    return { row, heartbeat: stamp };
  };

  function writer(node, beforeSend, signal, checkpoint) {
    if (!/^synthetic-stage10-[1-4]$/.test(node.expectedUid) || node.expectedUid !== `synthetic-stage10-${node.sid}`) {
      throw integrity('Only synthetic emulator identities are supported');
    }
    const token = createMockUserToken({ sub: node.expectedUid, user_id: node.expectedUid }, PROJECT);
    return atomicWriter(node, { signal, checkpoint, markSent: beforeSend, identity: () => ({ uid: node.expectedUid, token }),
      patch: (auth, changes, abort) => request('', { method: 'PATCH', auth, body: changes, signal: abort, silent: true }) });
  }

  async function verifyRegistry(registry) {
    await Promise.all(registry.list().map(async node => {
      const [mapping, role, record] = await Promise.all([read(`device_authz/${node.expectedUid}`),
        read(`authz/${node.expectedUid}`), read(`streetlight/${node.sid}`)]);
      if (mapping?.status !== 'Active' || mapping.streetlight_key !== node.sid || mapping.node_id !== node.logicalNode ||
          role !== null || Number(record?.streetlight_id) !== node.streetlightId || record.pole_number !== node.poleNumber) {
        throw integrity('Emulator SID and UID binding failed');
      }
    }));
  }

  return { db, read, heartbeat, pair, writer, verifyRegistry, close: async () => { db.goOffline(); await app.delete(); } };
}

module.exports = { openEmulator, PROJECT, LOOPBACK, ORIGIN_PORT };
