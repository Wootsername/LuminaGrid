'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createRequire } = require('node:module');
const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { inspectDeviceAuthzJwt } = require('../../../backend/ingestion-phase22n/src/phase22-ingestion-backend.cjs');

const loadSdk = createRequire(path.resolve(__dirname, '../../../backend/ingestion-phase7/package.json'));
const project = 'luminagrid-cf8c4';
const host = 'luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app';

async function bounded(operation, ms, onTimeout = () => {}) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Firebase operation timed out'));
          onTimeout();
        }, ms);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

function getReader(config) {
  const admin = require('../../../backend/node_modules/firebase-admin');
  const { emulator } = config;
  if (emulator) process.env.FIREBASE_DATABASE_EMULATOR_HOST = '127.0.0.1:' + emulator.port;
  const app = admin.initializeApp(emulator ? {
    projectId: emulator.project, databaseURL: 'https://' + emulator.project + '.firebaseio.com',
  } : {
    projectId: project, databaseURL: 'https://' + host,
    credential: admin.credential.applicationDefault(),
  }, 'pilot-reader-' + randomUUID());
  const db = app.database();
  const read = async name => bounded(async () => (await db.ref(name).once('value')).val(), 4_000);
  return {
    db,
    read,
    heartbeat: () => read('streetlight/1/last_seen'),
    async pair(id) {
      if (!/^r_\d+_[a-f0-9]+$/.test(id)) throw new Error('Bad reconciliation id');
      const [row, heartbeat] = await Promise.all([
        read('sensor_reading/1/' + id), read('streetlight/1/last_seen'),
      ]);
      return { row, heartbeat };
    },
    async faultInputs() {
      const [node, faultReport, system, faultNode] = await Promise.all([
        read('streetlight/1'), read('fault_report'), read('system_config'), read('backend_state/fault/nodes/1'),
      ]);
      return { streetlight: { 1: node }, fault_report: faultReport || {}, system_config: system || {},
        backend_state: { fault: { nodes: { 1: faultNode } } } };
    },
    async close() {
      db.goOffline();
      await app.delete();
    },
  };
}

async function openHeartbeatBridge(reader) {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(token);
  const server = http.createServer(async (request, response) => {
    const credential = Buffer.from(request.headers.authorization || '');
    if (request.socket.remoteAddress !== '127.0.0.1' || request.method !== 'GET' || request.url !== '/heartbeat' ||
        credential.length !== expected.length || !timingSafeEqual(credential, expected)) {
      response.writeHead(404).end();
      return;
    }
    try {
      response.end(JSON.stringify({ heartbeat: await reader.heartbeat() }));
    } catch { response.writeHead(503).end(); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    env: { LUMINAGRID_PILOT_READ_TOKEN: token, LUMINAGRID_PILOT_READ_PORT: String(server.address().port) },
    close() {
      return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    },
  };
}

function bridgeClient() {
  const { LUMINAGRID_PILOT_READ_TOKEN: token, LUMINAGRID_PILOT_READ_PORT: port } = process.env;
  if (!/^[\da-f]{64}$/.test(token || '') || !/^\d{1,5}$/.test(port || '') || Number(port) > 65535) {
    throw new Error('Read-only heartbeat bridge missing');
  }
  return {
    async heartbeat() {
      const result = await fetch('http://127.0.0.1:' + port + '/heartbeat', {
        headers: { authorization: token }, redirect: 'error', signal: AbortSignal.timeout(4500),
      });
      if (!result.ok) throw new Error('Independent heartbeat unavailable');
      return (await result.json()).heartbeat;
    },
  };
}

function getWriter(config, checkpoint) {
  const appSdk = loadSdk('firebase/app');
  const sdk = loadSdk('firebase/database');
  const { emulator } = config;
  const sessionName = 'pilot-device-' + randomUUID();
  let app;
  let db;
  let auth;
  let credentials;
  let authSdk;
  let closed = false;
  if (emulator) {
    app = appSdk.initializeApp({
      projectId: emulator.project, databaseURL: 'https://' + emulator.project + '.firebaseio.com',
    }, sessionName);
    db = sdk.getDatabase(app);
    sdk.connectDatabaseEmulator(db, '127.0.0.1', emulator.port, { mockUserToken: { sub: 'node1' } });
  } else {
    if (process.env.LUMINAGRID_ALLOW_LIVE_NODE1_WRITES !== '1') throw new Error('Pilot writer flag absent');
    credentials = JSON.parse(fs.readFileSync(config.firebaseAuthFile, 'utf8'));
    const { apiKey, expectedUid, deviceEmail, devicePassword } = credentials;
    if (![apiKey, expectedUid, deviceEmail, devicePassword].every(v => typeof v === 'string' && v.length)) {
      throw new Error('Pilot writer credentials incomplete');
    }
    app = appSdk.initializeApp({ apiKey, projectId: project, databaseURL: 'https://' + host,
      authDomain: project + '.firebaseapp.com' }, sessionName);
    db = sdk.getDatabase(app);
    authSdk = loadSdk('firebase/auth');
    auth = authSdk.getAuth(app);
  }
  const disconnect = () => {
    if (!closed) {
      closed = true;
      sdk.goOffline(db);
    }
  };
  return {
    async dispatch(updates, grant) {
      const names = Object.keys(updates).sort();
      if (names.length !== 2 || !/^sensor_reading\/1\/r_\d+_[a-f0-9]+$/.test(names[0]) ||
          names[1] !== 'streetlight/1/last_seen') throw new Error('Illegal writer scope');
      try {
        await bounded(async () => {
          if (auth) {
            if (!auth.currentUser) await authSdk.signInWithEmailAndPassword(auth, credentials.deviceEmail, credentials.devicePassword);
            const token = await auth.currentUser.getIdToken();
            inspectDeviceAuthzJwt(token, { projectId: project, expectedUid: credentials.expectedUid,
              requireRs256: true, nowMs: Date.now() });
          }
          await checkpoint('before-sdk-update');
          if (closed) throw new Error('Writer is offline');
          grant.startOperation();
          await sdk.update(sdk.ref(db), updates);
          await checkpoint('after-sdk-update');
        }, config.emulator ? 1_500 : 7_000, disconnect);
      } catch (error) {
        disconnect();
        throw error;
      }
    },
    async close() {
      disconnect();
      await appSdk.deleteApp(app);
    },
  };
}

module.exports = { getReader, getWriter, openHeartbeatBridge, bridgeClient, bounded };
