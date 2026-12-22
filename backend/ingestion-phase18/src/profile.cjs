'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { createHash, X509Certificate } = require('node:crypto');
const { AUDIENCE } = require('../../ingestion-phase7/src/protocol.cjs');
const { production } = require('../../ingestion-phase10/src/config.cjs');
const { loadTlsProfile } = require('../../ingestion-phase10/src/tls-profile.cjs');
const { assertProtectedDirectory, assertProtectedFile } = require('../../ingestion-phase12/src/protected-files.cjs');
const pin = require('../../ingestion-phase11/runtime-pin.json');

const exact = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const labDirectory = '/etc/luminagrid-ram-lab';

function validateProfile(profile) {
  if (!exact(profile, ['scope', 'approved', 'hostname', 'port', 'identity', 'tls']) || profile.approved !== true ||
      !['loopback-validation', 'owner-lab'].includes(profile.scope)) throw Error('lab_profile_rejected');
  const { hostname, port, scope, identity, tls } = profile;
  const local = scope === 'loopback-validation';
  if (typeof hostname !== 'string' || hostname.length > 253 || production(hostname) ||
      /firebaseio\.com|firebasedatabase\.app/.test(hostname) ||
      !hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      (local ? !hostname.endsWith('.test') : !/^[^.]+\.[^.]+\.ts\.net$/.test(hostname)))
    throw Error('lab_hostname_rejected');
  if (!Number.isInteger(port) || (local ? port !== 0 : port !== 8443)) throw Error('lab_port_rejected');
  if (!exact(identity, ['deviceId', 'keyId', 'version']) ||
      !identifier(identity.deviceId) || !identifier(identity.keyId) ||
      typeof identity.version !== 'string' || !/^[1-9][0-9]{0,8}$/.test(identity.version) ||
      (!local && [identity.deviceId, identity.keyId].some(value => /^(?:synthetic|fixture|offline|test)/i.test(value))))
    throw Error('lab_identity_rejected');
  if (!exact(tls, ['certPath', 'keyPath', 'rootPath', 'rootSha256']) ||
      typeof tls.rootSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(tls.rootSha256) ||
      ['certPath', 'keyPath', 'rootPath'].some(field => typeof tls[field] !== 'string' || !path.isAbsolute(tls[field])))
    throw Error('lab_tls_profile_rejected');
  return Object.freeze({
    scope, hostname, port, identity: Object.freeze({ ...identity }), tls: Object.freeze({ ...tls }),
  });
}

function validateOwnerFiles(config) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid() === 0 ||
      process.getgid() === 0 || process.versions.node !== pin.node)
    throw Error('lab_service_identity_rejected');
  const coreLimits = fs.readFileSync('/proc/self/limits', 'utf8');
  if (!/^Max core file size\s+0\s+0\s+bytes\s*$/m.test(coreLimits)) throw Error('lab_core_dump_limits_rejected');
  const digest = createHash('sha256').update(fs.readFileSync('/proc/self/exe')).digest('hex');
  if (digest !== 'a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01')
    throw Error('lab_runtime_rejected');
  const gid = process.getgid();
  assertProtectedDirectory(labDirectory, 0, gid);
  const tlsDirectory = path.join(labDirectory, 'tls');
  assertProtectedDirectory(tlsDirectory, 0, gid);
  if (fs.statfsSync(tlsDirectory).type !== 0xef53) throw Error('lab_protected_filesystem_required');
  for (const [field, leaf] of Object.entries({ certPath: 'chain.pem', keyPath: 'key.pem', rootPath: 'root.pem' })) {
    if (config.tls[field] !== path.join(tlsDirectory, leaf)) throw Error('lab_tls_path_rejected');
    assertProtectedFile(fs.lstatSync(config.tls[field]), 0, gid);
  }
}

function tlsMaterial(config) {
  if (config.scope === 'owner-lab') validateOwnerFiles(config);
  const material = loadTlsProfile(config);
  const leaf = new X509Certificate(material.cert);
  if (!leaf.checkHost(config.hostname, { subject: 'never', wildcards: false }))
    throw Error('lab_exact_dns_san_required');
  return material;
}

function frameBinding(config) {
  const { hostname, tls, identity } = config;
  const fields = ['phase18-ram', hostname, tls.rootSha256, AUDIENCE, identity.deviceId, identity.keyId,
    identity.version, 'node001', '1', ''];
  return createHash('sha256').update(fields.join('\n')).digest();
}

module.exports = { validateProfile, tlsMaterial, frameBinding, labDirectory };
