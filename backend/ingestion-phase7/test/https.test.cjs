'use strict';
const {after,before,test}=require('node:test'),assert=require('node:assert/strict'),https=require('node:https'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{execFileSync}=require('node:child_process'),{X509Certificate}=require('node:crypto');
const {make,request,headers,fixture}=require('./helpers.cjs');
const {createIngestionServer,listenLocal}=require('../src/https-service.cjs');
const WINDOWS_OPENSSL='C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
let ephemeralTls=null;
before(()=>{
 const openssl=process.platform==='win32'?WINDOWS_OPENSSL:'openssl';
 if(process.platform==='win32'&&!fs.existsSync(openssl))throw Error('Required native MinGW OpenSSL binary not found');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'LuminaGrid-Phase7-HTTPS-Test-'));
 try{
  const keyPath=path.join(dir,'localhost.key'),certPath=path.join(dir,'localhost.pem');
  execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-sha256','-days','1','-nodes','-keyout',keyPath,'-out',certPath,'-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'],{stdio:'pipe',windowsHide:true});
  const key=fs.readFileSync(keyPath),cert=fs.readFileSync(certPath),x509=new X509Certificate(cert),now=Date.now();
  assert.ok(Date.parse(x509.validFrom)<=now&&now<Date.parse(x509.validTo),'Generated synthetic localhost certificate is not currently valid');
  assert.equal(x509.checkHost('localhost'),'localhost');
  assert.equal(x509.checkIP('127.0.0.1'),'127.0.0.1');
  ephemeralTls={key,cert};
 }finally{
  fs.rmSync(dir,{recursive:true,force:true});
 }
});
after(()=>{
 if(ephemeralTls){ephemeralTls.key.fill(0);ephemeralTls=null;}
});
function tls(){if(!ephemeralTls)throw Error('Ephemeral synthetic localhost TLS fixture not initialized');return ephemeralTls;}
async function setup(options={}){const f=make(),logs=[],material=tls();const server=createIngestionServer({...material,engine:f.engine,logger:event=>logs.push(event),...options});const address=await listenLocal(server);return {...f,server,logs,material,address,async stop(){await new Promise(r=>server.close(r));f.close();}};}
function send(f,r,{extra={},servername='localhost',method='POST',target=r.meta.path,rawHeaders,body=r.raw,ca=f.material.cert}={}){
 return new Promise(resolve=>{
  const req=https.request({hostname:'127.0.0.1',port:f.address.port,servername,ca,rejectUnauthorized:true,method,path:target,headers:rawHeaders||{...headers(r),...extra},timeout:2000},
  res=>{let text='';res.on('data',chunk=>{text+=chunk;if(text.length>256)req.destroy();});res.on('end',()=>resolve({status:res.statusCode,length:Buffer.byteLength(text),text}));});
  req.on('error',e=>resolve({status:null,error:e.code}));req.on('timeout',()=>req.destroy());req.end(body);
 });
}
test('HTTPS default local binding and Node1 authentication commit',async()=>{const f=await setup();try{assert.equal(f.address.address,'127.0.0.1');const r=request(),response=await send(f,r);assert.equal(response.status,200);assert.ok(response.length<256);assert.ok(!response.text.includes('current'));}finally{await f.stop();}});
test('HTTPS Node3 authentication and bidirectional cross-node denial',async()=>{const f=await setup();try{
 const {row}=require('./helpers.cjs');
 assert.equal((await send(f,request({device:fixture.devices[1]}))).status,200);
 assert.equal((await send(f,request({device:fixture.devices[0],sample:row(3)}))).status,403);
 assert.equal((await send(f,request({device:fixture.devices[1],sample:row(1)}))).status,403);
}finally{await f.stop();}});
test('real TLS rejects wrong hostname without an insecure fallback',async()=>{const f=await setup();try{const response=await send(f,request(),{servername:'wrong.example.invalid'});assert.equal(response.status,null);assert.equal(response.error,'ERR_TLS_CERT_ALTNAME_INVALID');}finally{await f.stop();}});
test('real TLS rejects missing CA trust',async()=>{const f=await setup();try{const response=await send(f,request(),{ca:[]});assert.equal(response.status,null);assert.equal(response.error,'DEPTH_ZERO_SELF_SIGNED_CERT');}finally{await f.stop();}});
test('unauthenticated HTTPS request denied',async()=>{const f=await setup();try{assert.equal((await send(f,request(),{rawHeaders:{'Content-Type':'application/json','Content-Length':2},body:Buffer.from('{}')})).status,400);}finally{await f.stop();}});
test('request route, headers, duplicates and body limits rejected safely',async()=>{const f=await setup();try{
 const r=request();
 assert.equal((await send(f,r,{target:'/user/role'})).status,404);
 assert.equal((await send(f,r,{extra:{'x-unknown':'ignored'}})).status,400);
 assert.equal((await send(f,r,{extra:{'content-encoding':'gzip'}})).status,400);
 const pairs=Object.entries(headers(r)).flatMap(([k,v])=>[k,String(v)]);pairs.push('x-lg-nonce',r.meta.nonce);
 assert.equal((await send(f,r,{rawHeaders:pairs})).status,400);
 assert.equal((await send(f,r,{extra:{'content-length':513},body:Buffer.alloc(513,32)})).status,413);
}finally{await f.stop();}});
test('connection drop after durable completion safely returns same receipt on retry',async()=>{let once=true;const f=await setup({afterResponseReady:(status,req,res)=>{if(status===200&&once){once=false;res.socket.destroy();}}});try{
 const r=request();assert.equal((await send(f,r)).status,null);
 const again=await send(f,r);assert.equal(again.status,200);assert.equal(f.storage.heartbeatCalls,1);
}finally{await f.stop();}});
test('bounded processing response cannot falsely acknowledge a hung engine',async()=>{const f=await setup({engine:{submit:()=>new Promise(()=>{})},processingTimeoutMs:30});try{assert.equal((await send(f,request())).status,503);}finally{await f.stop();}});
test('logs contain only event/status, never test keys, signatures, request or response body',async()=>{const f=await setup();try{
 const r=request();assert.equal((await send(f,r)).status,200);r.meta.signature='0'.repeat(64);assert.equal((await send(f,r)).status,401);
 assert.ok(f.logs.length>=2);
 assert.ok(f.logs.every(e=>Object.keys(e).sort().join(',')==='event,status'));
 const text=JSON.stringify(f.logs);for(const forbidden of [fixture.devices[0].key.toString('hex'),r.raw.toString(),r.meta.signature,'"code"'])assert.ok(!text.includes(forbidden));
}finally{await f.stop();}});
