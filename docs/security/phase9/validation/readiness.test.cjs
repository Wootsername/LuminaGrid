'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const {assess}=require('./readiness.cjs'),{TokenLeaseModel}=require('./token-lease-model.cjs');
const root=path.resolve(__dirname,'../../../..'),{createRequire}=require('node:module'),require7=createRequire(path.join(root,'backend/ingestion-phase7/package.json'));
const {Controller}=require(path.join(root,'backend/ingestion-phase8/src/service.cjs'));
const {make,request,NOW,row,fixture}=require(path.join(root,'backend/ingestion-phase7/test/helpers.cjs'));
const {createRestrictedFirebaseAdapter}=require(path.join(root,'backend/ingestion-phase7/src/firebase-adapter.cjs'));
function profile(){return {schema:1,mode:'receipt-only',liveWritesEnabled:false,stagingProjectId:'offline-phase9-model',databaseOrigin:'https://offline-phase9-model.firebaseio.com',ingressHostname:'ingest.phase9.test',allowedIngressHostname:'ingest.phase9.test',audience:'luminagrid-phase7-staging-v1',tlsMinimum:'TLSv1.2',rootDerSha256:'a'.repeat(64),permanentTcpIp:null,recoveryPaused:true,firebaseRuntimeCredentials:'absent',identity:{logicalNode:'node001',sid:'1',deviceId:'offline-model-node1',keyId:'offline-model-key',version:'1'},syntheticFixturesAllowed:false,tokenInUrlsAllowed:false};}
test('disabled template cannot declare cloud, deployment, hardware or write readiness',()=>{
 const p=JSON.parse(fs.readFileSync(path.join(__dirname,'../templates/staging-profile.json'))),r=assess(p);assert.equal(r.configurationShapeComplete,false);assert.equal(p.enabled,false);for(const k of ['cloudVerified','deployAuthorized','hardwareAuthorized','writeAuthorized'])assert.equal(r[k],false);
});
test('complete offline shape never proves cloud ownership or authorizes a live action',()=>{const r=assess({...profile(),cloudEvidenceVerified:true},{fixture:true});assert.equal(r.configurationShapeComplete,true);assert.equal(r.cloudVerified,false);assert.equal(r.writeAuthorized,false);});
for(const [label,change]of [
 ['production project',p=>p.stagingProjectId='luminagrid-cf8c4'],
 ['production regional database',p=>p.databaseOrigin='https://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app'],
 ['production legacy alias',p=>p.databaseOrigin='https://luminagrid-cf8c4.firebaseio.com'],
 ['production default alias',p=>p.databaseOrigin='https://luminagrid-cf8c4-default-rtdb.firebaseio.com'],
 ['missing ingress host',p=>p.ingressHostname=null],
 ['numeric TLS identity',p=>p.ingressHostname=p.allowedIngressHostname='127.0.0.1'],
 ['wrong endpoint allowlist',p=>p.allowedIngressHostname='other.phase9.test'],
 ['missing CA fingerprint',p=>p.rootDerSha256=null],
 ['normal telemetry write enabled',p=>p.liveWritesEnabled=true],
 ['recovery worker enabled',p=>p.recoveryPaused=false],
 ['Firebase runtime credential present',p=>p.firebaseRuntimeCredentials='present'],
 ['wrong intended node ID',p=>p.identity.logicalNode='node003'],
 ['Node1 cross-node sid',p=>p.identity.sid='3'],
 ['public device fixture',p=>p.identity.deviceId='synthetic-device-a'],
 ['public key fixture',p=>p.identity.keyId='synthetic-key-a'],
 ['wrong HMAC audience',p=>p.audience='hostname-as-audience'],
 ['permanent TCP IP',p=>p.permanentTcpIp='127.0.0.1'],
 ['token query policy enabled',p=>p.tokenInUrlsAllowed=true],
 ['unknown inline credential field',p=>p.access_token='OFFLINE_ONLY_SECRET_FIXTURE']
])test('staging preparation rejects '+label,()=>{const p=profile();change(p);assert.equal(assess(p,{fixture:true}).configurationShapeComplete,false);});
test('reserved fixture hostname is not accepted as an actual cloud endpoint',()=>assert.equal(assess(profile()).configurationShapeComplete,false));
function tables(f){return ['devices','requests','nonces'].map(name=>f.ledger.db.prepare('SELECT * FROM '+name).all());}
test('authenticated receipt miss cannot admit nonce, register operation, dispatch or trigger background recovery',async()=>{
 const f=make();try{
  const before=tables(f);let forbidden=0;
  for(const name of ['accept','claim','complete','retry'])f.ledger[name]=()=>{forbidden++;throw Error('forbidden');};
  for(const name of ['submit','deliver','recoverPending'])f.engine[name]=()=>{forbidden++;throw Error('forbidden');};
  f.engine.storage={ensureReading(){forbidden++;throw Error('forbidden');},ensureHeartbeat(){forbidden++;throw Error('forbidden');}};
  const c=new Controller({engine:f.engine,clock:()=>NOW}),r=request(),result=await c.submit(r.meta,r.raw);
  assert.equal(result.status,404);assert.equal(result.body.code,'receipt_not_found');assert.deepEqual(tables(f),before);assert.equal(forbidden,0);
  await new Promise(r=>setTimeout(r,30));assert.deepEqual(tables(f),before);assert.equal(forbidden,0);await c.drain();
 }finally{f.close();}
});
test('404 authenticated receipt semantics require valid HMAC and trusted sid first',async()=>{const f=make();try{
 const c=new Controller({engine:f.engine,clock:()=>NOW}),bad=request();bad.meta.signature='0'.repeat(64);assert.equal((await c.submit(bad.meta,bad.raw)).status,401);
 for(const [device,sid]of [[fixture.devices[0],3],[fixture.devices[1],1]]){const r=request({device,sample:row(sid)});assert.equal((await c.submit(r.meta,r.raw)).status,403);}
 f.ledger.revoke(fixture.devices[0].deviceId);const r=request();assert.equal((await c.submit(r.meta,r.raw)).status,401);assert.equal(f.ledger.pending(NOW).length,0);
 }finally{f.close();}
});
test('pre-existing queued operation is not dispatched by an unrelated receipt query',async()=>{const f=make();try{
 const queued=request();await f.engine.submit(queued.meta,queued.raw,{defer:true});const before=tables(f),c=new Controller({engine:f.engine,clock:()=>NOW}),other=request();
 assert.equal((await c.submit(other.meta,other.raw)).status,404);assert.deepEqual(tables(f),before);assert.equal(f.storage.readCalls,0);assert.equal(f.storage.heartbeatCalls,0);
 }finally{f.close();}
});
test('original adapter URL authentication is a confirmed Phase9 blocker, not silently changed',async()=>{
 const {createMockUserToken}=require7('@firebase/util'),namespace='demo-phase9-model';let queryToken=false;
 const storage=createRestrictedFirebaseAdapter({origin:'http://127.0.0.1:19300',namespace,
 getIdToken:()=>createMockUserToken({sub:'phase7-ingress',service:'telemetry-ingress',environment:'phase7-staging'},namespace),
 fetchImpl:async(url)=>{queryToken=url.searchParams.has('auth');return new Response('null',{status:401});}});
 await assert.rejects(()=>storage.ensureHeartbeat('1',new Date(NOW).toISOString()));assert.equal(queryToken,true);
});
test('token lifecycle model single-flights a protected exchange without logging its value',async()=>{
 let now=NOW,calls=0;const logs=[],secret='OFFLINE_ONLY_TOKEN_FIXTURE';
 const cache=new TokenLeaseModel({clock:()=>now,logger:e=>logs.push(e),verify:async()=>true,exchange:async()=>{calls++;await new Promise(r=>setTimeout(r,5));return {token:secret,expiresAtMs:now+3600000};}});
 assert.ok((await Promise.all(Array.from({length:10},()=>cache.get()))).every(x=>x===secret));assert.equal(calls,1);
 now+=3540001;await cache.get();assert.equal(calls,2);assert.ok(!JSON.stringify(logs).includes(secret));assert.ok(logs.every(e=>Object.keys(e).join()==='event'));cache.close();
});
test('expired or nearly expired broker lease is rejected without a fallback credential',async()=>{
 for(const expiresAtMs of [NOW-1,NOW+1000]){const c=new TokenLeaseModel({clock:()=>NOW,exchange:async()=>({token:'OFFLINE',expiresAtMs}),verify:async()=>true});await assert.rejects(()=>c.get(),/credential_unavailable/);c.close();}
});
test('invalid token proof and broker error messages do not leak credentials',async()=>{
 const logs=[],secret='OFFLINE_PRIVATE_ERROR_FIXTURE';
 for(const exchange of [async()=>{throw Error(secret);},async()=>({token:secret,expiresAtMs:NOW+100000})]){
  const c=new TokenLeaseModel({clock:()=>NOW,exchange,verify:async()=>false,logger:e=>logs.push(e)});
  try{await c.get();assert.fail('must reject');}catch(e){assert.equal(e.message,'credential_unavailable');assert.ok(!e.stack.includes(secret));}c.close();
 }assert.ok(!JSON.stringify(logs).includes(secret));
});
test('revocation invalidates a cached lease and rejects an in-flight result',async()=>{
 let release;const c=new TokenLeaseModel({clock:()=>NOW,exchange:()=>new Promise(r=>{release=r;}),verify:async()=>true});
 const result=c.get();await new Promise(r=>setTimeout(r,0));c.invalidate();release({token:'OFFLINE',expiresAtMs:NOW+100000});await assert.rejects(()=>result,/credential_unavailable/);c.close();
});
test('broker timeout remains bounded even when the exchange ignores cancellation',async()=>{const c=new TokenLeaseModel({clock:()=>NOW,timeoutMs:20,exchange:()=>new Promise(()=>{}),verify:async()=>true});await assert.rejects(()=>c.get(),/credential_unavailable/);c.close();});
test('token verifier timeout also remains bounded',async()=>{const c=new TokenLeaseModel({clock:()=>NOW,timeoutMs:20,exchange:async()=>({token:'OFFLINE',expiresAtMs:NOW+100000}),verify:()=>new Promise(()=>{})});await assert.rejects(()=>c.get(),/credential_unavailable/);c.close();});
test('closed model refuses further token access',async()=>{const c=new TokenLeaseModel({exchange:async()=>{},verify:async()=>true});c.close();await assert.rejects(()=>c.get(),/credential_unavailable/);});
test('candidate comparison is local-only and Phase7/8 policy bytes match',()=>{const comparison=require('./rules-comparison.json');assert.equal(comparison.phase7_phase8_identical,true);assert.equal(comparison.cloud_export_obtained,false);assert.ok(comparison.candidates.every(x=>x.root_write===false));});

test('prepared read-only engine cannot admit or dispatch even after accidental controller mode mutation',async()=>{
 const {openReadOnlyReceiptEngine}=require('./read-only-receipts.cjs'),f=make();let ro;
 try{const queued=request();await f.engine.submit(queued.meta,queued.raw,{defer:true});const before=tables(f);
  ro=openReadOnlyReceiptEngine(path.join(f.dir,'ledger.sqlite'),{secrets:fixture.syntheticSecrets(),clock:()=>NOW});
  const c=new Controller({engine:ro.engine,clock:()=>NOW}),r=request();assert.equal((await c.submit(r.meta,r.raw)).status,404);
  c.mode='emulator-write';assert.equal((await c.submit(r.meta,r.raw)).status,503);
  await ro.engine.recoverPending();assert.deepEqual(tables(f),before);assert.equal(f.storage.readCalls,0);assert.equal(f.storage.heartbeatCalls,0);await c.drain();
 }finally{await ro?.close();f.close();}
});
test('prepared receipt engine refuses a missing ledger instead of initializing one',()=>{
 const {openReadOnlyReceiptEngine}=require('./read-only-receipts.cjs'),{directory}=require(path.join(root,'backend/ingestion-phase7/test/helpers.cjs'));
 const missing=path.join(directory(),'not-created.sqlite');assert.throws(()=>openReadOnlyReceiptEngine(missing,{secrets:fixture.syntheticSecrets()}),/receipt_store_unavailable/);assert.equal(fs.existsSync(missing),false);
});
