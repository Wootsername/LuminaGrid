'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const EVENTS = new Set(['session_started','request_received','authentication_passed','authentication_rejected',
  'request_completed','request_rejected','request_failed','writer_admitted','receipt_confirmed','worker_start',
  'worker_verified','worker_unverified','worker_failed','staging_restored','emergency_cutoff','session_terminated',
  'response_finished','response_closed_early','request_aborted']);
const CODES = new Set(['committed','invalid_signature','authentication_failed','cross_node_denied','stale_timestamp',
  'node_not_authorized','staging_telemetry_disabled','commit_not_confirmed','node_busy','node_slot_limit',
  'stage10_slot_limit','reading_conflict','idempotency_conflict','replay_denied','previous_runtime_replay',
  'malformed_headers','contract_rejected','non_monotonic_timestamp','admission_deadline','operator_stop',
  'worker_drain_deadline','emergency_marker_or_lock_lost','shared_worker_integrity','controller_lost','shutdown',
  'timestamp_out_of_window','unauthorized','invalid_json','invalid_probe_payload','replay_detected',
  'request_timeout','query_forbidden','probe_limit','session_deadline']);

// This candidate is used by isolated callers. Existing Windows and gateway entry points
// retain their qualified source. Callers must handle a logging error by closing admission.
function openAudit(file, runId) {
  if (!path.isAbsolute(file) || !/^(?:stage10|four-node)-[a-z0-9-]{4,39}$/.test(runId)) throw new Error('Invalid audit destination or run');
  const fd = fs.openSync(file, 'wx', 0o600);
  let sequence = 0;
  let closed = false;
  const started = performance.now();
  const receipts = new Map();

  function record(input) {
    if (closed) throw new Error('Audit is closed');
    let kind = input.kind === 'gateway' ? input.event : input.kind;
    if (kind === 'phase22n_ingress_result') {
      kind = input.status < 400 ? 'request_completed' : 'request_rejected';
    }
    if (!EVENTS.has(kind)) return;
    const value = { at: new Date().toISOString(), elapsedMs: Math.round(performance.now() - started),
      sequence: ++sequence, runId, pid: process.pid, kind };
    const receipt = Number.isSafeInteger(input.seq) ? receipts.get(input.seq) : null;
    const fields = { ...receipt, ...input };
    if (/^[a-f0-9]{32}$/.test(fields.requestId || fields.request_id || '')) value.requestId = fields.requestId || fields.request_id;
    if (/^lg22-node00[1-4]$/.test(fields.deviceId || '')) value.deviceId = fields.deviceId;
    if (/^[1-4]$/.test(String(fields.sid ?? ''))) value.sid = String(fields.sid);
    if (/^r_\d+_[a-f0-9]+$/.test(fields.readingId || '')) value.readingId = fields.readingId;
    if (Number.isSafeInteger(fields.seq) && fields.seq > 0) value.receiptSeq = fields.seq;
    if (Number.isInteger(fields.status) && fields.status >= 100 && fields.status <= 599) value.http = fields.status;
    if (['/v1/device/staging-probe','/v1/device/telemetry'].includes(fields.path)) value.path = fields.path;
    if (/^[a-f0-9]{16}-[A-Z]{3}$/i.test(fields.cfRay || '')) value.cfRay = fields.cfRay;
    if (CODES.has(fields.code)) value.code = fields.code;
    if (CODES.has(fields.reason)) value.reason = fields.reason;
    if (['CONFIRMED','INTENT','HOLD','ABSENT'].includes(fields.outcome)) value.outcome = fields.outcome;
    if (['WAITING','STARTED','DONE','SKIPPED'].includes(fields.worker)) value.worker = fields.worker;
    for (const name of ['admitted','qualified','unresolved']) {
      if (Number.isSafeInteger(fields[name]) && fields[name] >= 0) value[name] = fields[name];
    }
    fs.writeSync(fd, JSON.stringify(value) + '\n');
    fs.fsyncSync(fd);
  }

  function summary(value) {
    for (const receipt of value.receipts || []) {
      if (Number.isSafeInteger(receipt.seq)) receipts.set(receipt.seq, {
        requestId: receipt.request_id, sid: receipt.sid, readingId: receipt.readingId,
      });
    }
  }

  function authentication(authenticate) {
    return async (meta, body) => {
      try {
        const identity = await authenticate(meta, body);
        record({ kind: 'authentication_passed', requestId: meta.requestId, deviceId: meta.deviceId, sid: identity.sid });
        return identity;
      } catch (error) {
        record({ kind: 'authentication_rejected', requestId: meta.requestId, deviceId: meta.deviceId,
          status: error.status, code: error.code });
        throw error;
      }
    };
  }

  function request(submit) {
    return async (meta, body) => {
      record({ kind: 'request_received', requestId: meta.requestId, deviceId: meta.deviceId });
      try {
        const response = await submit(meta, body);
        record({ kind: response.status < 400 ? 'request_completed' : 'request_rejected',
          requestId: meta.requestId, deviceId: meta.deviceId, status: response.status, code: response.body?.code });
        return response;
      } catch (error) {
        record({ kind: 'request_failed', requestId: meta.requestId, deviceId: meta.deviceId });
        throw error;
      }
    };
  }

  try { record({ kind: 'session_started' }); }
  catch (error) { fs.closeSync(fd); throw error; }
  return { record, summary, authentication, request, close(status = {}) {
    if (closed) return;
    try { record({ ...status, kind: 'session_terminated' }); }
    finally { closed = true; fs.closeSync(fd); }
  } };
}

module.exports = { openAudit };
