'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),{spawnSync}=require('node:child_process');
const p=require('../src/protocol.cjs'),{Ledger}=require('../src/ledger.cjs'),{createRestrictedFirebaseAdapter}=require('../src/firebase-adapter.cjs');
const {NOW,make,row,request,fixture,directory}=require('./helpers.cjs');
test('Node1 owner intent is represented by synthetic A -> node001 -> sid1; B -> node003 -> sid3',()=>{
 assert.deepEqual(fixture.devices.map(d=>[d.logicalNode,d.sid]),[['node001','1'],['node003','3']]);
});
for(const [index,sid,expected]of [[0,1,200],[0,3,403],[1,3,200],[1,1,403]]){
 test('synthetic identity '+index+' to sid '+sid+' expected '+expected,async()=>{const f=make();try{const r=request({device:fixture.devices[index],sample:row(sid)});assert.equal((await f.engine.submit(r.meta,r.raw)).status,expected);}finally{f.close();}});
}
test('credentials are not persisted in SQLite provisioning metadata',()=>{const f=make();try{const d=f.ledger.device(fixture.devices[0].deviceId);assert.equal('key' in d,false);assert.equal(d.sid,'1');}finally{f.close();}});
test('device binding cannot be silently reassigned; pilot can add nodes2 and4',()=>{const f=make();try{
 assert.throws(()=>f.ledger.provision({...fixture.devices[0],sid:'3'}));
 for(const sid of ['2','4'])f.ledger.provision({deviceId:'future-device-'+sid,logicalNode:'node00'+sid,sid,keyId:'future-key-'+sid});
 assert.equal(f.ledger.device('future-device-4').sid,'4');
}finally{f.close();}});
for(const field of ['deviceId','keyId','version','nonce','timestamp','requestId','signature']){
 test('tampering signed metadata '+field+' is rejected',async()=>{const f=make();try{const r=request();r.meta[field]=field==='timestamp'?'2026-11-18T00:00:01.000Z':field==='version'?'2':field==='nonce'||field==='requestId'?'b'.repeat(32):field==='signature'?'0'.repeat(64):'other';
 assert.ok((await f.engine.submit(r.meta,r.raw)).status>=400);}finally{f.close();}});
}
test('invalid or empty secret provider cannot authenticate a known zero dummy MAC',async()=>{const f=make({secrets:{get:()=>Buffer.alloc(0)}});try{const r=request();r.meta.signature=p.mac(Buffer.alloc(32),r.meta,p.sha(r.raw));assert.equal((await f.engine.submit(r.meta,r.raw)).status,401);}finally{f.close();}});
test('missing authentication and malformed types fail closed',async()=>{const f=make();try{
 assert.equal((await f.engine.submit({},Buffer.from('{}'))).status,404);
 const r=request();r.meta.nonce=[r.meta.nonce];assert.equal((await f.engine.submit(r.meta,r.raw)).status,400);
}finally{f.close();}});
test('payload modification without resigning denied',async()=>{const f=make();try{const r=request();assert.equal((await f.engine.submit(r.meta,Buffer.from(r.raw.toString().replace('12.00','11.00')))).status,401);}finally{f.close();}});
test('revocation and key rotation deny old requests',async()=>{for(const action of ['revoke','rotate']){const f=make();try{const r=request();if(action==='revoke')f.ledger.revoke(r.meta.deviceId);else f.ledger.rotate(r.meta.deviceId,'new-key','2');assert.equal((await f.engine.submit(r.meta,r.raw)).status,401);}finally{f.close();}}});
for(const target of ['/user/admin','/authz/x','/maintenance_record/m1','/fault_report/f1','/energy_monthly','/backend_state/fault','/v1/device/telemetry?sid=3']){
 test('unauthorized path '+target+' denied before storage',async()=>{const f=make();try{const r=request();r.meta.path=target;r.meta.signature=p.mac(fixture.devices[0].key,r.meta,p.sha(r.raw));assert.equal((await f.engine.submit(r.meta,r.raw)).status,404);assert.equal(f.storage.readCalls,0);}finally{f.close();}});
}
for(const rawChange of [
 s=>s.replace('"current":1.800','"current":"1.800"'),s=>s.replace('"voltage":12.00','"voltage":-1.00'),
 s=>s.replace('"ambient_light":1','"ambient_light":2'),s=>s.replace('"power_consumption":21.60','"power_consumption":30.00'),
 s=>s.replace('2026-11-18T00:00:00.000Z','uptime-1'),s=>s.replace('2026-11-18','2099-02-31'),
 s=>s.replace('"streetlight_id":1','"streetlight_id":1,"node_id":"node003"'),s=>s.replace('"current":1.800','"current":1.800,"current":1.800'),
 s=>' '+s
]){
 test('signed invalid/duplicate/noncanonical payload rejected '+rawChange.toString().slice(0,28),async()=>{const f=make();try{const raw=Buffer.from(rawChange(request().raw.toString())),r=request({raw});assert.ok((await f.engine.submit(r.meta,raw)).status>=400);assert.equal(f.storage.readCalls,0);}finally{f.close();}});
}
test('excessive payload and stale/new future timestamps rejected',async()=>{const f=make();try{
 const huge=request({raw:Buffer.alloc(513,32)});assert.equal((await f.engine.submit(huge.meta,huge.raw)).status,413);
 for(const time of [NOW-90001,NOW+15001]){const r=request({sample:row(1,999,time)});assert.equal((await f.engine.submit(r.meta,r.raw)).status,422);}
}finally{f.close();}});
test('nonce replay survives complete process-level database reopen',async()=>{const f=make(),r=request();try{assert.equal((await f.engine.submit(r.meta,r.raw)).status,200);}finally{f.close();}
 const resumed=make({dir:f.dir});try{const next=request({nonce:r.meta.nonce});assert.equal((await resumed.engine.submit(next.meta,next.raw)).status,409);}finally{resumed.close();}});
test('changed body reusing request identifier conflicts',async()=>{const f=make();try{const r=request();await f.engine.submit(r.meta,r.raw);const changed=request({requestId:r.meta.requestId});assert.equal((await f.engine.submit(changed.meta,changed.raw)).status,409);}finally{f.close();}});
test('duplicate delayed request returns durable receipt without refreshing heartbeat',async()=>{let now=NOW;const f=make({clock:()=>now});try{const r=request();assert.equal((await f.engine.submit(r.meta,r.raw)).status,200);const calls=f.storage.heartbeatCalls;now+=86400000;const duplicate=await f.engine.submit(r.meta,r.raw);assert.equal(duplicate.status,200);assert.equal(duplicate.body.replay,true);assert.equal(f.storage.heartbeatCalls,calls);}finally{f.close();}});
test('concurrent same request has one durable outbox record and no double append',async()=>{const f=make();try{const r=request();const results=await Promise.all(Array.from({length:16},()=>f.engine.submit(r.meta,r.raw)));assert.ok(results.every(x=>[200,202].includes(x.status)));assert.equal(f.ledger.db.prepare('select count(*) as n from requests').get().n,1);assert.equal(f.storage.readCalls,1);assert.equal((await f.engine.submit(r.meta,r.raw)).status,200);}finally{f.close();}});
test('concurrent different request IDs cannot reuse one reading',async()=>{const f=make();try{const sample=row(),a=request({sample}),b=request({sample});const statuses=(await Promise.all([f.engine.submit(a.meta,a.raw),f.engine.submit(b.meta,b.raw)])).map(x=>x.status);assert.ok(statuses.includes(409));assert.equal(f.storage.readCalls,1);}finally{f.close();}});
test('out-of-order measurement cannot regress or renew heartbeat',async()=>{const f=make();try{const latest=request(),older=request({sample:row(1,999,NOW-1000)});await f.engine.submit(latest.meta,latest.raw);await f.engine.submit(older.meta,older.raw);assert.equal(f.storage.get('streetlight/1/last_seen'),latest.sample.timestamp);}finally{f.close();}});
for(const stage of ['after_reading','after_heartbeat','after_complete_commit']){
 test('ambiguous '+stage+' never reports success; safe recovery',async()=>{let once=true,now=NOW;const f=make({clock:()=>now,hook:s=>{if(s===stage&&once){once=false;throw Error('simulated interrupted operation');}}});try{
  const r=request();assert.equal((await f.engine.submit(r.meta,r.raw)).status,503);now+=120001;await f.engine.recoverPending();
  assert.equal((await f.engine.submit(r.meta,r.raw)).status,200);assert.equal(f.storage.get('streetlight/1/last_seen'),r.sample.timestamp);
 }finally{f.close();}});
}
test('revoked queued credential does not dispatch after restart',async()=>{const f=make();try{const r=request();assert.equal((await f.engine.submit(r.meta,r.raw,{defer:true})).status,202);f.ledger.revoke(r.meta.deviceId);await f.engine.recoverPending();assert.equal(f.storage.readCalls,0);}finally{f.close();}});
test('SQLite transaction interrupted before COMMIT rolls back nonce and request',()=>{
 const dir=directory(),f=make({dir});f.close();
 const child=spawnSync(process.execPath,[path.join(__dirname,'crash-worker.cjs'),dir,'before_accept_commit'],{encoding:'utf8'});
 assert.equal(child.status,23);
 const reopened=make({dir});try{assert.equal(reopened.ledger.db.prepare('select count(*) as n from requests').get().n,0);assert.equal(reopened.ledger.db.prepare('select count(*) as n from nonces').get().n,0);}finally{reopened.close();}
});
for(const stage of ['after_accept_commit','after_reading','after_heartbeat','before_complete_commit','after_complete_commit']){
 test('actual child process exit at '+stage+' recovers persisted state',async()=>{const dir=directory(),f=make({dir});f.close();
  const child=spawnSync(process.execPath,[path.join(__dirname,'crash-worker.cjs'),dir,stage],{encoding:'utf8'});assert.equal(child.status,23);
  const resumed=make({dir,clock:()=>NOW+120001});try{await resumed.engine.recoverPending();const r=request({sample:row(1,1),requestId:'1'.padStart(32,'0'),nonce:'2'.padStart(32,'0')});
   assert.equal((await resumed.engine.submit(r.meta,r.raw)).status,200);
   assert.equal(resumed.storage.db.prepare("select count(*) as n from rows where path like 'sensor_reading/%'").get().n,1);
  }finally{resumed.close();}
 });
}
test('adapter forbids production, arbitrary HTTP hosts and implicit staging access',()=>{
 for(const config of [{origin:'https://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app',mode:'staging',approvedStagingHost:'luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app',stagingApproval:true},
 {origin:'http://example.com',namespace:'demo-test'},{origin:'http://127.0.0.1:19100',namespace:'real-project'},
 {origin:'https://stage-test.firebasedatabase.app',mode:'staging',approvedStagingHost:'stage-test.firebasedatabase.app'}]){
 assert.throws(()=>createRestrictedFirebaseAdapter({...config,getIdToken:()=>''}));
 }
});
test('accepted eight fields remain compatible with actual fault and energy code',async()=>{const f=make();try{const r=request();await f.engine.submit(r.meta,r.raw);
 const fault=require('../../fault-service'),energy=require('../../energy-service');
 assert.equal(fault.classifyHardwareState(r.sample),'NORMAL');
 const plan=energy.planIntervals({last_reading_id:'prior',last_timestamp:new Date(NOW-2000).toISOString(),last_power_w:21.6},[{...r.sample,key:r.sample.reading_id}],NOW);
 assert.equal(plan.intervals.length,1);assert.equal(Object.keys(f.storage.get('sensor_reading/1/'+r.sample.reading_id)).length,8);
}finally{f.close();}});

test('two actual processes atomically accept one durable request and nonce',async()=>{
 const {spawn}=require('node:child_process'),f=make();f.close();
 const run=()=>new Promise((resolve,reject)=>{const c=spawn(process.execPath,[path.join(__dirname,'accept-worker.cjs'),f.dir],{stdio:['ignore','pipe','ignore']});let output='';c.stdout.on('data',b=>output+=b);c.on('error',reject);c.on('exit',code=>code===0?resolve(Number(output)):reject(Error('child failed')));});
 assert.deepEqual(await Promise.all([run(),run()]),[202,202]);
 const next=make({dir:f.dir});try{assert.equal(next.ledger.db.prepare('SELECT count(*) n FROM requests').get().n,1);assert.equal(next.ledger.db.prepare('SELECT count(*) n FROM nonces').get().n,1);
 await next.engine.recoverPending();assert.equal(next.storage.readCalls,1);}finally{next.close();}
});
test('compromise recovery advances key version without changing Node1 binding',async()=>{
 const old=fixture.devices[0],recovered={...old,keyId:'recovered-key',version:'2',key:Buffer.alloc(32,0x44)};
 const f=make({secrets:{get:(device,key,version)=>device===old.deviceId&&key===recovered.keyId&&version==='2'?recovered.key:null}});
 try{assert.throws(()=>f.ledger.recover(old.deviceId,recovered.keyId,'2'));f.ledger.revoke(old.deviceId);
 assert.throws(()=>f.ledger.recover(old.deviceId,recovered.keyId,'1'));f.ledger.recover(old.deviceId,recovered.keyId,'2');
 assert.equal(f.ledger.device(old.deviceId).sid,'1');assert.equal((await f.engine.submit(request().meta,request().raw)).status,401);
 const r=request({device:recovered});assert.equal((await f.engine.submit(r.meta,r.raw)).status,200);
 assert.throws(()=>f.ledger.rotate(old.deviceId,'downgrade','1'));
 }finally{f.close();}
});
test('secret-provider failure or stall returns bounded failure without storage',async()=>{
 for(const get of [()=>{throw Error('private provider message');},()=>new Promise(()=>{})]){
  const f=make({secrets:{get}});f.engine.secretTimeoutMs=20;
  try{const r=request(),result=await f.engine.submit(r.meta,r.raw);assert.equal(result.status,503);assert.equal(result.body.code,'commit_not_confirmed');assert.equal(f.storage.readCalls,0);await f.engine.waitIdle();}finally{f.close();}
 }
});
test('local launcher refuses implicit startup and non-local emulator',async()=>{
 const {main}=require('../src/local.cjs');await assert.rejects(()=>main([]));
 await assert.rejects(()=>main(['--synthetic-emulator','--ledger','ledger.sqlite','--cert','cert.pem','--key','key.pem']));
});

test('staging approval cannot override known production project aliases',()=>{
 for(const host of ['luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app','luminagrid-cf8c4-default-rtdb.firebaseio.com','luminagrid-cf8c4.firebaseio.com']){
  assert.throws(()=>createRestrictedFirebaseAdapter({origin:'https://'+host,mode:'staging',approvedStagingHost:host,stagingApproval:true,getIdToken:()=> 'synthetic'}));
 }
});

test('staging branch enforces ID-token project/type and restricts mocked REST paths',async()=>{
 const project='luminagrid-phase7-staging',host=project+'-default-rtdb.firebaseio.com',calls=[];
 const encode=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
 const claims={aud:project,iss:'https://securetoken.google.com/'+project,sub:'phase7-ingress',service:'telemetry-ingress',environment:'phase7-staging'};
 // Deliberately fake signature: local structure test only, never a real Firebase credential.
 const token=(alg,c=claims)=>encode({alg})+'.'+encode(c)+'.c3ludGhldGlj';
 const fetchImpl=async(url,options)=>{calls.push([url.pathname,options.method]);return new Response(options.method==='GET'?'null':options.body,{status:200,headers:{ETag:'"fixture-etag"'}});};
 const config={origin:'https://'+host,mode:'staging',approvedStagingHost:host,stagingApproval:true,stagingProjectId:project,fetchImpl};
 await createRestrictedFirebaseAdapter({...config,getIdToken:()=>token('RS256')}).ensureHeartbeat('1',new Date(NOW).toISOString());
 assert.deepEqual(calls,[['/streetlight/1/last_seen.json','GET'],['/streetlight/1/last_seen.json','PUT']]);
 for(const value of [token('none'),token('RS256',{...claims,aud:'wrong-project'}),token('RS256',{...claims,iss:'wrong-issuer'}),'owner']){
  await assert.rejects(()=>createRestrictedFirebaseAdapter({...config,getIdToken:()=>value}).ensureHeartbeat('1',new Date(NOW).toISOString()));
 }
 assert.equal(calls.length,2);assert.throws(()=>createRestrictedFirebaseAdapter({...config,stagingProjectId:undefined,getIdToken:()=>token('RS256')}));
});
