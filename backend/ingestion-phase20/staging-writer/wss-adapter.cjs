'use strict';

// Offline-only bounded Firebase RTDB WSS storage adapter (Phase 20J Stage 3 / Phase 20K Part 3C).
// Implements the exact Phase 7 Engine storage contract ({ ensureReading, ensureHeartbeat })
// in offline-loopback mode and adds a strictly read-only handshake probe
// (probeReadOnlyHandshake) for the opt-in staging-cloud profile.
//
// TRUST & SCOPE NOTICE:
// - Real cloud Firebase staging and live cloud writes remain disabled (REAL_STAGING_PERMITTED = false).
// - In staging-cloud mode, ensureReading and ensureHeartbeat remain disabled fail-closed and
//   probeReadOnlyHandshake reads ONLY /streetlight/1/last_seen through an injected loopback WSS fixture.
// - Never imports firebase-admin or persists refresh tokens.

const path = require('node:path');
const { createRequire } = require('node:module');
const { STAGING_WRITER_MODES, assertArmedConfig } = require('./config.cjs');
const { REAL_STAGING_PERMITTED } = require('./transport-guard.cjs');
const { AUTH_VERIFICATION_MODES, createOfflineAuthSession } = require('./auth-session.cjs');
const protocol = require('../../ingestion-phase7/src/protocol.cjs');
const { StorageFault } = require('../../ingestion-phase7/src/firebase-adapter.cjs');

const PHASE7_PKG = path.resolve(__dirname, '../../ingestion-phase7/package.json');
const loadPhase7 = createRequire(PHASE7_PKG);

const DEFAULT_MAX_TRANSACTION_ATTEMPTS = 3;
const MAX_ALLOWED_TRANSACTION_ATTEMPTS = 5;
const CLEANUP_TIMEOUT_MS = 250;
const READ_ONLY_PROBE_PATH = 'streetlight/1/last_seen';

const AUTH_BRIDGE_MODES = Object.freeze({
  LEGACY_MOCK_USER_TOKEN: 'legacy-mock-user-token',
  UPDATE_CURRENT_USER: 'update-current-user',
});

function emitSafeProbeLog(logger, event) {
  if (typeof logger !== 'function') return;
  try {
    logger(Object.freeze({ event }));
  } catch {}
}

class WssAdapterError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'WssAdapterError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new WssAdapterError(code, detail);
}

function isPermissionDeniedError(error) {
  if (!error) return false;
  const text = `${error.code || ''} ${error.message || ''}`;
  return /permission[_ -]?denied/i.test(text);
}

function boundedPromise(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise(resolve => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function createOfflineWssAdapter(rawConfig, {
  getCustomToken,
  verifyToken,
  authMockTransport,
  wsMockFactory,
  tlsCa,
  clock = Date.now,
  logger = () => {},
  marginMs,
  operationTimeoutMs,
  maxTransactionAttempts = DEFAULT_MAX_TRANSACTION_ATTEMPTS,
  onStage = () => {},
  onTeardownStep = null,
  authBridgeMode = AUTH_BRIDGE_MODES.LEGACY_MOCK_USER_TOKEN,
  authVerificationMode = AUTH_VERIFICATION_MODES.LEGACY_EMULATOR,
  rs256,
} = {}) {
  // Step 1: Fail closed on disarmed or invalid config before touching guard or SDKs.
  const config = assertArmedConfig(rawConfig);

  if (wsMockFactory !== undefined && typeof wsMockFactory !== 'function') {
    fail('invalid_ws_mock_factory');
  }
  if (authBridgeMode !== AUTH_BRIDGE_MODES.LEGACY_MOCK_USER_TOKEN &&
      authBridgeMode !== AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER) {
    fail('invalid_auth_bridge_mode');
  }
  if (authVerificationMode !== AUTH_VERIFICATION_MODES.LEGACY_EMULATOR &&
      authVerificationMode !== AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256 &&
      authVerificationMode !== AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256) {
    fail('invalid_auth_verification_mode');
  }

  const isCloudConfig = config.mode === STAGING_WRITER_MODES.STAGING_CLOUD;
  const isCloudVerification = authVerificationMode === AUTH_VERIFICATION_MODES.STAGING_CLOUD_RS256;
  if (typeof authMockTransport !== 'function') {
    fail('missing_mock_auth_transport', 'Stage 2 requires an explicit offline mocked Auth transport');
  }
  if (isCloudConfig && !isCloudVerification) {
    fail('staging_cloud_requires_cloud_rs256_mode');
  }
  if (isCloudVerification && !isCloudConfig) {
    fail('cloud_auth_requires_staging_cloud_config');
  }

  const useUpdateCurrentUserBridge = authBridgeMode === AUTH_BRIDGE_MODES.UPDATE_CURRENT_USER;
  const rs256Mode = authVerificationMode === AUTH_VERIFICATION_MODES.OFFLINE_SYNTHETIC_RS256 || isCloudVerification;

  // RS256 verification modes must use the supported public Option B updateCurrentUser
  // bridge and never pass mockUserToken to connectDatabaseEmulator.
  if (rs256Mode && !useUpdateCurrentUserBridge) {
    fail('rs256_requires_update_current_user_bridge');
  }

  const effectiveTimeoutMs = operationTimeoutMs === undefined
    ? config.transport.operationTimeoutMs
    : operationTimeoutMs;
  if (!Number.isInteger(effectiveTimeoutMs) || effectiveTimeoutMs < 50 ||
      effectiveTimeoutMs > config.transport.operationTimeoutMs) {
    fail('invalid_operation_timeout');
  }
  if (!Number.isInteger(maxTransactionAttempts) || maxTransactionAttempts < 1 ||
      maxTransactionAttempts > MAX_ALLOWED_TRANSACTION_ATTEMPTS) {
    fail('invalid_transaction_retry_bound');
  }

  // Step 2: Create Stage 2 Auth session (installs Stage 1 transport-guard BEFORE loading SDKs).
  const authSession = createOfflineAuthSession(config, {
    getCustomToken,
    verifyToken,
    authMockTransport,
    wsMockFactory,
    tlsCa,
    clock,
    logger,
    marginMs,
    timeoutMs: effectiveTimeoutMs,
    enableAppBridge: useUpdateCurrentUserBridge,
    authVerificationMode,
    rs256,
  });

  if (authSession.trustBoundary.realStagingPermitted !== false ||
      authSession.trustBoundary.externalNetworkPermitted !== false ||
      authSession.trustBoundary.cryptographicVerification !== false ||
      authSession.trustBoundary.genuineGoogleKeys !== false ||
      authSession.trustBoundary.genuineCloudIssuance !== false ||
      authSession.trustBoundary.revocationChecked !== false ||
      authSession.trustBoundary.syntheticRs256SignatureVerified !== rs256Mode ||
      (isCloudVerification && authSession.trustBoundary.keySource !== 'offline-mocked-google-key-url-only')) {
    void authSession.close();
    fail('trust_boundary_violation');
  }

  // Step 3: Load pinned firebase/app and firebase/database AFTER guard installation
  // so @firebase/database's setWebSocketImpl captures GuardedClient.
  let appSdk;
  let dbSdk;
  try {
    appSdk = loadPhase7('firebase/app');
    dbSdk = loadPhase7('firebase/database');
    authSession.guard.configureFirebaseDatabase(dbSdk);
  } catch (error) {
    void authSession.close();
    throw error;
  }

  const activeApps = new Set();
  const diagnostics = {
    authBridgeMode,
    authVerificationMode,
    sessionConcurrencyCap: 1,
    sessionsOpened: 0,
    sessionsClosed: 0,
    authoritativeReadbacks: 0,
    readOnlyProbesAttempted: 0,
    readOnlyProbesSucceeded: 0,
    readOnlyProbesFailed: 0,
    timeoutsTriggered: 0,
    revocationsAborted: 0,
    retryExhaustions: 0,
  };
  let closed = false;
  // Unmodified Stage 1 transport-guard.cjs aborts sockets globally across the guard.
  // Serialize database sessions strictly (concurrencyCap = 1) so timeout or revocation
  // teardown can never abort sockets belonging to an unrelated concurrent session.
  let sessionTail = Promise.resolve();

  async function runSerialized(task) {
    const prev = sessionTail;
    let release;
    const next = new Promise(resolve => { release = resolve; });
    sessionTail = prev.then(() => next, () => next);
    await prev.catch(() => {});
    try {
      return await task();
    } finally {
      release();
    }
  }

  async function teardownLegacyApp(app, db) {
    try {
      if (db) dbSdk.goOffline(db);
    } catch {}
    if (app) {
      activeApps.delete(app);
      await boundedPromise(appSdk.deleteApp(app), CLEANUP_TIMEOUT_MS);
    }
    diagnostics.sessionsClosed++;
  }

  async function obtainLegacyToken() {
    if (closed) throw new StorageFault('unavailable');
    if (authSession.isRevoked()) throw new StorageFault('credentials');
    try {
      return await authSession.getToken();
    } catch {
      throw new StorageFault('credentials');
    }
  }

  async function withFreshDatabaseSession(fn) {
    if (closed) throw new StorageFault('unavailable');
    if (authSession.isRevoked()) throw new StorageFault('credentials');

    return runSerialized(async () => {
      if (closed) throw new StorageFault('unavailable');
      if (authSession.isRevoked()) throw new StorageFault('credentials');

      const sessionId = ++diagnostics.sessionsOpened;
      const databaseURL = isCloudConfig
        ? `wss://${config.firebase.databaseHost}?ns=${config.firebase.namespace}`
        : `${config.firebase.protocol}//${config.firebase.databaseHost}:${config.firebase.databasePort}?ns=${config.firebase.namespace}`;

      if (!useUpdateCurrentUserBridge) {
        const idToken = await obtainLegacyToken();
        const appName = `phase20j-wss-${process.pid}-${sessionId}`;
        const app = appSdk.initializeApp({ projectId: config.firebase.projectId, databaseURL }, appName);
        activeApps.add(app);

        let db = null;
        let abandoned = false;
        let timer = null;

        try {
          db = dbSdk.getDatabase(app);
          if (config.firebase.protocol === 'ws:') {
            dbSdk.connectDatabaseEmulator(db, config.firebase.databaseHost, config.firebase.databasePort, {
              mockUserToken: idToken,
            });
          }

          const ctx = {
            sessionId,
            generation: authSession.generation(),
            isAbandoned: () => abandoned || closed || authSession.isRevoked(),
            isAuthValid: () => !closed && !authSession.isRevoked(),
            isRevoked: () => authSession.isRevoked(),
            assertAuthValid() {
              if (closed) throw new StorageFault('unavailable');
              if (authSession.isRevoked()) throw new StorageFault('credentials');
            },
          };

          const workPromise = Promise.resolve().then(() => fn(db, ctx));
          workPromise.catch(() => {});

          const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
              abandoned = true;
              diagnostics.timeoutsTriggered++;
              try { dbSdk.goOffline(db); } catch {}
              authSession.guard.abortActiveSockets();
              reject(new StorageFault('ambiguous'));
            }, effectiveTimeoutMs);
            timer.unref();
          });

          const outcome = await Promise.race([workPromise, timeoutPromise]);
          if (abandoned || closed || authSession.isRevoked()) {
            throw new StorageFault(authSession.isRevoked() ? 'credentials' : 'ambiguous');
          }
          return outcome;
        } finally {
          clearTimeout(timer);
          abandoned = true;
          await teardownLegacyApp(app, db);
        }
      }

      // Opt-in Option B path (supported public updateCurrentUser, NO mockUserToken):
      // 1-4: Obtain verified App A lease, create fresh App B, initialize in-memory Auth B
      //      BEFORE Database B, transfer user via updateCurrentUser with generation fences.
      const appName = `phase20k-wss-bridge-${process.pid}-${sessionId}`;
      let bridged;
      try {
        bridged = await authSession.createBridgedSession({
          databaseURL,
          appName,
          onStage,
          onTeardownStep,
        });
      } catch {
        throw new StorageFault(closed ? 'unavailable' : 'credentials');
      }

      let db = null;
      let abandoned = false;
      let revokedDuringOp = false;
      let timer = null;
      let unsubscribeRevoke = () => {};

      try {
        // 5. Initialize Database B strictly AFTER Auth B and register with clone tracker.
        bridged.assertValid();
        db = dbSdk.getDatabase(bridged.app);
        bridged.attachDatabase(db, dbSdk);
        bridged.assertValid();

        // 6. Connect ONLY to local emulator in offline-loopback mode (NEVER in staging-cloud).
        if (!isCloudConfig && config.firebase.protocol === 'ws:') {
          dbSdk.connectDatabaseEmulator(db, config.firebase.databaseHost, config.firebase.databasePort);
        }

        const ctx = {
          sessionId,
          generation: bridged.generation,
          isAbandoned: () => abandoned || closed || revokedDuringOp || !bridged.isValid(),
          isAuthValid: () => !closed && !revokedDuringOp && bridged.isValid(),
          isRevoked: () => revokedDuringOp || authSession.isRevoked(),
          assertAuthValid() {
            if (closed) throw new StorageFault('unavailable');
            if (revokedDuringOp || !bridged.isValid()) throw new StorageFault('credentials');
          },
        };

        const revokePromise = new Promise((_, reject) => {
          unsubscribeRevoke = bridged.onRevoke(() => {
            abandoned = true;
            revokedDuringOp = true;
            diagnostics.revocationsAborted++;
            reject(new StorageFault('credentials'));
          });
        });

        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            abandoned = true;
            diagnostics.timeoutsTriggered++;
            try { dbSdk.goOffline(db); } catch {}
            authSession.guard.abortActiveSockets();
            reject(new StorageFault('ambiguous'));
          }, effectiveTimeoutMs);
          timer.unref();
        });

        // 7-8. Execute bounded operation with generation fencing.
        const workPromise = Promise.resolve().then(() => fn(db, ctx));
        // Prevent unhandled rejection if SDK promise settles after timeout/revocation.
        workPromise.catch(() => {});

        const outcome = await Promise.race([workPromise, timeoutPromise, revokePromise]);
        if (abandoned || closed || revokedDuringOp || !bridged.isValid()) {
          throw new StorageFault(revokedDuringOp || authSession.isRevoked() ? 'credentials' : 'ambiguous');
        }
        return outcome;
      } catch (error) {
        if (error instanceof StorageFault) throw error;
        if (revokedDuringOp || authSession.isRevoked()) throw new StorageFault('credentials');
        throw new StorageFault('ambiguous');
      } finally {
        clearTimeout(timer);
        unsubscribeRevoke();
        abandoned = true;
        // 10. Explicit per-session teardown in strict required order:
        //     goOffline(dbB) -> abortActiveSockets -> signOut(authB) -> deleteApp(appB).
        await bridged.teardown({
          fromRevoke: revokedDuringOp || authSession.isRevoked(),
          onStep: onTeardownStep,
        });
        diagnostics.sessionsClosed++;
      }
    });
  }

  async function readAuthoritativeLeaf(leafPath) {
    if (closed) throw new StorageFault('unavailable');
    if (authSession.isRevoked()) throw new StorageFault('credentials');
    diagnostics.authoritativeReadbacks++;
    return withFreshDatabaseSession(async (db, ctx) => {
      try {
        ctx.assertAuthValid();
        const snapshot = await dbSdk.get(dbSdk.ref(db, leafPath));
        if (ctx.isAbandoned() || !ctx.isAuthValid()) {
          throw new StorageFault(ctx.isRevoked() ? 'credentials' : 'ambiguous');
        }
        return snapshot.val();
      } catch (error) {
        if (error instanceof StorageFault) throw error;
        if (ctx.isRevoked()) throw new StorageFault('credentials');
        if (isPermissionDeniedError(error)) throw new StorageFault('permission');
        throw new StorageFault('ambiguous');
      }
    });
  }

  async function probeReadOnlyHandshake(options = {}) {
    if (!isCloudConfig || !isCloudVerification || !useUpdateCurrentUserBridge) {
      fail('read_only_probe_requires_staging_cloud_mode');
    }
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      fail('unexpected_probe_option');
    }
    for (const key of Object.keys(options)) {
      fail('unexpected_probe_option', key);
    }
    if (closed) throw new StorageFault('unavailable');
    if (authSession.isRevoked()) throw new StorageFault('credentials');

    diagnostics.readOnlyProbesAttempted++;
    emitSafeProbeLog(logger, 'read_only_probe_started');

    try {
      const result = await withFreshDatabaseSession(async (db, ctx) => {
        try {
          ctx.assertAuthValid();
          await Promise.resolve(onStage('before_read_only_probe', {
            path: READ_ONLY_PROBE_PATH,
            sessionId: ctx.sessionId,
            generation: ctx.generation,
          }));
          ctx.assertAuthValid();

          // Strictly read-only leaf probe: NEVER calls set, update, remove,
          // runTransaction, onDisconnect, ensureReading, or ensureHeartbeat.
          const snapshot = await dbSdk.get(dbSdk.ref(db, READ_ONLY_PROBE_PATH));
          if (ctx.isRevoked()) throw new StorageFault('credentials');
          if (ctx.isAbandoned() || !ctx.isAuthValid()) throw new StorageFault('ambiguous');

          const value = snapshot.val();
          if (value !== null) {
            if (typeof value !== 'string' || !Number.isFinite(protocol.utc(value))) {
              throw new StorageFault('conflict');
            }
          }

          return Object.freeze({
            ok: true,
            readOnly: true,
            path: `/${READ_ONLY_PROBE_PATH}`,
            present: value !== null,
            value,
            sessionId: ctx.sessionId,
            generation: ctx.generation,
            trustBoundary: authSession.trustBoundary,
          });
        } catch (error) {
          if (error instanceof StorageFault) throw error;
          if (ctx.isRevoked()) throw new StorageFault('credentials');
          if (isPermissionDeniedError(error)) throw new StorageFault('permission');
          throw new StorageFault('ambiguous');
        }
      });

      diagnostics.readOnlyProbesSucceeded++;
      emitSafeProbeLog(logger, 'read_only_probe_succeeded');
      return result;
    } catch (error) {
      diagnostics.readOnlyProbesFailed++;
      emitSafeProbeLog(logger, 'read_only_probe_failed');
      throw error;
    }
  }

  function assertNode1Sid(sid) {
    if (sid !== config.node.sid || sid !== '1') {
      throw new StorageFault('conflict');
    }
  }

  async function ensureReading(sid, sample) {
    if (isCloudConfig) {
      fail('staging_cloud_writes_disabled', 'staging-cloud mode permits read-only handshake probe only; writes remain disabled');
    }
    if (closed) throw new StorageFault('unavailable');
    if (authSession.isRevoked()) throw new StorageFault('credentials');
    assertNode1Sid(sid);
    if (!sample || typeof sample !== 'object' || sample.streetlight_id !== config.node.streetlightId) {
      throw new StorageFault('conflict');
    }

    let expectedCanonical;
    try {
      expectedCanonical = protocol.canonicalPayload(sample);
    } catch {
      throw new StorageFault('conflict');
    }

    const leafPath = `sensor_reading/1/${sample.reading_id}`;

    let uncertain = false;
    try {
      const txOutcome = await withFreshDatabaseSession(async (db, ctx) => {
        const target = dbSdk.ref(db, leafPath);
        let attempts = 0;
        let retryExhausted = false;
        let existingDetected = false;

        try {
          // Generation fence before dispatching mutation.
          ctx.assertAuthValid();
          await Promise.resolve(onStage('before_mutation', {
            op: 'reading',
            readingId: sample.reading_id,
            generation: ctx.generation,
          }));
          ctx.assertAuthValid();

          const result = await dbSdk.runTransaction(
            target,
            current => {
              if (ctx.isAbandoned() || !ctx.isAuthValid()) return undefined;
              attempts++;
              if (attempts > maxTransactionAttempts) {
                retryExhausted = true;
                return undefined;
              }
              if (current !== null) {
                existingDetected = true;
                return undefined;
              }
              return sample;
            },
            { applyLocally: false },
          );

          if (ctx.isRevoked()) throw new StorageFault('credentials');
          if (ctx.isAbandoned() || !ctx.isAuthValid()) throw new StorageFault('ambiguous');
          if (retryExhausted) {
            diagnostics.retryExhaustions++;
            throw new StorageFault('unavailable');
          }

          await onStage('after_reading_commit', {
            committed: result.committed,
            readingId: sample.reading_id,
            existingDetected,
          });

          if (ctx.isRevoked()) throw new StorageFault('credentials');
          if (ctx.isAbandoned() || !ctx.isAuthValid()) throw new StorageFault('ambiguous');

          if (result.committed) {
            const stored = result.snapshot.val();
            let actualCanonical;
            try {
              actualCanonical = protocol.canonicalPayload(stored);
            } catch {
              throw new StorageFault('ambiguous');
            }
            if (actualCanonical !== expectedCanonical) {
              throw new StorageFault('ambiguous');
            }
            return 'created';
          }
          return 'needs_readback';
        } catch (error) {
          if (error instanceof StorageFault) throw error;
          if (ctx.isRevoked()) throw new StorageFault('credentials');
          if (isPermissionDeniedError(error)) throw new StorageFault('permission');
          if (retryExhausted) {
            diagnostics.retryExhaustions++;
            throw new StorageFault('unavailable');
          }
          throw new StorageFault('ambiguous');
        }
      });

      if (txOutcome === 'created') {
        return 'created';
      }
      uncertain = true;
    } catch (error) {
      if (error instanceof StorageFault &&
          (error.kind === 'permission' || error.kind === 'conflict' ||
           error.kind === 'credentials' || error.kind === 'unavailable')) {
        throw error;
      }
      if (closed) throw new StorageFault('unavailable');
      if (authSession.isRevoked()) throw new StorageFault('credentials');
      // Ambiguous outcome (e.g. lost ack / disconnect / timeout): terminate uncertain session
      // (already done in finally + abortActiveSockets) and perform fresh authoritative readback.
      authSession.guard.abortActiveSockets();
      uncertain = true;
    }

    if (uncertain) {
      const observed = await readAuthoritativeLeaf(leafPath);
      if (observed === null) {
        throw new StorageFault('ambiguous');
      }
      let actualCanonical;
      try {
        actualCanonical = protocol.canonicalPayload(observed);
      } catch {
        throw new StorageFault('conflict');
      }
      if (actualCanonical !== expectedCanonical) {
        throw new StorageFault('conflict');
      }
      return 'already_present';
    }

    throw new StorageFault('ambiguous');
  }

  async function ensureHeartbeat(sid, timestamp) {
    if (isCloudConfig) {
      fail('staging_cloud_writes_disabled', 'staging-cloud mode permits read-only handshake probe only; writes remain disabled');
    }
    if (closed) throw new StorageFault('unavailable');
    if (authSession.isRevoked()) throw new StorageFault('credentials');
    assertNode1Sid(sid);

    const desiredMs = protocol.utc(timestamp);
    if (!Number.isFinite(desiredMs)) {
      throw new StorageFault('conflict');
    }
    const desiredIso = new Date(desiredMs).toISOString();
    const leafPath = 'streetlight/1/last_seen';

    let uncertain = false;
    try {
      const txOutcome = await withFreshDatabaseSession(async (db, ctx) => {
        const target = dbSdk.ref(db, leafPath);
        let attempts = 0;
        let retryExhausted = false;
        let malformedExisting = false;

        try {
          // Generation fence before dispatching mutation.
          ctx.assertAuthValid();
          await Promise.resolve(onStage('before_mutation', {
            op: 'heartbeat',
            desiredIso,
            generation: ctx.generation,
          }));
          ctx.assertAuthValid();

          const result = await dbSdk.runTransaction(
            target,
            current => {
              if (ctx.isAbandoned() || !ctx.isAuthValid()) return undefined;
              attempts++;
              if (attempts > maxTransactionAttempts) {
                retryExhausted = true;
                return undefined;
              }
              if (current === null) return desiredIso;
              const prevMs = protocol.utc(current);
              if (!Number.isFinite(prevMs)) {
                malformedExisting = true;
                return undefined;
              }
              return prevMs < desiredMs ? desiredIso : undefined;
            },
            { applyLocally: false },
          );

          if (ctx.isRevoked()) throw new StorageFault('credentials');
          if (ctx.isAbandoned() || !ctx.isAuthValid()) throw new StorageFault('ambiguous');
          if (malformedExisting) throw new StorageFault('conflict');
          if (retryExhausted) {
            diagnostics.retryExhaustions++;
            throw new StorageFault('unavailable');
          }

          await onStage('after_heartbeat_commit', {
            committed: result.committed,
            desiredIso,
          });

          if (ctx.isRevoked()) throw new StorageFault('credentials');
          if (ctx.isAbandoned() || !ctx.isAuthValid()) throw new StorageFault('ambiguous');

          if (result.committed) {
            const stored = result.snapshot.val();
            if (!(protocol.utc(stored) >= desiredMs)) {
              throw new StorageFault('ambiguous');
            }
            return 'advanced';
          }
          return 'needs_readback';
        } catch (error) {
          if (error instanceof StorageFault) throw error;
          if (ctx.isRevoked()) throw new StorageFault('credentials');
          if (malformedExisting) throw new StorageFault('conflict');
          if (isPermissionDeniedError(error)) throw new StorageFault('permission');
          if (retryExhausted) {
            diagnostics.retryExhaustions++;
            throw new StorageFault('unavailable');
          }
          throw new StorageFault('ambiguous');
        }
      });

      if (txOutcome === 'advanced') {
        return 'advanced';
      }
      uncertain = true;
    } catch (error) {
      if (error instanceof StorageFault &&
          (error.kind === 'permission' || error.kind === 'conflict' ||
           error.kind === 'credentials' || error.kind === 'unavailable')) {
        throw error;
      }
      if (closed) throw new StorageFault('unavailable');
      if (authSession.isRevoked()) throw new StorageFault('credentials');
      authSession.guard.abortActiveSockets();
      uncertain = true;
    }

    if (uncertain) {
      const observed = await readAuthoritativeLeaf(leafPath);
      if (observed === null) {
        throw new StorageFault('ambiguous');
      }
      const observedMs = protocol.utc(observed);
      if (!Number.isFinite(observedMs)) {
        throw new StorageFault('conflict');
      }
      if (observedMs >= desiredMs) {
        return observed === desiredIso ? 'advanced' : 'unchanged';
      }
      throw new StorageFault('ambiguous');
    }

    throw new StorageFault('ambiguous');
  }

  async function close() {
    if (closed) return;
    closed = true;
    authSession.guard.abortActiveSockets();
    const pendingDeletes = [];
    for (const app of [...activeApps]) {
      activeApps.delete(app);
      pendingDeletes.push(boundedPromise(appSdk.deleteApp(app), CLEANUP_TIMEOUT_MS));
    }
    await Promise.allSettled(pendingDeletes);
    await authSession.close();
  }

  return Object.freeze({
    config,
    authSession,
    guard: authSession.guard,
    trustBoundary: authSession.trustBoundary,
    authBridgeMode,
    authVerificationMode,
    isClosed: () => closed,
    diagnostics: () => Object.freeze({
      ...diagnostics,
      activeCloneCount: authSession.activeCloneCount(),
      bridge: authSession.bridgeDiagnostics(),
      rs256: authSession.rs256Diagnostics(),
    }),
    ensureReading,
    ensureHeartbeat,
    probeReadOnlyHandshake,
    close,
  });
}

module.exports = {
  WssAdapterError,
  AUTH_BRIDGE_MODES,
  AUTH_VERIFICATION_MODES,
  DEFAULT_MAX_TRANSACTION_ATTEMPTS,
  READ_ONLY_PROBE_PATH,
  REAL_STAGING_PERMITTED,
  createOfflineWssAdapter,
};
