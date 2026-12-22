'use strict';

// Offline-only integration & revocation safety suite for Phase 20K Gate A Part 2B1.
// Covers all 18 required scenarios for opt-in Option B (updateCurrentUser) Auth-to-Database
// bridging in auth-session.cjs and wss-adapter.cjs without mockUserToken.
//
// Uses pinned Node.js 24.22.3, SQLite 3.54.1, pinned Firebase SDKs, cached loopback Java
// RTDB emulator, unmodified node1-staging.rules.json, Phase 7 Engine + Ledger, and
// unmodified Stage 1 config.cjs / transport-guard.cjs.
// Zero real Firebase/Google connections; realStagingPermitted remains false.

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

const PROJECT = 'demo-luminagrid-phase20k-part2b1';
const API_KEY = 'test-only-phase20k-part2b1-key';
const HOST = '127.0.0.1';
const RULES_PATH = path.resolve(__dirname, '../firebase-staging/node1-staging.rules.json');
const TEMP_ROOT = fs.realpathSync(os.tmpdir());
const TEMP_PREFIX = 'LuminaGrid-Phase20K-Part2B1-';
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

// Transparent loopback WS inspection relay forwarding to the cached Java RTDB emulator.
// Records ONLY sanitized metadata/booleans (never logs raw token values).
async function startLoopbackWsRelay(targetPort, expectedTokens = []) {
  const tokenMap = new Map(expectedTokens.map((tok, i) => [tok, `token_${i + 1}`]));
  const observations = [];
  const openClientSockets = new Set();
  const openUpstreamSockets = new Set();

  const server = http.createServer();
  server.on('upgrade', (req, socket, body) => {
    const clientWs = new faye(req, socket, body);
    openClientSockets.add(clientWs);

    const reqUrl = new URL(req.url, `ws://${HOST}`);
    const authHeader = req.headers.authorization || '';
    const bearerValue = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const record = {
      pathname: reqUrl.pathname,
      queryKeys: [...reqUrl.searchParams.keys()],
      urlContainsAnyToken: expectedTokens.some(t => t && req.url.includes(t)),
      hasForbiddenParams: ['auth', 'ac', 'token', 'id_token', 'access_token', 'refresh_token', 's', 'ls'].some(
        k => reqUrl.searchParams.has(k),
      ),
      hasAuthHeader: authHeader.startsWith('Bearer '),
      headerTokenTag: tokenMap.get(bearerValue) || null,
      sawAuthFrame: false,
      authFrameTokenTag: null,
      mutationActions: [],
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
          if (parsed.t === 'd' && parsed.d) {
            if (parsed.d.a === 'auth' || parsed.d.a === 'gauth') {
              record.sawAuthFrame = true;
              record.authFrameTokenTag = tokenMap.get(parsed.d.b?.cred) || null;
            }
            if (parsed.d.a === 'p' || parsed.d.a === 'm') {
              record.mutationActions.push(parsed.d.a);
            }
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

// Local controlled stalling WS server for deterministic revocation-during-stall
// and late-SDK-ack tests (zero external networking).
async function startStallingRtdbServer({ sendLateOkAfterMs = null } = {}) {
  const openSockets = new Set();
  const events = { upgrades: 0, authFrames: 0, putFrames: 0, closes: 0, lateOkSent: false };
  let onPutArrived;
  const putArrived = new Promise(resolve => { onPutArrived = resolve; });

  const server = http.createServer();
  server.on('upgrade', (req, socket, body) => {
    events.upgrades++;
    const ws = new faye(req, socket, body);
    openSockets.add(ws);

    // Send standard RTDB handshake frame so SDK authenticates and submits the transaction.
    ws.send(JSON.stringify({
      t: 'c',
      d: { t: 'h', d: { ts: Date.now(), v: '5', h: HOST, s: 'stall-test' } },
    }));

    ws.on('message', ev => {
      if (typeof ev.data !== 'string' || !ev.data.startsWith('{')) return;
      let parsed;
      try { parsed = JSON.parse(ev.data); } catch { return; }
      if (parsed.t !== 'd' || !parsed.d) return;
      const { r, a, b } = parsed.d;
      if (a === 'auth' || a === 'gauth') {
        events.authFrames++;
        ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: { auth: { uid: 'phase7-ingress' } } } } }));
      } else if (a === 'q' || a === 'g') {
        // Return null snapshot so runTransaction advances to submitting 'p' mutation.
        ws.send(JSON.stringify({ t: 'd', d: { b: { p: b.p, d: null }, a: 'd' } }));
        ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: {} } } }));
      } else if (a === 'p') {
        events.putFrames++;
        onPutArrived();
        if (sendLateOkAfterMs !== null) {
          const t = setTimeout(() => {
            if (openSockets.has(ws)) {
              events.lateOkSent = true;
              try {
                ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: '' } } }));
              } catch {}
            }
          }, sendLateOkAfterMs);
          t.unref();
        }
        // Intentionally stall without acking 'p' immediately!
      }
    });

    ws.on('close', () => {
      events.closes++;
      openSockets.delete(ws);
    });
    ws.on('error', () => {
      openSockets.delete(ws);
    });
  });

  server.listen(0, HOST);
  await once(server, 'listening');
  const { port } = server.address();

  return {
    port,
    events,
    putArrived,
    async close() {
      for (const ws of [...openSockets]) { try { ws.close(); } catch {} }
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function runBridgeIntegrationChild(bodyCode, payload = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|node_options|node_tls_reject_unauthorized|sslkeylogfile|node_debug|node_debug_native|debug|google_application_credentials|firebase_)/i.test(key)) {
      delete env[key];
    }
  }
  env.PART2B1_PAYLOAD = JSON.stringify(payload);
  const script = `
    'use strict';
    (async () => {
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const load7 = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      const { createMockUserToken } = load7('@firebase/util');
      const { Ledger } = require('../../ingestion-phase7/src/ledger.cjs');
      const { Engine } = require('../../ingestion-phase7/src/engine.cjs');
      const { StorageFault } = require('../../ingestion-phase7/src/firebase-adapter.cjs');
      const { NOW, row, request, fixture } = require('../../ingestion-phase7/test/helpers.cjs');
      const { createOfflineAuthSession, DEFAULT_BRIDGE_REFRESH_MARGIN_MS, SDK_INTERNAL_REFRESH_THRESHOLD_MS } = require('./auth-session.cjs');
      const { createOfflineWssAdapter, AUTH_BRIDGE_MODES } = require('./wss-adapter.cjs');
      const P = JSON.parse(process.env.PART2B1_PAYLOAD);

      function makeConfig(overrides = {}) {
        return {
          enabled: true,
          mode: 'offline-loopback',
          node: { logicalNode: 'node001', sid: '1', streetlightId: 1, ...(overrides.node || {}) },
          firebase: {
            projectId: '${PROJECT}',
            namespace: '${PROJECT}',
            databaseHost: '${HOST}',
            databasePort: P.port,
            protocol: 'ws:',
            appCheckRequired: false,
            authApiKey: '${API_KEY}',
            authHosts: ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com'],
            ...(overrides.firebase || {}),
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
            ...(overrides.transport || {}),
          },
          ...('enabled' in overrides ? { enabled: overrides.enabled } : {}),
        };
      }

      function makeAuthHarness({
        tokens,
        customToken = 'test-only-p2b1-custom',
        refreshToken = 'test-only-p2b1-refresh',
        calls = [],
        authUrls = [],
        clockFn,
      }) {
        let tokenIdx = 0;
        const firstToken = tokens[0];
        return {
          customToken,
          refreshToken,
          clock: clockFn || (() => Date.now()),
          getCustomToken: async () => customToken,
          verifyToken: async lease => ({ verified: tokens.includes(lease.token), trustLevel: 'mocked-offline-assertion' }),
          authMockTransport: async (target, opts) => {
            authUrls.push(target);
            const u = new URL(target);
            assert.equal(opts.method, 'POST');
            assert.equal(opts.redirect, 'error');
            if (u.pathname === '/v1/accounts:signInWithCustomToken') {
              assert.equal(JSON.parse(opts.body).token, customToken);
              calls.push('exchange');
              return Response.json({ idToken: firstToken, refreshToken, expiresIn: '1800', localId: 'phase7-ingress' });
            }
            if (u.pathname === '/v1/accounts:lookup') {
              calls.push('lookup');
              return Response.json({ users: [{ localId: 'phase7-ingress' }] });
            }
            if (u.pathname === '/v1/token') {
              calls.push('refresh');
              tokenIdx = Math.min(tokenIdx + 1, tokens.length - 1);
              return Response.json({ access_token: tokens[tokenIdx], refresh_token: refreshToken, expires_in: '1800' });
            }
            throw new Error('Unexpected Auth endpoint: ' + u.pathname);
          },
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
    }, 25_000);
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

test('Scenarios 1-7, 9, 17: Option B adapter authenticates via updateCurrentUser without mockUserToken, verifies WS header+frame & Node 1 commit, zero extra Auth calls, clean teardown', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const wallNow = Date.now();
  const token1 = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((wallNow + 1_800_000) / 1000),
  }, PROJECT);

  const relay = await startLoopbackWsRelay(emulatorPort, [token1]);
  const ledgerFile = path.join(sandbox, 's1-7-9.sqlite');

  try {
    const res = await runBridgeIntegrationChild(`
      const authCalls = [];
      const authUrls = [];
      const logs = [];
      const teardownSteps = [];
      const harness = makeAuthHarness({ tokens: [P.token1], calls: authCalls, authUrls, clockFn: () => P.wallNow });

      const adapter = createOfflineWssAdapter(makeConfig(), {
        ...harness,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        logger: ev => logs.push(ev),
        onTeardownStep: step => teardownSteps.push(step),
      });
      const ledger = new Ledger(P.ledgerFile);
      fixture.provision(ledger);
      const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });

      try {
        // Verify trustBoundary stays strictly offline/unverified.
        assert.equal(adapter.authBridgeMode, 'update-current-user');
        assert.equal(adapter.trustBoundary.realStagingPermitted, false);
        assert.equal(adapter.trustBoundary.cryptographicVerification, false);
        assert.equal(adapter.trustBoundary.genuineGoogleKeys, false);
        assert.equal(adapter.trustBoundary.revocationChecked, false);
        assert.equal(adapter.authSession.refreshMarginMs, DEFAULT_BRIDGE_REFRESH_MARGIN_MS);

        // Submit 2 distinct Node 1 readings -> triggers 4 fresh App B sessions (2 readings + 2 heartbeats).
        const req1 = request({ sample: row(1, 901, NOW) });
        const out1 = await engine.submit(req1.meta, req1.raw);
        assert.equal(out1.status, 200);
        assert.equal(out1.body.code, 'committed');

        const req2 = request({ sample: row(1, 902, NOW + 5_000) });
        const out2 = await engine.submit(req2.meta, req2.raw);
        assert.equal(out2.status, 200);
        assert.equal(out2.body.code, 'committed');

        // Scenario 9: 4 fresh App B Database sessions required ONLY the initial 2 Auth HTTP calls!
        assert.deepEqual(authCalls, ['exchange', 'lookup']);

        // Scenario 17: all sessions/clones/sockets closed cleanly.
        const diag = adapter.diagnostics();
        assert.equal(diag.sessionsOpened, 4);
        assert.equal(diag.sessionsClosed, 4);
        assert.equal(diag.activeCloneCount, 0);
        assert.equal(diag.bridge.clonesCreated, 4);
        assert.equal(diag.bridge.clonesClosed, 4);
        assert.equal(adapter.guard.activeSocketCount(), 0);
        assert.equal(adapter.guard.stats().wsBlocked, 0);
        assert.equal(adapter.guard.stats().httpBlocked, 0);

        // Strict teardown ordering verified on every session.
        assert.deepEqual(teardownSteps.slice(0, 4), ['goOffline', 'abortActiveSockets', 'signOut', 'deleteApp']);

        // Scenario 6: zero tokens in Auth URLs or sanitized logs.
        const serializedLogs = JSON.stringify(logs);
        for (const secret of [harness.customToken, harness.refreshToken, P.token1]) {
          assert.ok(!serializedLogs.includes(secret));
          assert.ok(authUrls.every(u => !u.includes(secret)));
        }
      } finally {
        ledger.close();
        await adapter.close();
      }
      assert.equal(adapter.isClosed(), true);
      assert.equal(adapter.guard.isInstalled(), false);
      process.stdout.write('SCENARIOS_1_7_9_17_OK');
    `, { port: relay.port, token1, wallNow, ledgerFile });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'SCENARIOS_1_7_9_17_OK');

    // Scenario 5 & 6: Wire-level proof on every WS connection to emulator.
    assert.equal(relay.observations.length, 4);
    for (const obs of relay.observations) {
      assert.equal(obs.pathname, '/.ws');
      assert.equal(obs.urlContainsAnyToken, false);
      assert.equal(obs.hasForbiddenParams, false);
      assert.equal(obs.hasAuthHeader, true);
      assert.equal(obs.headerTokenTag, 'token_1');
      assert.equal(obs.sawAuthFrame, true);
      assert.equal(obs.authFrameTokenTag, 'token_1');
    }

    // Scenario 7: Independent emulator DB proof.
    assert.equal((await inspectDb('sensor_reading/1/r_901_abcd')).streetlight_id, 1);
    assert.equal((await inspectDb('sensor_reading/1/r_902_abcd')).streetlight_id, 1);
    assert.equal(await inspectDb('streetlight/1/last_seen'), new Date(NOW + 5_000).toISOString());
    assert.equal(await inspectDb('sensor_reading/3'), null);
    assert.equal(await inspectDb('streetlight/3/last_seen'), OLD_HEARTBEAT);
  } finally {
    await relay.close();
  }
});

test('Scenario 3, 4 & 16: Database uses real FirebaseAuthTokenProvider (no mockUserToken), ProactiveRefresh is active then stopped by signOut BEFORE deleteApp, and cleanup stays bounded on hanging SDK promises', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const wallNow = Date.now();
  const token1 = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((wallNow + 1_800_000) / 1000),
  }, PROJECT);

  const res = await runBridgeIntegrationChild(`
    const authCalls = [];
    const steps = [];
    const harness = makeAuthHarness({ tokens: [P.token1], calls: authCalls, clockFn: () => P.wallNow });

    const session = createOfflineAuthSession(makeConfig(), {
      ...harness,
      enableAppBridge: true,
    });
    const dbSdk = load7('firebase/database');
    session.guard.configureFirebaseDatabase(dbSdk);

    try {
      const bridged = await session.createBridgedSession({
        databaseURL: 'ws://${HOST}:' + P.port + '?ns=${PROJECT}',
        onTeardownStep: step => steps.push(step),
      });
      const clonedUser = bridged.auth.currentUser;
      assert.ok(clonedUser && clonedUser.uid === 'phase7-ingress');

      // Attach Database B strictly AFTER Auth B and connect WITHOUT mockUserToken.
      const dbB = dbSdk.getDatabase(bridged.app);
      bridged.attachDatabase(dbB, dbSdk);
      dbSdk.connectDatabaseEmulator(dbB, '${HOST}', P.port);

      // Scenario 3 & 4: Prove Database B uses real FirebaseAuthTokenProvider (NOT EmulatorTokenProvider).
      assert.equal(dbB._repo.authTokenProvider_.constructor.name, 'FirebaseAuthTokenProvider');

      // Execute a real read so AuthInterop listener registers and starts ProactiveRefresh.
      const snap = await dbSdk.get(dbSdk.ref(dbB, 'streetlight/1/last_seen'));
      assert.equal(snap.val(), P.oldHeartbeat);
      assert.equal(clonedUser.proactiveRefresh.isRunning, true);

      // Scenario 16: Teardown runs goOffline -> abortActiveSockets -> signOut -> deleteApp;
      // verify ProactiveRefresh stopped by signOut BEFORE deleteApp!
      let stoppedBeforeDelete = false;
      let userClearedBeforeDelete = false;
      await bridged.teardown({
        onStep: step => {
          steps.push(step);
          if (step === 'signOut') {
            stoppedBeforeDelete = clonedUser.proactiveRefresh.isRunning === false;
            userClearedBeforeDelete = bridged.auth.currentUser === null;
          }
        },
      });
      assert.deepEqual(steps, ['goOffline', 'abortActiveSockets', 'signOut', 'deleteApp']);
      assert.equal(stoppedBeforeDelete, true);
      assert.equal(userClearedBeforeDelete, true);
      assert.equal(session.bridgeDiagnostics().proactiveRefreshesStopped, 1);
      assert.equal(session.activeCloneCount(), 0);
      assert.deepEqual(authCalls, ['exchange', 'lookup']);

      // Verify cleanup stays strictly bounded even if an SDK signOut promise never settles.
      const hangingClone = await session.createBridgedSession({
        databaseURL: 'ws://${HOST}:' + P.port + '?ns=${PROJECT}',
      });
      hangingClone.auth.operations = new Promise(() => {});
      const tHang = Date.now();
      await hangingClone.teardown();
      const hangElapsed = Date.now() - tHang;
      assert.ok(hangElapsed < 1200, 'Expected bounded cleanup on hanging SDK signOut, got ' + hangElapsed);
      assert.equal(session.activeCloneCount(), 0);
    } finally {
      await session.close();
    }
    process.stdout.write('SCENARIOS_3_4_16_OK');
  `, { port: emulatorPort, token1, wallNow, oldHeartbeat: OLD_HEARTBEAT });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'SCENARIOS_3_4_16_OK');
});

test('Scenario 8: Node 3 cross-node operations and wrong-identity bridged tokens are denied', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const wallNow = Date.now();
  const validToken = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((wallNow + 1_800_000) / 1000),
  }, PROJECT);
  const wrongEnvToken = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'wrong-env',
    exp: Math.floor((wallNow + 1_800_000) / 1000),
  }, PROJECT);

  // Part A: Adapter + Rules deny Node 3 under Option B.
  const resNode3 = await runBridgeIntegrationChild(`
    const harness = makeAuthHarness({ tokens: [P.validToken], clockFn: () => P.wallNow });
    const adapter = createOfflineWssAdapter(makeConfig(), {
      ...harness,
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
    });
    try {
      const node3Sample = row(3, 903, NOW);
      await assert.rejects(() => adapter.ensureReading('3', node3Sample), e => e instanceof StorageFault && e.kind === 'conflict');
      await assert.rejects(() => adapter.ensureReading('1', node3Sample), e => e instanceof StorageFault && e.kind === 'conflict');
      await assert.rejects(() => adapter.ensureHeartbeat('3', new Date(NOW).toISOString()), e => e instanceof StorageFault && e.kind === 'conflict');

      // Direct bridged session attempting Node 3 write against emulator is also rejected by Rules.
      const dbSdk = load7('firebase/database');
      const bridged = await adapter.authSession.createBridgedSession({
        databaseURL: 'ws://${HOST}:' + P.port + '?ns=${PROJECT}',
      });
      try {
        const dbB = dbSdk.getDatabase(bridged.app);
        bridged.attachDatabase(dbB, dbSdk);
        dbSdk.connectDatabaseEmulator(dbB, '${HOST}', P.port);
        await assert.rejects(
          () => dbSdk.set(dbSdk.ref(dbB, 'sensor_reading/3/r_903_abcd'), node3Sample),
          /permission.denied/i,
        );
      } finally {
        await bridged.teardown();
      }
      assert.equal(adapter.authSession.activeCloneCount(), 0);
    } finally {
      await adapter.close();
    }
    process.stdout.write('NODE3_DENIED_OK');
  `, { port: emulatorPort, validToken, wallNow });
  assert.equal(resNode3.status, 0, resNode3.stderr);
  assert.equal(resNode3.stdout, 'NODE3_DENIED_OK');

  // Part B: Wrong-environment identity rejected fail-closed by auth-session before any emulator write.
  const resWrongEnv = await runBridgeIntegrationChild(`
    const harness = makeAuthHarness({ tokens: [P.wrongEnvToken], clockFn: () => P.wallNow });
    const adapter = createOfflineWssAdapter(makeConfig(), {
      ...harness,
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
    });
    try {
      await assert.rejects(
        () => adapter.ensureReading('1', row(1, 904, NOW)),
        e => e instanceof StorageFault && e.kind === 'credentials',
      );
      assert.equal(adapter.guard.stats().wsAllowed, 0);
      assert.equal(adapter.authSession.activeCloneCount(), 0);
    } finally {
      await adapter.close();
    }
    process.stdout.write('WRONG_ENV_DENIED_OK');
  `, { port: emulatorPort, wrongEnvToken, wallNow });
  assert.equal(resWrongEnv.status, 0, resWrongEnv.stderr);
  assert.equal(resWrongEnv.stdout, 'WRONG_ENV_DENIED_OK');

  assert.equal(await inspectDb('sensor_reading/1'), null);
  assert.equal(await inspectDb('sensor_reading/3'), null);
  assert.equal(await inspectDb('streetlight/3/last_seen'), OLD_HEARTBEAT);
});

test('Scenario 10 & 11: Active clone created before revocation is explicitly torn down; revocation during cloning (before_clone and after_clone) prevents operation dispatch', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const wallNow = Date.now();
  const token1 = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((wallNow + 1_800_000) / 1000),
  }, PROJECT);

  // Scenario 10: Clone created BEFORE source revocation is tracked and explicitly torn down on revoke().
  const res10 = await runBridgeIntegrationChild(`
    const steps = [];
    const harness = makeAuthHarness({ tokens: [P.token1], clockFn: () => P.wallNow });
    const session = createOfflineAuthSession(makeConfig(), { ...harness, enableAppBridge: true });
    const dbSdk = load7('firebase/database');
    session.guard.configureFirebaseDatabase(dbSdk);

    try {
      const bridged = await session.createBridgedSession({
        databaseURL: 'ws://${HOST}:' + P.port + '?ns=${PROJECT}',
        onTeardownStep: step => steps.push(step),
      });
      const dbB = dbSdk.getDatabase(bridged.app);
      bridged.attachDatabase(dbB, dbSdk);
      dbSdk.connectDatabaseEmulator(dbB, '${HOST}', P.port);

      // Confirm live connection works before revocation.
      assert.equal((await dbSdk.get(dbSdk.ref(dbB, 'streetlight/1/last_seen'))).val(), P.oldHeartbeat);
      assert.equal(session.activeCloneCount(), 1);
      assert.notEqual(bridged.auth.currentUser, null);

      let revokeCallbackFired = false;
      bridged.onRevoke(() => { revokeCallbackFired = true; });

      // Revoke source App A -> MUST immediately tear down tracked App B too!
      session.revoke();
      assert.equal(revokeCallbackFired, true);
      assert.equal(bridged.isValid(), false);
      assert.throws(() => bridged.assertValid(), { code: 'session_revoked' });

      await session.waitForTeardowns();
      assert.equal(bridged.auth.currentUser, null);
      assert.equal(session.activeCloneCount(), 0);
      assert.equal(session.guard.activeSocketCount(), 0);
      assert.deepEqual(steps, ['goOffline', 'abortActiveSockets', 'signOut', 'deleteApp']);

      // Subsequent clone creation is permanently refused.
      await assert.rejects(
        () => session.createBridgedSession({ databaseURL: 'ws://${HOST}:' + P.port + '?ns=${PROJECT}' }),
        { code: 'session_revoked' },
      );
    } finally {
      await session.close();
    }
    process.stdout.write('SCENARIO_10_OK');
  `, { port: emulatorPort, token1, wallNow, oldHeartbeat: OLD_HEARTBEAT });
  assert.equal(res10.status, 0, res10.stderr);
  assert.equal(res10.stdout, 'SCENARIO_10_OK');

  // Scenario 11: Revocation during cloning (both before_clone and after_clone) prevents operation dispatch.
  for (const triggerStage of ['before_clone', 'after_clone']) {
    const relay = await startLoopbackWsRelay(emulatorPort, [token1]);
    const ledgerFile = path.join(sandbox, `s11-${triggerStage}.sqlite`);
    try {
      const res11 = await runBridgeIntegrationChild(`
        const harness = makeAuthHarness({ tokens: [P.token1], clockFn: () => P.wallNow });
        let adapter;
        adapter = createOfflineWssAdapter(makeConfig(), {
          ...harness,
          authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
          onStage: async stage => {
            if (stage === P.triggerStage) {
              adapter.authSession.revoke();
            }
          },
        });
        const ledger = new Ledger(P.ledgerFile);
        fixture.provision(ledger);
        const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });

        try {
          const req = request({ sample: row(1, P.triggerStage === 'before_clone' ? 911 : 919, NOW) });
          const out = await engine.submit(req.meta, req.raw);
          assert.equal(out.status, 503);
          assert.equal(out.body.code, 'commit_not_confirmed');
          assert.equal(ledger.request(req.meta.deviceId, req.meta.requestId).state, 'PENDING');
          assert.equal(adapter.guard.stats().wsAllowed, 0);
          assert.equal(adapter.authSession.activeCloneCount(), 0);
          assert.ok(adapter.authSession.bridgeDiagnostics().clonesDeniedByFence >= 1);
        } finally {
          ledger.close();
          await adapter.close();
        }
        process.stdout.write('SCENARIO_11_OK');
      `, { port: relay.port, token1, wallNow, ledgerFile, triggerStage });
      assert.equal(res11.status, 0, res11.stderr);
      assert.equal(res11.stdout, 'SCENARIO_11_OK');
      assert.equal(relay.observations.length, 0);
    } finally {
      await relay.close();
    }
  }
  assert.equal(await inspectDb('sensor_reading/1'), null);
});

test('Scenario 12 & 13: Revocation during stalled transaction terminates active session immediately, and late SDK commit ack cannot produce false committed receipt', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const wallNow = Date.now();
  const token1 = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((wallNow + 1_800_000) / 1000),
  }, PROJECT);

  // Scenario 12: Revocation while transaction is stalled aborts far below the 5000ms operation timeout.
  const stall12 = await startStallingRtdbServer();
  const ledger12 = path.join(sandbox, 's12.sqlite');
  try {
    const res12 = await runBridgeIntegrationChild(`
      const steps = [];
      const harness = makeAuthHarness({ tokens: [P.token1], clockFn: () => P.wallNow });
      const adapter = createOfflineWssAdapter(makeConfig(), {
        ...harness,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        operationTimeoutMs: 5000,
        onTeardownStep: step => steps.push(step),
      });
      const ledger = new Ledger(P.ledgerFile);
      fixture.provision(ledger);
      const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });

      try {
        const req = request({ sample: row(1, 912, NOW) });
        const t0 = Date.now();
        const submitPromise = engine.submit(req.meta, req.raw);
        // Wait briefly for stalled transaction socket to be active, then revoke!
        const revokeTimer = setTimeout(() => adapter.authSession.revoke(), 250);
        revokeTimer.unref();

        const out = await submitPromise;
        const elapsed = Date.now() - t0;
        assert.equal(out.status, 503);
        assert.equal(out.body.code, 'commit_not_confirmed');
        assert.equal(ledger.request(req.meta.deviceId, req.meta.requestId).state, 'PENDING');
        assert.ok(elapsed < 2000, 'Expected fast revocation abort below 5000ms timeout, got ' + elapsed);
        assert.equal(adapter.diagnostics().revocationsAborted, 1);
        assert.equal(adapter.authSession.activeCloneCount(), 0);
        assert.equal(adapter.guard.activeSocketCount(), 0);
        assert.deepEqual(steps, ['goOffline', 'abortActiveSockets', 'signOut', 'deleteApp']);
      } finally {
        ledger.close();
        await adapter.close();
      }
      process.stdout.write('SCENARIO_12_OK');
    `, { port: stall12.port, token1, wallNow, ledgerFile: ledger12 });
    assert.equal(res12.status, 0, res12.stderr);
    assert.equal(res12.stdout, 'SCENARIO_12_OK');
    assert.ok(stall12.events.upgrades >= 1 && stall12.events.authFrames >= 1);
  } finally {
    await stall12.close();
  }

  // Scenario 13: Late SDK result arriving after abandonment/deadline cannot generate a false committed receipt.
  const stall13 = await startStallingRtdbServer({ sendLateOkAfterMs: 350 });
  const ledger13 = path.join(sandbox, 's13.sqlite');
  try {
    const res13 = await runBridgeIntegrationChild(`
      const harness = makeAuthHarness({ tokens: [P.token1], clockFn: () => P.wallNow });
      const adapter = createOfflineWssAdapter(makeConfig(), {
        ...harness,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
        operationTimeoutMs: 220,
      });
      const ledger = new Ledger(P.ledgerFile);
      fixture.provision(ledger);
      const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });

      try {
        const req = request({ sample: row(1, 913, NOW) });
        const out = await engine.submit(req.meta, req.raw);
        assert.equal(out.status, 503);
        assert.equal(out.body.code, 'commit_not_confirmed');
        assert.equal(ledger.request(req.meta.deviceId, req.meta.requestId).state, 'PENDING');
        // Wait past sendLateOkAfterMs to prove delayed frame never mutates receipt or ledger.
        await new Promise(r => setTimeout(r, 450));
        assert.equal(ledger.request(req.meta.deviceId, req.meta.requestId).state, 'PENDING');
        assert.equal(adapter.authSession.activeCloneCount(), 0);
        assert.equal(adapter.guard.activeSocketCount(), 0);
      } finally {
        ledger.close();
        await adapter.close();
      }
      process.stdout.write('SCENARIO_13_OK');
    `, { port: stall13.port, token1, wallNow, ledgerFile: ledger13 });
    assert.equal(res13.status, 0, res13.stderr);
    assert.equal(res13.stdout, 'SCENARIO_13_OK');
  } finally {
    await stall13.close();
  }
});

test('Scenario 14: Transmitted but uncertain write recovers cleanly via fresh Option B authoritative readback without duplicates or extra Auth calls', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const wallNow = Date.now();
  const token1 = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((wallNow + 1_800_000) / 1000),
  }, PROJECT);

  const ledgerFile = path.join(sandbox, 's14.sqlite');
  const res = await runBridgeIntegrationChild(`
    const authCalls = [];
    const harness = makeAuthHarness({ tokens: [P.token1], calls: authCalls, clockFn: () => P.wallNow });
    let droppedOnce = false;
    const adapter = createOfflineWssAdapter(makeConfig(), {
      ...harness,
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
      onStage: async stage => {
        if (stage === 'after_reading_commit' && !droppedOnce) {
          droppedOnce = true;
          throw new Error('simulated_uncertain_disconnect_after_write');
        }
      },
    });
    const ledger = new Ledger(P.ledgerFile);
    fixture.provision(ledger);
    const engine = new Engine({ ledger, storage: adapter, secrets: fixture.syntheticSecrets(), clock: () => NOW });

    try {
      const req = request({ sample: row(1, 914, NOW) });
      const out = await engine.submit(req.meta, req.raw);
      assert.equal(out.status, 200);
      assert.equal(out.body.code, 'committed');
      assert.equal(droppedOnce, true);

      const diag = adapter.diagnostics();
      assert.equal(diag.authoritativeReadbacks, 1);
      // 3 fresh App B sessions: reading tx -> authoritative readback -> heartbeat tx.
      assert.equal(diag.sessionsOpened, 3);
      assert.equal(diag.sessionsClosed, 3);
      assert.equal(diag.activeCloneCount, 0);
      assert.deepEqual(authCalls, ['exchange', 'lookup']);
    } finally {
      ledger.close();
      await adapter.close();
    }
    process.stdout.write('SCENARIO_14_OK');
  `, { port: emulatorPort, token1, wallNow, ledgerFile });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'SCENARIO_14_OK');
  assert.equal((await inspectDb('sensor_reading/1/r_914_abcd')).reading_id, 'r_914_abcd');
  assert.equal(await inspectDb('streetlight/1/last_seen'), new Date(NOW).toISOString());
});

test('Scenario 15: Source token refreshes proactively before remaining lifetime reaches SDK 300s threshold (default 360s margin) and App B never refreshes independently', async () => {
  const { createMockUserToken } = loadPhase7('@firebase/util');
  const wallNow = Date.now();
  const token1 = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((wallNow + 1_800_000) / 1000),
    lease_tag: 'first',
  }, PROJECT);
  const token2 = createMockUserToken({
    sub: 'phase7-ingress',
    service: 'telemetry-ingress',
    environment: 'phase7-staging',
    exp: Math.floor((wallNow + 3_250_000) / 1000),
    lease_tag: 'refreshed',
  }, PROJECT);

  const relay = await startLoopbackWsRelay(emulatorPort, [token1, token2]);
  try {
    const res = await runBridgeIntegrationChild(`
      // Margin <= 300s MUST be rejected fail-closed when bridge mode is enabled.
      const dummyHarness = makeAuthHarness({ tokens: [P.token1] });
      assert.throws(
        () => createOfflineWssAdapter(makeConfig(), {
          ...dummyHarness,
          authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
          marginMs: SDK_INTERNAL_REFRESH_THRESHOLD_MS,
        }),
        { code: 'invalid_refresh_margin' },
      );

      let now = P.wallNow;
      const authCalls = [];
      const harness = makeAuthHarness({ tokens: [P.token1, P.token2], calls: authCalls, clockFn: () => now });
      const adapter = createOfflineWssAdapter(makeConfig(), {
        ...harness,
        authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
      });

      try {
        // 1. Initial write uses token1 (1800s remaining > 360s margin).
        await adapter.ensureReading('1', row(1, 915, NOW));
        assert.deepEqual(authCalls, ['exchange', 'lookup']);

        // 2. Advance to 400s remaining (> 360s margin, > 300s SDK threshold): reuses token1, 0 refresh calls.
        now = P.wallNow + 1_400_000;
        await adapter.ensureReading('1', row(1, 916, NOW));
        assert.deepEqual(authCalls, ['exchange', 'lookup']);

        // 3. Advance to 350s remaining (<= 360s bridge margin, STILL > 300s SDK threshold):
        //    Source App A proactively refreshes to token2 BEFORE hitting SDK 300s threshold!
        now = P.wallNow + 1_450_000;
        await adapter.ensureReading('1', row(1, 917, NOW));
        assert.deepEqual(authCalls, ['exchange', 'lookup', 'refresh']);

        // 4. Subsequent fresh App B reuses refreshed token2 with 0 extra Auth calls.
        await adapter.ensureHeartbeat('1', new Date(NOW).toISOString());
        assert.deepEqual(authCalls, ['exchange', 'lookup', 'refresh']);
        assert.equal(adapter.authSession.activeCloneCount(), 0);
      } finally {
        await adapter.close();
      }
      process.stdout.write('SCENARIO_15_OK');
    `, { port: relay.port, token1, token2, wallNow });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'SCENARIO_15_OK');

    // Wire-level proof: sessions 1 & 2 carried token_1, sessions 3 & 4 carried proactively refreshed token_2.
    assert.equal(relay.observations.length, 4);
    assert.equal(relay.observations[0].headerTokenTag, 'token_1');
    assert.equal(relay.observations[1].headerTokenTag, 'token_1');
    assert.equal(relay.observations[2].headerTokenTag, 'token_2');
    assert.equal(relay.observations[3].headerTokenTag, 'token_2');
    assert.ok(relay.observations.every(o => o.sawAuthFrame && !o.urlContainsAnyToken && !o.hasForbiddenParams));
  } finally {
    await relay.close();
  }
});

test('Scenario 18: Disarmed startup and invalid bridge mode fail closed with zero network connections', async () => {
  const res = await runBridgeIntegrationChild(`
    let customCalled = 0;
    let mockFetchCalled = 0;
    const opts = {
      authBridgeMode: AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER,
      getCustomToken: async () => { customCalled++; return 'test-only-unused'; },
      verifyToken: async () => true,
      authMockTransport: async () => { mockFetchCalled++; return Response.json({}); },
    };

    assert.throws(
      () => createOfflineWssAdapter(makeConfig({ enabled: false }), opts),
      { code: 'staging_writer_disarmed' },
    );
    assert.throws(
      () => createOfflineWssAdapter(makeConfig(), { ...opts, authBridgeMode: 'auth-internal-hack' }),
      { code: 'invalid_auth_bridge_mode' },
    );
    assert.equal(customCalled, 0);
    assert.equal(mockFetchCalled, 0);
    process.stdout.write('SCENARIO_18_OK');
  `, { port: emulatorPort });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'SCENARIO_18_OK');
});
