// Real RTDB Rules evaluation against localhost demo emulator only.
import {test,beforeEach,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {initializeTestEnvironment,assertFails,assertSucceeds} from '@firebase/rules-unit-testing';
import {ref,set,get,update,query,orderByChild,equalTo} from 'firebase/database';
if(process.env.FIREBASE_DATABASE_EMULATOR_HOST!=='127.0.0.1:19000')throw Error('Refusing non-loopback/non-emulator test');
const env=await initializeTestEnvironment({projectId:'demo-luminagrid-phase6',database:{host:'127.0.0.1',port:19000,
 rules:await readFile(new URL('../candidate-direct-auth.rules.json',import.meta.url),'utf8')}});
const profiles={admin:{user_id:'u-admin',role:'admin',status:'Active'},electrician:{user_id:'u-electrician',role:'electrician',status:'Active'},finance:{user_id:'u-finance',role:'finance',status:'Active'}};
const sample=(sid=1)=>({current:1.8,voltage:12,ambient_light:1,power_consumption:21.6,light_status:'ON',timestamp:'2026-11-18T00:00:00Z',reading_id:'r_100_abcd',streetlight_id:sid});
const device=uid=>env.authenticatedContext(uid,{device:true}).database();
const human=role=>env.authenticatedContext(role).database();
const anon=()=>env.unauthenticatedContext().database();
const target='sensor_reading/1/r_100_abcd';
beforeEach(async()=>{
 await env.clearDatabase();
 await env.withSecurityRulesDisabled(async ctx=>set(ref(ctx.database()),{
  device_authz:{'node001-uid':{streetlight_key:'1',status:'Active'},'node002-uid':{streetlight_key:'2',status:'Active'},'disabled-uid':{streetlight_key:'1',status:'Deactivated'}},
  authz:profiles,user:{'u-admin':{role:'admin'},'u-electrician':{role:'electrician'},'u-finance':{role:'finance'}},
  streetlight:{1:{streetlight_id:1,node_id:'node001',status:'Offline'},2:{streetlight_id:2,node_id:'node002',status:'Offline'}},
  fault_report:{f1:{status:'Pending'}},maintenance_record:{},energy_monthly:{'2026-11':{total_kwh:0}},
  notification:{n1:{user_id:'u-electrician',status:'Unread'},n2:{user_id:'u-finance',status:'Unread'}},
  system_config:{heartbeat_timeout_minutes:10}}));
});
after(()=>env.cleanup());
test('unauthenticated root read/write denied',async()=>{await assertFails(get(ref(anon())));await assertFails(set(ref(anon(),'anything'),true));});
test('unauthenticated telemetry and heartbeat denied',async()=>{await assertFails(set(ref(anon(),target),sample()));await assertFails(set(ref(anon(),'streetlight/1/last_seen'),sample().timestamp));});
test('bound node001 creates its own exact telemetry schema',()=>assertSucceeds(set(ref(device('node001-uid'),target),sample())));
test('bound node001 updates only its heartbeat scalar',()=>assertSucceeds(set(ref(device('node001-uid'),'streetlight/1/last_seen'),sample().timestamp)));
test('node001 cannot impersonate node002',()=>assertFails(set(ref(device('node001-uid'),'sensor_reading/2/r_100_abcd'),sample(2))));
test('node001 cannot heartbeat node002',()=>assertFails(set(ref(device('node001-uid'),'streetlight/2/last_seen'),sample().timestamp)));
test('unprovisioned Auth account cannot become device by claim alone',()=>assertFails(set(ref(device('unbound'),target),sample())));
test('registry revocation denies an otherwise valid synthetic device token',()=>assertFails(set(ref(device('disabled-uid'),target),sample())));
test('payload sid and path must agree',()=>assertFails(set(ref(device('node001-uid'),target),sample(2))));
for(const path of ['user/u-admin/role','authz/node001-uid','device_authz/node001-uid','maintenance_record/m1','backend_state/fault/nodes/1','energy_monthly/2026-11','fault_report/f1','streetlight/1/status','system_config/heartbeat_timeout_minutes','counter/notification']){
 test('device denied protected path '+path,()=>assertFails(set(ref(device('node001-uid'),path),'forged')));
}
test('device cannot whole-record overwrite registered streetlight',()=>assertFails(set(ref(device('node001-uid'),'streetlight/1'),{streetlight_id:1,status:'Active',last_seen:sample().timestamp})));
test('create-only record denies overwrite and child mutation',async()=>{const db=device('node001-uid');await set(ref(db,target),sample());await assertFails(set(ref(db,target),sample()));await assertFails(set(ref(db,target+'/voltage'),1));});
test('record deletion and collection deletion denied',async()=>{const db=device('node001-uid');await set(ref(db,target),sample());await assertFails(set(ref(db,target),null));await assertFails(set(ref(db,'sensor_reading/1'),null));});
test('heartbeat deletion denied',async()=>{const db=device('node001-uid');await set(ref(db,'streetlight/1/last_seen'),sample().timestamp);await assertFails(set(ref(db,'streetlight/1/last_seen'),null));});
for(const patch of [{current:'1.8'},{voltage:-1},{voltage:31},{current:11},{ambient_light:2},{power_consumption:301},{timestamp:'uptime-123'},{reading_id:'other'},{extra:'x'.repeat(10000)},{current:{nested:1}}]){
 test('invalid or oversized telemetry denied '+Object.keys(patch)[0]+' '+JSON.stringify(patch).slice(0,30),()=>assertFails(set(ref(device('node001-uid'),target),{...sample(),...patch})));
}
test('missing required field denied',async()=>{const row=sample();delete row.timestamp;await assertFails(set(ref(device('node001-uid'),target),row));});
test('untrusted human role claim without registry has no privileges',()=>assertFails(get(ref(env.authenticatedContext('stranger',{role:'admin'}).database(),'user'))));
test('device flag cannot inherit human admin entry',()=>assertFails(get(ref(env.authenticatedContext('admin',{device:true}).database(),'user'))));
for(const role of ['admin','electrician','finance']){
 test(role+' can read monitoring data',()=>assertSucceeds(get(ref(human(role),'streetlight'))));
 test(role+' reads own authz and user profile',async()=>{await assertSucceeds(get(ref(human(role),'authz/'+role)));await assertSucceeds(get(ref(human(role),'user/u-'+role)));});
}
test('admin and finance read energy; electrician denied',async()=>{await assertSucceeds(get(ref(human('admin'),'energy_monthly')));await assertSucceeds(get(ref(human('finance'),'energy_monthly')));await assertFails(get(ref(human('electrician'),'energy_monthly')));});
test('finance cannot mutate settings or maintenance',async()=>{await assertFails(set(ref(human('finance'),'system_config/heartbeat_timeout_minutes'),1));await assertFails(set(ref(human('finance'),'maintenance_record/m1'),{}));});
test('admin changes only validated heartbeat timeout',async()=>{await assertSucceeds(set(ref(human('admin'),'system_config/heartbeat_timeout_minutes'),1));await assertFails(set(ref(human('admin'),'system_config/heartbeat_timeout_minutes'),0));});
test('electrician creates own maintenance record, not another user record',async()=>{const db=human('electrician');const row={maintenance_id:'m1',fault_id:'f1',user_id:'u-electrician',repair_status:'Pending'};await assertSucceeds(set(ref(db,'maintenance_record/m1'),row));await assertFails(set(ref(db,'maintenance_record/m2'),{...row,user_id:'u-finance'}));});
test('notification query privacy and status-only owner update',async()=>{const db=human('electrician');await assertFails(get(ref(db,'notification')));await assertSucceeds(get(query(ref(db,'notification'),orderByChild('user_id'),equalTo('u-electrician'))));await assertSucceeds(set(ref(db,'notification/n1/status'),'Read'));await assertFails(set(ref(db,'notification/n2/status'),'Read'));await assertFails(set(ref(db,'notification/n1/user_id'),'u-finance'));});
test('reference policy deliberately denies browser role/Auth provisioning',async()=>{await assertFails(set(ref(human('admin'),'authz/new'),{role:'admin'}));await assertFails(set(ref(human('admin'),'user/new'),{role:'admin'}));});
test('known direct-Rules limitation: regex does not prove calendar validity or recency',()=>assertSucceeds(set(ref(device('node001-uid'),target),{...sample(),timestamp:'2099-02-31T00:00:00Z'})));
test('Rules-disabled Admin fixture bypass remains compatible with worker-owned paths',()=>env.withSecurityRulesDisabled(ctx=>update(ref(ctx.database()),{'backend_state/fault/nodes/1':{phase:'idle'},'energy_monthly/2026-11':{total_kwh:0.1},'streetlight/1/status':'Faulty'})));
test('selected ingress boundary denies direct device telemetry and preserves human reads',async()=>{
 const second=await initializeTestEnvironment({projectId:'demo-luminagrid-ingress',database:{host:'127.0.0.1',port:19000,rules:await readFile(new URL('../candidate-ingress-boundary.rules.json',import.meta.url),'utf8')}});
 try{
  await second.withSecurityRulesDisabled(ctx=>set(ref(ctx.database()),{authz:profiles,streetlight:{1:{streetlight_id:1}},device_authz:{'node001-uid':{streetlight_key:'1',status:'Active'}}}));
  await assertFails(set(ref(second.authenticatedContext('node001-uid',{device:true}).database(),target),sample()));
  await assertSucceeds(get(ref(second.authenticatedContext('admin').database(),'streetlight')));
  const serviceDb=second.authenticatedContext('ingress-service',{service:'telemetry-ingress'}).database();
  await assertSucceeds(set(ref(serviceDb,target),sample()));
  await assertSucceeds(set(ref(serviceDb,'streetlight/1/last_seen'),sample().timestamp));
  await assertFails(set(ref(serviceDb,target),sample()));
  for(const path of ['user/u-admin','authz/new','maintenance_record/m1','backend_state/fault','energy_monthly/2026-11','streetlight/1/status'])
   await assertFails(set(ref(serviceDb,path),'forged'));
  await assertFails(set(ref(second.authenticatedContext('node001-uid',{service:'telemetry-ingress'}).database(),'sensor_reading/1/r_101_abce'),{...sample(),reading_id:'r_101_abce'}));

 }finally{await second.cleanup();}
});

test('unknown role and disabled human registry entries fail closed',async()=>{
 await env.withSecurityRulesDisabled(ctx=>update(ref(ctx.database()),{'authz/rogue':{user_id:'u-rogue',role:'owner',status:'Active'},'authz/disabled':{user_id:'u-disabled',role:'admin',status:'Deactivated'}}));
 await assertFails(get(ref(env.authenticatedContext('rogue').database(),'streetlight')));
 await assertFails(get(ref(env.authenticatedContext('disabled').database(),'streetlight')));
});
test('unprovisioned anonymous Auth identity gets no telemetry write',()=>assertFails(set(ref(env.authenticatedContext('anon',{firebase:{sign_in_provider:'anonymous'}}).database(),target),sample())));
