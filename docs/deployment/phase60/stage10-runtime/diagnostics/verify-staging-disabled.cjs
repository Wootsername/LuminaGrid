'use strict';
const http = require('node:http');
const assert = require('node:assert/strict');
const body = Buffer.from('{}');
const req = http.request({ hostname: '127.0.0.1', port: 8443, path: '/v1/device/telemetry',
  method: 'POST', agent: false, signal: AbortSignal.timeout(4000),
  headers: { 'content-type': 'application/json', 'content-length': body.length, 'x-forwarded-proto': 'https' },
}, res => {
  const chunks = [];
  res.on('data', chunk => chunks.push(chunk));
  res.on('end', () => {
    try {
      assert.equal(res.statusCode, 403);
      assert.equal(JSON.parse(Buffer.concat(chunks)).code, 'staging_telemetry_disabled');
      console.log('STAGING_TELEMETRY_HTTP_403');
    } catch { process.exitCode = 1; }
  });
});
req.on('error', () => { process.exitCode = 1; });
req.end(body);
