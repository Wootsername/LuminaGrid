'use strict';
const {test,beforeEach,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const h=require('./e2e-helpers.cjs'),p=require('../../ingestion-phase7/src/protocol.cjs');
const {initializeTestEnvironment,assertFails}=h.require7('@firebase/rules-unit-testing');
const {ref,set,get}=h.require7('firebase/database');
if(process.env.FIREBASE_DATABASE_EMULATOR_HOST!=='127.0.0.1:19200')throw Error('Local emulator only');
let env;
beforeEach(async()=>{
 env||=await initializeTestEnvironment({projectId:h.PROJECT,database:{host:'127.0.0.1',port:19200,rules:fs.readFileSync(path.resolve(__dirname,'../../ingestion-phase7/rules/staging-ingress.rules.json'),'utf8')}});
 await env.clearDatabase();await env.withSecurityRulesDisabled(ctx=>set(ref(ctx.database()),{streetlight:{1:{streetlight_id:1,status:'Offline'},3:{streetlight_id:3,status:'Offline'}},user:{admin:{role:'admin'}}}));
});
after(async()=>{await env?.cleanup();});
async function inspect(target){let value;await env.withSecurityRulesDisabled(async ctx=>{value=(await get(ref(ctx.database(),target))).val();});return value;}
function nativeId(index=0){return JSON.parse(fs.readFileSync(path.resolve(__dirname,'../../ingestion-phase7/fixtures/signing-vectors.json'))).vectors[index].meta.requestId;}
test('native C++ Node1 signer -> verified TLS1.2 -> Phase7 -> actual Rules -> reading+heartbeat -> native receipt parser',async()=>{
 const f=await h.setup();try{const result=await h.send(f.port,h.nativeWire(0));assert.equal(result.status,200);assert.ok(h.nativeCommit(result.raw,nativeId()));
 const saved=await inspect('sensor_reading/1/r_1_abcd');assert.deepEqual(Object.keys(saved).sort(),[...p.FIELDS].sort());assert.equal(saved.streetlight_id,1);assert.equal(saved.power_consumption,21.6);assert.equal(await inspect('streetlight/1/last_seen'),saved.timestamp);
 assert.equal(await inspect('sensor_reading/3'),null);}finally{await f.close();}
});
test('native C++ Node3 signer has an independent sid3 mapping',async()=>{const f=await h.setup();try{assert.equal((await h.send(f.port,h.nativeWire(1))).status,200);assert.equal((await inspect('sensor_reading/3/r_2_abcd')).streetlight_id,3);assert.equal(await inspect('sensor_reading/1'),null);}finally{await f.close();}});
for(const failure of ['invalid_signature','wrong_version','revoked','node1_to_3','node3_to_1','modified_body','expired_timestamp','oversized']){
 test('actual HTTPS+emulator rejects '+failure,async()=>{const f=await h.setup();try{
  let r=h.request();
  if(failure==='invalid_signature')r.meta.signature='0'.repeat(64);
  if(failure==='wrong_version')r.meta.version='2';
  if(failure==='revoked')f.ledger.revoke(r.meta.deviceId);
  if(failure==='node1_to_3')r=h.request({sample:h.row(3)});
  if(failure==='node3_to_1')r=h.request({device:h.fixture.devices[1],sample:h.row(1)});
  if(failure==='modified_body')r.raw=Buffer.from(r.raw.toString().replace('12.00','11.00'));
  if(failure==='expired_timestamp')r=h.request({timestamp:new Date(h.NOW-120001).toISOString()});
  if(failure==='oversized')r=h.request({raw:Buffer.alloc(513,32)});
  const response=await h.send(f.port,h.wire(r));assert.ok(response.status>=400);assert.equal(await inspect('sensor_reading'),null);
 }finally{await f.close();}});
}
test('duplicate native operation yields one append and durable receipt, unchanged heartbeat',async()=>{const f=await h.setup();try{
 const raw=h.nativeWire(0);assert.equal((await h.send(f.port,raw)).status,200);const seen=await inspect('streetlight/1/last_seen');
 assert.equal((await h.send(f.port,raw)).status,200);assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);assert.equal(await inspect('streetlight/1/last_seen'),seen);
 assert.equal(f.ledger.request('synthetic-device-a',nativeId()).state,'COMPLETE');
 }finally{await f.close();}
});
test('lost TLS acknowledgement after complete commit safely retries same C++ operation',async()=>{let drop=true;
 const f=await h.setup({serverOptions:{afterResponseReady(status,req){if(status===200&&drop){drop=false;req.socket.destroy();}}}});
 try{const raw=h.nativeWire(0),lost=await h.send(f.port,raw);assert.notEqual(lost.status,200);assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);
 const retry=await h.send(f.port,raw);assert.equal(retry.status,200);assert.ok(h.nativeCommit(retry.raw,nativeId()));assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);
 }finally{await f.close();}
});
test('delayed cellular-style processing returns ambiguity then same operation receipt',async()=>{const f=await h.setup({serverOptions:{processingTimeoutMs:25}});
 const original=f.storage.ensureReading;f.engine.storage={...f.storage,async ensureReading(...args){await new Promise(r=>setTimeout(r,80));return original(...args);}};
 try{const raw=h.nativeWire(0),first=await h.send(f.port,raw);assert.equal(first.status,503);assert.equal(h.nativeCommit(first.raw,nativeId()),false);
 await f.engine.waitIdle();const next=await h.send(f.port,raw);assert.equal(next.status,200);assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);
 }finally{await f.close();}
});
for(const failure of ['hostname','certificate']){
 test('real TLS rejects wrong '+failure+' before auth or database mutation',async()=>{const f=await h.setup();try{
 const r=await h.send(f.port,h.nativeWire(0),failure==='hostname'?{servername:'wrong.luminagrid.test'}:{ca:h.material.wrong});assert.ok(r.error);assert.equal(await inspect('sensor_reading'),null);assert.equal(f.ledger.db.prepare('SELECT count(*) n FROM requests').get().n,0);
 }finally{await f.close();}});
}
test('receipt-only unknown operation authenticates but cannot write nonce, outbox, reading or heartbeat',async()=>{const f=await h.setup({mode:'receipt-only'});try{
 const raw=h.nativeWire(0),before=JSON.stringify(await inspect('streetlight')),r=await h.send(f.port,raw);assert.equal(r.status,404);assert.equal(r.body.code,'receipt_not_found');
 assert.equal(f.ledger.db.prepare('SELECT count(*) n FROM requests').get().n,0);assert.equal(f.ledger.db.prepare('SELECT count(*) n FROM nonces').get().n,0);
 assert.equal(await inspect('sensor_reading'),null);assert.equal(JSON.stringify(await inspect('streetlight')),before);
 }finally{await f.close();}
});
test('receipt-only known operation returns committed without dispatch or new nonce',async()=>{const f=await h.setup();try{
 const raw=h.nativeWire(0);await h.send(f.port,raw);f.local.controller.mode='receipt-only';
 f.engine.storage={ensureReading(){throw Error('must not dispatch');},ensureHeartbeat(){throw Error('must not dispatch');}};
 const before=f.ledger.db.prepare('SELECT count(*) n FROM nonces').get().n;const r=await h.send(f.port,raw);assert.equal(r.status,200);assert.ok(h.nativeCommit(r.raw,nativeId()));assert.equal(f.ledger.db.prepare('SELECT count(*) n FROM nonces').get().n,before);
 }finally{await f.close();}
});
test('receipt-only rejects tampering and cross-node claims',async()=>{const f=await h.setup({mode:'receipt-only'});try{
 const r=h.request({sample:h.row(3)});assert.equal((await h.send(f.port,h.wire(r))).status,403);
 r.meta.signature='0'.repeat(64);assert.equal((await h.send(f.port,h.wire(r))).status,401);assert.equal(await inspect('sensor_reading'),null);
 }finally{await f.close();}
});
test('heartbeat stays at newer measurement across out-of-order HTTPS delivery',async()=>{const f=await h.setup();try{
 const latest=h.request(),older=h.request({sample:h.row(1,901,h.NOW-1000)});assert.equal((await h.send(f.port,h.wire(latest))).status,200);assert.equal((await h.send(f.port,h.wire(older))).status,200);
 assert.equal(await inspect('streetlight/1/last_seen'),latest.sample.timestamp);
 }finally{await f.close();}
});
test('actual Rules deny protected writes by the ordinary restricted service',async()=>{
 const db=env.authenticatedContext('phase7-ingress',{service:'telemetry-ingress',environment:'phase7-staging'}).database();
 for(const target of ['user/admin/role','authz/admin','maintenance_record/x','fault_report/x','energy_monthly/x','streetlight/1/status'])await assertFails(set(ref(db,target),'forged'));
 await assertFails(set(ref(env.unauthenticatedContext().database(),'streetlight/1/last_seen'),new Date(h.NOW).toISOString()));
});
test('bounded concurrent admission and orderly shutdown do not invent a commit',async()=>{const f=await h.setup({policy:{maxConcurrent:1}});
 const original=f.storage.ensureReading;let release,entered;const gate=new Promise(r=>{release=r;}),started=new Promise(r=>{entered=r;});
 f.engine.storage={...f.storage,async ensureReading(...args){entered();await gate;return original(...args);}};
 try{const first=h.send(f.port,h.nativeWire(0));await started;const next=await h.send(f.port,h.nativeWire(1));assert.equal(next.status,429);
 release();assert.equal((await first).status,200);await f.local.controller.drain();assert.equal((await f.local.controller.submit({},Buffer.from('{}'))).status,503);
 assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);assert.equal(await inspect('sensor_reading/3'),null);
 }finally{release();await f.close();}
});
test('SQLite WAL/FULL and backup rollback limitation are explicitly demonstrated',async()=>{const {DatabaseSync,backup}=require('node:sqlite'),f=await h.setup();let old;
 try{assert.equal(f.ledger.db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');assert.equal(f.ledger.db.prepare('PRAGMA synchronous').get().synchronous,2);
 const snapshot=path.join(h.directory(),'snapshot.sqlite');await backup(f.ledger.db,snapshot);
 await h.send(f.port,h.nativeWire(0));old=new DatabaseSync(snapshot);assert.equal(old.prepare('SELECT count(*) n FROM nonces').get().n,0);assert.equal(f.ledger.db.prepare('SELECT count(*) n FROM nonces').get().n,1);
 }finally{old?.close();await f.close();}
});
test('logs exclude signatures, keys, request bodies and response bodies',async()=>{const f=await h.setup();try{await h.send(f.port,h.nativeWire(0));assert.ok(f.logs.length>0);for(const event of f.logs)assert.deepEqual(Object.keys(event).sort(),['event','status']);}finally{await f.close();}});
test('server process killed after remote append recovers ledger and receipt over real HTTPS',async()=>{
 const f=await h.setup();const dir=f.dir;await f.close();
 const child=spawn(process.execPath,[path.join(__dirname,'server-crash.cjs'),dir],{env:process.env,stdio:['ignore','ignore','ignore','ipc']});
 const exited=new Promise(resolve=>child.once('exit',resolve));
 let port;const ready=new Promise((resolve,reject)=>{const timeout=setTimeout(()=>{child.kill();reject(Error('child startup timeout'));},15000);child.on('message',m=>{if(m.port){port=m.port;clearTimeout(timeout);resolve();}if(m==='crash_ready')child.kill();});child.on('error',reject);});
 await ready;const result=await h.send(port,h.nativeWire(0));assert.notEqual(result.status,200);
 await exited;
 const next=await h.setup({dir,clock:()=>h.NOW+120001});try{await next.engine.recoverPending();const retried=await h.send(next.port,h.nativeWire(0));assert.equal(retried.status,200);assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);assert.ok(h.nativeCommit(retried.raw,nativeId()));}finally{await next.close();}
});

test('HTTP Host must match the endpoint identity even with otherwise valid signature',async()=>{const f=await h.setup();try{
 const raw=Buffer.from(h.nativeWire(0).toString().replace('Host: '+h.HOST,'Host: other.luminagrid.test'));
 assert.equal((await h.send(f.port,raw)).status,421);assert.equal(await inspect('sensor_reading'),null);assert.equal(f.ledger.db.prepare('SELECT count(*) n FROM requests').get().n,0);
 }finally{await f.close();}
});

test('actual 202 pending is not a commit and lease recovery returns same operation receipt',async()=>{
 let now=h.NOW;const f=await h.setup({clock:()=>now});try{
  const r=h.request();assert.equal((await f.engine.submit(r.meta,r.raw,{defer:true})).status,202);
  assert.ok(f.ledger.claim(r.meta.deviceId,r.meta.requestId,now));
  const pending=await h.send(f.port,h.wire(r));assert.equal(pending.status,202);assert.equal(pending.body.code,'pending_not_committed');assert.equal(h.nativeCommit(pending.raw,r.meta.requestId),false);
  assert.equal(await inspect('sensor_reading'),null);now+=120001;await f.engine.recoverPending();
  const done=await h.send(f.port,h.wire(r));assert.equal(done.status,200);assert.ok(h.nativeCommit(done.raw,r.meta.requestId));assert.equal(Object.keys(await inspect('sensor_reading/1')).length,1);
 }finally{await f.close();}
});
