'use strict';

// Real end-to-end public Cloudflare Quick Tunnel verification against the exact
// byte-level HTTP/1.1 + BearSSL TLS 1.2 requirements of installed firmware ClientCore.h!
//
// Starts:
//   1. run-phase22n-ingress.cjs --mode staging --port 8443 (127.0.0.1 only, ZERO Firebase writes)
//   2. Official cloudflared.exe tunnel --url http://127.0.0.1:8443 --no-autoupdate
// Tests over the ACTUAL public https://<slug>.trycloudflare.com endpoint:
//   - TLS 1.2 handshake with hostname/SNI verification + single-root CA PEM (< 2048 B) + DER SHA-256
//   - Exact ClientCore.h HttpResponse parser checks (<= 24 headers, Content-Length <= 256,
//     exact Content-Type: application/json, NO Transfer-Encoding, NO Content-Encoding, total < 2304 B)
//   - Authenticated POST /v1/device/staging-probe -> 200 committed receipt verified
//   - Signed POST /v1/device/telemetry -> REJECTED 403 staging_telemetry_disabled
// Always tears down both tunnel and local server before exit.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { setTimeout: sleep } = require('node:timers/promises');

const phase7Dir = path.resolve(__dirname, '../../ingestion-phase7');
const protocol = require(path.join(phase7Dir, 'src/protocol.cjs'));
const { STAGING_PROBE_PATH } = require('../src/phase22n-https-ingress.cjs');
const { startPhase22nIngressRuntime } = require('../src/run-phase22n-ingress.cjs');

const CLOUDFLARED = path.join(
  process.env.LOCALAPPDATA || os.tmpdir(),
  'LuminaGrid',
  'tools',
  'cloudflared.exe',
);

// Exact faithful port of ClientCore.h::HttpResponse::feed() + committed()
function parseClientCoreHttpResponse(rawStr) {
  const result = {
    rawBytes: Buffer.byteLength(rawStr, 'utf8'),
    status: -1,
    headerCount: 0,
    headers: [],
    hasTransferEncoding: false,
    hasContentEncoding: false,
    contentLength: null,
    contentType: null,
    body: '',
    clientCoreValid: false,
    failureReasons: [],
  };

  if (result.rawBytes >= 2304) result.failureReasons.push(`exceeds_RESPONSE_MAX_2304(${result.rawBytes})`);
  const sep = rawStr.indexOf('\r\n\r\n');
  if (sep < 0) {
    result.failureReasons.push('missing_header_terminator');
    return result;
  }
  if (sep > 2044) result.failureReasons.push(`headers_exceed_2044(${sep})`);

  const firstEnd = rawStr.indexOf('\r\n');
  const statusLine = rawStr.slice(0, firstEnd);
  if (!statusLine.startsWith('HTTP/1.1 ') || statusLine.length < 13 || statusLine[12] !== ' ' || !/^\d{3}$/.test(statusLine.slice(9, 12))) {
    result.failureReasons.push(`invalid_status_line(${statusLine})`);
    return result;
  }
  result.status = Number(statusLine.slice(9, 12));

  const seen = new Set();
  let robotsNoneSeen = false;
  const lines = rawStr.slice(firstEnd + 2, sep).split('\r\n');
  result.headerCount = lines.length;
  for (const line of lines) {
    if (line.length > 256) result.failureReasons.push(`header_line_gt_256(${line.length})`);
    const colon = line.indexOf(':');
    if (colon <= 0) {
      result.failureReasons.push(`malformed_header(${line})`);
      continue;
    }
    const name = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).replace(/^ +/, '');
    result.headers.push([name, value]);
    if (seen.has(name)) {
      if (!(name === 'x-robots-tag' && robotsNoneSeen && value === 'none')) {
        result.failureReasons.push(`duplicate_header(${name})`);
      }
    }
    if (name === 'x-robots-tag' && value === 'none') robotsNoneSeen = true;
    seen.add(name);
    if (name === 'transfer-encoding') {
      result.hasTransferEncoding = true;
      result.failureReasons.push(`forbidden_transfer_encoding(${value})`);
    }
    if (name === 'content-encoding') {
      result.hasContentEncoding = true;
      result.failureReasons.push(`forbidden_content_encoding(${value})`);
    }
    if (name === 'content-length') {
      if (!/^\d{1,3}$/.test(value)) {
        result.failureReasons.push(`invalid_content_length(${value})`);
      } else {
        result.contentLength = Number(value);
      }
    }
    if (name === 'content-type') {
      result.contentType = value;
    }
  }

  if (result.headerCount > 24) result.failureReasons.push(`header_count_gt_24(${result.headerCount})`);
  if (result.contentLength === null) result.failureReasons.push('missing_content_length');
  else if (result.contentLength > 256) result.failureReasons.push(`content_length_gt_256(${result.contentLength})`);
  if (result.contentType !== 'application/json') {
    result.failureReasons.push(`content_type_mismatch(${result.contentType})`);
  }

  result.body = rawStr.slice(sep + 4);
  if (result.contentLength !== null && Buffer.byteLength(result.body, 'utf8') !== result.contentLength) {
    result.failureReasons.push(`body_length_mismatch(${Buffer.byteLength(result.body, 'utf8')}!=${result.contentLength})`);
  }

  result.clientCoreValid = result.failureReasons.length === 0;
  return result;
}

function buildFirmwareWireRequest(host, reqPath, keyBuf, bodyStr, ts, nonce, reqId) {
  const meta = {
    method: 'POST',
    path: reqPath,
    audience: protocol.AUDIENCE,
    deviceId: 'lg22-node001',
    keyId: 'k_node001_v1',
    version: '1',
    timestamp: ts,
    nonce,
    requestId: reqId,
  };
  const sig = protocol.mac(keyBuf, meta, protocol.sha(Buffer.from(bodyStr, 'utf8')));
  return (
    `POST ${reqPath} HTTP/1.1\r\n` +
    `Host: ${host}\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(bodyStr, 'utf8')}\r\n` +
    `Connection: close\r\n` +
    `X-LG-Device-Id: ${meta.deviceId}\r\n` +
    `X-LG-Key-Id: ${meta.keyId}\r\n` +
    `X-LG-Key-Version: ${meta.version}\r\n` +
    `X-LG-Timestamp: ${meta.timestamp}\r\n` +
    `X-LG-Nonce: ${meta.nonce}\r\n` +
    `X-LG-Request-Id: ${meta.requestId}\r\n` +
    `X-LG-Signature: ${sig}\r\n\r\n` +
    bodyStr
  );
}

function sendRawTls12Request(host, wireReq, customCaPem = null) {
  return new Promise((resolve, reject) => {
    const opts = {
      host,
      port: 443,
      servername: host,
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      rejectUnauthorized: true,
    };
    if (customCaPem) opts.ca = customCaPem;

    const sock = tls.connect(opts, () => {
      const protocolVer = sock.getProtocol();
      const cipher = sock.getCipher();
      const peerChain = [];
      let cur = sock.getPeerCertificate(true);
      const seenFp = new Set();
      while (cur && cur.raw && !seenFp.has(cur.fingerprint256)) {
        seenFp.add(cur.fingerprint256);
        const x = new crypto.X509Certificate(cur.raw);
        peerChain.push({
          subject: x.subject.replace(/\n/g, ', '),
          issuer: x.issuer.replace(/\n/g, ', '),
          validFrom: x.validFrom,
          validTo: x.validTo,
          derSha256: crypto.createHash('sha256').update(x.raw).digest('hex'),
          pem: x.toString(),
        });
        cur = cur.issuerCertificate;
      }

      const chunks = [];
      sock.on('data', d => chunks.push(d));
      sock.on('end', () => {
        resolve({
          protocolVer,
          cipher,
          peerChain,
          rawResponse: Buffer.concat(chunks).toString('utf8'),
        });
      });
      sock.write(wireReq);
    });
    sock.setTimeout(15000, () => {
      sock.destroy(new Error('TLS_SOCKET_TIMEOUT'));
    });
    sock.on('error', reject);
  });
}

function findMatchingTrustedRootPem(topIssuerCert) {
  // Match the chain's issuer against Node's built-in Mozilla root CA store (same roots used by browsers/BearSSL)
  const topX = new crypto.X509Certificate(topIssuerCert.pem);
  for (const rootPem of tls.rootCertificates) {
    try {
      const rootX = new crypto.X509Certificate(rootPem);
      if (topX.checkIssued(rootX) && topX.verify(rootX.publicKey)) {
        return {
          subject: rootX.subject.replace(/\n/g, ', '),
          validFrom: rootX.validFrom,
          validTo: rootX.validTo,
          derSha256: crypto.createHash('sha256').update(rootX.raw).digest('hex'),
          pem: rootX.toString(),
        };
      }
    } catch {}
  }
  return null;
}

(async () => {
  assert.ok(fs.existsSync(CLOUDFLARED), `cloudflared not found at ${CLOUDFLARED}`);

  const sandbox = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'LuminaGrid-Phase22N-TunnelTest-'));
  const keyHex = crypto.randomBytes(32).toString('hex');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const hmacFile = path.join(sandbox, 'node1-hmac.hex');
  const receiptLog = path.join(sandbox, 'receipts.jsonl');
  const ledgerPath = path.join(sandbox, 'ledger.sqlite');
  fs.writeFileSync(hmacFile, keyHex, 'utf8');

  const rt = await startPhase22nIngressRuntime({
    mode: 'staging',
    port: 8443,
    hmacFile,
    receiptLog,
    ledgerPath,
    allowLiveProductionWrites: false,
    emulatorPort: null,
  });

  let cf = null;
  try {
    cf = spawn(CLOUDFLARED, ['tunnel', '--url', 'http://127.0.0.1:8443', '--no-autoupdate'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let tunnelHost = null;
    const cfLogs = [];
    const onData = d => {
      const s = d.toString('utf8');
      cfLogs.push(s);
      const m = s.match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/);
      if (m) tunnelHost = m[1];
    };
    cf.stdout.on('data', onData);
    cf.stderr.on('data', onData);

    for (let i = 0; i < 60 && !tunnelHost; i++) {
      if (cf.exitCode !== null) throw new Error(`cloudflared exited early (${cf.exitCode}): ${cfLogs.join('')}`);
      await sleep(500);
    }
    assert.ok(tunnelHost, `Timed out waiting for trycloudflare.com URL:\n${cfLogs.join('')}`);
    console.log(`TUNNEL_ESTABLISHED: https://${tunnelHost}`);

    // Wait for trycloudflare.com DNS + edge route propagation
    let firstRes = null;
    const reqId1 = crypto.randomBytes(16).toString('hex');
    for (let attempt = 1; attempt <= 12; attempt++) {
      try {
        const nowIso = new Date().toISOString();
        const body = JSON.stringify({ probe: 'phase22n_connectivity', streetlight_id: 1, timestamp: nowIso });
        const wire = buildFirmwareWireRequest(
          tunnelHost, STAGING_PROBE_PATH, keyBuf, body, nowIso, crypto.randomBytes(16).toString('hex'), reqId1,
        );
        firstRes = await sendRawTls12Request(tunnelHost, wire);
        break;
      } catch (err) {
        if (attempt === 12) throw err;
        await sleep(2000);
      }
    }

    const topCert = firstRes.peerChain[firstRes.peerChain.length - 1];
    const trustedRoot = findMatchingTrustedRootPem(topCert) || topCert;
    const rootPemLen = Buffer.byteLength(trustedRoot.pem, 'utf8');
    console.log(JSON.stringify({
      event: 'tls12_chain_inspected',
      protocol: firstRes.protocolVer,
      cipher: firstRes.cipher && firstRes.cipher.name,
      chainLength: firstRes.peerChain.length,
      rootSubject: trustedRoot.subject,
      rootValidTo: trustedRoot.validTo,
      rootPemBytes: rootPemLen,
      fitsEsp32ProvCaBuf2048: rootPemLen < 2048,
      rootDerSha256: trustedRoot.derSha256,
    }));

    // Re-verify TLS 1.2 using ONLY the single extracted Root CA PEM (exact BearSSL trust anchor test!)
    const reqId2 = crypto.randomBytes(16).toString('hex');
    const nowIso2 = new Date().toISOString();
    const probeBody2 = JSON.stringify({ probe: 'phase22n_connectivity', streetlight_id: 1, timestamp: nowIso2 });
    const wire2 = buildFirmwareWireRequest(
      tunnelHost, STAGING_PROBE_PATH, keyBuf, probeBody2, nowIso2, crypto.randomBytes(16).toString('hex'), reqId2,
    );
    const pinnedRes = await sendRawTls12Request(tunnelHost, wire2, trustedRoot.pem);
    const parsedProbe = parseClientCoreHttpResponse(pinnedRes.rawResponse);
    console.log(JSON.stringify({
      event: 'public_tunnel_staging_probe_result',
      tlsProtocol: pinnedRes.protocolVer,
      singleRootPinnedOk: true,
      httpStatus: parsedProbe.status,
      rawBytes: parsedProbe.rawBytes,
      headerCount: parsedProbe.headerCount,
      contentType: parsedProbe.contentType,
      contentLength: parsedProbe.contentLength,
      hasTransferEncoding: parsedProbe.hasTransferEncoding,
      hasContentEncoding: parsedProbe.hasContentEncoding,
      clientCoreValid: parsedProbe.clientCoreValid,
      failureReasons: parsedProbe.failureReasons,
      body: parsedProbe.body,
      headers: parsedProbe.headers,
    }));

    // Verify POST /v1/device/telemetry is REJECTED (403 staging_telemetry_disabled) through the SAME public tunnel!
    const telIso = new Date().toISOString();
    const telBody = protocol.canonicalPayload({
      current: 1.8, voltage: 12.0, ambient_light: 1, power_consumption: 21.6,
      light_status: 'ON', timestamp: telIso, reading_id: 'r_2201_ff01', streetlight_id: 1,
    });
    const telWire = buildFirmwareWireRequest(
      tunnelHost, protocol.PATH, keyBuf, telBody, telIso,
      crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex'),
    );
    const telRes = await sendRawTls12Request(tunnelHost, telWire, trustedRoot.pem);
    const parsedTel = parseClientCoreHttpResponse(telRes.rawResponse);
    console.log(JSON.stringify({
      event: 'public_tunnel_telemetry_rejection_result',
      httpStatus: parsedTel.status,
      body: parsedTel.body,
      rejectedAsExpected: parsedTel.status === 403 && parsedTel.body.includes('staging_telemetry_disabled'),
    }));

    assert.equal(pinnedRes.protocolVer, 'TLSv1.2');
    assert.ok(rootPemLen < 2048, `Root CA PEM ${rootPemLen} B >= 2048 B buffer`);
    assert.equal(parsedProbe.status, 200);
    assert.equal(parsedTel.status, 403);
    assert.ok(parsedTel.body.includes('staging_telemetry_disabled'));
    assert.equal(parsedProbe.clientCoreValid, true, `ClientCore.h rejected tunnel response: ${parsedProbe.failureReasons.join(', ')}`);
    const bodyObj = JSON.parse(parsedProbe.body);
    assert.equal(bodyObj.code, 'committed');
    assert.equal(bodyObj.request_id, reqId2);
    console.log('PUBLIC_TUNNEL_CLIENTCORE_VERIFICATION:ALL_PASSED');
  } finally {
    if (cf && cf.exitCode === null) {
      try { cf.kill(); } catch {}
    }
    await rt.shutdown();
    try { fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
})().catch(err => {
  console.error('PUBLIC_TUNNEL_VERIFICATION_FAILED:', err && err.stack ? err.stack : String(err));
  process.exit(1);
});
