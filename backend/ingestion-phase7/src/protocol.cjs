'use strict';
const {createHash,createHmac,timingSafeEqual}=require('node:crypto');
const PATH='/v1/device/telemetry',AUDIENCE='luminagrid-phase7-staging-v1',MAX_BODY=512;
const FIELDS=['current','voltage','ambient_light','power_consumption','light_status','timestamp','reading_id','streetlight_id'];
class Rejection extends Error {constructor(code,status=400){super(code);this.code=code;this.status=status;}}
function deny(code,status){throw new Rejection(code,status);}
function utc(s){if(typeof s!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(s))return NaN;const n=Date.parse(s);return Number.isFinite(n)&&new Date(n).toISOString()===(s.length===20?s.slice(0,-1)+'.000Z':s)?n:NaN;}
function fixed(n,scale,max){if(typeof n!=='number'||!Number.isFinite(n)||n<0||n>max)deny('invalid_payload',422);const v=Math.round(n*scale);if(Math.abs(n*scale-v)>1e-7)deny('invalid_payload',422);return Math.trunc(v/scale)+'.'+String(v%scale).padStart(scale===1000?3:2,'0');}
function canonicalPayload(r){
 if(!r||Array.isArray(r)||Object.keys(r).sort().join('|')!==[...FIELDS].sort().join('|'))deny('invalid_payload',422);
 if(![0,1].includes(r.ambient_light)||!['ON','OFF'].includes(r.light_status)||!Number.isFinite(utc(r.timestamp))||
 !Number.isSafeInteger(r.streetlight_id)||r.streetlight_id<1||r.streetlight_id>999999||
 typeof r.reading_id!=='string'||r.reading_id.length>64||!/^r_[0-9]+_[a-f0-9]+$/.test(r.reading_id))deny('invalid_payload',422);
 const i=fixed(r.current,1000,10),v=fixed(r.voltage,100,30),p=fixed(r.power_consumption,100,300);
 if(Math.abs(r.power_consumption-r.current*r.voltage)>.1000001||
 r.light_status!==((r.voltage>=3&&r.current>=.5)?'ON':'OFF'))deny('invalid_payload',422);
 return '{"current":'+i+',"voltage":'+v+',"ambient_light":'+r.ambient_light+',"power_consumption":'+p+
 ',"light_status":"'+r.light_status+'","timestamp":"'+r.timestamp+'","reading_id":"'+r.reading_id+'","streetlight_id":'+r.streetlight_id+'}';
}
function sha(raw){return createHash('sha256').update(raw).digest('hex');}
function metadata(m){
 if(!m||m.method!=='POST'||m.path!==PATH||m.audience!==AUDIENCE)deny('contract_rejected',404);
 for(const k of ['version','nonce','requestId','signature','timestamp'])if(typeof m[k]!=='string')deny('malformed_auth',400);
 for(const k of ['deviceId','keyId'])if(typeof m[k]!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(m[k]))deny('malformed_auth',400);
 if(!/^[1-9][0-9]{0,8}$/.test(m.version||'')||!/^[a-f0-9]{32}$/.test(m.nonce||'')||!/^[a-f0-9]{32}$/.test(m.requestId||'')||
 !/^[a-f0-9]{64}$/.test(m.signature||'')||!Number.isFinite(utc(m.timestamp)))deny('malformed_auth',400);
}
function canonical(m,digest){return ['LUMINAGRID-HMAC-SHA256-V1',m.audience,m.method,m.path,m.deviceId,m.keyId,m.version,m.timestamp,m.nonce,m.requestId,digest,''].join('\n');}
function mac(key,m,digest){return createHmac('sha256',key).update(canonical(m,digest)).digest('hex');}
function validMac(key,m,digest){return timingSafeEqual(Buffer.from(mac(key,m,digest),'hex'),Buffer.from(m.signature,'hex'));}
function parseBody(raw){if(!Buffer.isBuffer(raw)||raw.length>MAX_BODY)deny('payload_too_large',413);let r;try{r=JSON.parse(raw.toString('utf8'));}catch{deny('invalid_payload',422);}
 const body=canonicalPayload(r);
 if(!raw.equals(Buffer.from(body)))deny('noncanonical_payload',422);return {row:r,body,digest:sha(body)};
}
module.exports={PATH,AUDIENCE,MAX_BODY,FIELDS,Rejection,deny,utc,canonicalPayload,sha,metadata,canonical,mac,validMac,parseBody};
