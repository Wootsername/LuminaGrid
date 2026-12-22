'use strict';

// Offline test harness. The Java emulator starts on IPv4 loopback with only
// demo namespaces. No Firebase CLI, cloud destination, or real credential.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { after, before, beforeEach, test } = require('node:test');

const phase7 = path.resolve(__dirname, '../../ingestion-phase7');
const load = createRequire(path.join(phase7, 'package.json'));
const { Ledger } = load('./src/ledger.cjs');
const { Engine } = load('./src/engine.cjs');
const { StorageFault } = load('./src/firebase-adapter.cjs');
const protocol = load('./src/protocol.cjs');
const { NOW, row, request, fixture } = load('./test/helpers.cjs');
const project = 'demo-luminagrid-phase20-staging';
const host = '127.0.0.1';
const uid = 'phase7-ingress';
const claims = { service: 'telemetry-ingress', environment: 'phase7-staging' };
const sensorPath = 'sensor_reading/1';
const heartbeatPath = 'streetlight/1/last_seen';
const oldHeartbeat = new Date(NOW - 60_000).toISOString();
const options = { timeout: 15_000 };
const tempRoot = fs.realpathSync(os.tmpdir());
const testDirectoryPrefix = 'LuminaGrid-Staging-Offline-';

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');
assert.equal(load('firebase/package.json').version, '13.4.0');
assert.equal(load('@firebase/database/package.json').version, '1.1.6');
assert.equal(load('@firebase/auth/package.json').version, '1.13.11');
assert.equal(load('faye-websocket/package.json').version, '0.11.4');

const sockets = load('faye-websocket');
const RealClient = sockets.Client;
const realFetch = globalThis.fetch;
const traffic = [];
const blocked = [];
let endpoint, sandbox, emulator, env, appNumber = 0;

function isAllowedWebSocket(url) {
  const allowed = new Set(['v', 'ns', 'p']);
  return url.protocol === 'ws:' && url.host === endpoint && url.pathname === '/.ws' &&
    !url.username && !url.password && !url.hash &&
    [...url.searchParams.keys()].every(key => allowed.has(key)) &&
    url.searchParams.get('ns') === project;
}

sockets.Client = function RecordingClient(target, protocols, settings) {
  if (!isAllowedWebSocket(new URL(target)) || settings?.proxy) {
    blocked.push('websocket');
    throw new Error('Offline WebSocket destination or parameter rejected');
  }
  const entry = {
    header: settings?.headers?.Authorization?.startsWith('Bearer ') === true,
    authFrame: false, credentialFrameMatchesHeader: false,
  };
  traffic.push(entry);
  const socket = new RealClient(target, protocols, settings);
  const send = socket.send;
  socket.send = function recordMessage(data) {
    if (typeof data === 'string' && data.startsWith('{')) {
      const frame = JSON.parse(data);
      if (frame.t === 'd' && frame.d?.a === 'auth') {
        entry.authFrame = typeof frame.d.b?.cred === 'string';
        entry.credentialFrameMatchesHeader = settings.headers.Authorization === 'Bearer ' + frame.d.b.cred;
      }
    }
    return send.call(this, data);
  };
  return socket;
};

let fetchOverride = null;
globalThis.fetch = (target, ...args) => {
  if (fetchOverride) return fetchOverride(target, ...args);
  const url = new URL(typeof target === 'string' || target instanceof URL ? target : target.url);
  if (url.protocol !== 'http:' || url.host !== endpoint || url.username || url.password ||
      url.searchParams.has('auth') || url.searchParams.has('ac')) {
    blocked.push('http');
    throw new Error('Offline HTTP destination or parameter rejected');
  }
  return realFetch(target, ...args);
};

for (const key of Object.keys(process.env)) {
  if (/^(https?_proxy|all_proxy|firebase_database_emulator_host|firebase_auth_emulator_host)$/i.test(key)) {
    delete process.env[key];
  }
}
const { initializeApp, deleteApp } = load('firebase/app');
const { createMockUserToken } = load('@firebase/util');
const sdk = load('firebase/database');
const { initializeTestEnvironment } = load('@firebase/rules-unit-testing');
sdk.enableLogging(false);
sdk.forceWebSockets();

async function assignPort() {
  const socket = net.createServer().listen(0, host);
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

before(async () => {
  sandbox = fs.mkdtempSync(path.join(tempRoot, testDirectoryPrefix));
  const java = 'C:/Program Files/Android/openjdk/jdk-21.0.8/bin/java.exe';
  const jar = path.join(os.tmpdir(), 'LuminaGrid-Phase6-Emulators/firebase-database-emulator-v4.11.2.jar');
  assert.ok(fs.existsSync(java) && fs.existsSync(jar), 'Cached JDK and RTDB emulator required');
  const port = await assignPort();
  endpoint = host + ':' + port;
  emulator = spawn(java, ['-jar', jar, '--host', host, '--port', String(port),
    '--single_project_mode', 'Error'], {
    cwd: sandbox, stdio: 'ignore', windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, TEMP: sandbox, TMP: sandbox },
  });
  let childError;
  emulator.on('error', error => { childError = error; });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (childError || emulator.exitCode !== null) throw new Error('Local emulator exited before readiness');
    try {
      await fetch('http://' + endpoint + '/.json?ns=' + project, { signal: AbortSignal.timeout(300) });
      env = await initializeTestEnvironment({
        projectId: project,
        database: { host, port, rules: fs.readFileSync(path.join(__dirname, 'node1-staging.rules.json'), 'utf8') },
      });
      return;
    } catch (error) {
      if (error.name !== 'TimeoutError' && error.cause?.code !== 'ECONNREFUSED') throw error;
      await sleep(100);
    }
  }
  throw new Error('Loopback emulator startup timeout');
}, { timeout: 15_000 });

after(async () => {
  try {
    await env?.cleanup();
  } finally {
    if (emulator?.pid && emulator.exitCode === null && emulator.signalCode === null) {
      const exited = once(emulator, 'exit');
      emulator.kill();
      await exited;
    }
    if (sandbox) {
      const resolved = fs.realpathSync(sandbox);
      assert.equal(resolved, sandbox);
      assert.equal(path.dirname(resolved), tempRoot);
      assert.ok(path.basename(resolved).startsWith(testDirectoryPrefix));
      fs.rmSync(resolved, { recursive: true });
    }
    fetchOverride = null;
    globalThis.fetch = realFetch;
    sockets.Client = RealClient;
  }
});

async function asOwner(use) {
  let result;
  await env.withSecurityRulesDisabled(async context => { result = await use(context.database()); });
  return result;
}

beforeEach(async () => {
  await asOwner(db => sdk.set(sdk.ref(db), {
    streetlight: {
      1: { streetlight_id: 1, status: 'Offline', last_seen: oldHeartbeat },
      3: { streetlight_id: 3, status: 'Offline', last_seen: oldHeartbeat },
    },
    user: { synthetic_admin: { role: 'admin' } },
  }));
});

function fixtureClient(user = uid, attributes = claims) {
  const app = initializeApp({
    projectId: project, databaseURL: 'ws://' + endpoint + '?ns=' + project,
  }, 'staging-case-' + (++appNumber));
  const db = sdk.getDatabase(app);
  sdk.connectDatabaseEmulator(db, host, Number(endpoint.split(':')[1]), {
    mockUserToken: user ? createMockUserToken({ sub: user, ...attributes }, project) : undefined,
  });
  return { db, async close() { sdk.goOffline(db); await deleteApp(app); } };
}

async function inspect(name) {
  return asOwner(async db => (await sdk.get(sdk.ref(db, name))).val());
}

// Test-only mapping of the Engine storage contract to the pinned SDK.
// Each experiment retains this process's durable SQLite fixture only.
function storage(db) {
  return {
    async ensureReading(sid, sample) {
      assert.equal(sid, '1');
      const target = sdk.ref(db, sensorPath + '/' + sample.reading_id);
      const result = await sdk.runTransaction(target, current => current === null ? sample : undefined, { applyLocally: false });
      const observed = result.committed ? result.snapshot.val() : (await sdk.get(target)).val();
      if (observed === null) throw new StorageFault('ambiguous');
      if (protocol.canonicalPayload(observed) !== protocol.canonicalPayload(sample)) throw new StorageFault('conflict');
    },
    async ensureHeartbeat(sid, timestamp) {
      assert.equal(sid, '1');
      const desired = protocol.utc(timestamp);
      const target = sdk.ref(db, heartbeatPath);
      const result = await sdk.runTransaction(target, current =>
        current === null || protocol.utc(current) < desired ? new Date(desired).toISOString() : undefined,
      { applyLocally: false });
      const observed = result.committed ? result.snapshot.val() : (await sdk.get(target)).val();
      if (!(protocol.utc(observed) >= desired)) throw new StorageFault('ambiguous');
    },
  };
}

function outbox(client, file, clock = () => NOW) {
  const ledger = new Ledger(file);
  fixture.provision(ledger);
  const engine = new Engine({ ledger, storage: storage(client.db), secrets: fixture.syntheticSecrets(), clock });
  return { ledger, engine };
}

function submit(engine, signed) {
  return engine.submit(signed.meta, signed.raw);
}

test('authenticated SDK delivery creates eight fields and advances heartbeat without URL credentials', options, async () => {
  const client = fixtureClient();
  const { engine, ledger } = outbox(client, path.join(sandbox, 'good.sqlite'));
  const signed = request();
  const mark = traffic.length;
  try {
    assert.equal((await submit(engine, signed)).body.code, 'committed');
    assert.deepEqual(await inspect(sensorPath + '/' + signed.sample.reading_id), signed.sample);
    assert.equal(await inspect(heartbeatPath), signed.sample.timestamp);
    assert.ok(traffic.slice(mark).some(entry => entry.header && entry.authFrame && entry.credentialFrameMatchesHeader));
    assert.equal(blocked.length, 0);
  } finally { ledger.close(); await client.close(); }
});

test('authorization failures deny unauthenticated, wrong-environment and device identities', options, async () => {
  const sample = row(1, 511);
  for (const [user, attributes] of [[null, {}], [uid, { ...claims, environment: 'wrong-environment' }], [uid, { ...claims, device: true }]]) {
    const client = fixtureClient(user, attributes);
    try {
      await assert.rejects(sdk.set(sdk.ref(client.db, sensorPath + '/' + sample.reading_id), sample), /permission.denied/i);
      await assert.rejects(sdk.set(sdk.ref(client.db, heartbeatPath), new Date(NOW).toISOString()), /permission.denied/i);
    } finally { await client.close(); }
  }
  assert.equal(await inspect(sensorPath), null);
  assert.equal(await inspect(heartbeatPath), oldHeartbeat);
});

test('Rules deny Node 3 access, metadata changes, overwrite, deletion and excess fields', options, async () => {
  const client = fixtureClient();
  const sample = row(1, 512);
  try {
    const at = name => sdk.ref(client.db, name);
    await assert.rejects(sdk.set(at('sensor_reading/3/r_513_abcd'), row(3, 513)), /permission.denied/i);
    await assert.rejects(sdk.set(at('streetlight/3/last_seen'), sample.timestamp), /permission.denied/i);
    await assert.rejects(sdk.set(at('streetlight/1/status'), 'Active'), /permission.denied/i);
    await assert.rejects(sdk.get(at(sensorPath)), /permission.denied/i);
    await assert.rejects(sdk.set(at(sensorPath + '/' + sample.reading_id), { ...sample, extra: 1 }), /permission.denied/i);
    await assert.rejects(sdk.set(at(sensorPath + '/' + sample.reading_id), { ...sample, reading_id: 'r_1_bbbb' }), /permission.denied/i);
    await sdk.set(at(sensorPath + '/' + sample.reading_id), sample);
    await assert.rejects(sdk.set(at(sensorPath + '/' + sample.reading_id), { ...sample, current: 1 }), /permission.denied/i);
    await assert.rejects(sdk.remove(at(sensorPath + '/' + sample.reading_id)), /permission.denied/i);
    assert.deepEqual(await inspect(sensorPath + '/' + sample.reading_id), sample);
  } finally { await client.close(); }
});

test('duplicate requests retain one stable reading and never refresh the committed heartbeat', options, async () => {
  const client = fixtureClient();
  let now = NOW;
  const { engine, ledger } = outbox(client, path.join(sandbox, 'duplicates.sqlite'), () => now);
  const signed = request();
  const newer = new Date(NOW + 5_000).toISOString();
  try {
    assert.equal((await submit(engine, signed)).body.code, 'committed');
    await sdk.set(sdk.ref(client.db, heartbeatPath), newer);
    now += 86_400_000;
    const duplicate = await submit(engine, signed);
    assert.equal(duplicate.body.replay, true);
    assert.equal(await inspect(heartbeatPath), newer);
    assert.deepEqual(Object.keys(await inspect(sensorPath)), [signed.sample.reading_id]);
  } finally { ledger.close(); await client.close(); }
});

test('older or non-millisecond heartbeat writes are denied and an older sample still commits', options, async () => {
  const client = fixtureClient();
  const { engine, ledger } = outbox(client, path.join(sandbox, 'heartbeat.sqlite'));
  try {
    const newer = request();
    const older = request({ sample: row(1, 515, NOW - 1_000) });
    assert.equal((await submit(engine, newer)).body.code, 'committed');
    await assert.rejects(sdk.set(sdk.ref(client.db, heartbeatPath), older.sample.timestamp), /permission.denied/i);
    await assert.rejects(sdk.set(sdk.ref(client.db, heartbeatPath), '2026-11-19T00:00:00Z'), /permission.denied/i);
    assert.equal((await submit(engine, older)).body.code, 'committed');
    assert.equal(await inspect(heartbeatPath), newer.sample.timestamp);
  } finally { ledger.close(); await client.close(); }
});

test('permission refusal leaves pending work and a later authorized retry commits the same record', options, async () => {
  const denied = fixtureClient('wrong-service', claims);
  const allowed = fixtureClient();
  const file = path.join(sandbox, 'retry.sqlite');
  const signed = request();
  let now = NOW;
  const first = outbox(denied, file, () => now);
  try {
    assert.equal((await submit(first.engine, signed)).body.code, 'commit_not_confirmed');
    assert.equal(first.ledger.request(signed.meta.deviceId, signed.meta.requestId).state, 'PENDING');
    assert.equal(await inspect(sensorPath), null);
  } finally { first.ledger.close(); await denied.close(); }
  const reopened = outbox(allowed, file, () => now);
  try {
    now += 5_000;
    await reopened.engine.recoverPending();
    assert.equal((await submit(reopened.engine, signed)).body.code, 'committed');
    assert.deepEqual(Object.keys(await inspect(sensorPath)), [signed.sample.reading_id]);
  } finally { reopened.ledger.close(); await allowed.close(); }
});

for (const stopPoint of ['after_reading', 'after_heartbeat']) {
  test('interruption at ' + stopPoint + ' recovers without a second reading or a false receipt', options, async () => {
    const firstClient = fixtureClient();
    const file = path.join(sandbox, stopPoint + '.sqlite');
    const signed = request();
    const interrupted = outbox(firstClient, file);
    interrupted.engine.hook = stage => {
      if (stage === stopPoint) throw new Error('Synthetic interruption after confirmed SDK write');
    };
    try {
      assert.equal((await submit(interrupted.engine, signed)).body.code, 'commit_not_confirmed');
      assert.equal(interrupted.ledger.request(signed.meta.deviceId, signed.meta.requestId).state, 'PENDING');
      assert.deepEqual(await inspect(sensorPath + '/' + signed.sample.reading_id), signed.sample);
      const expectedHeartbeat = stopPoint === 'after_reading' ? oldHeartbeat : signed.sample.timestamp;
      assert.equal(await inspect(heartbeatPath), expectedHeartbeat);
    } finally { interrupted.ledger.close(); await firstClient.close(); }

    const secondClient = fixtureClient();
    const restarted = outbox(secondClient, file, () => NOW + 5_000);
    try {
      await restarted.engine.recoverPending();
      assert.equal((await submit(restarted.engine, signed)).body.code, 'committed');
      assert.deepEqual(Object.keys(await inspect(sensorPath)), [signed.sample.reading_id]);
      assert.equal(await inspect(heartbeatPath), signed.sample.timestamp);
    } finally { restarted.ledger.close(); await secondClient.close(); }
  });
}

test('two SDK clients racing an immutable reading cannot replace the winner', options, async () => {
  const first = fixtureClient();
  const second = fixtureClient();
  const sample = row(1, 516);
  const competing = { ...sample, current: 2, power_consumption: 24 };
  try {
    const results = await Promise.allSettled([
      storage(first.db).ensureReading('1', sample), storage(second.db).ensureReading('1', competing),
    ]);
    const winner = results.findIndex(result => result.status === 'fulfilled');
    assert.ok(winner >= 0);
    assert.equal(results[1 - winner].status, 'rejected');
    const saved = await inspect(sensorPath);
    assert.deepEqual(saved, { [sample.reading_id]: winner === 0 ? sample : competing });
  } finally { await first.close(); await second.close(); }
});

test('URL gate rejects fallback endpoints and query-carried tokens or session identifiers', options, () => {
  const base = 'ws://' + endpoint + '/.ws?ns=' + project + '&v=5';
  assert.equal(isAllowedWebSocket(new URL(base)), true);
  for (const key of ['auth', 'ac', 'd0', 'ls', 's']) {
    assert.equal(isAllowedWebSocket(new URL(base + '&' + key + '=test-only')), false);
  }
  assert.equal(isAllowedWebSocket(new URL(base.replace('/.ws', '/.lp'))), false);
  assert.equal(isAllowedWebSocket(new URL(base.replace(host, 'example.invalid'))), false);
});

test('pinned Auth SDK puts custom and refresh tokens in request bodies with fetch intercepted', options, async () => {
  const { initializeAuth, inMemoryPersistence, signInWithCustomToken, getIdToken } = load('firebase/auth');
  const apiIdentifier = 'test-only-public-api-identifier';
  const customToken = 'test-only-custom-token';
  const refreshToken = 'test-only-refresh-token';
  const idToken = createMockUserToken({ sub: uid, ...claims }, project);
  const requests = [];
  const app = initializeApp({ projectId: project, apiKey: apiIdentifier }, 'staging-auth-fixture');
  fetchOverride = async (destination, requestOptions) => {
    const url = new URL(destination);
    assert.equal(url.protocol, 'https:');
    assert.equal(requestOptions.method, 'POST');
    assert.deepEqual([...url.searchParams.keys()], ['key']);
    assert.equal(url.searchParams.get('key') === apiIdentifier, true);
    assert.ok(![customToken, refreshToken, idToken].some(token => url.href.includes(token)));
    if (url.host === 'identitytoolkit.googleapis.com' && url.pathname === '/v1/accounts:signInWithCustomToken') {
      assert.equal(JSON.parse(requestOptions.body).token === customToken, true);
      requests.push('exchange');
      return Response.json({ idToken, refreshToken, expiresIn: '3600', localId: uid });
    }
    if (url.host === 'identitytoolkit.googleapis.com' && url.pathname === '/v1/accounts:lookup') {
      assert.equal(JSON.parse(requestOptions.body).idToken === idToken, true);
      requests.push('lookup');
      return Response.json({ users: [{ localId: uid }] });
    }
    if (url.host === 'securetoken.googleapis.com' && url.pathname === '/v1/token') {
      const body = new URLSearchParams(requestOptions.body);
      assert.equal(body.get('grant_type'), 'refresh_token');
      assert.equal(body.get('refresh_token') === refreshToken, true);
      requests.push('refresh');
      return Response.json({ access_token: idToken, refresh_token: refreshToken, expires_in: '3600' });
    }
    throw new Error('Unexpected mocked Auth request');
  };
  try {
    const auth = initializeAuth(app, { persistence: inMemoryPersistence });
    const user = (await signInWithCustomToken(auth, customToken)).user;
    assert.equal((await getIdToken(user, true)) === idToken, true);
    assert.deepEqual(requests, ['exchange', 'lookup', 'refresh']);
    await assert.rejects(() => globalThis.fetch('https://example.invalid/v1/unexpected?key=' + apiIdentifier, { method: 'POST' }), /Unexpected mocked Auth request/);
  } finally {
    fetchOverride = null;
    await deleteApp(app);
  }
  assert.equal(blocked.length, 0);
  assert.throws(() => globalThis.fetch('https://example.invalid/'), /Offline HTTP destination or parameter rejected/);
  assert.equal(blocked.length, 1);
});
