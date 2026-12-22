'use strict';

// LuminaGrid — Strictly Read-Only Deployed Firebase RTDB Security Rules Inspector.
// Uses existing backend/firebase-admin.js (GOOGLE_APPLICATION_CREDENTIALS) to perform ONE
// read-only HTTPS GET to /.settings/rules.json with Bearer auth header (zero token in URL,
// zero writes, zero credentials/tokens printed).

const https = require('node:https');
const path = require('node:path');

const { admin, DATABASE_URL } = require(path.resolve(__dirname, '../../firebase-admin.js'));

function fetchRulesReadOnly(databaseUrl, accessToken) {
  return new Promise((resolve, reject) => {
    const url = new URL('/.settings/rules.json', databaseUrl);
    const req = https.request(
      {
        hostname: url.hostname,
        port: 443,
        path: url.pathname,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        timeout: 12000,
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            reject(new Error(`RULES_GET_HTTP_${res.statusCode}`));
            return;
          }
          resolve(body);
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('RULES_GET_TIMEOUT')));
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  try {
    const cred = admin.app().options.credential;
    const tokenObj = await cred.getAccessToken();
    if (!tokenObj || !tokenObj.access_token) {
      throw new Error('NO_ACCESS_TOKEN');
    }
    const rawRules = await fetchRulesReadOnly(DATABASE_URL, tokenObj.access_token);
    let parsed;
    try {
      parsed = JSON.parse(rawRules);
    } catch {
      throw new Error('RULES_NOT_VALID_JSON');
    }
    const rules = parsed && parsed.rules ? parsed.rules : parsed;

    const sensorReadingNode = rules.sensor_reading || null;
    const streetlightNode = rules.streetlight || null;
    const deviceAuthzNode = rules.device_authz || null;

    const sensorStr = JSON.stringify(sensorReadingNode || {});
    const streetlightStr = JSON.stringify(streetlightNode || {});

    console.log('=== DEPLOYED FIREBASE RTDB RULES (READ-ONLY) ===');
    console.log(`DATABASE_ORIGIN=${new URL(DATABASE_URL).origin}`);
    console.log(`ROOT_READ=${JSON.stringify(rules['.read'])}`);
    console.log(`ROOT_WRITE=${JSON.stringify(rules['.write'])}`);
    console.log(`SENSOR_READING_REQUIRES_DEVICE_CLAIM=${/auth\.token\.device/.test(sensorStr) ? 'YES' : 'NO'}`);
    console.log(`STREETLIGHT_REQUIRES_DEVICE_CLAIM=${/auth\.token\.device/.test(streetlightStr) ? 'YES' : 'NO'}`);
    console.log('--- device_authz ---');
    console.log(JSON.stringify(deviceAuthzNode, null, 2));
    console.log('--- sensor_reading ---');
    console.log(JSON.stringify(sensorReadingNode, null, 2));
    console.log('--- streetlight ---');
    console.log(JSON.stringify(streetlightNode, null, 2));
    console.log('RTDB_RULES_INSPECT_READONLY=PASS');
  } finally {
    try { await admin.app().delete(); } catch {}
  }
}

main().catch(err => {
  console.error(`RTDB_RULES_INSPECT_READONLY=FAIL (${err && err.message ? err.message : 'ERROR'})`);
  process.exit(1);
});
