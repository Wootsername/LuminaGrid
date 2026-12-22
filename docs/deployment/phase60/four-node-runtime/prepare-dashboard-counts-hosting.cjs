'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const preview = 'https://luminagrid-cf8c4--preview-phase60-stale-telemetry-fyjyter2.web.app';
const sourceDigest = '7a5a238266bed89355ae634ce369301880de3d0bbbc2fe026df26bfd62c2a29b';
const dashboard = 'js/dashboard.js';
const files = [
  'index.html','dashboard.html','energy_data.html','energy-analytics.html','fault-records.html','maintenance.html',
  'node-management.html','notifications.html','super-admin.html','system-logs.html','user-management.html',
  'css/style.css','assets/login-bg.png','assets/logo1.png','assets/logo2.png',
  ...['auth','dashboard','data-service','energy-analytics','energy-data','engineering-preview','fault-records',
    'firebase-config','maintenance','node-management','node-registration','notifications','profile','report-exporter',
    'super-admin','system-logs','telemetry-time','user-management','utils'].map(name => `js/${name}.js`),
];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function main() {
  const output = process.argv[2];
  assert.ok(output && path.isAbsolute(output), 'An absolute new output directory is required');
  const original = new Map(await Promise.all(files.map(async file => {
    const result = await fetch(`${preview}/${file}`, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    assert.equal(result.status, 200, `Preview baseline unavailable for ${file}`);
    assert.ok(!file.endsWith('.js') || /javascript/.test(result.headers.get('content-type')), `Unexpected content type for ${file}`);
    const bytes = Buffer.from(await result.arrayBuffer());
    assert.ok(bytes.length, `Empty baseline asset ${file}`);
    return [file, bytes];
  })));
  const old = original.get(dashboard);
  assert.equal(sha(old), sourceDigest, 'Preview dashboard no longer matches the reviewed baseline');
  const from = '    if (node.status === "Active") activeCount++;\n' +
    '    else if (node.status === "Faulty") faultyCount++;\n' +
    '    else if (node.status === "Offline") offlineCount++;';
  const to = '    if (view.connection === "OFFLINE" || node.status === "Offline") offlineCount++;\n' +
    '    else if (node.status === "Active") activeCount++;\n' +
    '    else if (node.status === "Faulty") faultyCount++;';
  const text = old.toString('utf8').replace(/\r\n/g, '\n');
  assert.equal(text.split(from).length, 2, 'Expected exactly one KPI branch');
  const local = await fs.readFile(path.resolve(__dirname, '../../../../', dashboard), 'utf8');
  const updated = text.replace(from, to);
  assert.equal(updated, local.replace(/\r\n/g, '\n'), 'Local dashboard has additional changes');
  const candidate = Buffer.from(old.toString('utf8').includes('\r\n') ? updated.replace(/\n/g, '\r\n') : updated);
  await fs.mkdir(output);
  const hosting = { hosting: { site: 'luminagrid-cf8c4', public: 'public',
    headers: [{ source: '**/*.html', headers: [{ key: 'Cache-Control', value: 'no-cache' }] }] } };
  for (const [label, filesToWrite] of [['candidate', new Map(original).set(dashboard, candidate)], ['rollback', original]]) {
    const folder = path.join(output, label);
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'firebase.json'), JSON.stringify(hosting, null, 2));
    for (const [asset, bytes] of filesToWrite) {
      const target = path.join(folder, 'public', asset);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes, { flag: 'wx' });
    }
  }
  const manifest = { preview, onlyChangedAsset: dashboard, assets: files.map(file => ({
    file, rollbackSha256: sha(original.get(file)), candidateSha256: sha(file === dashboard ? candidate : original.get(file)),
  })) };
  await fs.writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ output, publicAssets: files.length, onlyChangedAsset: dashboard,
    before: sha(old), after: sha(candidate) }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
