'use strict';
const {canonicalPayload,utc}=require('./protocol.cjs');
const PRODUCTION='luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app';
class StorageFault extends Error {constructor(kind){super('storage_'+kind);this.kind=kind;}}
function createRestrictedFirebaseAdapter({origin,namespace,getIdToken,mode='emulator',approvedStagingHost,stagingApproval=false,stagingProjectId,fetchImpl=fetch}){
 const u=new URL(origin);
 if(u.username||u.password||u.pathname!=='/'||u.search||u.hash||(u.hostname===PRODUCTION||/^(?:luminagrid-cf8c4|luminagrid-cf8c4-default-rtdb)(?:[.-])/.test(u.hostname)))throw Error('Forbidden Firebase destination');
 if(mode==='emulator'){
  if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!u.port||!/^demo-[a-z0-9-]{1,60}$/.test(namespace||''))throw Error('Only localhost demo emulator allowed');
 }else if(mode==='staging'){
  if(!/^[a-z][a-z0-9-]{4,29}$/.test(stagingProjectId||'')||!stagingApproval||u.protocol!=='https:'||u.hostname!==approvedStagingHost||!/\.(?:firebasedatabase\.app|firebaseio\.com)$/.test(u.hostname)||namespace)throw Error('Explicit staging host approval required');
 }else throw Error('Unsupported storage mode');
 if(typeof getIdToken!=='function')throw Error('Restricted Firebase ID-token provider required');
 function checkToken(token){
  // Type/claim guard only. Firebase verifies the JWT cryptographically.
  // Emulator explicitly permits unsigned mock JWTs; staging requires RS256.
  try{
   if(typeof token!=='string'||token.length>8192||!token)throw Error();
   const parts=token.split('.');if(parts.length!==3||parts.some(x=>!/^[A-Za-z0-9_-]*$/.test(x)))throw Error();
   const header=JSON.parse(Buffer.from(parts[0],'base64url')),claims=JSON.parse(Buffer.from(parts[1],'base64url'));
   const project=mode==='emulator'?namespace:stagingProjectId;
   if(header.alg!==(mode==='emulator'?'none':'RS256')||mode==='staging'&&!parts[2]||
    claims.aud!==project||claims.iss!=='https://securetoken.google.com/'+project||
    claims.sub!=='phase7-ingress'||claims.service!=='telemetry-ingress'||claims.environment!=='phase7-staging'||claims.device===true)throw Error();
  }catch{throw new StorageFault('credentials');}
 }
 async function call(path,method='GET',value,etag){
  const url=new URL('/'+path+'.json',u);if(namespace)url.searchParams.set('ns',namespace);
  let timer;const token=await Promise.race([Promise.resolve().then(()=>getIdToken()),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new StorageFault('credentials')),4000);})]).finally(()=>clearTimeout(timer));if(typeof token!=='string'||!token||token.length>8192||/[\r\n]/.test(token))throw new StorageFault('credentials');
  checkToken(token);url.searchParams.set('auth',token);
  const headers={'Content-Type':'application/json'};if(method==='GET')headers['X-Firebase-ETag']='true';
  if(etag)headers['if-match']=etag;
  let res;try{res=await fetchImpl(url,{method,headers,body:method==='PUT'?JSON.stringify(value):undefined,signal:AbortSignal.timeout(4000),redirect:'error'});}catch{throw new StorageFault('ambiguous');}
  if(res.status===412){await res.body?.cancel();return {retry:true};}
  if(res.status!==200){await res.body?.cancel();throw new StorageFault(res.status===401||res.status===403?'permission':'unavailable');}
  let body='';try{
   if(res.body){const reader=res.body.getReader();let length=0;const chunks=[];for(;;){const {value,done}=await reader.read();if(done)break;length+=value.length;if(length>1024){await reader.cancel();throw Error();}chunks.push(Buffer.from(value));}body=Buffer.concat(chunks).toString('utf8');}
   body=JSON.parse(body);
  }catch{throw new StorageFault('ambiguous');}
  const next=res.headers.get('etag');
  if(method==='GET'&&(!next||next.length>128||/[\r\n]/.test(next)))throw new StorageFault('ambiguous');
  return {value:body,etag:next};
 }
 function sid(s){if(typeof s!=='string'||!/^[1-9][0-9]{0,5}$/.test(s))throw new StorageFault('conflict');}
 return Object.freeze({
  async ensureReading(s,r){
   sid(s);if(r.streetlight_id!==Number(s))throw new StorageFault('conflict');
   const expected=canonicalPayload(r),path='sensor_reading/'+s+'/'+r.reading_id;
   for(let attempt=0;attempt<3;attempt++){
    const current=await call(path);
    if(current.value!==null){let actual;try{actual=canonicalPayload(current.value);}catch{throw new StorageFault('conflict');}
     if(actual!==expected)throw new StorageFault('conflict');return 'already_present';}
    const saved=await call(path,'PUT',r,current.etag);if(saved.retry)continue;
    try{if(canonicalPayload(saved.value)!==expected)throw Error();}catch{throw new StorageFault('ambiguous');}
    return 'created';
   }throw new StorageFault('unavailable');
  },
  async ensureHeartbeat(s,timestamp){
   sid(s);const desired=utc(timestamp);if(!Number.isFinite(desired))throw new StorageFault('conflict');
   const path='streetlight/'+s+'/last_seen';
   for(let attempt=0;attempt<3;attempt++){
    const current=await call(path),previous=current.value===null?-Infinity:utc(current.value);
    if(Number.isNaN(previous))throw new StorageFault('conflict');
    if(previous>=desired)return 'unchanged';
    const saved=await call(path,'PUT',timestamp,current.etag);if(saved.retry)continue;
    if(saved.value!==timestamp)throw new StorageFault('ambiguous');return 'advanced';
   }throw new StorageFault('unavailable');
  }
 });
}
module.exports={createRestrictedFirebaseAdapter,StorageFault};
