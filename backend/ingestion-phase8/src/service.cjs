'use strict';
const p=require('../../ingestion-phase7/src/protocol.cjs');
const {createIngestionServer,listenLocal}=require('../../ingestion-phase7/src/https-service.cjs');
// Server policy extension, same Phase7 signature/route/body contract.
// receipt-only NEVER invokes accept(), submit() or a storage operation.
class Controller {
 constructor({engine,mode='receipt-only',maxConcurrent=4,emulatorWriteApproval=false,clock=Date.now}){
  if(!['receipt-only','emulator-write'].includes(mode)||!Number.isInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>16)throw Error('Invalid Phase8 policy');
  if(mode==='emulator-write'&&(!emulatorWriteApproval||process.env.FIREBASE_DATABASE_EMULATOR_HOST!=='127.0.0.1:19200'))throw Error('Only explicitly approved localhost emulator writes');
  this.engine=engine;this.mode=mode;this.max=maxConcurrent;this.clock=clock;this.active=0;this.stopping=false;this.jobs=new Set();
 }
 submit(meta,raw){
  if(this.stopping)return Promise.resolve({status:503,body:{code:'service_stopping'}});
  if(this.active>=this.max)return Promise.resolve({status:429,body:{code:'concurrency_limited'}});
  this.active++;
  const job=this.run(meta,raw).finally(()=>{this.active--;this.jobs.delete(job);});this.jobs.add(job);return job;
 }
 async run(meta,raw){
  try{
   if(this.mode==='emulator-write')return await this.engine.submit(meta,raw);
   const identity=await this.engine.authenticate(meta,raw),payload=p.parseBody(raw);
   const current=this.engine.ledger.device(meta.deviceId);
   if(!current||current.active!==1||current.key_id!==meta.keyId||current.version!==meta.version||current.sid!==identity.sid)p.deny('authentication_failed',401);
   if(payload.row.streetlight_id!==Number(identity.sid))p.deny('cross_node_denied',403);
   const signed=p.utc(meta.timestamp),now=this.clock();
   if(signed>now+15000||now-signed>120000)p.deny('stale_timestamp',422);
   const receipt=this.engine.ledger.request(meta.deviceId,meta.requestId);
   if(!receipt)return {status:404,body:{code:'receipt_not_found',request_id:meta.requestId}};
   if(receipt.sid!==identity.sid||receipt.digest!==payload.digest)p.deny('idempotency_conflict',409);
   return this.engine.status(receipt,true);
  }catch(e){return {status:e instanceof p.Rejection?e.status:503,body:{code:e instanceof p.Rejection?e.code:'commit_not_confirmed'}};}
 }
 async drain(){this.stopping=true;await Promise.allSettled([...this.jobs]);await this.engine.waitIdle();}
}
function createLocalService({engine,policy={},expectedHost,...tls}){
 if(typeof expectedHost!=='string'||expectedHost.length>253||!expectedHost.includes('.')||!/^[a-z0-9.-]+$/.test(expectedHost)||/^[0-9.]+$/.test(expectedHost))throw Error('Explicit DNS HTTP/TLS identity required');
 const controller=new Controller({engine,...policy});
 const server=createIngestionServer({...tls,engine:controller});
 const handlers=server.listeners('request');if(handlers.length!==1)throw Error('Unexpected ingestion listener contract');
 server.removeAllListeners('request');
 server.on('request',(req,res)=>{
  if(req.headers.host!==expectedHost){
   const body=JSON.stringify({code:'host_not_allowed'});
   res.writeHead(421,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),'Connection':'close','Cache-Control':'no-store'});res.end(body);req.resume();
   try{tls.logger?.({event:'ingestion_result',status:421});}catch{}return;
  }
  void handlers[0](req,res);
 });
 return {controller,server,async listen(){return listenLocal(server);},async stop(){controller.stopping=true;await new Promise(r=>server.close(r));await controller.drain();}};
}
module.exports={Controller,createLocalService};
