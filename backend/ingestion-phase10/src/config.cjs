'use strict';
const fs=require('node:fs'),path=require('node:path');
const {AUDIENCE}=require('../../ingestion-phase7/src/protocol.cjs');
const {reject}=require('./errors.cjs');
const identifier=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(s);
const production=h=>/(^|\.)luminagrid-cf8c4(?:-default-rtdb)?(?:\.|$)/.test(h||'');
function dns(h){return typeof h==='string'&&h.length<=253&&h.includes('.')&&!/^[0-9.]+$/.test(h)&&h.split('.').every(s=>s.length<=63&&/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(s));}
function freeze(value){if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;}
function validateConfig(input){
 let c;try{c=JSON.parse(JSON.stringify(input));}catch{reject('configuration_invalid');}
 if(!c||typeof c!=='object'||Array.isArray(c))reject('configuration_invalid');
 const allowed=['schema','enabled','scope','mode','bindHost','port','hostname','allowedHostname','audience','ledgerPath','lockPath','tls','keyReferences','limits','review'];
 if(Object.keys(c).some(k=>!allowed.includes(k))||c.schema!==1)reject('configuration_invalid');
 if(c.enabled!==true)reject('service_disabled');
 if(!['local-test','staging-review'].includes(c.scope)||c.mode!=='receipt-only'||c.bindHost!=='127.0.0.1')reject('receipt_policy_invalid');
 if(!dns(c.hostname)||c.hostname!==c.allowedHostname||production(c.hostname)||/firebaseio\.com|firebasedatabase\.app/.test(c.hostname))reject('endpoint_rejected');
 if(c.audience!==AUDIENCE)reject('audience_rejected');
 if(c.scope==='local-test'&&!c.hostname.endsWith('.test'))reject('local_fixture_host_required');
 if(c.scope==='staging-review'&&(/\.(test|invalid|localhost|local|example)$/.test(c.hostname)||!c.review||c.review.endpointVerified!==true||c.review.deploymentAuthorized!==true||c.review.runtimeApproved!==true||c.review.recoveryQuiescent!==true))reject('staging_not_authorized');
 if(!Number.isInteger(c.port)||c.port<0||c.port>65535||c.scope==='staging-review'&&c.port<1024)reject('port_invalid');
 for(const field of ['ledgerPath','lockPath'])if(typeof c[field]!=='string'||!path.isAbsolute(c[field]))reject('explicit_paths_required');
 if(c.ledgerPath===c.lockPath)reject('lock_path_invalid');
 if(c.scope==='staging-review'&&(/OneDrive/i.test(c.ledgerPath)||/^[\\/]{2}/.test(c.ledgerPath)))reject('persistent_local_volume_required');
 if(!c.tls||Object.keys(c.tls).some(k=>!['certPath','keyPath','rootPath','rootSha256'].includes(k)))reject('tls_profile_invalid');
 for(const f of ['certPath','keyPath','rootPath'])if(typeof c.tls[f]!=='string'||!path.isAbsolute(c.tls[f]))reject('tls_profile_invalid');
 if(!/^[a-f0-9]{64}$/.test(c.tls.rootSha256||''))reject('tls_profile_invalid');
 if(!Array.isArray(c.keyReferences)||!c.keyReferences.length||c.keyReferences.length>4)reject('key_references_required');
 const devices=new Set();
 for(const k of c.keyReferences){
  if(!k||Object.keys(k).some(n=>!['deviceId','keyId','version','reference'].includes(n))||!identifier(k.deviceId)||!identifier(k.keyId)||!/^[1-9][0-9]{0,8}$/.test(k.version||'')||typeof k.reference!=='string'||!/^[-A-Za-z0-9_/:.]{1,160}$/.test(k.reference)||devices.has(k.deviceId))reject('key_reference_invalid');
  if(c.scope==='staging-review'&&[k.deviceId,k.keyId,k.reference].some(value=>/^(?:synthetic|offline)/i.test(value)))reject('public_fixture_forbidden');
  devices.add(k.deviceId);
 }
 const l=c.limits;
 if(!l||Object.keys(l).some(k=>!['maxConnections','maxConcurrent','handshakeMs','processingMs','providerMs','shutdownMs'].includes(k)))reject('limits_invalid');
 for(const [field,min,max]of [['maxConnections',1,32],['maxConcurrent',1,8],['handshakeMs',100,10000],['processingMs',100,15000],['providerMs',10,4000],['shutdownMs',100,20000]])if(!Number.isInteger(l[field])||l[field]<min||l[field]>max)reject('limits_invalid');
 if(l.maxConcurrent>l.maxConnections||l.providerMs>=l.processingMs)reject('limits_invalid');
 return freeze(c);
}
function readConfig(file){try{if(!file||!path.isAbsolute(file)||fs.statSync(file).size>16384)reject('configuration_invalid');return validateConfig(JSON.parse(fs.readFileSync(file,'utf8')));}catch(e){if(e.code&&e.name==='Error'&&e.message===e.code)throw e;reject('configuration_invalid');}}
module.exports={validateConfig,readConfig,production};
