// DESIGN MODEL ONLY. No HTTP listener, Firebase SDK, production credentials, or deployment.
// In-memory atomic intent does not prove durable/concurrent transaction behavior.
import {createHash,createHmac,timingSafeEqual,randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {parseTelemetryTimestamp}=require('../../../../js/telemetry-time.js');
const keys=['current','voltage','ambient_light','power_consumption','light_status','timestamp','reading_id','streetlight_id'].sort();
const id=s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{16,64}$/.test(s);
const hash=s=>createHash('sha256').update(s).digest('hex');
export function canonical(h,raw) {
 return ['LUMINAGRID/1','stage-ingress-audience','POST','/v1/device/telemetry',
  h.deviceId,h.keyVersion,h.challengeId,h.nonce,h.requestId,hash(raw),''].join('\n');
}
export const testSignature=(key,h,raw)=>createHmac('sha256',key).update(canonical(h,raw)).digest('hex');
export class PolicyModel {
 constructor(registry){this.registry=structuredClone(registry);this.challenges=new Map();this.receipts=new Map();this.rows=new Map();this.heartbeats=new Map();}
 issue(deviceId,now){
  const challengeId=randomBytes(16).toString('hex'),nonce=randomBytes(32).toString('hex');
  this.challenges.set(challengeId,{deviceId,nonce,expires:now+120000,consumed:false});
  return {challengeId,nonce};
 }
 accept({method='POST',path='/v1/device/telemetry',headers:h,raw},now){
  const deny=reason=>{throw new Error(reason);};
  if(method!=='POST'||path!=='/v1/device/telemetry')deny('ROUTE');
  if(!h||typeof raw!=='string'||Buffer.byteLength(raw)>512)deny('SIZE');
  if(!/^[A-Za-z0-9_-]{7,64}$/.test(h.deviceId)||!id(h.requestId)||!id(h.challengeId)||!/^[a-f0-9]{64}$/.test(h.nonce||''))deny('METADATA');
  const device=this.registry[h.deviceId];
  if(!device||device.status!=='Active'||h.keyVersion!==device.keyVersion)deny('IDENTITY_OR_REVOKED');
  if(!/^[a-f0-9]{64}$/.test(h.signature||''))deny('SIGNATURE');
  const expected=testSignature(Buffer.from(device.key,'hex'),h,raw);
  if(!timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(h.signature,'hex')))deny('SIGNATURE');
  const receiptKey=h.deviceId+':'+h.requestId,bodyHash=hash(raw),prior=this.receipts.get(receiptKey);
  if(prior){if(prior.hash!==bodyHash)deny('IDEMPOTENCY_CONFLICT');return {replay:true,paths:prior.paths};}
  const challenge=this.challenges.get(h.challengeId);
  if(!challenge||challenge.deviceId!==h.deviceId||challenge.nonce!==h.nonce||challenge.consumed||now>=challenge.expires)deny('REPLAY_OR_EXPIRED');
  let row;try{row=JSON.parse(raw);}catch{deny('JSON');}
  if(!row||Array.isArray(row)||Object.keys(row).sort().join('|')!==keys.join('|'))deny('SCHEMA');
  if(row.streetlight_id!==Number(device.sid)||!Number.isSafeInteger(row.streetlight_id))deny('CROSS_NODE');
  if(typeof row.reading_id!=='string'||row.reading_id.length>64||!/^r_[0-9]+_[a-f0-9]+$/.test(row.reading_id))deny('READING_ID');
  for(const [field,max]of [['current',10],['voltage',30],['power_consumption',300]])
   if(typeof row[field]!=='number'||!Number.isFinite(row[field])||row[field]<0||row[field]>max)deny('SENSOR_RANGE');
  if(![0,1].includes(row.ambient_light)||!['ON','OFF'].includes(row.light_status))deny('SENSOR_ENUM');
  if(Math.abs(row.power_consumption-row.voltage*row.current)>.1)deny('POWER_CONSISTENCY');
  if(row.light_status!==((row.voltage>=3&&row.current>=.5)?'ON':'OFF'))deny('LIGHT_CONSISTENCY');
  const timestamp=parseTelemetryTimestamp(row.timestamp);
  if(!Number.isFinite(timestamp)||timestamp>now+15000||now-timestamp>90000)deny('TIMESTAMP');
  const target='sensor_reading/'+device.sid+'/'+row.reading_id;
  if(this.rows.has(target))deny('OVERWRITE');
  const paths=[target,'streetlight/'+device.sid+'/last_seen'];
  // One in-memory commit models intent only. Production needs a durable ledger,
  // registry/challenge consistency and an outbox/conditional-write recovery design.
  this.rows.set(target,structuredClone(row));
  const previous=this.heartbeats.get(device.sid);
  if(!previous||parseTelemetryTimestamp(previous)<timestamp)this.heartbeats.set(device.sid,row.timestamp);
  this.receipts.set(receiptKey,{hash:bodyHash,paths});challenge.consumed=true;
  return {replay:false,paths};
 }
}
