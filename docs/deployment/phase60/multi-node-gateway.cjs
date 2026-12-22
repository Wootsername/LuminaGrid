'use strict';

// LuminaGrid Phase 60 - Multi-Node Authenticated Telemetry Gateway (Offline Preparation).
// Routes signed POST /v1/device/telemetry requests from authorized physical nodes (1..4)
// through one shared loopback origin (behind Cloudflare Tunnel), enforcing:
//   - Independent per-node HMAC-SHA256 authentication & replay protection.
//   - Strict deviceId -> sid binding (cross-node payloads rejected HTTP 403).
//   - Per-node least-privilege Firebase Auth writer dispatch (/device_authz/{uid}).
//   - Per-node admission isolation & failure counters so one node failing does NOT
//     halt healthy sibling nodes (except on shared security/integrity failure).

const protocol = require('../../../backend/ingestion-phase7/src/protocol.cjs');
const { Engine } = require('../../../backend/ingestion-phase7/src/engine.cjs');
const { createPhase22nIngressServer } = require('../../../backend/ingestion-phase22n/src/phase22n-https-ingress.cjs');
const { prepareNodeUpdate } = require('./multi-node-write-guard.cjs');

const DISABLED = Object.freeze({ status: 403, body: { code: 'staging_telemetry_disabled' } });

async function startMultiNodeGateway({
  registry,
  store,
  writersBySid,
  reader,
  cutoff,
  clock = Date.now,
  runId,
  port = 0,
  onNodeFailure = () => {},
  onGlobalFailure = () => {},
  log = () => {},
  traceHttp = false,
  checkpoint = async () => {},
}) {
  // Verify every authorized node is provisioned in SQLite and has its own dedicated writer
  for (const node of registry.list()) {
    const ledgerDevice = store.device(node.deviceId);
    if (!ledgerDevice || ledgerDevice.active !== 1 || ledgerDevice.sid !== node.sid ||
        ledgerDevice.logical_node !== node.logicalNode ||
        ledgerDevice.key_id !== node.keyId || ledgerDevice.version !== node.version) {
      throw new Error(`Node ${node.sid} (${node.deviceId}) ledger binding is invalid`);
    }
    if (!writersBySid.has(node.sid)) {
      throw new Error(`Node ${node.sid} (${node.deviceId}) lacks dedicated device_authz writer`);
    }
  }

  const secrets = registry.secretLookup();
  const auth = new Engine({ ledger: store, secrets, clock });
  const activeByDevice = new Map();
  const haltedDevices = new Map(); // deviceId -> reason (isolated per-node fail-closed)
  const failureCounts = new Map(); // deviceId -> count

  function haltNode(node, reason) {
    if (!haltedDevices.has(node.deviceId)) {
      haltedDevices.set(node.deviceId, reason);
      log({ event: 'node_halted_fail_closed', sid: node.sid, deviceId: node.deviceId, reason });
      onNodeFailure(node, reason);
    }
  }

  async function submit(meta, raw) {
    if (cutoff.state().closedReason) return DISABLED;

    const node = registry.byDeviceId(meta.deviceId);
    if (!node) {
      return { status: 403, body: { code: 'node_not_authorized' } };
    }
    if (haltedDevices.has(node.deviceId)) {
      return { status: 503, body: { code: 'node_halted_for_reconciliation' } };
    }

    const writer = writersBySid.get(node.sid);
    if (!writer) return DISABLED;

    try {
      const identity = await auth.authenticate(meta, raw);
      if (traceHttp) log({ event: 'authentication_passed', requestId: meta.requestId,
        deviceId: node.deviceId, sid: node.sid });
      const payload = protocol.parseBody(raw);

      // Strict cross-node prevention: authenticated deviceId MUST match payload streetlight_id
      if (payload.row.streetlight_id !== node.streetlightId) {
        log({
          event: 'cross_node_write_blocked',
          deviceId: node.deviceId,
          authorizedSid: node.sid,
          attemptedSid: payload.row.streetlight_id,
        });
        protocol.deny('cross_node_denied', 403);
      }

      const existing = store.request(node.deviceId, meta.requestId);
      if (existing) {
        if (existing.digest !== payload.digest) protocol.deny('idempotency_conflict', 409);
        if (existing.state === 'COMPLETE') return auth.status(existing, true);
        protocol.deny('node_unsettled', 503);
      }

      if (activeByDevice.has(node.deviceId) || store.unfinishedForDevice(node.deviceId).length) {
        protocol.deny('node_busy', 503);
      }

      const run = async () => {
        let entry;
        let admissionStarted = false;
        let transportFailure = false;
        try {
          const timestamp = protocol.utc(payload.row.timestamp);
          const floor = store.confirmedFloor(node.deviceId);
          if (timestamp <= floor) protocol.deny('non_monotonic_timestamp', 422);

          transportFailure = true;
          const heartbeat = await reader.heartbeat(node.sid);
          transportFailure = false;

          if (heartbeat !== null && heartbeat !== undefined) {
            const previous = protocol.utc(heartbeat);
            if (!Number.isFinite(previous) || previous < floor) {
              transportFailure = true;
              throw new Error(`Authoritative heartbeat invalid for Node ${node.sid}`);
            }
            if (timestamp <= previous) protocol.deny('non_monotonic_timestamp', 422);
          }

          const update = prepareNodeUpdate(node.sid, payload.row, heartbeat);
          if (cutoff.state().closedReason) return DISABLED;

          admissionStarted = true;
          entry = store.admit(node, meta, payload, identity, clock(), runId, () => cutoff.reserve(node));
          log({
            event: 'writer_admitted',
            sid: node.sid,
            deviceId: node.deviceId,
            requestId: meta.requestId,
            readingId: payload.row.reading_id,
          });

          await writer.dispatch(update, entry.grant);
          await checkpoint('after-atomic-update', node.sid);
          store.confirm(entry.record);
          entry.grant.finish('confirmed');
          failureCounts.set(node.deviceId, 0);

          log({
            event: 'receipt_confirmed',
            sid: node.sid,
            deviceId: node.deviceId,
            requestId: meta.requestId,
            readingId: payload.row.reading_id,
            timestamp: payload.row.timestamp,
          });
          return auth.status(store.request(node.deviceId, meta.requestId));
        } catch (error) {
          if (entry && entry.grant.isOpen()) entry.grant.finish('unknown');
          if (entry || transportFailure || (admissionStarted && !(error instanceof protocol.Rejection))) {
            const nextCount = (failureCounts.get(node.deviceId) || 0) + 1;
            failureCounts.set(node.deviceId, nextCount);
            if (error && error.code === 'GLOBAL_SECURITY_VIOLATION') {
              onGlobalFailure(error.message);
            } else {
              // Isolate failure to THIS node only; sibling nodes stay online!
              haltNode(node, 'node_delivery_unconfirmed');
            }
          }
          if (error instanceof protocol.Rejection) {
            return { status: error.status, body: { code: error.code } };
          }
          return { status: 503, body: { code: 'commit_not_confirmed' } };
        }
      };

      const promise = run();
      activeByDevice.set(node.deviceId, promise);
      try {
        return await promise;
      } finally {
        activeByDevice.delete(node.deviceId);
      }
    } catch (error) {
      return error instanceof protocol.Rejection
        ? { status: error.status, body: { code: error.code } }
        : { status: 503, body: { code: 'commit_not_confirmed' } };
    }
  }

  const ingress = createPhase22nIngressServer({
    engine: { submit },
    ledger: store,
    secrets,
    trustLocalReverseProxy: true,
    processingTimeoutMs: 14_000,
    logger: ({ event, status, code, requestId }) => {
      if (event === 'phase22n_ingress_result') log({ event, status, code, requestId });
    },
  });
  if (traceHttp) {
    ingress.server.prependListener('request', (req, res) => {
      const correlation = {
        requestId: req.headers['x-lg-request-id'],
        deviceId: req.headers['x-lg-device-id'],
        path: req.url,
        cfRay: req.headers['cf-ray'],
      };
      log({ event: 'request_received', ...correlation });
      req.once('aborted', () => log({ event: 'request_aborted', ...correlation }));
      res.once('finish', () => log({ event: 'response_finished', ...correlation, status: res.statusCode }));
      res.once('close', () => {
        if (!res.writableFinished) log({ event: 'response_closed_early', ...correlation,
          status: res.headersSent ? res.statusCode : undefined });
      });
    });
  }
  const address = await ingress.listenLoopback(port);

  return {
    address,
    getNodeStatus() {
      return registry.list().map(n => ({
        sid: n.sid,
        deviceId: n.deviceId,
        halted: haltedDevices.has(n.deviceId),
        haltReason: haltedDevices.get(n.deviceId) || null,
        failureCount: failureCounts.get(n.deviceId) || 0,
      }));
    },
    async close() {
      cutoff.close('shutdown');
      ingress.server.closeIdleConnections();
      await Promise.all([ingress.close(), ...activeByDevice.values()]);
    },
  };
}

module.exports = { startMultiNodeGateway };
