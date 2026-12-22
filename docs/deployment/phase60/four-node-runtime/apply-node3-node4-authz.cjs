'use strict';
// One-time, exact-UID production authorization operation. Run only under the named approval.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { openTrustedFirebase } = require('../stage7-runtime/qualification-firebase.cjs');
const { stableJson } = require('../multi-node-write-guard.cjs');
const { audit, getJson, regular, RULE_DIGEST, ORIGIN, UIDS } = require('./production-readiness-four-node.cjs');

const APPROVAL = 'LUMINAGRID-NODE3-NODE4-PRODUCTION-AUTHZ-20261129';
const targets = Object.freeze([
  { sid: '3', uid: UIDS['3'], value: { node_id: 'node003', status: 'Active', streetlight_key: '3' } },
  { sid: '4', uid: UIDS['4'], value: { node_id: 'node004', status: 'Active', streetlight_key: '4' } },
]);
const preserveBranches = Object.freeze(['streetlight', 'sensor_reading', 'fault_report', 'notification',
  'energy_monthly', 'backend_state', 'counter', 'user', 'authz']);
const hash = value => createHash('sha256').update(stableJson(value ?? null)).digest('hex');
const equal = (left, right) => stableJson(left) === stableJson(right);
const blank = value => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === 'node_id,status,streetlight_key' &&
  value.node_id === '' && value.status === '' && value.streetlight_key === '';

function evidenceFile(base) {
  const directory = path.join(base, 'phase60-four-node');
  if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory).toLowerCase() !== directory.toLowerCase()) {
    throw new Error('protected_evidence_directory_invalid');
  }
  return path.join(directory, `authz-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.json`);
}

function persist(file, record) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}

async function etagRead(branch, token) {
  const url = new URL(`/${branch}.json`, ORIGIN);
  const response = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${token}`, 'X-Firebase-ETag': 'true' } });
  if (response.status !== 200 || !response.headers.get('etag')) {
    await response.body?.cancel(); throw new Error('etag_read_failed');
  }
  return { value: await response.json(), etag: response.headers.get('etag') };
}

async function conditionalPut(branch, value, etag, token) {
  const url = new URL(`/${branch}.json`, ORIGIN);
  const response = await fetch(url, { method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'If-Match': etag },
    body: JSON.stringify(value) });
  if (response.status === 200) { await response.body?.cancel(); return 'APPLIED'; }
  await response.body?.cancel();
  if (response.status === 412) return 'PRECONDITION_FAILED';
  throw new Error(`conditional_put_http_${response.status}`);
}

async function preservedSnapshot(trusted) {
  const read = async branch => (await trusted.db.ref(branch).once('value')).val();
  const branches = Object.fromEntries(await Promise.all(preserveBranches.map(async branch =>
    [branch, hash(await read(branch))])));
  const mappings = await read('device_authz');
  const otherMappings = Object.fromEntries(Object.entries(mappings || {}).filter(([uid]) =>
    uid !== UIDS['3'] && uid !== UIDS['4']));
  return { branches, otherMappingsDigest: hash(otherMappings),
    node1MappingDigest: hash(mappings?.[UIDS['1']]), node2MappingDigest: hash(mappings?.[UIDS['2']]) };
}

async function rulesCheck(token) {
  const rules = await getJson('.settings/rules', { trusted: token });
  if (rules.http !== 200 || hash(rules.value) !== RULE_DIGEST || rules.value?.rules?.['.write'] !== false) {
    throw new Error('rules_digest_changed');
  }
}

async function apply(base) {
  const file = evidenceFile(base);
  for (const marker of ['phase59/active-session.json', 'phase60-stage8/origin.lock',
    'phase60-stage10/origin.lock', 'phase60-four-node/origin.lock']) {
    if (fs.existsSync(path.join(base, marker))) throw new Error('production_origin_present');
  }
  const trusted = openTrustedFirebase(regular(path.join(base, 'credentials', 'luminagrid-workers-sa.json')));
  let token;
  let originals;
  let before;
  const applied = [];
  let result = { approval: APPROVAL, startedUtc: new Date().toISOString(), state: 'PREFLIGHT' };
  try {
    token = (await trusted.app.options.credential.getAccessToken()).access_token;
    await rulesCheck(token);
    const identity = await audit(base);
    if (!identity.distinctHmac || !identity.rules?.matchesFrozen || identity.historicalCount !== 4 ||
        !['1', '2'].every(sid => identity.devices[sid]?.auth && identity.devices[sid]?.mapping && identity.devices[sid]?.crossReadsDenied) ||
        !['3', '4'].every(sid => identity.devices[sid]?.auth && !identity.devices[sid]?.mapping &&
          identity.devices[sid]?.ownMappingRead && identity.devices[sid]?.crossReadsDenied && identity.devices[sid]?.pole)) {
      throw new Error('identity_preflight_failed');
    }
    originals = Object.fromEntries(await Promise.all(targets.map(async target =>
      [target.sid, await etagRead(`device_authz/${target.uid}`, token)])));
    if (!targets.every(target => blank(originals[target.sid].value))) throw new Error('mapping_not_blank');
    before = await preservedSnapshot(trusted);
    result = { ...result, state: 'CAPTURED', beforeUtc: new Date().toISOString(),
      originals, preservedBefore: before, targetPaths: targets.map(target => `device_authz/${target.uid}`) };
    persist(file, result); // Durable original values before any remote write.

    for (const target of targets) {
      const branch = `device_authz/${target.uid}`;
      let outcome;
      try { outcome = await conditionalPut(branch, target.value, originals[target.sid].etag, token); }
      catch {
        const observed = await etagRead(branch, token);
        if (equal(observed.value, target.value)) outcome = 'READBACK_CONFIRMED';
        else throw new Error('ambiguous_write_not_confirmed');
      }
      if (!['APPLIED', 'READBACK_CONFIRMED'].includes(outcome)) throw new Error('mapping_precondition_changed');
      applied.push(target);
      result.state = `SID_${target.sid}_WRITTEN`;
      result.writes = applied.map(item => ({ sid: item.sid, uid: item.uid, outcome }));
      persist(`${file}.step-${target.sid}`, result);
    }

    await rulesCheck(token);
    const after = await preservedSnapshot(trusted);
    if (!equal(before, after)) throw new Error('unrelated_branch_changed');
    for (const target of targets) {
      const observed = await etagRead(`device_authz/${target.uid}`, token);
      if (!equal(observed.value, target.value)) throw new Error('target_readback_mismatch');
    }
    const checked = await audit(base);
    if (!checked.pass || !['3', '4'].every(sid => checked.devices[sid]?.auth && checked.devices[sid]?.mapping &&
        checked.devices[sid]?.crossReadsDenied && checked.devices[sid]?.ownMappingRead)) {
      throw new Error('postwrite_authorization_failed');
    }
    result = { ...result, state: 'PASS', completedUtc: new Date().toISOString(), preservedAfter: after,
      validation: { allFourReadiness: true, crossNodeReadsDenied: true, rulesDigest: RULE_DIGEST } };
    persist(`${file}.result`, result);
    return { pass: true, evidence: path.basename(file), paths: targets.map(item => `device_authz/${item.uid}`),
      preserved: true, allFourReadiness: true };
  } catch (error) {
    const rollback = [];
    for (const target of [...applied].reverse()) {
      try {
        const branch = `device_authz/${target.uid}`;
        const current = await etagRead(branch, token);
        if (equal(current.value, originals[target.sid].value)) { rollback.push({ sid: target.sid, state: 'ORIGINAL_ALREADY_PRESENT' }); continue; }
        if (!equal(current.value, target.value)) throw new Error('rollback_value_changed');
        const outcome = await conditionalPut(branch, originals[target.sid].value, current.etag, token);
        if (outcome !== 'APPLIED' || !equal((await etagRead(branch, token)).value, originals[target.sid].value)) {
          throw new Error('rollback_unverified');
        }
        rollback.push({ sid: target.sid, state: 'RESTORED' });
      } catch { rollback.push({ sid: target.sid, state: 'MANUAL_REVIEW_REQUIRED' }); }
    }
    const failure = { ...result, state: 'FAIL', stoppedUtc: new Date().toISOString(),
      error: /^[a-z0-9_]+$/.test(error.message || '') ? error.message : 'operation_failed', rollback };
    if (originals) persist(`${file}.failure`, failure);
    return { pass: false, evidence: originals ? path.basename(file) : null, error: failure.error, rollback };
  } finally { await trusted.close(); }
}

if (require.main === module) {
  if (process.argv.length !== 3 || process.argv[2] !== APPROVAL ||
      ['FIREBASE_DATABASE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_DATABASE_URL', 'FIREBASE_SERVICE_ACCOUNT',
        'GOOGLE_APPLICATION_CREDENTIALS', 'GCLOUD_PROJECT', 'NODE_TLS_REJECT_UNAUTHORIZED'].some(name => process.env[name])) {
    console.error('explicit_authz_approval_required'); process.exitCode = 1;
  } else {
    apply(path.join(process.env.LOCALAPPDATA, 'LuminaGrid')).then(value => {
      console.log(JSON.stringify(value)); if (!value.pass) process.exitCode = 1;
    }).catch(() => { console.error('authz_operation_failed_before_report'); process.exitCode = 1; });
  }
}
module.exports = { apply, blank };
