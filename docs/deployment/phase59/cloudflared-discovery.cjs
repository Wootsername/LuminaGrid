'use strict';

// LuminaGrid Phase 59B - Dynamic PID-Verified Cloudflare Readiness Discovery.
// Discovers the active cloudflared Windows service loopback readiness listener
// dynamically by matching Win32_Service ProcessId -> Get-NetTCPConnection
// Listen sockets on 127.0.0.1 / ::1, then probing /ready and requiring
// status === 200, readyConnections >= 1, and a non-empty connectorId.
// Fails closed if the service is stopped, has no owned listener, returns
// readyConnections < 1, or is spoofed by an unrelated process.

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const execFileAsync = promisify(execFile);
const MAX_CANDIDATE_LISTENERS = 8;

const SERVICE_QUERY_PS = [
  "$ErrorActionPreference = 'Stop'",
  "$svc = Get-CimInstance Win32_Service -Filter \"Name='cloudflared'\" -ErrorAction SilentlyContinue",
  "if (-not $svc) { '{\"serviceState\":\"Missing\",\"pid\":0,\"listeners\":[]}'; exit 0 }",
  '$cfPid = [int]$svc.ProcessId',
  '$state = [string]$svc.State',
  "if ($state -cne 'Running' -or $cfPid -le 0) { (@{ serviceState = $state; pid = $cfPid; listeners = @() } | ConvertTo-Json -Compress); exit 0 }",
  "$conns = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -eq $cfPid -and ($_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '::1') } | Sort-Object LocalPort, LocalAddress | Select-Object -First 8 | ForEach-Object { @{ address = [string]$_.LocalAddress; port = [int]$_.LocalPort; owningProcess = [int]$_.OwningProcess } })",
  '(@{ serviceState = $state; pid = $cfPid; listeners = @($conns) } | ConvertTo-Json -Compress -Depth 4)',
].join('; ');

function buildReadyUrl(address, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (address === '127.0.0.1') return `http://127.0.0.1:${port}/ready`;
  if (address === '::1') return `http://[::1]:${port}/ready`;
  return null;
}

async function defaultQueryServiceListeners({ timeoutMs = 4_000 } = {}) {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', SERVICE_QUERY_PS],
    { timeout: timeoutMs, windowsHide: true }
  );
  const text = String(stdout || '').trim();
  if (!text) return { serviceState: 'Unknown', pid: 0, listeners: [] };
  const parsed = JSON.parse(text);
  const rawListeners = Array.isArray(parsed.listeners)
    ? parsed.listeners
    : (parsed.listeners ? [parsed.listeners] : []);
  return {
    serviceState: String(parsed.serviceState || 'Unknown'),
    pid: Number.isInteger(parsed.pid) ? parsed.pid : Number(parsed.pid) || 0,
    listeners: rawListeners,
  };
}

async function defaultProbeReady(url, { timeoutMs = 1_800 } = {}) {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const httpStatus = resp.status;
    if (httpStatus !== 200) {
      return { ok: false, httpStatus, readyConnections: 0, connectorId: null, reason: `http_${httpStatus}` };
    }
    const body = await resp.json();
    const statusField = Number(body && body.status);
    const readyConnections = Number(body && body.readyConnections);
    const connectorId = typeof (body && body.connectorId) === 'string' ? body.connectorId.trim() : '';
    const valid = statusField === 200 && Number.isInteger(readyConnections) && readyConnections >= 1 && connectorId.length > 0;
    return {
      ok: valid,
      httpStatus,
      statusField,
      readyConnections: Number.isFinite(readyConnections) ? readyConnections : 0,
      connectorId: connectorId || null,
      reason: valid
        ? 'ready'
        : (readyConnections < 1 ? 'zero_ready_connections' : 'invalid_ready_payload'),
    };
  } catch (error) {
    return {
      ok: false,
      httpStatus: 0,
      readyConnections: 0,
      connectorId: null,
      reason: error && error.name === 'TimeoutError' ? 'probe_timeout' : 'probe_unreachable',
    };
  }
}

async function discoverCloudflaredReadiness({
  queryServiceListeners = defaultQueryServiceListeners,
  probeReady = defaultProbeReady,
} = {}) {
  let info;
  try {
    info = await queryServiceListeners();
  } catch (error) {
    return {
      ok: false,
      serviceState: 'Error',
      pid: 0,
      address: null,
      port: null,
      url: null,
      readyConnections: 0,
      connectorId: null,
      candidatesChecked: 0,
      reason: `service_query_failed:${error.message || 'unknown'}`,
    };
  }

  const serviceState = String(info && info.serviceState ? info.serviceState : 'Unknown');
  const pid = Number(info && info.pid) || 0;
  if (serviceState !== 'Running' || !Number.isInteger(pid) || pid <= 0) {
    return {
      ok: false,
      serviceState,
      pid,
      address: null,
      port: null,
      url: null,
      readyConnections: 0,
      connectorId: null,
      candidatesChecked: 0,
      reason: serviceState === 'Missing' ? 'cloudflared_service_missing' : `cloudflared_service_${serviceState.toLowerCase()}`,
    };
  }

  // Strictly enforce loopback-only AND owningProcess === cloudflared service PID
  const rawList = Array.isArray(info.listeners) ? info.listeners : [];
  const seen = new Set();
  const candidates = [];
  for (const item of rawList) {
    if (!item) continue;
    const owner = item.owningProcess !== undefined ? Number(item.owningProcess) : pid;
    if (owner !== pid) continue;
    const address = String(item.address || '');
    const port = Number(item.port);
    const url = buildReadyUrl(address, port);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    candidates.push({ address, port, url });
    if (candidates.length >= MAX_CANDIDATE_LISTENERS) break;
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      serviceState,
      pid,
      address: null,
      port: null,
      url: null,
      readyConnections: 0,
      connectorId: null,
      candidatesChecked: 0,
      reason: 'no_owned_loopback_listener',
    };
  }

  let lastUnready = null;
  for (const cand of candidates) {
    const probe = await probeReady(cand.url);
    if (probe && probe.ok && probe.readyConnections >= 1 && probe.connectorId) {
      return {
        ok: true,
        serviceState,
        pid,
        address: cand.address,
        port: cand.port,
        url: cand.url,
        readyConnections: probe.readyConnections,
        connectorId: probe.connectorId,
        candidatesChecked: candidates.length,
        reason: 'ready',
      };
    }
    if (probe && probe.httpStatus === 200) {
      lastUnready = { ...cand, probe };
    }
  }

  if (lastUnready) {
    return {
      ok: false,
      serviceState,
      pid,
      address: lastUnready.address,
      port: lastUnready.port,
      url: lastUnready.url,
      readyConnections: lastUnready.probe.readyConnections || 0,
      connectorId: lastUnready.probe.connectorId || null,
      candidatesChecked: candidates.length,
      reason: lastUnready.probe.reason || 'zero_ready_connections',
    };
  }

  return {
    ok: false,
    serviceState,
    pid,
    address: null,
    port: null,
    url: null,
    readyConnections: 0,
    connectorId: null,
    candidatesChecked: candidates.length,
    reason: 'no_valid_ready_endpoint',
  };
}

async function waitForCloudflaredReadiness({
  waitMs = 0,
  pollMs = 1_500,
  queryServiceListeners = defaultQueryServiceListeners,
  probeReady = defaultProbeReady,
  sleep = delay,
  now = Date.now,
} = {}) {
  const deadline = now() + Math.max(0, waitMs);
  let last = null;
  while (true) {
    last = await discoverCloudflaredReadiness({ queryServiceListeners, probeReady });
    if (last.ok) return last;
    if (now() >= deadline) return last;
    const remaining = Math.max(1, deadline - now());
    await sleep(Math.min(pollMs, remaining));
  }
}

function createCloudflaredMonitor({
  queryServiceListeners = defaultQueryServiceListeners,
  probeReady = defaultProbeReady,
  pidVerifyIntervalMs = 15_000,
  now = Date.now,
  onEvent = null,
} = {}) {
  let cached = null;

  return {
    getCached() {
      return cached ? { ...cached } : null;
    },
    reset() {
      cached = null;
    },
    async check() {
      const currentMs = now();
      if (cached && (currentMs - cached.lastPidVerifiedMs) < pidVerifyIntervalMs) {
        const probe = await probeReady(cached.url);
        if (probe && probe.ok && probe.readyConnections >= 1 && probe.connectorId === cached.connectorId) {
          return {
            ok: true,
            serviceState: 'Running',
            pid: cached.pid,
            address: cached.address,
            port: cached.port,
            url: cached.url,
            readyConnections: probe.readyConnections,
            connectorId: probe.connectorId,
            cached: true,
            reason: 'ready',
          };
        }
        // Fast-path failed or connector rotated -> invalidate cache and perform full PID-verified discovery
        cached = null;
      }

      const prev = cached;
      const fresh = await discoverCloudflaredReadiness({ queryServiceListeners, probeReady });
      if (!fresh.ok) {
        cached = null;
        return { ...fresh, cached: false };
      }

      const changed = !prev || prev.pid !== fresh.pid || prev.port !== fresh.port || prev.connectorId !== fresh.connectorId;
      cached = {
        pid: fresh.pid,
        address: fresh.address,
        port: fresh.port,
        url: fresh.url,
        connectorId: fresh.connectorId,
        lastPidVerifiedMs: now(),
      };
      if (changed && typeof onEvent === 'function') {
        try {
          onEvent({
            event: 'cloudflare_ready_discovered',
            pid: fresh.pid,
            port: fresh.port,
            url: fresh.url,
            readyConnections: fresh.readyConnections,
            connectorId: fresh.connectorId,
          });
        } catch {}
      }
      return { ...fresh, cached: false };
    },
  };
}

if (require.main === module) {
  const waitIdx = process.argv.indexOf('--wait-ms');
  const waitMs = waitIdx >= 0 ? Number(process.argv[waitIdx + 1]) || 0 : 0;
  waitForCloudflaredReadiness({ waitMs }).then(res => {
    process.stdout.write(JSON.stringify(res) + '\n');
    process.exitCode = res.ok ? 0 : 1;
  }).catch(err => {
    process.stdout.write(JSON.stringify({ ok: false, reason: err.message }) + '\n');
    process.exitCode = 1;
  });
}

module.exports = {
  buildReadyUrl,
  defaultQueryServiceListeners,
  defaultProbeReady,
  discoverCloudflaredReadiness,
  waitForCloudflaredReadiness,
  createCloudflaredMonitor,
};
