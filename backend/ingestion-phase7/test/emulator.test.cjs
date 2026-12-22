'use strict';
const {test,beforeEach,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const {initializeTestEnvironment,assertFails,assertSucceeds}=require('@firebase/rules-unit-testing');
const {createMockUserToken}=require('@firebase/util');
const {ref,set,get,update}=require('firebase/database');
const {Ledger}=require('../src/ledger.cjs'),{Engine}=require('../src/engine.cjs'),{createRestrictedFirebaseAdapter}=require('../src/firebase-adapter.cjs');
const {fixture,NOW,directory,row,request}=require('./helpers.cjs');
if(process.env.FIREBASE_DATABASE_EMULATOR_HOST!=='127.0.0.1:19100')throw Error('Refusing non-local emulator test');
const PROJECT='demo-luminagrid-phase7',ORIGIN='http://127.0.0.1:19100';
let env;
const token=(uid='phase7-ingress',claims={service:'telemetry-ingress',environment:'phase7-staging'})=>createMockUserToken({sub:uid,...claims},PROJECT);
const adapter=(options={})=>createRestrictedFirebaseAdapter({origin:ORIGIN,namespace:PROJECT,getIdToken:()=>token(),...options});
function makeReal({dir=directory(),hook=()=>{},clock=()=>NOW,storage=adapter()}={}){
 const ledger=new Ledger(path.join(dir,'ledger.sqlite'));fixture.provision(ledger);return {dir,ledger,storage,engine:new Engine({ledger,secrets:fixture.syntheticSecrets(),storage,hook,clock}),close(){ledger.close();}};
}
beforeEach(async()=>{
 env||=await initializeTestEnvironment({projectId:PROJECT,database:{host:'127.0.0.1',port:19100,rules:fs.readFileSync(path.join(__dirname,'../rules/staging-ingress.rules.json'),'utf8')}});
 await env.clearDatabase();await env.withSecurityRulesDisabled(ctx=>set(ref(ctx.database()),{streetlight:{1:{streetlight_id:1,status:'Offline'},3:{streetlight_id:3,status:'Offline'}},user:{admin:{role:'admin'}}}));
});
after(async()=>{await env?.cleanup();});
async function inspect(pathName){let value;await env.withSecurityRulesDisabled(async ctx=>{value=(await get(ref(ctx.database(),pathName))).val();});return value;}
test('real REST/Rules pipeline commits Node1 only to sid1 and Node3 only to sid3',async()=>{
 const f=makeReal();try{
  for(const device of fixture.devices){const r=request({device});assert.equal((await f.engine.submit(r.meta,r.raw)).status,200);
   const stored=await inspect('sensor_reading/'+device.sid+'/'+r.sample.reading_id);assert.deepEqual(stored,r.sample);assert.equal(Object.keys(stored).length,8);
   assert.equal(await inspect('streetlight/'+device.sid+'/last_seen'),r.sample.timestamp);}
 }finally{f.close();}
});
test('real pipeline rejects Node1->3 and Node3->1 without any records',async()=>{const f=makeReal();try{
 for(const [device,sid]of [[fixture.devices[0],3],[fixture.devices[1],1]]){const r=request({device,sample:row(sid)});assert.equal((await f.engine.submit(r.meta,r.raw)).status,403);}
 assert.equal(await inspect('sensor_reading'),null);
}finally{f.close();}});
test('real ordinary client has no unauthenticated or per-device database write grant',async()=>{
 await assertFails(set(ref(env.unauthenticatedContext().database(),'sensor_reading/1/r_1_abcd'),row(1,1)));
 for(const uid of ['synthetic-device-a','synthetic-device-b'])await assertFails(set(ref(env.authenticatedContext(uid,{device:true}).database(),'streetlight/1/last_seen'),new Date(NOW).toISOString()));
});
test('restricted service cannot access protected records or metadata',async()=>{
 const db=env.authenticatedContext('phase7-ingress',{service:'telemetry-ingress',environment:'phase7-staging'}).database();
 for(const target of ['user/admin/role','authz/admin','maintenance_record/m1','fault_report/f1','energy_monthly/2026-11','backend_state/fault','streetlight/1/status','streetlight/3/latitude']){
  await assertFails(set(ref(db,target),'forged'));
 }
 await assertFails(get(ref(db,'user')));
});
test('service UID/claims/environment must all match',async()=>{
 for(const [uid,claims]of [['other',{service:'telemetry-ingress',environment:'phase7-staging'}],['phase7-ingress',{service:'wrong',environment:'phase7-staging'}],['phase7-ingress',{service:'telemetry-ingress',environment:'other'}]]){
  await assertFails(set(ref(env.authenticatedContext(uid,claims).database(),'sensor_reading/1/r_1_abcd'),row(1,1)));
 }
 for(const getIdToken of [()=>token('other'),()=>token('phase7-ingress',{service:'wrong',environment:'phase7-staging'}),()=>token('phase7-ingress',{service:'telemetry-ingress',environment:'other'})]){
 const f=makeReal({storage:adapter({getIdToken})});try{const r=request();assert.equal((await f.engine.submit(r.meta,r.raw)).status,503);assert.equal(await inspect('sensor_reading'),null);}finally{f.close();}
}});
test('actual Rules prohibit overwrite, delete and non-eight-field telemetry',async()=>{
 const db=env.authenticatedContext('phase7-ingress',{service:'telemetry-ingress',environment:'phase7-staging'}).database(),sample=row(1,1),target='sensor_reading/1/'+sample.reading_id;
 await assertSucceeds(set(ref(db,target),sample));await assertFails(set(ref(db,target),sample));await assertFails(set(ref(db,target),null));
 await assertFails(set(ref(db,'sensor_reading/1/r_2_abcd'),{...row(1,2),node_id:'node003'}));
});
test('real create-only ETag conflicts preserve an existing foreign value',async()=>{const sample=row(1,1);await env.withSecurityRulesDisabled(ctx=>set(ref(ctx.database(),'sensor_reading/1/'+sample.reading_id),{...sample,current:2,power_consumption:24}));
 const f=makeReal();try{const r=request({sample});assert.equal((await f.engine.submit(r.meta,r.raw)).status,409);assert.equal((await inspect('sensor_reading/1/'+sample.reading_id)).current,2);}finally{f.close();}
});
test('real conditional races and concurrent requests cannot overwrite or double append',async()=>{const f=makeReal();try{const r=request();const results=await Promise.all(Array.from({length:10},()=>f.engine.submit(r.meta,r.raw)));assert.ok(results.every(x=>[200,202].includes(x.status)));assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);
 const direct=adapter();await Promise.all([direct.ensureReading('1',r.sample),direct.ensureReading('1',r.sample)]);
}finally{f.close();}});
test('out-of-order and duplicate delivery never regress/renew real heartbeat',async()=>{const f=makeReal();try{
 const latest=request(),older=request({sample:row(1,999,NOW-1000)});await f.engine.submit(latest.meta,latest.raw);await f.engine.submit(older.meta,older.raw);await f.engine.submit(latest.meta,latest.raw);
 assert.equal(await inspect('streetlight/1/last_seen'),latest.sample.timestamp);
}finally{f.close();}});
test('lost remote PUT acknowledgement is ambiguous until safe verified retry',async()=>{let once=true,now=NOW;
 const fakeFetch=async(url,options)=>{const response=await fetch(url,options);if(once&&options.method==='PUT'&&url.pathname.startsWith('/sensor_reading/')){once=false;await response.body.cancel();throw Error('simulated network drop after remote commit');}return response;};
 const f=makeReal({storage:adapter({fetchImpl:fakeFetch}),clock:()=>now});try{const r=request();assert.equal((await f.engine.submit(r.meta,r.raw)).status,503);assert.ok(await inspect('sensor_reading/1/'+r.sample.reading_id));now+=120001;await f.engine.recoverPending();assert.equal((await f.engine.submit(r.meta,r.raw)).status,200);assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);}finally{f.close();}
});
test('revoked accepted request cannot later dispatch to real database',async()=>{const f=makeReal();try{const r=request();await f.engine.submit(r.meta,r.raw,{defer:true});f.ledger.revoke(r.meta.deviceId);await f.engine.recoverPending();assert.equal(await inspect('sensor_reading'),null);}finally{f.close();}});
for(const stage of ['after_reading','after_heartbeat','before_complete_commit']){
 test('actual process crash with real emulator at '+stage+' recovers',async()=>{const f=makeReal();f.close();
  await new Promise((resolve,reject)=>{const child=spawn(process.execPath,[path.join(__dirname,'emulator-crash.cjs'),f.dir,stage],{env:process.env,stdio:['ignore','ignore','ignore','ipc']});let ready=false;const timer=setTimeout(()=>{child.kill();reject(Error('Crash checkpoint not reached'));},15000);child.on('message',m=>{if(m==='crash_ready'){ready=true;child.kill();}});child.on('error',reject);child.on('exit',()=>{clearTimeout(timer);ready?resolve():reject(Error('Child exited before checkpoint'));});});
  const next=makeReal({dir:f.dir,clock:()=>NOW+120001});try{await next.engine.recoverPending();const r=request({sample:row(1,1),requestId:'1'.padStart(32,'0'),nonce:'2'.padStart(32,'0')});assert.equal((await next.engine.submit(r.meta,r.raw)).status,200);assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);}finally{next.close();}
 });
}

test('opaque admin/database secrets are rejected before any emulator fetch',async()=>{
 for(const getIdToken of [()=> 'owner',()=> 'not-a-jwt-database-secret']){
  let calls=0;const storage=adapter({getIdToken,fetchImpl:()=>{calls++;throw Error('must not fetch');}});
  await assert.rejects(()=>storage.ensureHeartbeat('1',new Date(NOW).toISOString()));
  assert.equal(calls,0);assert.equal(await inspect('sensor_reading'),null);
 }
});
