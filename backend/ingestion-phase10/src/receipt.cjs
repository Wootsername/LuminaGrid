'use strict';
// Reuse the exact Phase7 cryptographic/schema authority. No Engine, Ledger
// writer, Firebase adapter, worker or provisioning module is imported.
const p=require('../../ingestion-phase7/src/protocol.cjs');
const publicFixtureKey=key=>[0,0x11,0x33].some(byte=>key.equals(Buffer.alloc(32,byte)));
function result(status,code,decision,id,replay){
 const body={code};if(id)body.request_id=id;if(replay!==undefined)body.replay=replay;
 return Object.freeze({status,body:Object.freeze(body),decision});
}
function createReceiptEvaluator({store,provider,keyReferences,scope,providerMs,clock=Date.now}){
 const refs=new Map(keyReferences.map(r=>[r.deviceId,Object.freeze({...r})]));
 async function readKey(reference){
  let timer;const controller=new AbortController();try{return await Promise.race([Promise.resolve().then(()=>provider.readKey(Object.freeze({...reference}),Object.freeze({signal:controller.signal}))),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('provider_deadline'));},providerMs);})]);}finally{clearTimeout(timer);}
 }
 return Object.freeze({async evaluate(meta,raw){
  let key;
  try{
   p.metadata(meta);
   if(!Buffer.isBuffer(raw)||raw.length>p.MAX_BODY)return result(413,'payload_too_large','invalid_operation');
   const device=store.lookupDevice(meta.deviceId),reference=refs.get(meta.deviceId);
   const bad=(decision)=>{p.validMac(Buffer.alloc(32),meta,p.sha(raw));return result(401,'authentication_failed',decision);};
   if(!device)return bad('unknown_device');
   if(device.device_id!==meta.deviceId)return result(503,'commit_not_confirmed','internal_failure');
   if(device.active!==1)return bad('revoked_key');
   if(device.key_id!==meta.keyId)return bad('wrong_key_reference');
   if(device.version!==meta.version)return bad('wrong_key_version');
   if(!reference||reference.keyId!==device.key_id||reference.version!==device.version)return bad('missing_key_reference');
   const lease=await readKey(reference);
   if(!lease||lease.state==='missing')return bad('missing_key');
   if(lease.state==='revoked')return bad('revoked_key');
   if(Object.keys(lease).some(k=>!['state','key','deviceId','keyId','version','reference'].includes(k))||lease.state!=='active'||!Buffer.isBuffer(lease.key)||lease.key.length!==32||
    ['deviceId','keyId','version','reference'].some(f=>lease[f]!==reference[f]))return result(503,'commit_not_confirmed','internal_failure');
   key=Buffer.from(lease.key);
   if(scope==='staging-review'&&publicFixtureKey(key))return bad('public_fixture_key_rejected');
   if(!p.validMac(key,meta,p.sha(raw)))return result(401,'authentication_failed','invalid_signature');
   const current=store.lookupDevice(meta.deviceId);
   if(!current||current.active!==1)return result(401,'authentication_failed','revoked_key');
   if(current.key_id!==meta.keyId||current.version!==meta.version||current.sid!==device.sid)return result(401,'authentication_failed','wrong_key_version');
   if(!/^[1-9][0-9]{0,5}$/.test(current.sid)||!/^node[0-9]{3}$/.test(current.logical_node))return result(503,'commit_not_confirmed','internal_failure');
   const payload=p.parseBody(raw);
   if(payload.row.streetlight_id!==Number(current.sid))return result(403,'cross_node_denied','wrong_streetlight');
   const now=clock(),signed=p.utc(meta.timestamp);
   if(signed>now+15000||now-signed>120000)return result(422,'stale_timestamp','invalid_operation');
   const receipt=store.lookupReceipt(meta.deviceId,meta.requestId);
   if(!receipt)return result(404,'receipt_not_found','authenticated_receipt_not_found',meta.requestId);
   if(receipt.sid!==current.sid||receipt.digest!==payload.digest)return result(409,'idempotency_conflict','authenticated_receipt_conflict',meta.requestId);
   // An existing receipt must still be a coherent trusted record; no repair.
   if(typeof receipt.body!=='string'||Buffer.byteLength(receipt.body)>512||p.sha(receipt.body)!==receipt.digest||receipt.reading_id!==payload.row.reading_id||receipt.device_id!==meta.deviceId||receipt.request_id!==meta.requestId)throw Error('receipt_inconsistent');
   if(receipt.state==='COMPLETE')return result(200,'committed','authenticated_receipt_committed',meta.requestId,true);
   if(['PENDING','INFLIGHT'].includes(receipt.state))return result(202,'pending_not_committed','authenticated_receipt_pending',meta.requestId);
   if(receipt.state==='CONFLICT')return result(409,'storage_conflict','authenticated_receipt_conflict',meta.requestId);
   if(receipt.state==='REVOKED')return result(403,'revoked','authenticated_receipt_revoked',meta.requestId);
   throw Error('receipt_state_invalid');
  }catch(e){
   if(e instanceof p.Rejection)return result(e.status,e.code,e.code==='contract_rejected'?'wrong_route':'invalid_operation');
   return result(503,'commit_not_confirmed','internal_failure');
  }finally{key?.fill(0);}
 }});
}
module.exports={createReceiptEvaluator,publicFixtureKey};
