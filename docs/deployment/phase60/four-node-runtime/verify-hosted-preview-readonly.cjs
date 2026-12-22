'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const origin = 'https://luminagrid-cf8c4--preview-phase60-stale-telemetry-fyjyter2.web.app';
const assets = ['dashboard.html', 'js/dashboard.js', 'js/data-service.js', 'js/firebase-config.js', 'js/telemetry-time.js'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function verify() {
  const rows = [];
  for (const asset of assets) {
    const response = await fetch(`${origin}/${asset}`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(12_000) });
    const bytes = Buffer.from(await response.arrayBuffer());
    const local = path.resolve(__dirname, '../../../../', asset);
    rows.push({ asset, status: response.status, bytes: bytes.length, hostedSha256: sha(bytes),
      localSha256: fs.existsSync(local) ? sha(fs.readFileSync(local)) : null,
      matchesLocal: fs.existsSync(local) && sha(bytes) === sha(fs.readFileSync(local)),
      ...(asset === 'js/dashboard.js' && { genericStreetlightList: bytes.toString('utf8').includes('DataService.getStreetlights()'),
        genericPerNodeReading: bytes.toString('utf8').includes('DataService.getLatestReadingEntry(node.streetlight_id)') }),
    });
  }
  return { origin, checkedUtc: new Date().toISOString(), assets: rows,
    pass: rows.every(row => row.status === 200 && row.bytes > 0) &&
      rows.find(row => row.asset === 'js/dashboard.js')?.genericStreetlightList &&
      rows.find(row => row.asset === 'js/dashboard.js')?.genericPerNodeReading };
}

if (require.main === module) verify().then(value => { console.log(JSON.stringify(value, null, 2)); if (!value.pass) process.exitCode = 1; })
  .catch(() => { console.error('hosted_preview_read_failed'); process.exitCode = 1; });
module.exports = { verify };
