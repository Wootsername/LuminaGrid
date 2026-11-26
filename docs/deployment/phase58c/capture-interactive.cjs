'use strict';

// LuminaGrid Phase 58C — Interactive Deployed Dashboard Evidence Verifier.
// Accepts all legitimate physical states (DAYLIGHT, NIGHT - NORMAL, BULB FAULT,
// POWER FAULT, and fault recovery) by verifying that the deployed P-001 panel
// matches both the authenticated telemetry measurements AND the legitimate
// fault-worker operational status in Firebase RTDB.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const URL = 'https://luminagrid-cf8c4--preview-phase24-k3e41pu3.web.app/dashboard.html';

function classifyTelemetry({ ldr, voltage, current }) {
  if (Number(ldr) === 0) return 'DAYLIGHT';
  if (Number(voltage) < 3.0) return 'POWER_FAULT';
  if (Number(current) < 0.50) return 'BULB_FAULT';
  return 'NORMAL';
}

function isOperationalStateValid(telemetry, dbStatus, displayedOperational) {
  if (typeof displayedOperational !== 'string') return false;
  const cls = classifyTelemetry(telemetry);
  if (cls === 'POWER_FAULT' || cls === 'BULB_FAULT') {
    return dbStatus === 'Faulty' && displayedOperational.endsWith(' Faulty');
  }
  if (cls === 'NORMAL') {
    return dbStatus === 'Active' && displayedOperational.endsWith(' Active');
  }
  // DAYLIGHT: preserves unresolved nighttime hardware fault (Faulty) or remains Active.
  if (dbStatus !== 'Active' && dbStatus !== 'Faulty') return false;
  return displayedOperational.endsWith(' ' + dbStatus);
}

async function main() {
  const [directory, readingId, timestamp, voltage, current, power, ldr, light] = process.argv.slice(2);
  const puppeteer = require(path.join(process.env.LOCALAPPDATA,
    'npm-cache/_npx/55158e48eb5c59f7/node_modules/puppeteer-core'));
  const portFile = path.join(os.tmpdir(),
    'LuminaGrid-Phase28-Browser-357078c8dc0540c5aee9ad9a2d1309ae/DevToolsActivePort');
  const browser = await puppeteer.connect({
    browserURL: 'http://127.0.0.1:' + fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0],
    defaultViewport: null,
    protocolTimeout: 6000,
  });
  try {
    const page = (await browser.pages()).find(p => p.url().split(/[?#]/)[0] === URL);
    assert.ok(page, 'dashboard_tab_missing');
    if (!readingId) {
      assert.equal(await page.$eval('#detailPoleNo', el => el.textContent.trim()), 'P-001');
      assert.ok(await page.$eval('#nodeDetailView', el => !!el.offsetHeight));
      return;
    }
    assert.match(readingId, /^r_\d+_[a-f0-9]+$/);
    const expected = {
      readingId,
      timestamp,
      voltage: Number(voltage),
      current: Number(current),
      power: Number(power),
      ldr: Number(ldr),
      light,
      classification: classifyTelemetry({ ldr: Number(ldr), voltage: Number(voltage), current: Number(current) }),
    };
    const deadline = Math.min(Date.now() + 16_000, Date.parse(timestamp) + 87_000);
    assert.ok(deadline > Date.now(), 'freshness_budget_expired');
    const poll = await page.waitForFunction(want => {
      const view = nodeViews.get('1');
      const text = id => document.getElementById(id)?.textContent.trim();
      if (view?.readingKey !== want.readingId || view.reading.timestamp !== want.timestamp ||
          view.heartbeat !== want.timestamp || text('detailPoleNo') !== 'P-001') return false;
      const dbStatus = view?.streetlight?.status || null;
      const actual = {
        observedUtc: new Date().toISOString(),
        ...want,
        pole: text('detailPoleNo'),
        dbStatus,
        displayedVoltage: text('detailVoltage'),
        displayedCurrent: text('detailCurrent'),
        displayedPower: text('detailEnergy'),
        ambient: text('detailAmbient'),
        displayedLight: text('detailLightStatus'),
        connection: text('detailConnection'),
        operational: text('detailStatus'),
      };
      const sensorsMatch =
        actual.displayedVoltage === sensorValue(want.voltage, 0) &&
        actual.displayedCurrent === sensorValue(want.current, 2) &&
        actual.displayedPower === sensorValue(want.power, 1) &&
        actual.ambient === ldrLabel(want.ldr) &&
        actual.displayedLight === want.light &&
        actual.connection === 'ONLINE';
      if (!sensorsMatch) return false;
      let statusMatch = false;
      if (want.classification === 'POWER_FAULT' || want.classification === 'BULB_FAULT') {
        statusMatch = dbStatus === 'Faulty' && actual.operational?.endsWith(' Faulty');
      } else if (want.classification === 'NORMAL') {
        statusMatch = dbStatus === 'Active' && actual.operational?.endsWith(' Active');
      } else {
        statusMatch = (dbStatus === 'Active' || dbStatus === 'Faulty') &&
          actual.operational?.endsWith(' ' + dbStatus);
      }
      return statusMatch ? actual : false;
    }, { timeout: deadline - Date.now() }, expected);
    const observed = await poll.jsonValue();
    assert.ok(isOperationalStateValid(expected, observed.dbStatus, observed.operational), 'operational_mismatch');
    const panel = await page.$('#nodeDetailView');
    assert.ok(panel);
    await panel.evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    const session = await page.createCDPSession();
    const shot = await session.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    assert.ok(Date.now() - Date.parse(timestamp) <= 90_000, 'stale_capture');
    assert.equal(await page.evaluate(() => nodeViews.get('1').readingKey), readingId);
    fs.writeFileSync(path.join(directory, readingId + '-p001.png'), Buffer.from(shot.data, 'base64'));
    fs.writeFileSync(path.join(directory, readingId + '-p001.json'), JSON.stringify(observed, null, 2) + '\n');
  } finally {
    browser.disconnect();
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Interactive P-001 dashboard evidence failed:', err && err.message ? err.message : 'unavailable');
    process.exitCode = 1;
  });
}

module.exports = { classifyTelemetry, isOperationalStateValid };
