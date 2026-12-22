'use strict';
// EXPERIMENT ONLY. Not a backend adapter, migration, public service or deployment.
const path=require('node:path'),{createRequire}=require('node:module'),{randomUUID}=require('node:crypto');
const root=path.resolve(__dirname,'../../../..');
const vendor=createRequire(path.join(root,'backend/ingestion-phase7/package.json'));
const {createMockUserToken}=vendor('@firebase/util');
const p=require(path.join(root,'backend/ingestion-phase7/src/protocol.cjs'));
const fixtures=require(path.join(root,'backend/ingestion-phase7/fixtures/synthetic.cjs'));
const HOST='127.0.0.1:19300',PROJECT='demo-luminagrid-storage-review',NOW=Date.parse('2026-11-18T00:00:00.000Z');
if(process.env.FIREBASE_DATABASE_EMULATOR_HOST!==HOST)throw Error('local_emulator_required');
const stats={get:0,put:0,patch:0,preconditionFailures:0,receivedBytes:0,maxResponseBytes:0};
const fail=code=>{throw Error(code);};
function token(sid){return createMockUserToken({sub:'phase7-ingress',service:'telemetry-ingress',environment:'phase7-staging',sid},PROJECT);}
async function call(target,method='GET',value,{sid='1',etag,anonymous=false}={}){
 const url=new URL('http://'+HOST+'/'+target+'.json');url.searchParams.set('ns',PROJECT);
 // Public unsigned emulator identity only. NOT a proposed cloud transport fix.
 if(!anonymous)url.searchParams.set('auth',token(sid));
 const headers={'Content-Type':'application/json'};if(method==='GET')headers['X-Firebase-ETag']='true';if(etag)headers['if-match']=etag;
 const r=await fetch(url,{method,headers,body:value===undefined?undefined:JSON.stringify(value),signal:AbortSignal.timeout(5000),redirect:'error'});
 const text=await r.text();stats[method.toLowerCase()]++;stats.receivedBytes+=Buffer.byteLength(text);stats.maxResponseBytes=Math.max(stats.maxResponseBytes,Buffer.byteLength(text));if(r.status===412)stats.preconditionFailures++;
 let body;try{body=JSON.parse(text);}catch{fail('non_json_emulator_response');}
 return {status:r.status,body,etag:r.headers.get('etag')};
}
function initial(sid){
 const d=fixtures.devices.find(v=>v.sid===sid);return {registry:{deviceId:d.deviceId,logicalNode:d.logicalNode,sid,keyId:d.keyId,version:d.version,active:true}};
}
let sequence=100;
function request({sid='1',sampleSid=Number(sid),n=++sequence,nonce,requestId,timestamp=NOW,sampleTime=NOW}={}){
 const d=fixtures.devices.find(v=>v.sid===sid);
 const row={current:1.8,voltage:12,ambient_light:1,power_consumption:21.6,light_status:'ON',timestamp:new Date(sampleTime).toISOString(),reading_id:'r_'+n+'_abcd',streetlight_id:sampleSid};
 const raw=Buffer.from(p.canonicalPayload(row)),meta={method:'POST',path:p.PATH,audience:p.AUDIENCE,deviceId:d.deviceId,keyId:d.keyId,version:d.version,timestamp:new Date(timestamp).toISOString(),nonce:nonce||(n+10000).toString(16).padStart(32,'0'),requestId:requestId||n.toString(16).padStart(32,'0')};
 meta.signature=p.mac(d.key,meta,p.sha(raw));return {meta,raw,row};
}
async function cas(sid,mutate,{beforePut,loseAck=false}={}){
 for(let attempt=0;attempt<30;attempt++){
  const read=await call('lab_ledger/'+sid,'GET',undefined,{sid});if(read.status!==200)fail('read_denied');
  const state=structuredClone(read.body),next=mutate(state);if(next===undefined)return {changed:false,state:read.body};
  if(beforePut)await beforePut();
  const write=await call('lab_ledger/'+sid,'PUT',next,{sid,etag:read.etag});
  if(write.status===412)continue;if(write.status!==200)fail('cas_denied');
  if(loseAck)fail('simulated_lost_ack');
  return {changed:true,state:write.body};
 }fail('contention_budget_exceeded');
}
async function admit(sid,r,options={}){
 p.metadata(r.meta);const d=fixtures.devices.find(v=>v.deviceId===r.meta.deviceId);
 if(!d||!p.validMac(d.key,r.meta,p.sha(r.raw)))fail('authentication_failed');
 const payload=p.parseBody(r.raw),m=r.meta,now=options.now??NOW;
 return cas(sid,state=>{
  const reg=state?.registry;if(!reg||!reg.active||reg.deviceId!==m.deviceId||reg.keyId!==m.keyId||reg.version!==m.version)fail('authentication_failed');
  if(reg.sid!==sid||payload.row.streetlight_id!==Number(reg.sid))fail('cross_node_denied');
  state.ops||={};state.nonces||={};state.readings||={};
  const old=state.ops[m.requestId];if(old){if(old.digest!==payload.digest)fail('idempotency_conflict');return;}
  if(now-p.utc(m.timestamp)>120000||p.utc(m.timestamp)>now+15000||now-p.utc(payload.row.timestamp)>90000||p.utc(payload.row.timestamp)>now+15000)fail('stale_timestamp');
  if(state.nonces[m.nonce])fail('replay_denied');if(state.readings[payload.row.reading_id])fail('reading_conflict');
  if(Object.values(state.ops).filter(o=>['PENDING','INFLIGHT'].includes(o.state)).length>=64)fail('queue_full');
  state.nonces[m.nonce]=m.requestId;state.readings[payload.row.reading_id]=m.requestId;
  state.ops[m.requestId]={deviceId:m.deviceId,keyId:m.keyId,version:m.version,sid,digest:payload.digest,body:payload.body,readingId:payload.row.reading_id,state:'PENDING',attempts:0,leaseUntil:0};
  return state;
 },options);
}
async function ensureReading(sid,row){
 const target='sensor_reading/'+sid+'/'+row.reading_id;
 for(let i=0;i<10;i++){
  const old=await call(target,'GET',undefined,{sid});if(old.status!==200)fail('reading_read_denied');
  if(old.body!==null){if(p.canonicalPayload(old.body)!==p.canonicalPayload(row))fail('storage_conflict');return;}
  const saved=await call(target,'PUT',row,{sid,etag:old.etag});if(saved.status===412)continue;if(saved.status!==200)fail('projection_denied');return;
 }fail('projection_contention');
}
async function ensureHeartbeat(sid,time){
 for(let i=0;i<10;i++){
  const old=await call('streetlight/'+sid+'/last_seen','GET',undefined,{sid});if(old.status!==200)fail('heartbeat_read_denied');
  if(old.body!==null&&p.utc(old.body)>=p.utc(time))return;
  const saved=await call('streetlight/'+sid+'/last_seen','PUT',time,{sid,etag:old.etag});if(saved.status===412)continue;if(saved.status!==200)fail('heartbeat_denied');return;
 }fail('heartbeat_contention');
}
async function project(sid,id,{now=NOW,hook=async()=>{}}={}){
 const owner=randomUUID();
 const result=await cas(sid,state=>{
  const op=state.ops?.[id];if(!op||['COMPLETE','REVOKED','CONFLICT'].includes(op.state))return;
  if(!state.registry.active||state.registry.version!==op.version){op.state='REVOKED';return state;}
  if(op.state==='INFLIGHT'&&op.leaseUntil>now)return;
  op.state='INFLIGHT';op.owner=owner;op.leaseUntil=now+120000;op.attempts++;return state;
 });
 const claimed=result.state.ops?.[id];if(!result.changed||!claimed||claimed.owner!==owner)return;
 const row=JSON.parse(claimed.body);await ensureReading(sid,row);await hook('after_reading');
 await ensureHeartbeat(sid,row.timestamp);await hook('after_heartbeat');
 await cas(sid,state=>{
  const op=state.ops[id];if(op.owner!==owner||op.state!=='INFLIGHT')fail('lease_lost');
  if(!state.registry.active||state.registry.version!==op.version)fail('revoked_before_complete');
  op.state='COMPLETE';op.leaseUntil=0;delete op.owner;return state;
 });
 await hook('after_complete');
}
async function recover(sid,now=NOW+120001){
 const r=await call('lab_ledger/'+sid,'GET',undefined,{sid});
 for(const [id,op]of Object.entries(r.body.ops||{}))if(op.state==='PENDING'||op.state==='INFLIGHT'&&op.leaseUntil<=now)await project(sid,id,{now});
}
function fanout(r){
 const op=r.meta.requestId;return {['nonces/'+r.meta.nonce]:op,['ops/'+op]:{nonce:r.meta.nonce,readingId:r.row.reading_id},['readings/'+r.row.reading_id]:op};
}
module.exports={root,vendor,p,fixtures,HOST,PROJECT,NOW,stats,initial,request,call,cas,admit,ensureReading,ensureHeartbeat,project,recover,fanout};
