import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {PolicyModel,testSignature} from './policy-model.mjs';
const require=createRequire(import.meta.url);
const fault=require('../../../../backend/fault-service.js');
const energy=require('../../../../backend/energy-service.js');
const now=Date.parse('2026-11-18T00:00:00Z');
const base={current:1.8,voltage:12,ambient_light:1,power_consumption:21.6,light_status:'ON',timestamp:new Date(now).toISOString(),reading_id:'r_100_abcd',streetlight_id:1};
function fixture(){
 const registry=Object.fromEntries([1,2,3,4].map(i=>['node00'+i,{sid:String(i),status:'Active',keyVersion:'1',key:Buffer.alloc(32,i).toString('hex')}]));
 return {registry,m:new PolicyModel(registry)};
}
function request(f,{deviceId='node001',row=base,requestId='request_00000001',challenge=null,keyDevice=deviceId}={}){
 const h={deviceId,keyVersion:'1',requestId,...(challenge||f.m.issue(deviceId,now))},raw=JSON.stringify(row);
 h.signature=testSignature(Buffer.from(f.registry[keyDevice].key,'hex'),h,raw);return {headers:h,raw};
}
test('all four independently bound identities write only their registry sid',()=>{
 const f=fixture();for(let i=1;i<=4;i++){
  const req=request(f,{deviceId:'node00'+i,row:{...base,streetlight_id:i}});
  assert.deepEqual(f.m.accept(req,now).paths,['sensor_reading/'+i+'/r_100_abcd','streetlight/'+i+'/last_seen']);
 }
});
test('cross-node matrix rejected including valid MAC from compromised node',()=>{
 for(let source=1;source<=4;source++)for(let target=1;target<=4;target++)if(source!==target){
  const f=fixture(),req=request(f,{deviceId:'node00'+source,row:{...base,streetlight_id:target}});
  assert.throws(()=>f.m.accept(req,now),/CROSS_NODE/);assert.equal(f.m.rows.size,0);
 }
});
test('missing credentials denied',()=>{const f=fixture();assert.throws(()=>f.m.accept({raw:JSON.stringify(base)},now));});
test('spoofing another device ID with node001 key fails',()=>{const f=fixture();const req=request(f,{deviceId:'node002',keyDevice:'node001',row:{...base,streetlight_id:2}});assert.throws(()=>f.m.accept(req,now),/SIGNATURE/);});
test('revoked registry denies requests immediately in model',()=>{const f=fixture();const req=request(f);f.m.registry.node001.status='Disabled';assert.throws(()=>f.m.accept(req,now),/REVOKED/);});
test('rotated key version invalidates old requests',()=>{const f=fixture();const req=request(f);f.m.registry.node001.keyVersion='2';assert.throws(()=>f.m.accept(req,now),/REVOKED/);});
for(const path of ['/user/u1','/authz/node001','/maintenance_record/m1','/backend_state/fault','/energy_monthly','/v1/device/telemetry?sid=2']){
 test('fixed ingress route rejects '+path,()=>{const f=fixture();assert.throws(()=>f.m.accept({...request(f),path},now),/ROUTE/);});
}
for(const method of ['GET','PUT','PATCH','DELETE']){
 test('ingress method cannot select '+method,()=>{const f=fixture();assert.throws(()=>f.m.accept({...request(f),method},now),/ROUTE/);});
}
test('payload tampering invalidates MAC',()=>{const f=fixture(),req=request(f);req.raw=req.raw.replace('21.6','22.6');assert.throws(()=>f.m.accept(req,now),/SIGNATURE/);});
test('challenge and nonce belong to exact device',()=>{const f=fixture();const challenge=f.m.issue('node002',now);assert.throws(()=>f.m.accept(request(f,{challenge}),now),/REPLAY/);});
test('new request with consumed challenge rejected',()=>{const f=fixture(),req=request(f);f.m.accept(req,now);const next=request(f,{challenge:{challengeId:req.headers.challengeId,nonce:req.headers.nonce},requestId:'request_00000002',row:{...base,reading_id:'r_101_abce'}});assert.throws(()=>f.m.accept(next,now),/REPLAY/);});
test('expiry boundary rejects new submission',()=>{const f=fixture(),req=request(f);assert.throws(()=>f.m.accept(req,now+120000),/EXPIRED/);});
test('authenticated identical retry returns receipt without heartbeat refresh',()=>{const f=fixture(),req=request(f);f.m.accept(req,now);const prior=f.m.heartbeats.get('1');assert.equal(f.m.accept(req,now+999999).replay,true);assert.equal(f.m.rows.size,1);assert.equal(f.m.heartbeats.get('1'),prior);});
test('request ID reuse for different signed body denied',()=>{const f=fixture(),req=request(f);f.m.accept(req,now);assert.throws(()=>f.m.accept(request(f,{row:{...base,reading_id:'r_102_abce'}}),now),/IDEMPOTENCY_CONFLICT/);});
test('new request cannot overwrite an existing reading',()=>{const f=fixture();f.m.accept(request(f),now);assert.throws(()=>f.m.accept(request(f,{requestId:'request_00000002'}),now),/OVERWRITE/);});
for(const patch of [{extra:true},{current:'1.8'},{voltage:-1},{voltage:31},{current:11},{ambient_light:2},{power_consumption:301},{power_consumption:20},{light_status:'OFF'},{timestamp:'uptime-1'},{timestamp:'2099-02-31T00:00:00Z'},{timestamp:new Date(now+15001).toISOString()},{timestamp:new Date(now-90001).toISOString()},{reading_id:'../user'}]){
 test('invalid schema/value/time rejected '+Object.keys(patch)[0]+' '+String(Object.values(patch)[0]).slice(0,15),()=>{const f=fixture();assert.throws(()=>f.m.accept(request(f,{row:{...base,...patch}}),now));assert.equal(f.m.rows.size,0);assert.equal(f.m.receipts.size,0);});
}
test('oversized body rejected before side effects',()=>{const f=fixture(),req=request(f);req.raw=' '.repeat(513);assert.throws(()=>f.m.accept(req,now),/SIZE/);assert.equal(f.m.rows.size,0);});
test('backdated accepted sample cannot regress heartbeat',()=>{const f=fixture();f.m.accept(request(f),now);const row={...base,timestamp:new Date(now-1000).toISOString(),reading_id:'r_103_abcd'};f.m.accept(request(f,{row,requestId:'request_00000002'}),now);assert.equal(f.m.heartbeats.get('1'),base.timestamp);});
test('unchanged payload contract works with actual fault/energy pure functions',()=>{
 const f=fixture(),req=request(f);f.m.accept(req,now);
 assert.equal(fault.classifyHardwareState(base),'NORMAL');
 assert.equal(fault.isHardwareTelemetryFresh(base,{last_seen:base.timestamp},now),true);
 const next={...base,timestamp:new Date(now+2000).toISOString(),reading_id:'r_102_abce'};
 const plan=energy.planIntervals({last_reading_id:base.reading_id,last_timestamp:base.timestamp,last_power_w:base.power_consumption},[{...next,key:next.reading_id}],now+2000);
 assert.equal(plan.intervals.length,1);
});
