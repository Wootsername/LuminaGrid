'use strict';

// Phase 21C: Isolated Production Read-Only Probe Adapter (OFFLINE ONLY).
//
// STRUCTURAL SAFETY & SCOPE NOTICE:
// - Structurally read-only: imports ONLY { getDatabase, ref, get, goOffline, enableLogging,
//   forceWebSockets } from the pinned firebase/database client SDK.
// - Contains zero mutation paths, zero streaming subscriptions, zero emulator redirects,
//   and zero privileged admin SDK imports.
// - Reads ONLY the single exact leaf '/streetlight/1/last_seen' on existing production
//   project 'luminagrid-cf8c4' ('asia-southeast1') after RS256 verification and Option B
//   in-memory Auth bridging.
// - Live network connections, live Firebase reads, and live production Rules remain
//   DISABLED and NOT AUTHORIZED in Phase 21C.

const path = require('node:path');
const { createRequire } = require('node:module');
const {
  PRODUCTION_ALLOWED_READ_PATH,
  LIVE_NETWORK_APPROVED,
  REAL_PRODUCTION_PERMITTED,
  assertArmedReadOnlyConfig,
} = require('./config.cjs');
const { createProductionReadOnlyAuthSession } = require('./auth-session.cjs');
const protocol = require('../../ingestion-phase7/src/protocol.cjs');
const { StorageFault } = require('../../ingestion-phase7/src/firebase-adapter.cjs');

const PHASE7_PKG = path.resolve(__dirname, '../../ingestion-phase7/package.json');
const loadPhase7 = createRequire(PHASE7_PKG);

const ALLOWED_PROBE_OPTIONS = new Set([
  'getCustomToken', 'authMockTransport', 'wsMockFactory', 'tlsCa', 'rs256',
  'clock', 'logger', 'marginMs', 'operationTimeoutMs', 'onStage', 'onTeardownStep',
]);
const ALLOWED_LOG_EVENTS = new Set([
  'prod_readonly_probe_started',
  'prod_readonly_probe_succeeded',
  'prod_readonly_probe_failed',
  'prod_readonly_probe_closed',
]);

class ProductionReadOnlyProbeError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ProductionReadOnlyProbeError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new ProductionReadOnlyProbeError(code, detail);
}

function emitSafeProbeLog(logger, event) {
  if (typeof logger !== 'function') return;
  if (!ALLOWED_LOG_EVENTS.has(event)) return;
  try {
    logger(Object.freeze({ event }));
  } catch {}
}

function isPermissionDeniedError(error) {
  if (!error) return false;
  const text = `${error.code || ''} ${error.message || ''}`;
  return /permission[_ -]?denied/i.test(text);
}

function createProductionReadOnlyProbe(rawConfig, options = {}) {
  // Step 1: Validate armed read-only config and option keys BEFORE touching guard or SDKs.
  const config = assertArmedReadOnlyConfig(rawConfig);
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    fail('invalid_probe_options');
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_PROBE_OPTIONS.has(key)) fail('unexpected_probe_option', key);
  }

  const {
    getCustomToken,
    authMockTransport,
    wsMockFactory,
    tlsCa,
    rs256,
    clock = Date.now,
    logger = () => {},
    marginMs,
    operationTimeoutMs,
    onStage = () => {},
    onTeardownStep = null,
  } = options;

  const effectiveTimeoutMs = operationTimeoutMs === undefined
    ? config.transport.operationTimeoutMs
    : operationTimeoutMs;
  if (!Number.isInteger(effectiveTimeoutMs) ||
      effectiveTimeoutMs < 50 ||
      effectiveTimeoutMs > config.transport.operationTimeoutMs) {
    fail('invalid_timeout');
  }

  // Step 2: Initialize isolated Auth session (installs transport-guard BEFORE SDK import).
  const authSession = createProductionReadOnlyAuthSession(config, {
    getCustomToken,
    authMockTransport,
    wsMockFactory,
    tlsCa,
    rs256,
    clock,
    logger,
    marginMs,
    timeoutMs: effectiveTimeoutMs,
  });

  // Step 3: Import ONLY read-only + lifecycle primitives from pinned firebase/database.
  let getDatabase;
  let ref;
  let get;
  let goOffline;
  let enableLogging;
  let forceWebSockets;
  try {
    const dbModule = loadPhase7('firebase/database');
    ({ getDatabase, ref, get, goOffline, enableLogging, forceWebSockets } = dbModule);
    authSession.guard.configureFirebaseDatabase({ enableLogging, forceWebSockets });
  } catch (error) {
    authSession.close().catch(() => {});
    throw error;
  }

  const databaseURL =
    `${config.firebase.protocol}//${config.firebase.databaseHost}?ns=${encodeURIComponent(config.firebase.namespace)}`;

  let closed = false;
  let sessionSequence = 0;
  let tail = Promise.resolve();
  const diagnostics = {
    sessionsOpened: 0,
    sessionsClosed: 0,
    probesAttempted: 0,
    probesSucceeded: 0,
    probesFailed: 0,
    timeoutsTriggered: 0,
    revocationsAborted: 0,
  };

  function serialize(fn) {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  }

  async function withFreshReadOnlySession(fn) {
    return serialize(async () => {
      if (closed) throw new StorageFault('unavailable');
      if (authSession.isRevoked()) throw new StorageFault('credentials');

      const sessionId = ++sessionSequence;
      diagnostics.sessionsOpened++;

      const appName = `phase21c-prod-ro-db-${process.pid}-${sessionId}`;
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
        bridged.assertValid();
        db = getDatabase(bridged.app);
        bridged.attachDatabase(db, { goOffline });
        bridged.assertValid();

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
            try { goOffline(db); } catch {}
            authSession.guard.abortActiveSockets();
            reject(new StorageFault('ambiguous'));
          }, effectiveTimeoutMs);
          timer.unref();
        });

        const workPromise = Promise.resolve().then(() => fn(db, ctx));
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
        await bridged.teardown({
          fromRevoke: revokedDuringOp || authSession.isRevoked(),
          onStep: onTeardownStep,
        });
        diagnostics.sessionsClosed++;
      }
    });
  }

  async function probeLastSeen(probeOptions = {}) {
    if (!probeOptions || typeof probeOptions !== 'object' || Array.isArray(probeOptions)) {
      fail('unexpected_probe_option');
    }
    for (const key of Object.keys(probeOptions)) {
      fail('unexpected_probe_option', key);
    }
    if (closed) throw new StorageFault('unavailable');
    if (authSession.isRevoked()) throw new StorageFault('credentials');

    diagnostics.probesAttempted++;
    emitSafeProbeLog(logger, 'prod_readonly_probe_started');

    try {
      const result = await withFreshReadOnlySession(async (db, ctx) => {
        try {
          ctx.assertAuthValid();
          await Promise.resolve(onStage('before_readonly_get', {
            path: PRODUCTION_ALLOWED_READ_PATH,
            sessionId: ctx.sessionId,
            generation: ctx.generation,
          }));
          ctx.assertAuthValid();

          const snapshot = await get(ref(db, PRODUCTION_ALLOWED_READ_PATH));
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
            path: `/${PRODUCTION_ALLOWED_READ_PATH}`,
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

      diagnostics.probesSucceeded++;
      emitSafeProbeLog(logger, 'prod_readonly_probe_succeeded');
      return result;
    } catch (error) {
      diagnostics.probesFailed++;
      emitSafeProbeLog(logger, 'prod_readonly_probe_failed');
      throw error;
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    authSession.guard.abortActiveSockets();
    await authSession.close();
    emitSafeProbeLog(logger, 'prod_readonly_probe_closed');
  }

  return Object.freeze({
    config,
    authSession,
    guard: authSession.guard,
    trustBoundary: authSession.trustBoundary,
    allowedReadPath: PRODUCTION_ALLOWED_READ_PATH,
    isClosed: () => closed,
    diagnostics: () => Object.freeze({
      ...diagnostics,
      activeCloneCount: authSession.activeCloneCount(),
      bridge: authSession.bridgeDiagnostics(),
      rs256: authSession.rs256Diagnostics(),
    }),
    probeLastSeen,
    close,
  });
}

module.exports = {
  ProductionReadOnlyProbeError,
  PRODUCTION_ALLOWED_READ_PATH,
  LIVE_NETWORK_APPROVED,
  REAL_PRODUCTION_PERMITTED,
  createProductionReadOnlyProbe,
};
