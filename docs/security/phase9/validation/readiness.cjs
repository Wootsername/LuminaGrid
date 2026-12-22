'use strict';
// Offline configuration checks only. No cloud/credential/hosting side effect.
const PRODUCTION_PROJECT='luminagrid-cf8c4';
const isProductionHost=h=>/(^|\.)luminagrid-cf8c4(?:-default-rtdb)?(?:\.|$)/.test(h||'');
function dns(host,{fixture=false}={}){
 if(typeof host!=='string'||host.length<3||host.length>253||!host.includes('.')||/^[0-9.]+$/.test(host))return false;
 if(!host.split('.').every(x=>x.length<=63&&/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(x)))return false;
 return fixture||!/\.(?:test|invalid|localhost|local|example)$/.test(host);
}
function assess(profile,{fixture=false}={}){
 const errors=[],p=profile||{},fail=(ok,code)=>{if(!ok)errors.push(code);};
 const allowed=new Set(Object.keys(require('../templates/staging-profile.json')));
 fail(Object.keys(p).every(key=>allowed.has(key)),'unknown_configuration_field');
 fail(p.schema===1,'schema');fail(p.mode==='receipt-only'&&p.liveWritesEnabled===false,'non_writing_policy');
 fail(typeof p.stagingProjectId==='string'&&/^[a-z][a-z0-9-]{4,29}$/.test(p.stagingProjectId)&&p.stagingProjectId!==PRODUCTION_PROJECT,'separate_project_required');
 let database;try{database=new URL(p.databaseOrigin);}catch{}
 fail(!!database&&database.protocol==='https:'&&database.pathname==='/'&&!database.search&&!database.hash&&!database.username&&!database.password&&!database.port&&/\.(?:firebaseio\.com|firebasedatabase\.app)$/.test(database.hostname)&&!isProductionHost(database.hostname),'separate_database_required');
 fail(dns(p.ingressHostname,{fixture})&&p.ingressHostname===p.allowedIngressHostname&&!isProductionHost(p.ingressHostname)&&!/firebaseio\.com|firebasedatabase\.app/.test(p.ingressHostname||''),'approved_ingress_host_required');
 fail(p.audience==='luminagrid-phase7-staging-v1','phase7_audience');
 fail(p.tlsMinimum==='TLSv1.2'&&typeof p.rootDerSha256==='string'&&/^[a-f0-9]{64}$/.test(p.rootDerSha256)&&p.rootDerSha256!=='0'.repeat(64),'trusted_tls_profile_required');
 fail(p.permanentTcpIp===null,'no_permanent_ip');
 fail(p.recoveryPaused===true&&p.firebaseRuntimeCredentials==='absent','no_dispatch_capability');
 fail(p.identity?.logicalNode==='node001'&&p.identity?.sid==='1','node1_binding');
 fail(typeof p.identity?.deviceId==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(p.identity.deviceId)&&!/^synthetic/.test(p.identity.deviceId),'public_fixture_identity_forbidden');
 fail(typeof p.identity?.keyId==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(p.identity.keyId)&&!/^synthetic/.test(p.identity.keyId)&&/^[1-9][0-9]{0,8}$/.test(p.identity?.version||''),'provisioned_key_reference_required');
 fail(!Object.keys(p).some(k=>/password|privatekey|secretvalue|accesstoken|refreshtoken/i.test(k)),'no_inline_secrets');
 fail(p.syntheticFixturesAllowed===false&&p.tokenInUrlsAllowed===false,'credential_policy');
 return Object.freeze({configurationShapeComplete:errors.length===0,errors,cloudVerified:false,deployAuthorized:false,hardwareAuthorized:false,writeAuthorized:false,scope:fixture?'OFFLINE MODEL ONLY':'PREPARATION ONLY; external evidence and separate approval required'});
}
module.exports={PRODUCTION_PROJECT,isProductionHost,dns,assess};
