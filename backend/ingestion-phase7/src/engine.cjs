'use strict';
const p=require('./protocol.cjs');
class Engine {
 constructor({ledger,secrets,storage,clock=Date.now,hook=()=>{},secretTimeoutMs=4000,admitDelivery}){this.ledger=ledger;this.secrets=secrets;this.storage=storage;this.clock=clock;this.hook=hook;this.secretTimeoutMs=secretTimeoutMs;this.jobs=new Set();this.admitDelivery=admitDelivery;}
 track(promise){this.jobs.add(promise);promise.then(()=>this.jobs.delete(promise),()=>this.jobs.delete(promise));return promise;}
 async waitIdle(){while(this.jobs.size)await Promise.allSettled([...this.jobs]);}
 async authenticate(m,raw){
  p.metadata(m);if(!Buffer.isBuffer(raw)||raw.length>p.MAX_BODY)p.deny('payload_too_large',413);
  const identity=this.ledger.device(m.deviceId);
  const found=identity&&identity.active===1&&identity.key_id===m.keyId&&identity.version===m.version;
  let timer;const key=found?await Promise.race([Promise.resolve().then(()=>this.secrets.get(m.deviceId,m.keyId,m.version)),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('secret_timeout')),this.secretTimeoutMs);})]).finally(()=>clearTimeout(timer)):null;
  const keyValid=Buffer.isBuffer(key)&&key.length===32;
  const safe=keyValid?key:Buffer.alloc(32);
  const authentic=p.validMac(safe,m,p.sha(raw));
  if(!found||!keyValid||!authentic)p.deny('authentication_failed',401);
  return identity;
 }
 status(r,replay=false){
  if(r.state==='COMPLETE')return {status:200,body:{code:'committed',request_id:r.request_id,replay}};
  if(r.state==='REVOKED')return {status:403,body:{code:'revoked',request_id:r.request_id}};
  if(r.state==='CONFLICT')return {status:409,body:{code:'storage_conflict',request_id:r.request_id}};
  return {status:202,body:{code:'pending_not_committed',request_id:r.request_id}};
 }
 submit(m,raw,options){return this.track(this._submit(m,raw,options));}
 async _submit(m,raw,{defer=false}={}){
  try{
   const identity=await this.authenticate(m,raw),payload=p.parseBody(raw);
   const existing=this.ledger.request(m.deviceId,m.requestId);
   const r=this.ledger.accept(m,payload,identity,this.clock());this.hook('after_accept_commit');
   if(r.state==='COMPLETE'||r.state==='CONFLICT'||r.state==='REVOKED')return this.status(r,!!existing);
   if(defer)return this.status(r);
   const delivered=await this.deliver(m.deviceId,m.requestId);
   return delivered||this.status(this.ledger.request(m.deviceId,m.requestId));
  }catch(e){return {status:e instanceof p.Rejection?e.status:503,body:{code:e instanceof p.Rejection?e.code:'commit_not_confirmed'}};}
 }
 deliver(deviceId,requestId){return this.track(this._deliver(deviceId,requestId));}
 async _deliver(deviceId,requestId){
  let r,settle,committed=false;
  try{
   r=this.ledger.claim(deviceId,requestId,this.clock());if(!r)return null;
   const row=JSON.parse(r.body);
   if(!this.ledger.active(r))p.deny('revoked_during_delivery',403);
   if(this.admitDelivery)settle=this.admitDelivery(r);
   await this.storage.ensureReading(r.sid,row);this.hook('after_reading');
   if(!this.ledger.active(r))p.deny('revoked_during_delivery',403);
   await this.storage.ensureHeartbeat(r.sid,row.timestamp);this.hook('after_heartbeat');
   if(!this.ledger.active(r))p.deny('revoked_during_delivery',403);
   this.ledger.complete(r);committed=true;this.hook('after_complete_commit');
   return this.status(this.ledger.request(deviceId,requestId));
  }catch(e){
   if(r){try{this.ledger.retry(r,this.clock(),e.kind==='conflict');}catch{}}
   return {status:e.kind==='conflict'?409:503,body:{code:e.kind==='conflict'?'storage_conflict':'commit_not_confirmed',request_id:requestId}};
  }finally{if(settle)settle(committed);}
 }
 async recoverPending(){for(const r of this.ledger.pending(this.clock()))await this.deliver(r.device_id,r.request_id);}
}
module.exports={Engine};
