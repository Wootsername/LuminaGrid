'use strict';
// Architecture experiments only. Assertions of unsafe behavior are characterization,
// never production acceptance of the unsafe design.
const {test,beforeEach,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const m=require('./lab-model.cjs');
const {initializeTestEnvironment}=m.vendor('@firebase/rules-unit-testing');
const {ref,set,get,runTransaction}=m.vendor('firebase/database');
let env;const observations={};
beforeEach(async()=>{
 env||=await initializeTestEnvironment({projectId:m.PROJECT,database:{host:'127.0.0.1',port:19300,rules:fs.readFileSync(path.join(__dirname,'lab.rules.json'),'utf8')}});
 await env.clearDatabase();await env.withSecurityRulesDisabled(ctx=>set(ref(ctx.database()),{lab_ledger:{1:m.initial('1'),3:m.initial('3')},streetlight:{1:{streetlight_id:1},3:{streetlight_id:3}},counter:{1:0}}));
});
async function adminWrite(target,value){await env.withSecurityRulesDisabled(ctx=>set(ref(ctx.database(),target),value));}
async function inspect(target){let v;await env.withSecurityRulesDisabled(async ctx=>v=(await get(ref(ctx.database(),target))).val());return v;}
after(async()=>{fs.writeFileSync(path.join(__dirname,'experiment-observations.json'),JSON.stringify({scope:'Synthetic localhost only; observations are not a deployable implementation',observations,requestStatistics:m.stats},null,2)+'\n');await env?.cleanup();});

test('ETag stale PUT receives412 and cannot overwrite the winner',async()=>{
 const old=await m.call('counter/1');assert.equal((await m.call('counter/1','PUT',1,{etag:old.etag})).status,200);
 assert.equal((await m.call('counter/1','PUT',2,{etag:old.etag})).status,412);assert.equal(await inspect('counter/1'),1);
});
test('conditional PATCH behavior is characterized against the documented unsupported method',async()=>{
 const old=await m.call('blind/1'),r=await m.call('blind/1','PATCH',{probe:1},{etag:'"deliberately-wrong"'});
 observations.conditionalPatch={status:r.status,changed:(await inspect('blind/1/probe'))===1,documentedSupported:false};
 assert.ok([200,400].includes(r.status));if(r.status===400)assert.equal(await inspect('blind/1/probe'),null);
});
test('SDK transaction retries serialize8 independent concurrent increments',async()=>{
 const clients=Array.from({length:8},()=>env.authenticatedContext('phase7-ingress',{service:'telemetry-ingress',environment:'phase7-staging',sid:'1'}).database());let callbacks=0;
 const out=await Promise.all(clients.map(db=>runTransaction(ref(db,'counter/1'),current=>{callbacks++;return (current||0)+1;},{applyLocally:false})));
 assert.ok(out.every(r=>r.committed));assert.equal(await inspect('counter/1'),8);assert.ok(callbacks>=8);observations.sdkTransactionCallbacks=callbacks;
});
test('blind atomic fanout still permits reused nonce under a second operation',async()=>{
 const a=m.request(),b=m.request({nonce:a.meta.nonce});assert.equal((await m.call('blind/1','PATCH',m.fanout(a))).status,200);assert.equal((await m.call('blind/1','PATCH',m.fanout(b))).status,200);
 const state=await inspect('blind/1');assert.equal(Object.keys(state.ops).length,2);assert.equal(state.nonces[a.meta.nonce],b.meta.requestId);
 observations.blindFanoutReplayPrevented=false;
});
test('guarded fanout creates mutually linked operation/nonce/reading atomically',async()=>{
 const r=m.request();assert.equal((await m.call('guarded/1','PATCH',m.fanout(r))).status,200);const s=await inspect('guarded/1');assert.equal(s.nonces[r.meta.nonce],r.meta.requestId);assert.equal(Object.keys(s.ops).length,1);
});
test('guarded fanout rejects a missing nonce backlink with no partial operation',async()=>{
 const r=m.request(),f=m.fanout(r);delete f['nonces/'+r.meta.nonce];assert.equal((await m.call('guarded/1','PATCH',f)).status,401);assert.equal(await inspect('guarded/1'),null);
});
test('concurrent guarded fanouts sharing a nonce admit exactly one whole operation',async()=>{
 const a=m.request(),b=m.request({nonce:a.meta.nonce}),out=await Promise.all([m.call('guarded/1','PATCH',m.fanout(a)),m.call('guarded/1','PATCH',m.fanout(b))]);assert.deepEqual(out.map(r=>r.status).sort(),[200,401]);const s=await inspect('guarded/1');assert.equal(Object.keys(s.ops).length,1);assert.equal(Object.keys(s.readings).length,1);
});
test('repeated guarded PATCH is denied; readback is necessary to classify duplicate success',async()=>{
 const r=m.request();assert.equal((await m.call('guarded/1','PATCH',m.fanout(r))).status,200);assert.equal((await m.call('guarded/1','PATCH',m.fanout(r))).status,401);assert.ok((await m.call('guarded/1/ops/'+r.meta.requestId)).body);
});
test('CAS admits matching duplicate8 times without extra nonces or operations',async()=>{
 const r=m.request();await Promise.all(Array.from({length:8},()=>m.admit('1',r)));const s=await inspect('lab_ledger/1');assert.equal(Object.keys(s.ops).length,1);assert.equal(Object.keys(s.nonces).length,1);
});
test('CAS preserves two independent concurrent admissions',async()=>{
 const a=m.request(),b=m.request();await Promise.all([m.admit('1',a),m.admit('1',b)]);assert.equal(Object.keys((await inspect('lab_ledger/1')).ops).length,2);
});
test('CAS rejects nonce reuse, reading collision and changed operation body',async()=>{
 const a=m.request();await m.admit('1',a);
 await assert.rejects(()=>m.admit('1',m.request({nonce:a.meta.nonce})),/replay_denied/);
 const b=m.request({n:parseInt(a.meta.requestId,16),requestId:'f'.repeat(32),nonce:'e'.repeat(32)});await assert.rejects(()=>m.admit('1',b),/reading_conflict/);
 await assert.rejects(()=>m.admit('1',m.request({requestId:a.meta.requestId})),/idempotency_conflict/);
});
test('HMAC mismatch and Node1/Node3 cross bindings fail before admission',async()=>{
 const wrong=m.request();wrong.meta.signature='0'.repeat(64);await assert.rejects(()=>m.admit('1',wrong),/authentication_failed/);
 for(const [sid,sampleSid]of [['1',3],['3',1]])await assert.rejects(()=>m.admit(sid,m.request({sid,sampleSid})),/cross_node_denied/);
 assert.equal(await inspect('lab_ledger/1/ops'),null);assert.equal(await inspect('lab_ledger/3/ops'),null);
});
test('revocation before admission and stale key version both fail closed',async()=>{
 await adminWrite('lab_ledger/1/registry/active',false);await assert.rejects(()=>m.admit('1',m.request()),/authentication_failed/);
 await adminWrite('lab_ledger/3/registry/version','2');await assert.rejects(()=>m.admit('3',m.request({sid:'3'})),/authentication_failed/);
});
test('service cannot change registry, cross sid, read root or write protected paths',async()=>{
 const state=await inspect('lab_ledger/1');state.registry.sid='3';
 assert.equal((await m.call('lab_ledger/1','PUT',state)).status,401);
 for(const [target,method,value,options]of [['lab_ledger/3','GET',undefined,{}],['','GET',undefined,{}],['protected/users','PUT','forged',{}],['lab_ledger/1','GET',undefined,{anonymous:true}]])assert.equal((await m.call(target,method,value,options)).status,401);
});
test('interrupt before CAS PUT leaves neither operation nor nonce',async()=>{
 await assert.rejects(()=>m.admit('1',m.request(),{beforePut:()=>{throw Error('before_send');}}),/before_send/);assert.equal(await inspect('lab_ledger/1/ops'),null);assert.equal(await inspect('lab_ledger/1/nonces'),null);
});
test('lost admission acknowledgment is recovered by same operation readback',async()=>{
 const r=m.request();await assert.rejects(()=>m.admit('1',r,{loseAck:true}),/simulated_lost_ack/);assert.ok(await inspect('lab_ledger/1/ops/'+r.meta.requestId));await m.admit('1',r);assert.equal(Object.keys((await inspect('lab_ledger/1')).ops).length,1);
});
test('expired lease recovers a reading-only partial effect and commits once',async()=>{
 const r=m.request();await m.admit('1',r);await assert.rejects(()=>m.project('1',r.meta.requestId,{hook:at=>{if(at==='after_reading')throw Error('simulated_crash');}}),/simulated_crash/);
 assert.ok(await inspect('sensor_reading/1/'+r.row.reading_id));assert.equal(await inspect('streetlight/1/last_seen'),null);assert.equal((await inspect('lab_ledger/1/ops/'+r.meta.requestId)).state,'INFLIGHT');
 await m.recover('1');assert.equal((await inspect('lab_ledger/1/ops/'+r.meta.requestId)).state,'COMPLETE');assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);
});
test('lost cellular completion acknowledgment leaves a discoverable committed receipt',async()=>{
 const r=m.request();await m.admit('1',r);await assert.rejects(()=>m.project('1',r.meta.requestId,{hook:at=>{if(at==='after_complete')throw Error('cellular_ack_lost');}}),/cellular_ack_lost/);
 await m.admit('1',r);await m.recover('1');assert.equal((await inspect('lab_ledger/1/ops/'+r.meta.requestId)).state,'COMPLETE');assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);
});
test('concurrent dispatchers hold one lease and leave a single reading',async()=>{
 const r=m.request();await m.admit('1',r);await Promise.all([m.project('1',r.meta.requestId),m.project('1',r.meta.requestId)]);assert.equal((await inspect('lab_ledger/1/ops/'+r.meta.requestId)).state,'COMPLETE');assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);
});
test('out-of-order projection and receipt retries cannot regress or renew heartbeat',async()=>{
 const later=m.request(),older=m.request({sampleTime:m.NOW-1000});for(const r of [later,older]){await m.admit('1',r);await m.project('1',r.meta.requestId);}await m.admit('1',later);assert.equal(await inspect('streetlight/1/last_seen'),later.row.timestamp);
});
test('revoked pending work becomes REVOKED without remote effects',async()=>{
 const r=m.request();await m.admit('1',r);await adminWrite('lab_ledger/1/registry/active',false);await m.recover('1');assert.equal((await inspect('lab_ledger/1/ops/'+r.meta.requestId)).state,'REVOKED');assert.equal(await inspect('sensor_reading'),null);
});
test('Rules reject a stale authorized projection after cloud registry revocation',async()=>{
 const r=m.request();await m.admit('1',r);await adminWrite('lab_ledger/1/registry/active',false);await assert.rejects(()=>m.ensureReading('1',r.row),/projection_denied/);assert.equal(await inspect('sensor_reading'),null);
});
test('revocation after reading does not undo already committed effects',async()=>{
 const r=m.request();await m.admit('1',r);await assert.rejects(()=>m.project('1',r.meta.requestId,{hook:async at=>{if(at==='after_reading')await adminWrite('lab_ledger/1/registry/active',false);}}),/heartbeat_denied/);
 assert.ok(await inspect('sensor_reading/1/'+r.row.reading_id));assert.equal(await inspect('streetlight/1/last_seen'),null);observations.cloudRevocationRetroactivelyUndoesReading=false;
});
for(const stage of ['after_reading','after_heartbeat'])test('real child termination at '+stage+' recovers through RTDB state',async()=>{
 await new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[path.join(__dirname,'lab-child.cjs'),stage],{env:process.env,stdio:['ignore','ignore','ignore','ipc']});let reached=false;
  const timer=setTimeout(()=>{child.kill();reject(Error('child_checkpoint_timeout'));},10000);
  child.on('message',msg=>{if(msg==='checkpoint'){reached=true;child.kill();}});child.on('error',reject);child.on('exit',()=>{clearTimeout(timer);reached?resolve():reject(Error('child_failed_before_checkpoint'));});
 });
 await m.recover('1');const r=m.request({n:1});assert.equal((await inspect('lab_ledger/1/ops/'+r.meta.requestId)).state,'COMPLETE');assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);
});
test('existing SQLite admission persists pending work while remote adapter is unavailable',async()=>{
 const h=require(path.join(m.root,'backend/ingestion-phase7/test/helpers.cjs')),f=h.make({storage:{ensureReading:async()=>{throw Error('offline');},ensureHeartbeat:async()=>{throw Error('offline');}}}),r=h.request();try{
 assert.equal((await f.engine.submit(r.meta,r.raw)).status,503);assert.equal(f.ledger.request(r.meta.deviceId,r.meta.requestId).state,'PENDING');assert.equal(f.ledger.db.prepare('SELECT count(*) n FROM nonces').get().n,1);
 }finally{f.close();}
});
test('existing SQLite revocation cannot cancel a Firebase PUT already in flight',async()=>{
 const h=require(path.join(m.root,'backend/ingestion-phase7/test/helpers.cjs')),{createRestrictedFirebaseAdapter}=require(path.join(m.root,'backend/ingestion-phase7/src/firebase-adapter.cjs'));
 let f,once=true,now=h.NOW;const r=h.request(),storage=createRestrictedFirebaseAdapter({origin:'http://'+m.HOST,namespace:m.PROJECT,getIdToken:()=>m.vendor('@firebase/util').createMockUserToken({sub:'phase7-ingress',service:'telemetry-ingress',environment:'phase7-staging',sid:'1'},m.PROJECT),fetchImpl:async(url,options)=>{if(once&&options.method==='PUT'&&url.pathname.startsWith('/sensor_reading/')){once=false;f.ledger.revoke(r.meta.deviceId);}return fetch(url,options);}});
 f=h.make({storage,clock:()=>now});try{assert.equal((await f.engine.submit(r.meta,r.raw)).status,503);assert.ok(await inspect('sensor_reading/1/'+r.sample.reading_id));assert.equal(await inspect('streetlight/1/last_seen'),null);now+=120001;await f.engine.recoverPending();assert.equal(f.ledger.request(r.meta.deviceId,r.meta.requestId).state,'REVOKED');observations.sqliteRevocationCancelsInflightRemotePut=false;}finally{f.close();}
});
test('aggregate CAS response grows with retained history; measure rather than assume constant cost',async()=>{
 const start=Buffer.byteLength(JSON.stringify(await inspect('lab_ledger/1')));
 for(let i=0;i<8;i++){const r=m.request();await m.admit('1',r);await m.project('1',r.meta.requestId);}
 const end=Buffer.byteLength(JSON.stringify(await inspect('lab_ledger/1')));assert.ok(end>start*8);observations.aggregateSize={startBytes:start,eightCompletedBytes:end,incrementalBytesPerOperation:Math.round((end-start)/8)};
});
