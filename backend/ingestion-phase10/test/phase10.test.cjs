'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),net=require('node:net'),{spawn,spawnSync}=require('node:child_process');
const h=require('./helpers.cjs'),{DatabaseSync,constants}=require('node:sqlite');
const {validateConfig}=require('../src/config.cjs'),{openReadOnlyLedger,readAuthorizer}=require('../src/read-only-ledger.cjs');
const {createReceiptEvaluator}=require('../src/receipt.cjs');
const devices=require('../../ingestion-phase7/fixtures/synthetic.cjs').devices;
test('real staging profile and implicit CLI startup remain disabled',()=>{
 const c=JSON.parse(fs.readFileSync(path.join(__dirname,'../config/staging.disabled.json')));assert.equal(c.enabled,false);assert.equal(c.hostname,null);assert.equal(c.keyReferences.length,0);
 assert.throws(()=>validateConfig(c),/service_disabled/);
 const r=spawnSync(process.execPath,[path.join(__dirname,'../src/cli.cjs')],{encoding:'utf8'});assert.equal(r.status,2);assert.match(r.stderr,/receipt_bootstrap_rejected/);
});
for(const [label,mutate]of [
 ['public bind',c=>c.bindHost='0.0.0.0'],['wrong mode',c=>c.mode='emulator-write'],
 ['production host',c=>c.hostname=c.allowedHostname='luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app'],
 ['production legacy alias',c=>c.hostname=c.allowedHostname='luminagrid-cf8c4.firebaseio.com'],
 ['numeric TLS host',c=>c.hostname=c.allowedHostname='127.0.0.1'],['missing host',c=>c.hostname=null],
 ['wrong allowlist',c=>c.allowedHostname='other.phase10.test'],['wrong audience',c=>c.audience='other'],
 ['missing key refs',c=>c.keyReferences=[]],['inline credential',c=>c.password='OFFLINE_SECRET'],
 ['unbounded connections',c=>c.limits.maxConnections=0]
])test('configuration fails closed: '+label,()=>{const f=h.fixture();mutate(f.cfg);assert.throws(()=>validateConfig(f.cfg));});
test('synthetic Node1 authenticates over actual TLS with no ledger-content change',async()=>{
 const f=await h.start();try{const before=h.state(f.cfg.ledgerPath),sum=h.hash(f.cfg.ledgerPath),response=await h.send(f);
 assert.equal(response.status,404);assert.equal(response.body.code,'receipt_not_found');assert.ok(response.length<256);
 assert.ok(f.logs.some(e=>e.decision==='authenticated_receipt_not_found'&&e.status===404));
 assert.deepEqual(h.state(f.cfg.ledgerPath),before);assert.equal(h.hash(f.cfg.ledgerPath),sum);
 }finally{await f.close();}
});
test('synthetic Node3 has independent binding and receipt miss',async()=>{const f=await h.start({device:devices[1]});try{assert.equal((await h.send(f)).status,404);}finally{await f.close();}});
for(const [label,index,sid]of [['Node1 to Node3',0,3],['Node3 to Node1',1,1]])test(label+' is rejected',async()=>{
 const f=await h.start();try{const r=h.request({device:devices[index],sample:h.row(sid)});assert.equal((await h.send(f,r)).status,403);assert.ok(f.logs.some(e=>e.decision==='wrong_streetlight'));}finally{await f.close();}
});
for(const failure of ['invalid_signature','tampered_body','wrong_version','wrong_key_id','missing_auth','invalid_operation','unknown_device']){
 test('actual TLS rejects '+failure+' without a write',async()=>{const f=await h.start();try{
  const before=h.state(f.cfg.ledgerPath),r=h.request();let options={};
  if(failure==='invalid_signature')r.meta.signature='0'.repeat(64);
  if(failure==='tampered_body')r.raw=Buffer.from(r.raw.toString().replace('12.00','11.00'));
  if(failure==='wrong_version')r.meta.version='2';if(failure==='wrong_key_id')r.meta.keyId='different-key';
  if(failure==='missing_auth')options={rawHeaders:{Host:f.cfg.hostname,'Content-Type':'application/json','Content-Length':2},body:Buffer.from('{}')};
  if(failure==='invalid_operation')r.meta.requestId='invalid';
  if(failure==='unknown_device')r.meta.deviceId='unknown-device';
  const response=await h.send(f,r,options);assert.ok(response.status>=400);assert.deepEqual(h.state(f.cfg.ledgerPath),before);assert.ok(!f.logs.some(e=>e.decision==='authenticated_receipt_not_found'));
 }finally{await f.close();}});
}
test('provider revocation produces a safe revoked-key decision',async()=>{const f=await h.start();try{f.control.revokeDevice('synthetic-device-a');assert.equal((await h.send(f)).status,401);assert.ok(f.logs.some(e=>e.decision==='revoked_key'));}finally{await f.close();}});
test('registry revocation is honored without loading a key',async()=>{const f=h.fixture(),db=new DatabaseSync(f.cfg.ledgerPath);db.prepare('UPDATE devices SET active=0 WHERE sid=?').run('1');db.close();
 let called=0;const provider=Object.freeze({kind:'offline-synthetic',readKey(){called++;throw Error('must not load');}}),logs=[];
 const service=await h.startReceiptOnly({config:f.cfg,provider,clock:()=>h.NOW,logger:e=>logs.push(e)});
 try{assert.equal((await h.send({...f,service})).status,401);assert.equal(called,0);assert.equal(logs[0].decision,'revoked_key');}finally{await service.stop();}
});
test('missing key and malformed key material fail closed',async()=>{
 for(const lease of [{state:'missing'},{state:'active',key:Buffer.alloc(0)}]){
  const provider=Object.freeze({kind:'offline-synthetic',readKey:async()=>lease}),f=await h.start({provider});try{assert.ok((await h.send(f)).status>=400);}finally{await f.close();}
 }
});
test('provider references must echo device/key/version/reference',async()=>{const source=h.createSyntheticProvider().provider;
 const provider=Object.freeze({kind:'offline-synthetic',async readKey(ref){return {...await source.readKey(ref),deviceId:'other-device'};}}),f=await h.start({provider});
 try{assert.equal((await h.send(f)).status,503);}finally{await f.close();}
});
test('provider failures/timeouts log no underlying secret or diagnostic text',async()=>{
 const secret='OFFLINE_PRIVATE_PROVIDER_MARKER';
 for(const readKey of [async()=>{throw Error(secret);},()=>new Promise(()=>{})]){
  const provider=Object.freeze({kind:'offline-synthetic',readKey}),f=await h.start({provider});try{assert.equal((await h.send(f)).status,503);assert.ok(f.logs.some(e=>e.decision==='internal_failure'));assert.ok(!JSON.stringify(f.logs).includes(secret));}finally{await f.close();}
 }
});
for(const [state,status,code]of [['COMPLETE',200,'committed'],['PENDING',202,'pending_not_committed'],['INFLIGHT',202,'pending_not_committed'],['CONFLICT',409,'storage_conflict'],['REVOKED',403,'revoked']]){
 test('existing '+state+' receipt retains response and state',async()=>{const f=await h.start({state});try{
  const before=h.state(f.cfg.ledgerPath),hash=h.hash(f.cfg.ledgerPath),r=await h.send(f);assert.equal(r.status,status);assert.equal(r.body.code,code);
  await new Promise(r=>setTimeout(r,20));assert.deepEqual(h.state(f.cfg.ledgerPath),before);assert.equal(h.hash(f.cfg.ledgerPath),hash);
 }finally{await f.close();}});
}
test('duplicate queries never reserve a nonce or operation',async()=>{const f=await h.start();try{const before=h.state(f.cfg.ledgerPath);assert.equal((await h.send(f)).status,404);assert.equal((await h.send(f)).status,404);assert.deepEqual(h.state(f.cfg.ledgerPath),before);}finally{await f.close();}});
test('stale auth UTC and signed invalid payload cannot count as an authentication milestone',async()=>{const f=await h.start();try{
 const r=h.request({timestamp:new Date(h.NOW-120001).toISOString()});assert.equal((await h.send(f,r)).status,422);
 const raw=Buffer.from(f.request.raw.toString().replace('"ambient_light":1','"ambient_light":2')),bad=h.request({raw});assert.equal((await h.send(f,bad)).status,422);assert.ok(f.logs.every(e=>e.decision!=='authenticated_receipt_not_found'));
 }finally{await f.close();}
});
test('wrong route and wrong HTTP Host have separate safe decisions',async()=>{const f=await h.start();try{
 assert.equal((await h.send(f,f.request,{target:'/not-an-ingestion-route'})).status,404);assert.equal((await h.send(f,f.request,{host:'other.phase10.test'})).status,421);
 assert.ok(f.logs.some(e=>e.decision==='wrong_route'));assert.ok(f.logs.some(e=>e.decision==='http_host_rejected'));
 }finally{await f.close();}
});
for(const failure of ['hostname','CA','no-SNI'])test('actual TLS rejects wrong '+failure+' before authentication',async()=>{const f=await h.start();try{
 const options=failure==='hostname'?{servername:'wrong.phase10.test'}:failure==='CA'?{ca:fs.readFileSync(path.join(h.tlsInfo.directory,'wrong.pem'))}:{servername:''};
 const result=await h.send(f,f.request,options);assert.ok(result.error);assert.ok(!f.logs.some(e=>e.decision==='authenticated_receipt_not_found'));
 }finally{await f.close();}
});
test('missing ledger is not created; incompatible schema is rejected',async()=>{
 for(const kind of ['missing','incompatible']){
  const dir=h.directory(),cfg=h.config(dir);if(kind==='incompatible'){const db=new DatabaseSync(cfg.ledgerPath);db.exec('CREATE TABLE wrong(x)');db.close();cfg.lockPath=require('../src/instance-lock.cjs').expectedInstanceLockPath(cfg.ledgerPath);}
  await assert.rejects(()=>h.startReceiptOnly({config:cfg,provider:h.createSyntheticProvider().provider}));
  if(kind==='missing')assert.equal(fs.existsSync(cfg.ledgerPath),false);assert.equal(fs.existsSync(cfg.lockPath),false);
 }
});
test('store exposes only typed reads/close; SQLite enforces query-only/read-only/authorizer',()=>{
 const f=h.fixture(),store=openReadOnlyLedger(f.cfg.ledgerPath);try{assert.deepEqual(Object.keys(store).sort(),['close','lookupDevice','lookupReceipt']);assert.ok(Object.isFrozen(store));assert.equal(store.mode,undefined);}finally{store.close();}
 const db=new DatabaseSync(f.cfg.ledgerPath,{readOnly:true});try{
 db.exec('PRAGMA query_only=ON');assert.equal(db.prepare('PRAGMA query_only').get().query_only,1);assert.throws(()=>db.exec("INSERT INTO nonces VALUES('x','y','z')"));
 db.setAuthorizer(readAuthorizer);assert.throws(()=>db.exec('PRAGMA query_only=OFF'));assert.throws(()=>db.exec("ATTACH ':memory:' AS other"));assert.throws(()=>db.prepare('SELECT * FROM nonces').all());assert.ok(db.prepare('SELECT * FROM devices').all().length);
 for(const action of [constants.SQLITE_INSERT,constants.SQLITE_UPDATE,constants.SQLITE_DELETE,constants.SQLITE_ATTACH,constants.SQLITE_PRAGMA])assert.equal(readAuthorizer(action,'devices',null,'main',null),constants.SQLITE_DENY);
 }finally{db.close();}
});
test('mode/config mutation cannot enable a write capability',async()=>{const f=await h.start();try{
 assert.ok(Object.isFrozen(f.service));assert.ok(Object.isFrozen(f.service.policy));assert.throws(()=>{f.service.policy.mode='emulator-write';});assert.throws(()=>{f.service.mode='write';});
 f.cfg.mode='emulator-write';f.cfg.hostname='changed.phase10.test';assert.equal((await h.send(f,f.request,{host:h.tlsInfo.hostname,servername:h.tlsInfo.hostname})).status,404);
 for(const name of ['engine','ledger','provider','submit','accept','dispatch','recoverPending','provision','firebase'])assert.equal(f.service[name],undefined);
 }finally{await f.close();}
});
test('known public fixture keys are denied by protected evaluation',async()=>{
 const f=h.fixture(),store=openReadOnlyLedger(f.cfg.ledgerPath);try{
  const evaluator=createReceiptEvaluator({store,provider:h.createSyntheticProvider().provider,keyReferences:f.cfg.keyReferences,scope:'staging-review',providerMs:100,clock:()=>h.NOW});
  const result=await evaluator.evaluate(f.request.meta,f.request.raw);assert.equal(result.status,401);assert.equal(result.decision,'public_fixture_key_rejected');
 }finally{store.close();}
});
test('staging refuses an unreviewed profile and public provider',async()=>{const f=h.fixture();f.cfg.scope='staging-review';await assert.rejects(()=>h.startReceiptOnly({config:f.cfg,provider:h.createSyntheticProvider().provider}));});
test('logs include only event/decision/status, with no private values',async()=>{const f=await h.start();try{
 await h.send(f);const serialized=JSON.stringify(f.logs);for(const e of f.logs)assert.deepEqual(Object.keys(e).sort(),['decision','event','status']);
 for(const value of [f.request.meta.signature,f.request.meta.requestId,f.request.meta.nonce,f.request.meta.deviceId,f.cfg.hostname,'127.0.0.1','ambient_light'])assert.ok(!serialized.includes(value));
 }finally{await f.close();}
});
test('single active instance is enforced; clean shutdown permits restart',async()=>{const f=await h.start();try{
 await assert.rejects(()=>h.startReceiptOnly({config:f.cfg,provider:h.createSyntheticProvider().provider,clock:()=>h.NOW}));
 assert.equal((await h.send(f)).status,404);await f.close();assert.equal(fs.existsSync(f.cfg.lockPath),false);
 const second=await h.startReceiptOnly({config:f.cfg,provider:h.createSyntheticProvider().provider,clock:()=>h.NOW});await second.stop();
 }finally{await f.close();}
});
test('stale lock is never broken automatically',async()=>{const f=h.fixture();fs.writeFileSync(f.cfg.lockPath,'stale marker');const before=h.hash(f.cfg.lockPath);await assert.rejects(()=>h.startReceiptOnly({config:f.cfg,provider:h.createSyntheticProvider().provider}));assert.equal(h.hash(f.cfg.lockPath),before);});
test('application concurrency is bounded during delayed key lookup',async()=>{
 const source=h.createSyntheticProvider().provider;let entered,release;const started=new Promise(r=>{entered=r;}),gate=new Promise(r=>{release=r;});
 const provider=Object.freeze({kind:'offline-synthetic',async readKey(ref){entered();await gate;return source.readKey(ref);}});
 const f=await h.start({provider,configChange:c=>{c.limits.maxConcurrent=1;c.limits.providerMs=500;}});try{
 const first=h.send(f);await started;assert.equal((await h.send(f,h.request())).status,429);release();assert.equal((await first).status,404);
 }finally{release();await f.close();}
});
test('raw TLS connection cap and handshake timeout release capacity',async()=>{const f=await h.start({configChange:c=>{c.limits.maxConnections=1;c.limits.maxConcurrent=1;c.limits.handshakeMs=100;}});
 const first=net.connect(f.service.address().port,'127.0.0.1');try{await new Promise(r=>first.once('connect',r));const result=await h.send(f);assert.ok(result.error);await new Promise(r=>setTimeout(r,180));assert.equal((await h.send(f)).status,404);}finally{first.destroy();await f.close();}
});
function child(configFile){
 const processChild=spawn(process.execPath,[path.join(__dirname,'child.cjs'),configFile],{stdio:['ignore','pipe','pipe','ipc']});
 const reports=[];processChild.on('message',message=>reports.push(message));
 const exited=new Promise(resolve=>processChild.once('exit',resolve));let output='';processChild.stdout.on('data',b=>output+=b);processChild.stderr.on('data',()=>{});
 const ready=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{processChild.kill();reject(Error('child timeout'));},5000);processChild.on('message',m=>{if(m.ready||m.failed){clearTimeout(timer);resolve(m);}});processChild.on('error',reject);});
 return {processChild,ready,exited,reports,output:()=>output};
}
test('fresh process imports no writer/Firebase modules and restarts after controlled shutdown',async()=>{
 const f=h.fixture(),file=path.join(f.dir,'local-config.json');fs.writeFileSync(file,JSON.stringify(f.cfg));const before=h.state(f.cfg.ledgerPath);
 for(let i=0;i<2;i++){
  const c=child(file),ready=await c.ready;assert.equal(ready.ready,true);assert.equal(ready.forbiddenModulesLoaded,false);
  assert.equal((await h.send({...f,service:{address:()=>({port:ready.port})}})).status,404);c.processChild.send('stop');assert.equal(await c.exited,0);assert.ok(c.reports.some(m=>m.stopped&&m.outboundCalls===0));assert.equal(fs.existsSync(f.cfg.lockPath),false);assert.ok(!c.output().includes(f.request.meta.requestId));
 }
 assert.deepEqual(h.state(f.cfg.ledgerPath),before);
});

test('TLS1.3 also retains explicit SNI on consecutive full handshakes',async()=>{const f=await h.start();try{
 for(let i=0;i<2;i++){const r=await h.send(f,f.request,{minVersion:'TLSv1.3',maxVersion:'TLSv1.3'});assert.equal(r.status,404);assert.equal(r.protocol,'TLSv1.3');}
 }finally{await f.close();}
});
for(const [label,mutate]of [
 ['missing key file',c=>c.tls.keyPath=path.join(path.dirname(c.ledgerPath),'absent.key')],
 ['wrong CA fingerprint',c=>c.tls.rootSha256='0'.repeat(64)],
 ['certificate hostname mismatch',c=>c.hostname=c.allowedHostname='other.phase10.test'],
 ['private key mismatch',c=>c.tls.keyPath=path.join(h.tlsInfo.directory,'wrong.key')]
])test('TLS startup refuses '+label+' before opening a listener',async()=>{const f=h.fixture();mutate(f.cfg);await assert.rejects(()=>h.startReceiptOnly({config:f.cfg,provider:h.createSyntheticProvider().provider}));assert.equal(fs.existsSync(f.cfg.lockPath),false);});
test('provider cannot smuggle an administrative API or getter into the boundary',async()=>{
 for(const provider of [Object.freeze({kind:'offline-synthetic',readKey(){},provision(){}}),Object.freeze({kind:'offline-synthetic',get readKey(){throw Error('PRIVATE_GETTER');}})]){
 const f=h.fixture();await assert.rejects(()=>h.startReceiptOnly({config:f.cfg,provider}));assert.equal(fs.existsSync(f.cfg.lockPath),false);
 }
});
test('provider deadline delivers cancellation to the injected interface',async()=>{let signal;
 const provider=Object.freeze({kind:'offline-synthetic',readKey(_ref,options){signal=options.signal;return new Promise(()=>{});}}),f=await h.start({provider});
 try{assert.equal((await h.send(f)).status,503);assert.equal(signal.aborted,true);}finally{await f.close();}
});
test('duplicate headers, forwarding headers and oversized signed body are rejected',async()=>{const f=await h.start();try{
 assert.equal((await h.send(f,f.request,{extra:{'X-Forwarded-For':'OFFLINE-MARKER'}})).status,400);
 const headers=Object.entries({...h.headers(f.request),Host:f.cfg.hostname,Connection:'close'}).flatMap(([k,v])=>[k,String(v)]);headers.push('X-LG-Nonce',f.request.meta.nonce);
 assert.equal((await h.send(f,f.request,{rawHeaders:headers})).status,400);
 assert.equal((await h.send(f,h.request({raw:Buffer.alloc(513,32)}))).status,413);assert.ok(!f.logs.some(e=>e.decision==='authenticated_receipt_not_found'));
 }finally{await f.close();}
});
test('inconsistent receipt digest/body or unknown state fails without repairs',async()=>{
 for(const change of ["UPDATE requests SET body='{}'","UPDATE requests SET state='UNRECOGNIZED'"]){
 const f=h.fixture({state:'COMPLETE'}),db=new DatabaseSync(f.cfg.ledgerPath);db.exec(change);db.close();const before=h.state(f.cfg.ledgerPath);
 const service=await h.startReceiptOnly({config:f.cfg,provider:h.createSyntheticProvider().provider,clock:()=>h.NOW});
 try{assert.equal((await h.send({...f,service})).status,503);assert.deepEqual(h.state(f.cfg.ledgerPath),before);}finally{await service.stop();}
 }
});
test('ledger with a new schema object is incompatible, never silently migrated',()=>{
 const f=h.fixture(),db=new DatabaseSync(f.cfg.ledgerPath);db.exec('CREATE VIEW unexpected AS SELECT * FROM devices');db.close();
 assert.throws(()=>openReadOnlyLedger(f.cfg.ledgerPath),/ledger_incompatible/);
});
test('staging runtime gate checks the actual SQLite fix level',()=>{
 const f=h.fixture(),db=new DatabaseSync(f.cfg.ledgerPath,{readOnly:true}),version=db.prepare('SELECT sqlite_version() v').get().v;db.close();
 const [major,minor,patch]=version.split('.').map(Number);
 if(major===3&&(minor<51||minor===51&&patch<3))assert.throws(()=>openReadOnlyLedger(f.cfg.ledgerPath,{scope:'staging-review'}),/sqlite_runtime_review_required/);
 else {const store=openReadOnlyLedger(f.cfg.ledgerPath,{scope:'staging-review'});store.close();}
});
test('Firebase credential environment is rejected without reading its value',async()=>{
 const key='FIREBASE_SERVICE_ACCOUNT',prior=process.env[key];process.env[key]='OFFLINE_PRIVATE_CREDENTIAL_MARKER';
 try{const f=h.fixture();await assert.rejects(()=>h.startReceiptOnly({config:f.cfg,provider:h.createSyntheticProvider().provider}),/firebase_environment_forbidden/);assert.equal(fs.existsSync(f.cfg.lockPath),false);}
 finally{if(prior===undefined)delete process.env[key];else process.env[key]=prior;}
});

test('a different lock filename cannot bypass ledger-bound single-instance protection',async()=>{const f=await h.start();try{
 const different={...f.cfg,lockPath:path.join(f.dir,'different.lock')};
 await assert.rejects(()=>h.startReceiptOnly({config:different,provider:h.createSyntheticProvider().provider}),/ledger_lock_binding_invalid/);
 assert.equal(fs.existsSync(different.lockPath),false);assert.equal((await h.send(f)).status,404);
 }finally{await f.close();}
});
