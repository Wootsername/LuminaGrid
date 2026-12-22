'use strict';

// Offline-only verification suite for auth-session.cjs (Phase 20J Stage 2).
// Exercises real pinned firebase/auth@1.13.11 inside fresh pinned-Node child processes
// under transport-guard.cjs with strictly intercepted synthetic Auth responses.
// Does NOT prove genuine Firebase cryptographic issuance, cloud Auth, or cloud revocation.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const {
  AuthSessionError,
  EXPECTED_SERVICE_UID,
  EXPECTED_SERVICE_CLAIM,
  EXPECTED_ENVIRONMENT_CLAIM,
  inspectUnverifiedJwtClaims,
  createOfflineAuthSession,
} = require('./auth-session.cjs');

const phase7Require = createRequire(path.resolve(__dirname, '../../ingestion-phase7/package.json'));
const { createMockUserToken } = phase7Require('@firebase/util');

const TEST_PROJECT = 'demo-luminagrid-phase20j-auth';
const TEST_API_KEY = 'test-only-phase20j-stage2-key';
const BASE_NOW = Date.now();

function armedConfigJson(overrides = {}) {
  return JSON.stringify({
    enabled: true,
    mode: 'offline-loopback',
    node: { logicalNode: 'node001', sid: '1', streetlightId: 1 },
    firebase: {
      projectId: TEST_PROJECT,
      namespace: TEST_PROJECT,
      databaseHost: '127.0.0.1',
      databasePort: 19999,
      protocol: 'ws:',
      appCheckRequired: false,
      authApiKey: TEST_API_KEY,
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
  });
}

function makeSignedLookingMockToken(claims = {}, project = TEST_PROJECT) {
  return createMockUserToken({
    sub: EXPECTED_SERVICE_UID,
    service: EXPECTED_SERVICE_CLAIM,
    environment: EXPECTED_ENVIRONMENT_CLAIM,
    exp: Math.floor((BASE_NOW + 600_000) / 1000),
    ...claims,
  }, project);
}

function runIsolatedChild(script, extraEnv = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|node_options|node_tls_reject_unauthorized|sslkeylogfile|node_debug|node_debug_native|debug|google_application_credentials|firebase_)/i.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, ['-e', script], {
    cwd: __dirname,
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

test('disarmed config and missing required collaborators refuse startup before loading SDKs or networking', () => {
  const disarmed = JSON.parse(armedConfigJson({ enabled: false }));
  assert.throws(
    () => createOfflineAuthSession(disarmed, {
      getCustomToken: async () => 'test-only-custom',
      verifyToken: async () => true,
      authMockTransport: async () => Response.json({}),
    }),
    { code: 'staging_writer_disarmed' },
  );

  const armed = JSON.parse(armedConfigJson());
  assert.throws(() => createOfflineAuthSession(armed, {}), { code: 'missing_custom_token_provider' });
  assert.throws(() => createOfflineAuthSession(armed, { getCustomToken: async () => 'x' }), { code: 'missing_token_verifier' });
  assert.throws(
    () => createOfflineAuthSession(armed, { getCustomToken: async () => 'x', verifyToken: async () => true }),
    { code: 'missing_mock_auth_transport' },
  );
  assert.throws(
    () => createOfflineAuthSession(
      JSON.parse(armedConfigJson({ firebase: { authHosts: [] } })),
      { getCustomToken: async () => 'x', verifyToken: async () => true, authMockTransport: async () => Response.json({}) },
    ),
    { code: 'missing_auth_hosts' },
  );
});

test('local unverified JWT claim pre-checker rejects wrong project, issuer, audience, subject, service, environment, device identity, and expiry', () => {
  const valid = makeSignedLookingMockToken();
  const checked = inspectUnverifiedJwtClaims(valid, { expectedProjectId: TEST_PROJECT, clock: () => BASE_NOW });
  assert.equal(checked.sub, EXPECTED_SERVICE_UID);
  assert.equal(checked.service, EXPECTED_SERVICE_CLAIM);
  assert.equal(checked.environment, EXPECTED_ENVIRONMENT_CLAIM);
  assert.equal(checked.cryptographicallyVerified, false);

  const badCases = [
    ['wrong project / aud', makeSignedLookingMockToken({}, 'demo-other-project'), 'invalid_issuer'],
    ['production project', makeSignedLookingMockToken({}, 'luminagrid-cf8c4'), 'invalid_issuer'],
    ['missing issuer', makeSignedLookingMockToken({ iss: '' }), 'missing_issuer'],
    ['wrong audience', makeSignedLookingMockToken({ aud: 'demo-wrong-aud' }), 'invalid_audience'],
    ['wrong subject', makeSignedLookingMockToken({ sub: 'wrong-uid' }), 'invalid_service_identity'],
    ['wrong service claim', makeSignedLookingMockToken({ service: 'wrong-service' }), 'invalid_service_purpose'],
    ['wrong environment', makeSignedLookingMockToken({ environment: 'production' }), 'unauthorized_environment'],
    ['device=true identity', makeSignedLookingMockToken({ device: true }), 'device_token_identity_forbidden'],
    ['device_id claim present', makeSignedLookingMockToken({ device_id: 'node001' }), 'device_token_identity_forbidden'],
    ['already expired', makeSignedLookingMockToken({ exp: Math.floor((BASE_NOW - 1000) / 1000) }), 'expired_lease'],
    ['inside 60s refresh margin', makeSignedLookingMockToken({ exp: Math.floor((BASE_NOW + 30_000) / 1000) }), 'lease_within_refresh_margin'],
    ['excessive >1h expiry', makeSignedLookingMockToken({ exp: Math.floor((BASE_NOW + 7_200_000) / 1000) }), 'invalid_token_expiry'],
  ];

  for (const [label, token, expectedCode] of badCases) {
    assert.throws(
      () => inspectUnverifiedJwtClaims(token, { expectedProjectId: TEST_PROJECT, clock: () => BASE_NOW }),
      err => err instanceof AuthSessionError && err.code === expectedCode,
      `Expected ${label} to fail with ${expectedCode}`,
    );
  }
});

test('guard-before-SDK-import enforcement rejects session startup if firebase/auth was already imported', () => {
  const res = runIsolatedChild(`
    const path = require('node:path');
    const { createRequire } = require('node:module');
    const load = createRequire(path.resolve('../../ingestion-phase7/package.json'));
    load('firebase/auth');
    const { createOfflineAuthSession } = require('./auth-session.cjs');
    try {
      createOfflineAuthSession(${armedConfigJson()}, {
        getCustomToken: async () => 'test-only-custom',
        verifyToken: async () => true,
        authMockTransport: async () => Response.json({}),
      });
      process.exit(2);
    } catch (e) {
      process.stdout.write(e.code || 'unknown');
      process.exit(0);
    }
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'sdk_loaded_before_transport_guard');
});

test('pinned Auth SDK executes custom-token exchange, account lookup, 60s-margin refresh, and single-flight concurrency without leaking secrets in URLs or logs', () => {
  const res = runIsolatedChild(`
    (async () => {
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const { createOfflineAuthSession } = require('./auth-session.cjs');
      const load = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      const { createMockUserToken } = load('@firebase/util');

      let now = ${BASE_NOW};
      const customToken = 'test-only-stage2-custom-secret';
      const refreshToken = 'test-only-stage2-refresh-secret';
      const token1 = createMockUserToken({
        sub: 'phase7-ingress', service: 'telemetry-ingress', environment: 'phase7-staging',
        exp: Math.floor((now + 1_800_000) / 1000), nonce_tag: 'lease-1',
      }, '${TEST_PROJECT}');
      const token2 = createMockUserToken({
        sub: 'phase7-ingress', service: 'telemetry-ingress', environment: 'phase7-staging',
        exp: Math.floor((now + 3_550_000) / 1000), nonce_tag: 'lease-2',
      }, '${TEST_PROJECT}');

      const calls = [];
      const capturedUrls = [];
      const logs = [];
      let refreshCount = 0;

      const session = createOfflineAuthSession(${armedConfigJson()}, {
        clock: () => now,
        logger: ev => logs.push(ev),
        getCustomToken: async () => customToken,
        verifyToken: async lease => ({ verified: lease.token === token1 || lease.token === token2, trustLevel: 'mocked-offline-assertion' }),
        authMockTransport: async (target, opts) => {
          const u = new URL(target);
          capturedUrls.push(u.href);
          assert.equal(u.protocol, 'https:');
          assert.equal(opts.method, 'POST');
          assert.equal(opts.redirect, 'error');
          assert.deepEqual([...u.searchParams.keys()], ['key']);
          assert.equal(u.searchParams.get('key'), '${TEST_API_KEY}');
          assert.ok(![customToken, refreshToken, token1, token2].some(s => u.href.includes(s)));

          if (u.host === 'identitytoolkit.googleapis.com' && u.pathname === '/v1/accounts:signInWithCustomToken') {
            const parsed = JSON.parse(opts.body);
            assert.equal(parsed.token, customToken);
            assert.equal(parsed.returnSecureToken, true);
            calls.push('exchange');
            return Response.json({ idToken: token1, refreshToken, expiresIn: '1800', localId: 'phase7-ingress' });
          }
          if (u.host === 'identitytoolkit.googleapis.com' && u.pathname === '/v1/accounts:lookup') {
            const parsed = JSON.parse(opts.body);
            assert.equal(parsed.idToken, token1);
            calls.push('lookup');
            return Response.json({ users: [{ localId: 'phase7-ingress' }] });
          }
          if (u.host === 'securetoken.googleapis.com' && u.pathname === '/v1/token') {
            const form = new URLSearchParams(opts.body);
            assert.equal(form.get('grant_type'), 'refresh_token');
            assert.equal(form.get('refresh_token'), refreshToken);
            refreshCount++;
            calls.push('refresh');
            await new Promise(r => setTimeout(r, 40));
            return Response.json({ access_token: token2, refresh_token: refreshToken, expires_in: '1800' });
          }
          throw new Error('Unexpected Auth endpoint');
        },
      });

      try {
        assert.equal(session.trustBoundary.cryptographicVerification, false);
        assert.equal(session.trustBoundary.realStagingPermitted, false);

        // 1. Initial custom-token exchange + account lookup.
        assert.equal(await session.getToken(), token1);
        assert.deepEqual(calls, ['exchange', 'lookup']);

        // 2. Cached lease reused outside 60s safety margin (zero extra HTTP calls).
        now += 1_500_000; // 300s left > 60s margin
        assert.equal(await session.getToken(), token1);
        assert.deepEqual(calls, ['exchange', 'lookup']);

        // 3. Entering 60s safety margin triggers single-flight refresh across 5 concurrent callers.
        now += 250_000; // 50s left <= 60s margin
        const concurrent = await Promise.all(Array.from({ length: 5 }, () => session.getToken()));
        assert.deepEqual(concurrent, [token2, token2, token2, token2, token2]);
        assert.equal(refreshCount, 1);
        assert.deepEqual(calls, ['exchange', 'lookup', 'refresh']);

        // 4. Verify unexpected Auth destination is rejected by transport-guard.
        assert.throws(
          () => globalThis.fetch('https://example.invalid/v1/token?key=${TEST_API_KEY}', { method: 'POST' }),
          { code: 'external_network_forbidden' },
        );

        // 5. Verify confidential tokens never appeared in captured URLs or sanitized logs.
        const serializedLogs = JSON.stringify(logs);
        for (const secret of [customToken, refreshToken, token1, token2]) {
          assert.ok(!serializedLogs.includes(secret));
          assert.ok(capturedUrls.every(href => !href.includes(secret)));
        }
        assert.ok(logs.every(e => Object.keys(e).join(',') === 'event'));
      } finally {
        await session.close();
      }
      assert.equal(session.isClosed(), true);
      assert.equal(session.guard.isInstalled(), false);
      await assert.rejects(() => session.getToken(), { code: 'session_closed' });
      process.stdout.write('STAGE2_LIFECYCLE_OK');
      process.exit(0);
    })().catch(err => { console.error(err); process.exit(1); });
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'STAGE2_LIFECYCLE_OK');
});

test('revocation during an in-flight refresh rejects the delayed response and prevents reactivation', () => {
  const res = runIsolatedChild(`
    (async () => {
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const { createOfflineAuthSession } = require('./auth-session.cjs');
      const load = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      const { createMockUserToken } = load('@firebase/util');

      let now = ${BASE_NOW};
      const token1 = createMockUserToken({
        sub: 'phase7-ingress', service: 'telemetry-ingress', environment: 'phase7-staging',
        exp: Math.floor((now + 1_800_000) / 1000),
      }, '${TEST_PROJECT}');
      const lateToken = createMockUserToken({
        sub: 'phase7-ingress', service: 'telemetry-ingress', environment: 'phase7-staging',
        exp: Math.floor((now + 3_550_000) / 1000),
      }, '${TEST_PROJECT}');

      let releaseRefresh;
      const refreshStarted = new Promise(r => { releaseRefresh = r; });
      let resolveRefreshResponse;

      const session = createOfflineAuthSession(${armedConfigJson()}, {
        clock: () => now,
        getCustomToken: async () => 'test-only-revoke-custom',
        verifyToken: async () => true,
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: token1, refreshToken: 'test-only-revoke-refresh', expiresIn: '1800', localId: 'phase7-ingress' });
          }
          if (u.pathname === '/v1/accounts:lookup') {
            return Response.json({ users: [{ localId: 'phase7-ingress' }] });
          }
          if (u.pathname === '/v1/token') {
            releaseRefresh();
            return await new Promise(resolve => { resolveRefreshResponse = resolve; });
          }
          throw new Error('unexpected');
        },
      });

      try {
        assert.equal(await session.getToken(), token1);
        now += 1_750_000; // Enter 60s refresh margin (50s left)
        const inflight = session.getToken();
        await refreshStarted;

        // Revoke while refresh HTTP response is still in flight.
        const genBefore = session.generation();
        session.revoke();
        assert.equal(session.isRevoked(), true);
        assert.ok(session.generation() > genBefore);

        // Deliver the delayed valid-looking refresh response after revocation.
        resolveRefreshResponse(Response.json({ access_token: lateToken, refresh_token: 'test-only-revoke-refresh', expires_in: '1800' }));

        await assert.rejects(() => inflight, { code: 'session_revoked' });
        // Subsequent callers also fail closed — stale response did not reactivate session.
        await assert.rejects(() => session.getToken(), { code: 'session_revoked' });
      } finally {
        await session.close();
      }
      process.stdout.write('REVOCATION_INFLIGHT_OK');
      process.exit(0);
    })().catch(err => { console.error(err); process.exit(1); });
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'REVOCATION_INFLIGHT_OK');
});

test('auth session fails closed on HTTP redirect, verifier denial, bad claims from SDK response, network denial, and operation deadline', () => {
  // 1. HTTP 302 redirect response rejected fail-closed.
  const redirectRes = runIsolatedChild(`
    (async () => {
      const assert = require('node:assert/strict');
      const { createOfflineAuthSession } = require('./auth-session.cjs');
      const session = createOfflineAuthSession(${armedConfigJson()}, {
        clock: () => ${BASE_NOW},
        getCustomToken: async () => 'test-only-redir-custom',
        verifyToken: async () => true,
        authMockTransport: async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example.invalid/' } }),
      });
      try {
        await assert.rejects(() => session.getToken(), { code: 'credential_unavailable' });
      } finally {
        await session.close();
      }
      process.stdout.write('REDIRECT_DENIED_OK');
      process.exit(0);
    })().catch(err => { console.error(err); process.exit(1); });
  `);
  assert.equal(redirectRes.status, 0, redirectRes.stderr);
  assert.equal(redirectRes.stdout, 'REDIRECT_DENIED_OK');

  // 2. Verifier denial or wrong claims returned from mocked Auth response rejected fail-closed.
  const claimRes = runIsolatedChild(`
    (async () => {
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const { createRequire } = require('node:module');
      const { createOfflineAuthSession } = require('./auth-session.cjs');
      const load = createRequire(path.resolve('../../ingestion-phase7/package.json'));
      const { createMockUserToken } = load('@firebase/util');
      const deviceToken = createMockUserToken({
        sub: 'phase7-ingress', service: 'telemetry-ingress', environment: 'phase7-staging',
        device: true, exp: Math.floor((${BASE_NOW} + 600_000) / 1000),
      }, '${TEST_PROJECT}');
      const session = createOfflineAuthSession(${armedConfigJson()}, {
        clock: () => ${BASE_NOW},
        getCustomToken: async () => 'test-only-device-custom',
        verifyToken: async () => true,
        authMockTransport: async target => {
          const u = new URL(target);
          if (u.pathname === '/v1/accounts:signInWithCustomToken') {
            return Response.json({ idToken: deviceToken, refreshToken: 'test-only-r', expiresIn: '600', localId: 'phase7-ingress' });
          }
          if (u.pathname === '/v1/accounts:lookup') {
            return Response.json({ users: [{ localId: 'phase7-ingress' }] });
          }
          throw new Error('unexpected');
        },
      });
      try {
        await assert.rejects(() => session.getToken(), { code: 'credential_unavailable' });
      } finally {
        await session.close();
      }
      process.stdout.write('BAD_CLAIMS_DENIED_OK');
      process.exit(0);
    })().catch(err => { console.error(err); process.exit(1); });
  `);
  assert.equal(claimRes.status, 0, claimRes.stderr);
  assert.equal(claimRes.stdout, 'BAD_CLAIMS_DENIED_OK');

  // 3. Stalled Auth network call hits bounded operation deadline quickly (does not wait 30s for SDK timeout).
  const timeoutRes = runIsolatedChild(`
    (async () => {
      const assert = require('node:assert/strict');
      const { createOfflineAuthSession } = require('./auth-session.cjs');
      const t0 = Date.now();
      const session = createOfflineAuthSession(${armedConfigJson()}, {
        clock: () => ${BASE_NOW},
        timeoutMs: 80,
        getCustomToken: async () => 'test-only-stall-custom',
        verifyToken: async () => true,
        authMockTransport: () => new Promise(() => {}),
      });
      try {
        await assert.rejects(() => session.getToken(), { code: 'credential_unavailable' });
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 1000, 'Expected bounded deadline, elapsed=' + elapsed);
      } finally {
        await session.close();
      }
      assert.equal(session.guard.isInstalled(), false);
      process.stdout.write('DEADLINE_BOUNDED_OK');
      process.exit(0);
    })().catch(err => { console.error(err); process.exit(1); });
  `);
  assert.equal(timeoutRes.status, 0, timeoutRes.stderr);
  assert.equal(timeoutRes.stdout, 'DEADLINE_BOUNDED_OK');

  // 4. Network denial fails closed and restores transport guard on shutdown.
  const netDenyRes = runIsolatedChild(`
    (async () => {
      const assert = require('node:assert/strict');
      const { createOfflineAuthSession } = require('./auth-session.cjs');
      const session = createOfflineAuthSession(${armedConfigJson()}, {
        clock: () => ${BASE_NOW},
        getCustomToken: async () => 'test-only-neterr-custom',
        verifyToken: async () => true,
        authMockTransport: async () => { throw new Error('simulated_network_denial'); },
      });
      try {
        await assert.rejects(() => session.getToken(), { code: 'credential_unavailable' });
      } finally {
        await session.close();
      }
      assert.equal(session.isClosed(), true);
      assert.equal(session.guard.isInstalled(), false);
      process.stdout.write('NET_DENIAL_OK');
      process.exit(0);
    })().catch(err => { console.error(err); process.exit(1); });
  `);
  assert.equal(netDenyRes.status, 0, netDenyRes.stderr);
  assert.equal(netDenyRes.stdout, 'NET_DENIAL_OK');
});
