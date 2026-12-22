'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),tls=require('node:tls'),{spawnSync}=require('node:child_process');
const {createRequire}=require('node:module');
const require7=createRequire(path.resolve(__dirname,'../../ingestion-phase7/package.json'));
const {Ledger}=require('../../ingestion-phase7/src/ledger.cjs'),{Engine}=require('../../ingestion-phase7/src/engine.cjs');
const {createRestrictedFirebaseAdapter}=require('../../ingestion-phase7/src/firebase-adapter.cjs');
const {createLocalService}=require('../src/service.cjs');
const base=require('../../ingestion-phase7/test/helpers.cjs');
const PROJECT='demo-luminagrid-phase8',HOST='ingest.luminagrid.test';
const fixtureInfo=require('../validation/tls-fixture.json');
const material={key:fs.readFileSync(path.join(fixtureInfo.directory,'leaf.key')),cert:fs.readFileSync(path.join(fixtureInfo.directory,'leaf.pem')),ca:fs.readFileSync(path.join(fixtureInfo.directory,'ca.pem')),wrong:fs.readFileSync(path.join(fixtureInfo.directory,'wrong.pem'))};
const directory=()=>fs.mkdtempSync(path.join(os.tmpdir(),'LuminaGrid-Phase8-'));
const native=require('../validation/native-fixture.json').executable;
function nativeWire(index){const file=path.join(directory(),'wire.bin'),child=spawnSync(native,['emit',String(index),file],{encoding:'utf8'});if(child.status!==0)throw Error('Native signer failed');return fs.readFileSync(file);}
function wire(r){const {headers}=base;const h={Host:HOST,...headers(r),Connection:'close'};return Buffer.concat([Buffer.from('POST /v1/device/telemetry HTTP/1.1\r\n'+Object.entries(h).map(([k,v])=>k+': '+v).join('\r\n')+'\r\n\r\n'),r.raw]);}
function nativeCommit(raw,id){const file=path.join(directory(),'response.bin');fs.writeFileSync(file,raw);return spawnSync(native,['verify',file,id],{encoding:'utf8'}).status===0;}
function send(port,raw,{servername=HOST,ca=material.ca,timeout=3000}={}){
 return new Promise(resolve=>{
  let data=Buffer.alloc(0),settled=false;const finish=result=>{if(!settled){settled=true;socket.destroy();resolve(result);}};
  const socket=tls.connect({host:'127.0.0.1',port,servername,ca,rejectUnauthorized:true,minVersion:'TLSv1.2',maxVersion:'TLSv1.2'},()=>socket.write(raw));
  socket.setTimeout(timeout,()=>finish({error:'timeout',raw:data}));
  socket.on('data',chunk=>{data=Buffer.concat([data,chunk]);if(data.length>2304)finish({error:'response_bound',raw:Buffer.alloc(0)});});
  socket.on('error',e=>finish({error:e.code,raw:data}));
  socket.on('end',()=>{const text=data.toString(),separator=text.indexOf('\r\n\r\n'),status=Number(text.slice(9,12));let body;
   try{body=JSON.parse(text.slice(separator+4));}catch{}finish({status,body,raw:data});});
 });
}
async function setup({dir=directory(),mode='emulator-write',clock=()=>base.NOW,hook=()=>{},storage,policy={},serverOptions={}}={}){
 const ledger=new Ledger(path.join(dir,'ledger.sqlite'));base.fixture.provision(ledger);
 const {createMockUserToken}=require7('@firebase/util');
 storage||=createRestrictedFirebaseAdapter({origin:'http://127.0.0.1:19200',namespace:PROJECT,getIdToken:()=>createMockUserToken({sub:'phase7-ingress',service:'telemetry-ingress',environment:'phase7-staging'},PROJECT)});
 const engine=new Engine({ledger,secrets:base.fixture.syntheticSecrets(),storage,clock,hook});
 const logs=[],local=createLocalService({engine,expectedHost:HOST,key:material.key,cert:material.cert,logger:e=>logs.push(e),policy:{mode,emulatorWriteApproval:true,clock,...policy},...serverOptions});
 const address=await local.listen();
 return {dir,ledger,engine,storage,local,logs,port:address.port,async close(){await local.stop();ledger.close();}};
}
module.exports={...base,require7,PROJECT,HOST,material,directory,nativeWire,nativeCommit,wire,send,setup};
