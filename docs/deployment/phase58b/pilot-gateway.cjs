'use strict';

const protocol = require('../../../backend/ingestion-phase7/src/protocol.cjs');
const { Engine } = require('../../../backend/ingestion-phase7/src/engine.cjs');
const { createPhase22nIngressServer } = require('../../../backend/ingestion-phase22n/src/phase22n-https-ingress.cjs');
const { prepareNode1Update } = require('../phase58/atomic-node1-delivery.cjs');
const { binding } = require('./pilot-store.cjs');

const disabled = { status: 403, body: { code: 'staging_telemetry_disabled' } };

async function startGateway({ store, key, writer, reader, cutoff, clock, runId, port = 0, onFailure, log, checkpoint }) {
  const { deviceId, sid, keyId, version } = binding;
  const ledgerDevice = store.device(deviceId);
  if (!ledgerDevice || ledgerDevice.active !== 1 || ledgerDevice.sid !== sid ||
      ledgerDevice.logical_node !== binding.logicalNode ||
      ledgerDevice.key_id !== keyId || ledgerDevice.version !== version ||
      !Buffer.isBuffer(key) || key.length !== 32) throw new Error('Node 1 binding is invalid');
  const secrets = { get: (d, k, v) => d === deviceId && k === keyId && v === version ? key : null };
  const auth = new Engine({ ledger: store, secrets, clock });
  let active = null;

  async function submit(meta, raw) {
    if (!writer || cutoff.state().closedReason) return disabled;
    if (meta.deviceId !== deviceId) return { status: 403, body: { code: 'node1_only_restricted' } };
    try {
      const identity = await auth.authenticate(meta, raw);
      const payload = protocol.parseBody(raw);
      if (payload.row.streetlight_id !== 1) protocol.deny('cross_node_denied', 403);
      const existing = store.request(deviceId, meta.requestId);
      if (existing) {
        if (existing.digest !== payload.digest) protocol.deny('idempotency_conflict', 409);
        if (existing.state === 'COMPLETE') return auth.status(existing, true);
        protocol.deny('pilot_unsettled', 503);
      }
      if (active || store.unfinished().length) protocol.deny('pilot_busy', 503);
      const run = async () => {
        let entry;
        let admissionStarted = false;
        let transportFailure = false;
        try {
          const timestamp = protocol.utc(payload.row.timestamp);
          if (timestamp <= store.confirmedFloor()) protocol.deny('non_monotonic_timestamp', 422);
          transportFailure = true;
          const heartbeat = await reader.heartbeat();
          transportFailure = false;
          const previous = protocol.utc(heartbeat);
          if (!Number.isFinite(previous) || previous < store.confirmedFloor()) {
            transportFailure = true;
            throw new Error('Authoritative heartbeat below confirmed floor');
          }
          if (timestamp <= previous) protocol.deny('non_monotonic_timestamp', 422);
          const update = prepareNode1Update(payload.row, heartbeat);
          if (cutoff.state().closedReason) return disabled;
          admissionStarted = true;
          entry = store.admit(meta, payload, identity, clock(), runId, () => cutoff.reserve(binding));
          log({ event: 'writer_admitted', requestId: meta.requestId, readingId: payload.row.reading_id });
          await writer.dispatch(update, entry.grant);
          await checkpoint('after-atomic-update');
          store.confirm(entry.record);
          entry.grant.finish('confirmed');
          log({ event: 'receipt_confirmed', requestId: meta.requestId, readingId: payload.row.reading_id, timestamp: payload.row.timestamp });
          return auth.status(store.request(deviceId, meta.requestId));
        } catch (error) {
          if (entry && cutoff.state().inFlight) entry.grant.finish('unknown');
          if (entry || transportFailure || (admissionStarted && !(error instanceof protocol.Rejection))) {
            onFailure('gateway_delivery_unconfirmed');
          }
          if (error instanceof protocol.Rejection) return { status: error.status, body: { code: error.code } };
          return { status: 503, body: { code: 'commit_not_confirmed' } };
        }
      };
      active = run();
      try { return await active; } finally { active = null; }
    } catch (error) {
      return error instanceof protocol.Rejection
        ? { status: error.status, body: { code: error.code } }
        : { status: 503, body: { code: 'commit_not_confirmed' } };
    }
  }

  const ingress = createPhase22nIngressServer({
    engine: { submit }, ledger: store, secrets, trustLocalReverseProxy: true,
    processingTimeoutMs: 14_000,
    logger: ({ event, status, code, requestId }) => {
      if (event === 'phase22n_ingress_result') log({ event, status, code, requestId });
    },
  });
  const address = await ingress.listenLoopback(port);
  return {
    address,
    async close() {
      cutoff?.close('shutdown');
      ingress.server.closeIdleConnections();
      await Promise.all([ingress.close(), active]);
    },
  };
}

module.exports = { startGateway };
