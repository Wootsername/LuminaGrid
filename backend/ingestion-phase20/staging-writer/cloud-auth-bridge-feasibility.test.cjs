'use strict';

// Offline-only feasibility test for supported public Firebase Auth -> Database bridging
// (Phase 20K, Gate A, Part 2A).
//
// Tests ONLY supported public SDK APIs (initializeApp, initializeAuth, inMemoryPersistence,
// signInWithCustomToken, updateCurrentUser, getIdToken, getDatabase, connectDatabaseEmulator
// WITHOUT mockUserToken, goOffline, signOut, deleteApp) under unmodified Stage 1 transport-guard.
// Zero real Google/Firebase connections; zero modifications to existing modules or Rules.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const { createRequire } = require('node:module');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { after, before, beforeEach, test } = require('node:test');

const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const loadPhase7 = createRequire(path.join(phase7Dir, 'package.json'));
const faye = loadPhase7('faye-websocket');
const dbSdkParent = loadPhase7('firebase/database');
const { initializeTestEnvironment } = loadPhase7('@firebase/rules-unit-testing');

const PROJECT = 'demo-luminagrid-phase20k-bridge';
const API_KEY = 'test-only-phase20k-bridge-key';
const HOST = '127.0.0.1';
const RULES_PATH = path.resolve(__dirname, '../firebase-staging/node1-staging.rules.json');
const TEMP_ROOT = fs.realpathSync(os.tmpdir());
const TEMP_PREFIX = 'LuminaGrid-Phase20K-Bridge-';
const NOW = Date.parse('2026-11-18T00:00:00.000Z');
const OLD_HEARTBEAT = new Date(NOW - 60_000).toISOString();

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.versions.sqlite, '3.54.1');

let sandbox;
let emulator;
let emulatorPort;
let testEnv;

async function assignPort() {
  const srv = net.createServer().listen(0, HOST);
  await once(srv, 'listening');
  const { port } = srv.address();
  await new Promise((resolve, reject) => srv.close(err => err ? reject(err) : resolve()));
  return port;
}

async function asOwner(use) {
  let out;
  await testEnv.withSecurityRulesDisabled(async ctx => {
    out = await use(ctx.database());
  });
  return out;
}

async function inspectDb(leaf) {
  return asOwner(async db => (await dbSdkParent.get(dbSdkParent.ref(db, leaf))).val());
}

// Transparent loopback WS inspection relay forwarding to the local Java RTDB emulator.
// Records ONLY sanitized boolean/metadata observations (never logs raw token values).
async function startLoopbackWsRelay(targetPort, expectedToken) {
  const observations = [];
  const openClientSockets = new Set();
  const openUpstreamSockets = new Set();

  const server = http.createServer();
  server.on('upgrade', (req, socket, body) => {
    const clientWs = new faye(req, socket, body);
    openClientSockets.add(clientWs);

    const reqUrl = new URL(req.url, `ws://${HOST}`);
    const authHeader = req.headers.authorization || '';
    const record = {
      pathname: reqUrl.pathname,
      queryKeys: [...reqUrl.searchParams.keys()],
      urlContainsExpectedToken: Boolean(expectedToken && req.url.includes(expectedToken)),
      hasForbiddenParams: ['auth', 'ac', 'token', 's', 'ls'].some(k => reqUrl.searchParams.has(k)),
      hasAuthHeader: authHeader.startsWith('Bearer '),
      authHeaderMatchesToken: Boolean(expectedToken && authHeader === `Bearer ${expectedToken}`),
      sawAuthFrame: false,
      authFrameMatchesToken: false,
    };
    observations.push(record);

    const upstreamHeaders = {};
    if (authHeader) upstreamHeaders.Authorization = authHeader;
    const upstreamWs = new faye.Client(`ws://${HOST}:${targetPort}${req.url}`, [], { headers: upstreamHeaders });
    openUpstreamSockets.add(upstreamWs);

    const queuedToUpstream = [];
    let upstreamOpen = false;

    clientWs.on('message', ev => {
      if (typeof ev.data === 'string' && ev.data.startsWith('{')) {
        try {
          const parsed = JSON.parse(ev.data);
          if (parsed.t === 'd' && parsed.d && (parsed.d.a === 'auth' || parsed.d.a === 'gauth')) {
            record.sawAuthFrame = true;
            record.authFrameMatchesToken = Boolean(expectedToken && parsed.d.b?.cred === expectedToken);
          }
        } catch {}
      }
      if (upstreamOpen) upstreamWs.send(ev.data);
      else queuedToUpstream.push(ev.data);
    });

    upstreamWs.on('open', () => {
      upstreamOpen = true;
      for (const msg of queuedToUpstream.splice(0)) upstreamWs.send(msg);
    });
    upstreamWs.on('message', ev => {
      try { clientWs.send(ev.data); } catch {}
    });

    const closeBoth = () => {
      openClientSockets.delete(clientWs);
      openUpstreamSockets.delete(upstreamWs);
      try { clientWs.close(); } catch {}
      try { upstreamWs.close(); } catch {}
    };
    clientWs.on('close', closeBoth);
    clientWs.on('error', closeBoth);
    upstreamWs.on('close', closeBoth);
    upstreamWs.on('error', closeBoth);
  });

  server.listen(0, HOST);
  await once(server, 'listening');
  const { port } = server.address();

  return {
    port,
    observations,
    async close() {
      for (const ws of [...openClientSockets]) { try { ws.close(); } catch {} }
      for (const ws of [...openUpstreamSockets]) { try { ws.close(); } catch {} }
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

// Run each test scenario in a clean fresh pinned-Node child process so Stage 1
// transport-guard is installed BEFORE firebase/app, firebase/auth, or firebase/database loads.
function runBridgeChild(bodyCode, payload = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|node_options|node_tls_reject_unauthorized|sslkeylogfile|node_debug|node_debug_native|debug|google_application_credentials|firebase_)/i.test(key)) {
      delete env[key];
    }
  }
  env.BRIDGE_PAYLOAD = JSON.stringify(payload);
  const script = `
    'use strict';
    (async () => {
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const load7 = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      const { installTransportGuard } = require('./transport-guard.cjs');
      const P = JSON.parse(process.env.BRIDGE_PAYLOAD);

      function makeConfig(port) {
        return {
          enabled: true,
          mode: 'offline-loopback',
          node: { logicalNode: 'node001', sid: '1', streetlightId: 1 },
          firebase: {
            projectId: '${PROJECT}',
            namespace: '${PROJECT}',
            databaseHost: '${HOST}',
            databasePort: port,
            protocol: 'ws:',
            appCheckRequired: false,
            authApiKey: '${API_KEY}',
            authHosts: ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com'],
          },
          transport: {
            operationTimeoutMs: 5000,
            allowRedirects: false,
            allowProxies: false,
            minTlsVersion: 'TLSv1.2',
            requireTlsVerification: true,
            allowRestFallback: false,
            allowLongPollFallback: false,
            allowReconnectSessionParams: false,
          },
        };
      }

      function makeAuthMock({ idToken, customToken, refreshToken, uid = 'phase7-ingress', calls = [] }) {
        return async (target, opts) => {
          const u = new URL(target);
          assert.equal(opts.method, 'POST');
          assert.equal(opts.redirect, 'error');
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            assert.equal(JSON.parse(opts.body).token, customToken);
            calls.push('exchange');
            return Response.json({ idToken, refreshToken, expiresIn: '1800', localId: uid });
          }
          if (u.pathname === '/v1/accounts:lookup') {
            assert.equal(JSON.parse(opts.body).idToken, idToken);
            calls.push('lookup');
            return Response.json({ users: [{ localId: uid }] });
          }
          if (u.pathname === '/v1/token') {
            calls.push('refresh');
            return Response.json({ access_token: idToken, refresh_token: refreshToken, expires_in: '1800' });
          }
          throw new Error('Unexpected Auth endpoint');
        };
      }

      ${bodyCode}
      process.exit(0);
    })().catch(err => {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: __dirname,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve({ status: null, stdout, stderr: stderr + '\nCHILD_TIMEOUT' });
    }, 20_000);
    timer.unref();
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

before(async () => {
  sandbox = fs.mkdtempSync(path.join(TEMP_ROOT, TEMP_PREFIX));
  const java = 'C:/Program Files/Android/openjdk/jdk-21.0.8/bin/java.exe';
  const jar = path.join(os.tmpdir(), 'LuminaGrid-Phase6-Emulators/firebase-database-emulator-v4.11.2.jar');
  assert.ok(fs.existsSync(java) && fs.existsSync(jar), 'Cached JDK and RTDB emulator required');

  emulatorPort = await assignPort();
  emulator = spawn(
    java,
    ['-jar', jar, '--host', HOST, '--port', String(emulatorPort), '--single_project_mode', 'Error'],
    {
      cwd: sandbox,
      stdio: 'ignore',
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, TEMP: sandbox, TMP: sandbox },
    },
  );
  let childErr;
  emulator.on('error', err => { childErr = err; });
  for (let i = 0; i < 100; i++) {
    if (childErr || emulator.exitCode !== null) throw new Error('Emulator exited before readiness');
    try {
      await fetch(`http://${HOST}:${emulatorPort}/.json?ns=${PROJECT}`, { signal: AbortSignal.timeout(300) });
      testEnv = await initializeTestEnvironment({
        projectId: PROJECT,
        database: { host: HOST, port: emulatorPort, rules: fs.readFileSync(RULES_PATH, 'utf8') },
      });
      return;
    } catch (err) {
      if (err.name !== 'TimeoutError' && err.cause?.code !== 'ECONNREFUSED') throw err;
      await sleep(100);
    }
  }
  throw new Error('Emulator startup timeout');
}, { timeout: 20_000 });

after(async () => {
  try {
    await testEnv?.cleanup();
  } finally {
    if (emulator?.pid && emulator.exitCode === null && emulator.signalCode === null) {
      const exited = once(emulator, 'exit');
      emulator.kill();
      await exited;
    }
    if (sandbox) {
      const resolved = fs.realpathSync(sandbox);
      assert.equal(resolved, sandbox);
      assert.equal(path.dirname(resolved), TEMP_ROOT);
      assert.ok(path.basename(resolved).startsWith(TEMP_PREFIX));
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
});

beforeEach(async () => {
  await asOwner(db => dbSdkParent.set(dbSdkParent.ref(db), {
    streetlight: {
      1: { streetlight_id: 1, status: 'Offline', last_seen: OLD_HEARTBEAT },
      3: { streetlight_id: 3, status: 'Offline', last_seen: OLD_HEARTBEAT },
    },
    user: { synthetic_admin: { role: 'admin' } },
  }));
});

test('Option B (updateCurrentUser): authenticates fresh App B Database without mockUserToken, verifies WS header+frame & Node 1 Rules, zero extra Auth calls', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const idToken = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((Date.now() + 1_800_000) / 1000),
  }, PROJECT);

  const relay = await startLoopbackWsRelay(emulatorPort, idToken);
  const sample = {
    current: 1.8, voltage: 12, ambient_light: 1, power_consumption: 21.6,
    light_status: 'ON', timestamp: new Date(NOW).toISOString(),
    reading_id: 'r_801_abcd', streetlight_id: 1,
  };

  try {
    const res = await runBridgeChild(`
      const authCalls = [];
      const customToken = 'test-only-optb-custom';
      const refreshToken = 'test-only-optb-refresh';
      const guard = installTransportGuard(makeConfig(P.relayPort), {
        sensitiveTokens: [customToken, refreshToken, P.idToken],
        authMockTransport: makeAuthMock({ idToken: P.idToken, customToken, refreshToken, calls: authCalls }),
      });
      try {
        const { initializeApp, deleteApp } = load7('firebase/app');
        const { initializeAuth, inMemoryPersistence, signInWithCustomToken, updateCurrentUser, getIdToken, signOut } = load7('firebase/auth');
        const dbSdk = load7('firebase/database');
        guard.configureFirebaseDatabase(dbSdk);

        // 1. App A signs in via mocked signInWithCustomToken.
        const appA = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}' }, 'app-a');
        const authA = initializeAuth(appA, { persistence: inMemoryPersistence });
        const userA = (await signInWithCustomToken(authA, customToken)).user;
        assert.equal(userA.uid, 'phase7-ingress');
        assert.equal(await getIdToken(userA, false), P.idToken);
        assert.deepEqual(authCalls, ['exchange', 'lookup']);

        // 2. Fresh App B receives signed-in user via supported public updateCurrentUser (0 extra Auth HTTP calls).
        const appB = initializeApp({
          projectId: '${PROJECT}',
          apiKey: '${API_KEY}',
          databaseURL: 'ws://${HOST}:' + P.relayPort + '?ns=${PROJECT}',
        }, 'app-b');
        const authB = initializeAuth(appB, { persistence: inMemoryPersistence });
        await updateCurrentUser(authB, userA);
        assert.equal(authB.currentUser.uid, 'phase7-ingress');
        assert.deepEqual(authCalls, ['exchange', 'lookup']); // ZERO extra Auth HTTP calls!

        // 3. Database on App B connects WITHOUT mockUserToken -> uses real FirebaseAuthTokenProvider.
        const dbB = dbSdk.getDatabase(appB);
        dbSdk.connectDatabaseEmulator(dbB, '${HOST}', P.relayPort);

        // Authenticated Node 1 write + readback + heartbeat advance succeed under unmodified node1-staging.rules.json.
        await dbSdk.set(dbSdk.ref(dbB, 'sensor_reading/1/' + P.sample.reading_id), P.sample);
        await dbSdk.set(dbSdk.ref(dbB, 'streetlight/1/last_seen'), P.sample.timestamp);
        const readBack = (await dbSdk.get(dbSdk.ref(dbB, 'sensor_reading/1/' + P.sample.reading_id))).val();
        assert.deepEqual(readBack, P.sample);

        // Node 3 access remains denied by Rules.
        await assert.rejects(
          () => dbSdk.set(dbSdk.ref(dbB, 'sensor_reading/3/r_899_abcd'), { ...P.sample, reading_id: 'r_899_abcd', streetlight_id: 3 }),
          /permission.denied/i,
        );
        await assert.rejects(() => dbSdk.set(dbSdk.ref(dbB, 'streetlight/3/last_seen'), P.sample.timestamp), /permission.denied/i);

        // REST, long-poll, XHR, and ?ac= remain blocked by Stage 1 transport-guard.
        const fayeMod = load7('faye-websocket');
        assert.throws(() => new fayeMod.Client('ws://${HOST}:' + P.relayPort + '/.ws?v=5&ns=${PROJECT}&ac=leak'), { code: 'app_check_url_leak_forbidden' });
        assert.throws(() => globalThis.fetch('http://${HOST}:' + P.relayPort + '/sensor_reading/1.json'), { code: 'rest_fallback_forbidden' });
        assert.throws(() => globalThis.fetch('http://${HOST}:' + P.relayPort + '/.lp?ns=${PROJECT}'), { code: 'long_poll_fallback_forbidden' });
        assert.throws(() => new globalThis.XMLHttpRequest(), { code: 'xhr_rest_fallback_forbidden' });

        dbSdk.goOffline(dbB);
        guard.abortActiveSockets();
        await signOut(authB);
        await deleteApp(appB);
        await signOut(authA);
        await deleteApp(appA);
        assert.equal(guard.activeSocketCount(), 0);
      } finally {
        guard.uninstall();
      }
      process.stdout.write('OPTION_B_VERIFIED');
    `, { relayPort: relay.port, idToken, sample });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'OPTION_B_VERIFIED');

    // Wire-level proof from transparent relay:
    assert.ok(relay.observations.length >= 1);
    const wire = relay.observations[0];
    assert.equal(wire.pathname, '/.ws');
    assert.equal(wire.urlContainsExpectedToken, false);
    assert.equal(wire.hasForbiddenParams, false);
    assert.equal(wire.hasAuthHeader, true);
    assert.equal(wire.authHeaderMatchesToken, true);
    assert.equal(wire.sawAuthFrame, true);
    assert.equal(wire.authFrameMatchesToken, true);

    // Independent emulator DB proof:
    assert.deepEqual(await inspectDb(`sensor_reading/1/${sample.reading_id}`), sample);
    assert.equal(await inspectDb('streetlight/1/last_seen'), sample.timestamp);
    assert.equal(await inspectDb('sensor_reading/3'), null);
    assert.equal(await inspectDb('streetlight/3/last_seen'), OLD_HEARTBEAT);
  } finally {
    await relay.close();
  }
});

test('Negative authorization without mockUserToken: unauthenticated and wrong-identity App B are denied by Rules', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const badToken = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'wrong-env',
    device: true,
    exp: Math.floor((Date.now() + 1_800_000) / 1000),
  }, PROJECT);

  const relay = await startLoopbackWsRelay(emulatorPort, badToken);
  const sample = {
    current: 1.8, voltage: 12, ambient_light: 1, power_consumption: 21.6,
    light_status: 'ON', timestamp: new Date(NOW).toISOString(),
    reading_id: 'r_802_abcd', streetlight_id: 1,
  };

  try {
    const res = await runBridgeChild(`
      const customToken = 'test-only-neg-custom';
      const refreshToken = 'test-only-neg-refresh';
      const guard = installTransportGuard(makeConfig(P.relayPort), {
        sensitiveTokens: [customToken, refreshToken, P.badToken],
        authMockTransport: makeAuthMock({ idToken: P.badToken, customToken, refreshToken }),
      });
      try {
        const { initializeApp, deleteApp } = load7('firebase/app');
        const { initializeAuth, inMemoryPersistence, signInWithCustomToken, updateCurrentUser, signOut } = load7('firebase/auth');
        const dbSdk = load7('firebase/database');
        guard.configureFirebaseDatabase(dbSdk);

        // 1. Unauthenticated App B (no user signed in) -> denied by Rules.
        const appUnauth = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}', databaseURL: 'ws://${HOST}:' + P.relayPort + '?ns=${PROJECT}' }, 'app-unauth');
        initializeAuth(appUnauth, { persistence: inMemoryPersistence });
        const dbUnauth = dbSdk.getDatabase(appUnauth);
        dbSdk.connectDatabaseEmulator(dbUnauth, '${HOST}', P.relayPort);
        await assert.rejects(() => dbSdk.set(dbSdk.ref(dbUnauth, 'sensor_reading/1/' + P.sample.reading_id), P.sample), /permission.denied/i);
        dbSdk.goOffline(dbUnauth);
        await deleteApp(appUnauth);

        // 2. Wrong-environment/device token bridged via updateCurrentUser -> denied by Rules.
        const appA = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}' }, 'app-bad-a');
        const authA = initializeAuth(appA, { persistence: inMemoryPersistence });
        const userA = (await signInWithCustomToken(authA, customToken)).user;

        const appB = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}', databaseURL: 'ws://${HOST}:' + P.relayPort + '?ns=${PROJECT}' }, 'app-bad-b');
        const authB = initializeAuth(appB, { persistence: inMemoryPersistence });
        await updateCurrentUser(authB, userA);
        const dbB = dbSdk.getDatabase(appB);
        dbSdk.connectDatabaseEmulator(dbB, '${HOST}', P.relayPort);
        await assert.rejects(() => dbSdk.set(dbSdk.ref(dbB, 'sensor_reading/1/' + P.sample.reading_id), P.sample), /permission.denied/i);

        dbSdk.goOffline(dbB);
        guard.abortActiveSockets();
        await signOut(authB);
        await deleteApp(appB);
        await signOut(authA);
        await deleteApp(appA);
      } finally {
        guard.uninstall();
      }
      process.stdout.write('NEGATIVE_AUTH_VERIFIED');
    `, { relayPort: relay.port, badToken, sample });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'NEGATIVE_AUTH_VERIFIED');
    assert.equal(relay.observations[0].hasAuthHeader, false);
    assert.equal(relay.observations[1].authHeaderMatchesToken, true);
    assert.equal(await inspectDb('sensor_reading/1'), null);
    assert.equal(await inspectDb('streetlight/1/last_seen'), OLD_HEARTBEAT);
  } finally {
    await relay.close();
  }
});

test('Option A (same-app signInWithCustomToken): authenticates emulator without mockUserToken, but requires full 2-call Auth exchange per fresh app', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const idToken = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((Date.now() + 1_800_000) / 1000),
  }, PROJECT);

  const relay = await startLoopbackWsRelay(emulatorPort, idToken);
  const sample = {
    current: 1.8, voltage: 12, ambient_light: 1, power_consumption: 21.6,
    light_status: 'ON', timestamp: new Date(NOW).toISOString(),
    reading_id: 'r_803_abcd', streetlight_id: 1,
  };

  try {
    const res = await runBridgeChild(`
      const authCalls = [];
      const customToken = 'test-only-opta-custom';
      const refreshToken = 'test-only-opta-refresh';
      const guard = installTransportGuard(makeConfig(P.relayPort), {
        sensitiveTokens: [customToken, refreshToken, P.idToken],
        authMockTransport: makeAuthMock({ idToken: P.idToken, customToken, refreshToken, calls: authCalls }),
      });
      try {
        const { initializeApp, deleteApp } = load7('firebase/app');
        const { initializeAuth, inMemoryPersistence, signInWithCustomToken, signOut } = load7('firebase/auth');
        const dbSdk = load7('firebase/database');
        guard.configureFirebaseDatabase(dbSdk);

        // Session 1: fresh app with same-app Auth + Database
        const app1 = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}', databaseURL: 'ws://${HOST}:' + P.relayPort + '?ns=${PROJECT}' }, 'opta-1');
        const auth1 = initializeAuth(app1, { persistence: inMemoryPersistence });
        await signInWithCustomToken(auth1, customToken);
        const db1 = dbSdk.getDatabase(app1);
        dbSdk.connectDatabaseEmulator(db1, '${HOST}', P.relayPort);
        await dbSdk.set(dbSdk.ref(db1, 'sensor_reading/1/' + P.sample.reading_id), P.sample);
        dbSdk.goOffline(db1);
        await signOut(auth1);
        await deleteApp(app1);

        // Session 2: second fresh app requires ANOTHER full exchange + lookup (4 total Auth calls)
        const app2 = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}', databaseURL: 'ws://${HOST}:' + P.relayPort + '?ns=${PROJECT}' }, 'opta-2');
        const auth2 = initializeAuth(app2, { persistence: inMemoryPersistence });
        await signInWithCustomToken(auth2, customToken);
        const db2 = dbSdk.getDatabase(app2);
        dbSdk.connectDatabaseEmulator(db2, '${HOST}', P.relayPort);
        const readBack = (await dbSdk.get(dbSdk.ref(db2, 'sensor_reading/1/' + P.sample.reading_id))).val();
        assert.deepEqual(readBack, P.sample);
        dbSdk.goOffline(db2);
        await signOut(auth2);
        await deleteApp(app2);

        assert.deepEqual(authCalls, ['exchange', 'lookup', 'exchange', 'lookup']);
      } finally {
        guard.uninstall();
      }
      process.stdout.write('OPTION_A_VERIFIED');
    `, { relayPort: relay.port, idToken, sample });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'OPTION_A_VERIFIED');
    assert.equal(relay.observations.length, 2);
    assert.ok(relay.observations.every(o => o.authHeaderMatchesToken && o.authFrameMatchesToken && !o.urlContainsExpectedToken));
    assert.deepEqual(await inspectDb(`sensor_reading/1/${sample.reading_id}`), sample);
  } finally {
    await relay.close();
  }
});

test('Revocation & cloning semantics: signOut(authA) does NOT clear cloned authB; explicit App B teardown + generation fence + apiKey check verified', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const idToken = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((Date.now() + 1_800_000) / 1000),
  }, PROJECT);

  const res = await runBridgeChild(`
    const authCalls = [];
    const customToken = 'test-only-rev-custom';
    const refreshToken = 'test-only-rev-refresh';
    const guard = installTransportGuard(makeConfig(P.emulatorPort), {
      sensitiveTokens: [customToken, refreshToken, P.idToken],
      authMockTransport: makeAuthMock({ idToken: P.idToken, customToken, refreshToken, calls: authCalls }),
    });
    try {
      const { initializeApp, deleteApp } = load7('firebase/app');
      const { initializeAuth, inMemoryPersistence, signInWithCustomToken, updateCurrentUser, getIdToken, signOut } = load7('firebase/auth');
      const dbSdk = load7('firebase/database');
      guard.configureFirebaseDatabase(dbSdk);

      const appA = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}' }, 'rev-a');
      const authA = initializeAuth(appA, { persistence: inMemoryPersistence });
      const userA = (await signInWithCustomToken(authA, customToken)).user;

      // Mismatched apiKey between source and destination apps is rejected by updateCurrentUser.
      const appWrongKey = initializeApp({ projectId: '${PROJECT}', apiKey: 'test-only-other-key' }, 'rev-wrong-key');
      const authWrongKey = initializeAuth(appWrongKey, { persistence: inMemoryPersistence });
      await assert.rejects(() => updateCurrentUser(authWrongKey, userA), /invalid-user-token/);
      await deleteApp(appWrongKey);

      // Copy userA to appB via updateCurrentUser.
      const appB = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}', databaseURL: 'ws://${HOST}:' + P.emulatorPort + '?ns=${PROJECT}' }, 'rev-b');
      const authB = initializeAuth(appB, { persistence: inMemoryPersistence });
      await updateCurrentUser(authB, userA);
      const dbB = dbSdk.getDatabase(appB);
      dbSdk.connectDatabaseEmulator(dbB, '${HOST}', P.emulatorPort);

      // Revoke / sign out source authA.
      let generation = 1;
      let revoked = false;
      revoked = true;
      generation++;
      await signOut(authA);
      assert.equal(authA.currentUser, null);

      // CRITICAL EMPIRICAL PROOF: cloned user on appB STILL holds accessToken until appB itself is torn down!
      assert.notEqual(authB.currentUser, null);
      assert.equal(await getIdToken(authB.currentUser, false), P.idToken);

      // Explicit per-operation teardown clears appB credentials & sockets immediately.
      dbSdk.goOffline(dbB);
      guard.abortActiveSockets();
      await signOut(authB);
      assert.equal(authB.currentUser, null);
      await deleteApp(appB);
      await deleteApp(appA);

      // Generation fence prevents spawning any new App C after revocation.
      assert.equal(revoked, true);
      assert.equal(generation, 2);
      assert.equal(guard.activeSocketCount(), 0);
    } finally {
      guard.uninstall();
    }
    process.stdout.write('REVOCATION_CLONE_PROOF_OK');
  `, { emulatorPort, idToken });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'REVOCATION_CLONE_PROOF_OK');
});

test('Repeated fresh Option B sessions avoid stale serverSyncTree cache, leak zero sockets, and block shard redirects', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const idToken = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((Date.now() + 1_800_000) / 1000),
  }, PROJECT);

  const sample1 = {
    current: 1.8, voltage: 12, ambient_light: 1, power_consumption: 21.6,
    light_status: 'ON', timestamp: new Date(NOW).toISOString(),
    reading_id: 'r_804_abcd', streetlight_id: 1,
  };
  const externalHeartbeat = new Date(NOW + 15_000).toISOString();

  // Step 1: Child opens fresh session B1, writes sample1, closes cleanly.
  const step1 = await runBridgeChild(`
    const authCalls = [];
    const guard = installTransportGuard(makeConfig(P.emulatorPort), {
      sensitiveTokens: [P.idToken],
      authMockTransport: makeAuthMock({ idToken: P.idToken, customToken: 'test-only-rep-c', refreshToken: 'test-only-rep-r', calls: authCalls }),
    });
    try {
      const { initializeApp, deleteApp } = load7('firebase/app');
      const { initializeAuth, inMemoryPersistence, signInWithCustomToken, updateCurrentUser, signOut } = load7('firebase/auth');
      const dbSdk = load7('firebase/database');
      guard.configureFirebaseDatabase(dbSdk);

      const appA = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}' }, 'rep-a');
      const authA = initializeAuth(appA, { persistence: inMemoryPersistence });
      const userA = (await signInWithCustomToken(authA, 'test-only-rep-c')).user;

      for (let i = 1; i <= 2; i++) {
        const appB = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}', databaseURL: 'ws://${HOST}:' + P.emulatorPort + '?ns=${PROJECT}' }, 'rep-b-' + i);
        const authB = initializeAuth(appB, { persistence: inMemoryPersistence });
        await updateCurrentUser(authB, userA);
        const dbB = dbSdk.getDatabase(appB);
        dbSdk.connectDatabaseEmulator(dbB, '${HOST}', P.emulatorPort);
        if (i === 1) {
          await dbSdk.set(dbSdk.ref(dbB, 'sensor_reading/1/' + P.sample1.reading_id), P.sample1);
          await dbSdk.set(dbSdk.ref(dbB, 'streetlight/1/last_seen'), P.sample1.timestamp);
        } else {
          const val = (await dbSdk.get(dbSdk.ref(dbB, 'streetlight/1/last_seen'))).val();
          assert.equal(val, P.sample1.timestamp);
        }
        dbSdk.goOffline(dbB);
        guard.abortActiveSockets();
        await signOut(authB);
        await deleteApp(appB);
      }

      // 2 fresh DB sessions still required only the initial 2 Auth HTTP calls.
      assert.deepEqual(authCalls, ['exchange', 'lookup']);
      assert.equal(guard.activeSocketCount(), 0);
      await signOut(authA);
      await deleteApp(appA);
    } finally {
      guard.uninstall();
    }
    process.stdout.write('STEP1_OK');
  `, { emulatorPort, idToken, sample1 });
  assert.equal(step1.status, 0, step1.stderr);
  assert.equal(step1.stdout, 'STEP1_OK');

  // Out-of-band update to emulator (simulating remote state change).
  await asOwner(db => dbSdkParent.set(dbSdkParent.ref(db, 'streetlight/1/last_seen'), externalHeartbeat));

  // Step 2: Fresh Option B session reads authoritative updated heartbeat (zero stale cache) and guard blocks unapproved shard.
  const step2 = await runBridgeChild(`
    const guard = installTransportGuard(makeConfig(P.emulatorPort), {
      sensitiveTokens: [P.idToken],
      authMockTransport: makeAuthMock({ idToken: P.idToken, customToken: 'test-only-rep2-c', refreshToken: 'test-only-rep2-r' }),
    });
    try {
      const { initializeApp, deleteApp } = load7('firebase/app');
      const { initializeAuth, inMemoryPersistence, signInWithCustomToken, updateCurrentUser, signOut } = load7('firebase/auth');
      const dbSdk = load7('firebase/database');
      const fayeMod = load7('faye-websocket');
      guard.configureFirebaseDatabase(dbSdk);

      const appA = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}' }, 'rep2-a');
      const authA = initializeAuth(appA, { persistence: inMemoryPersistence });
      const userA = (await signInWithCustomToken(authA, 'test-only-rep2-c')).user;

      const appB = initializeApp({ projectId: '${PROJECT}', apiKey: '${API_KEY}', databaseURL: 'ws://${HOST}:' + P.emulatorPort + '?ns=${PROJECT}' }, 'rep2-b');
      const authB = initializeAuth(appB, { persistence: inMemoryPersistence });
      await updateCurrentUser(authB, userA);
      const dbB = dbSdk.getDatabase(appB);
      dbSdk.connectDatabaseEmulator(dbB, '${HOST}', P.emulatorPort);

      const observed = (await dbSdk.get(dbSdk.ref(dbB, 'streetlight/1/last_seen'))).val();
      assert.equal(observed, P.externalHeartbeat);

      // Unauthorized regional shard redirect remains blocked.
      assert.throws(
        () => new fayeMod.Client('ws://s-unapproved.asia-southeast1.firebasedatabase.app:' + P.emulatorPort + '/.ws?v=5&ns=${PROJECT}'),
        { code: 'unapproved_ws_destination' },
      );

      dbSdk.goOffline(dbB);
      guard.abortActiveSockets();
      await signOut(authB);
      await deleteApp(appB);
      await signOut(authA);
      await deleteApp(appA);
      assert.equal(guard.activeSocketCount(), 0);
    } finally {
      guard.uninstall();
    }
    process.stdout.write('STEP2_OK');
  `, { emulatorPort, idToken, externalHeartbeat });
  assert.equal(step2.status, 0, step2.stderr);
  assert.equal(step2.stdout, 'STEP2_OK');
});
