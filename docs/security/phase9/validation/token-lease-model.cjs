'use strict';
// Proposal model, never wired to Phase7/8. No real credential exchange is implemented.
class TokenLeaseModel {
 constructor({exchange,verify,clock=Date.now,logger=()=>{},marginMs=60000,timeoutMs=4000}){
  if(typeof exchange!=='function'||typeof verify!=='function')throw Error('Explicit trusted exchange and verifier required');
  this.exchange=exchange;this.verify=verify;this.clock=clock;this.logger=logger;this.margin=marginMs;this.timeout=timeoutMs;this.generation=0;this.cached=null;this.flight=null;this.closed=false;
 }
 event(event){try{this.logger({event});}catch{}}
 invalidate(){this.generation++;this.cached=null;this.controller?.abort();}
 close(){this.closed=true;this.invalidate();}
 async get(){
  if(this.closed)throw Error('credential_unavailable');
  if(this.cached&&this.cached.expiresAtMs>this.clock()+this.margin)return this.cached.token;
  if(this.flight)return this.flight;
  const generation=this.generation,controller=new AbortController();this.controller=controller;
  let timer;const job=(async()=>{
   try{
    const lease=await Promise.race([Promise.resolve().then(()=>this.exchange(controller.signal)),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('timeout'));},this.timeout);controller.signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true});})]);
    if(!lease||typeof lease.token!=='string'||!lease.token||lease.token.length>8192||!Number.isFinite(lease.expiresAtMs)||lease.expiresAtMs<=this.clock()+this.margin||lease.expiresAtMs>this.clock()+3600000||!await Promise.race([Promise.resolve().then(()=>this.verify(lease)),new Promise((_,reject)=>{if(controller.signal.aborted)reject(Error('cancelled'));else controller.signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true});})])||generation!==this.generation||this.closed)throw Error('invalid');
    this.cached=lease;this.event('token_lease_ready');return lease.token;
   }catch{this.cached=null;this.event('token_lease_unavailable');throw Error('credential_unavailable');}
   finally{clearTimeout(timer);}
  })();
  this.flight=job;try{return await job;}finally{if(this.flight===job)this.flight=null;if(this.controller===controller)this.controller=null;}
 }
}
module.exports={TokenLeaseModel};
