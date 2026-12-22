'use strict';
// Summary-only production baseline. Reads Firebase; never prints row content or recipients.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { openTrustedFirebase } = require('../stage7-runtime/qualification-firebase.cjs');
const { stableJson } = require('../multi-node-write-guard.cjs');
const { regular, UIDS, SIDS, RULE_DIGEST, getJson, historical } = require('./production-readiness-four-node.cjs');
const digest = value => createHash('sha256').update(stableJson(value ?? null)).digest('hex');

async function capture(base) {
  const trusted = openTrustedFirebase(regular(path.join(base, 'credentials', 'luminagrid-workers-sa.json')));
  try {
    const { access_token: accessToken } = await trusted.app.options.credential.getAccessToken();
    const rules = await getJson('.settings/rules', { trusted: accessToken });
    if (rules.http !== 200 || digest(rules.value) !== RULE_DIGEST || rules.value?.rules?.['.write'] !== false) {
      throw new Error('Rules baseline differs from frozen authorization');
    }
    const read = async branch => (await trusted.db.ref(branch).once('value')).val();
    const [poles, readings, faults, notifications, energy, state, counter, mappings] = await Promise.all([
      read('streetlight'), read('sensor_reading'), read('fault_report'), read('notification'),
      read('energy_monthly'), read('backend_state'), read('counter'), read('device_authz'),
    ]);
    const perSid = Object.fromEntries(SIDS.map(sid => {
      const own = Object.entries(faults || {}).filter(([, f]) => String(f?.streetlight_id) === sid);
      const nodeEnergy = Object.fromEntries(Object.entries(energy || {}).map(([month, value]) =>
        [month, value?.nodes?.[sid]?.total_kwh ?? null]));
      return [sid, { readingCount: Object.keys(readings?.[sid] || {}).length,
        readingsDigest: digest(readings?.[sid]), poleDigest: digest(poles?.[sid]),
        status: poles?.[sid]?.status ?? null, heartbeat: poles?.[sid]?.last_seen ?? null,
        faultCount: own.length, pendingFaultCount: own.filter(([, f]) => f?.status === 'Pending').length,
        faultsDigest: digest(Object.fromEntries(own)), energyByMonth: nodeEnergy,
        energyCursorDigest: digest(state?.energy?.[sid]), faultCursorDigest: digest(state?.fault?.nodes?.[sid]),
        authMappingDigest: digest(mappings?.[UIDS[sid]]) }];
    }));
    return { observedUtc: new Date().toISOString(), rulesDigest: RULE_DIGEST, perSid,
      notificationCount: Object.keys(notifications || {}).length, notificationsDigest: digest(notifications),
      energyDigest: digest(energy), backendStateDigest: digest(state), countersDigest: digest(counter),
      historicalSid2Present: historical.filter(id => Boolean(readings?.['2']?.[id])).length,
      excludedSid5: { readingCount: Object.keys(readings?.['5'] || {}).length,
        readingsDigest: digest(readings?.['5']), poleDigest: digest(poles?.['5']) } };
  } finally { await trusted.close(); }
}

if (require.main === module) {
  if (process.argv.length !== 3 || process.argv[2] !== 'read-only' ||
      ['FIREBASE_DATABASE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_DATABASE_URL', 'FIREBASE_SERVICE_ACCOUNT',
        'GOOGLE_APPLICATION_CREDENTIALS', 'GCLOUD_PROJECT'].some(name => process.env[name])) {
    console.error('read_only_gate_failed'); process.exitCode = 1;
  } else {
    capture(path.join(process.env.LOCALAPPDATA, 'LuminaGrid')).then(result => console.log(JSON.stringify(result, null, 2)))
      .catch(() => { console.error('baseline_read_failed'); process.exitCode = 1; });
  }
}
module.exports = { capture };
