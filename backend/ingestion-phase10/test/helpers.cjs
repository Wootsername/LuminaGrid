'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),https=require('node:https'),{X509Certificate,createHash}=require('node:crypto');
const {Ledger}=require('../../ingestion-phase7/src/ledger.cjs'),p=require('../../ingestion-phase7/src/protocol.cjs');
const base=require('../../ingestion-phase7/test/helpers.cjs');
const {startReceiptOnly}=require('../src/bootstrap.cjs'),{createSyntheticProvider,descriptors}=require('../fixtures/synthetic-provider.cjs');
const tlsInfo=require('../validation/tls-fixture.json');
const {expectedInstanceLockPath}=require('../src/instance-lock.cjs');
function directory(){return fs.mkdtempSync(path.join(os.tmpdir(),'LuminaGrid-Phase10-'));}
function config(dir){
 const c=JSON.parse(fs.readFileSync(path.join(__dirname,'../config/staging.disabled.json'),'utf8'));
 c.enabled=true;c.scope='local-test';c.port=0;c.hostname=c.allowedHostname=tlsInfo.hostname;
 c.ledgerPath=path.join(dir,'ledger.sqlite');c.lockPath=path.join(dir,'instance.lock');
 c.tls={certPath:path.join(tlsInfo.directory,'leaf.pem'),keyPath:path.join(tlsInfo.directory,'leaf.key'),rootPath:path.join(tlsInfo.directory,'ca.pem'),rootSha256:new X509Certificate(fs.readFileSync(path.join(tlsInfo.directory,'ca.pem'))).fingerprint256.replaceAll(':','').toLowerCase()};
 c.keyReferences=descriptors.map(({byte,...d})=>d);
 c.limits={maxConnections:8,maxConcurrent:4,handshakeMs:500,processingMs:1000,providerMs:100,shutdownMs:500};
 return c;
}
function fixture({state,device=base.fixture.devices[0],configChange=()=>{}}={}){
 const dir=directory(),cfg=config(dir),ledger=new Ledger(cfg.ledgerPath);base.fixture.provision(ledger);
 const request=base.request({device,sample:base.row(Number(device.sid),1)});
 if(state){ledger.accept(request.meta,p.parseBody(request.raw),ledger.device(device.deviceId),base.NOW);ledger.db.prepare('UPDATE requests SET state=?').run(state);}
 ledger.close();cfg.lockPath=expectedInstanceLockPath(cfg.ledgerPath);fs.mkdirSync(path.dirname(cfg.lockPath),{recursive:true,mode:0o700});configChange(cfg);return {dir,cfg,request};
}
function state(file){
 const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(file,{readOnly:true});try{return ['devices','requests','nonces'].map(t=>[t,db.prepare('SELECT * FROM '+t+' ORDER BY rowid').all()]);}finally{db.close();}
}
function hash(file){return createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
async function start(options={}){
 const f=fixture(options),control=createSyntheticProvider(),logs=[];
 const service=await startReceiptOnly({config:f.cfg,provider:options.provider||control.provider,clock:()=>base.NOW,logger:e=>logs.push(e)});
 return {...f,...control,service,logs,async close(){await service.stop();}};
}
function send(f,r=f.request,{host=f.cfg.hostname,servername=f.cfg.hostname,ca=fs.readFileSync(f.cfg.tls.rootPath),target=p.PATH,method='POST',extra={},body=r.raw,rawHeaders,minVersion='TLSv1.2',maxVersion='TLSv1.2'}={}){
 return new Promise(resolve=>{
  const req=https.request({host:'127.0.0.1',port:f.service.address().port,servername,ca,rejectUnauthorized:true,minVersion,maxVersion,method,path:target,headers:rawHeaders||{...base.headers(r),Host:host,Connection:'close',...extra},timeout:2000},res=>{
   let value='';res.on('data',b=>{value+=b;if(value.length>256)req.destroy();});res.on('end',()=>{let decoded;try{decoded=JSON.parse(value);}catch{}resolve({status:res.statusCode,body:decoded,length:value.length,protocol:res.socket?.getProtocol()});});
  });
  req.on('error',e=>resolve({error:e.code}));req.on('timeout',()=>req.destroy());req.end(body);
 });
}
module.exports={...base,p,directory,config,fixture,state,hash,start,send,tlsInfo,createSyntheticProvider,startReceiptOnly};
