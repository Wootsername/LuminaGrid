'use strict';
const https=require('node:https');
const {PATH,AUDIENCE,MAX_BODY}=require('./protocol.cjs');
const headerMap={'x-lg-device-id':'deviceId','x-lg-key-id':'keyId','x-lg-key-version':'version','x-lg-timestamp':'timestamp','x-lg-nonce':'nonce','x-lg-request-id':'requestId','x-lg-signature':'signature'};
function createIngestionServer({key,cert,engine,logger=()=>{},afterResponseReady=()=>{},processingTimeoutMs=15000}){
 if(!key||!cert||!engine)throw Error('Explicit TLS identity and engine required');
 const buckets=new Map();
 const server=https.createServer({key,cert,minVersion:'TLSv1.2',maxVersion:'TLSv1.3',maxHeaderSize:8192},async(req,res)=>{
  let replied=false,timer;
  function send(status,body){
   if(replied)return;replied=true;clearTimeout(timer);
   afterResponseReady(status,req,res);
   const encoded=JSON.stringify(body);
   res.writeHead(status,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(encoded),'Cache-Control':'no-store','Connection':'close'});res.end(encoded);
   // Allowlist only: no request headers, body, signature, credential or response body.
   try{logger({event:'ingestion_result',status});}catch{}
  }
  timer=setTimeout(()=>{send(408,{code:'request_timeout'});req.destroy();},5000);timer.unref();
  try{
   if(req.method!=='POST'||req.url!==PATH){send(404,{code:'contract_rejected'});req.resume();return;}
   const address=req.socket.remoteAddress||'local',now=Date.now();
   let bucket=buckets.get(address);if(!bucket||now-bucket.since>1000){bucket={since:now,count:0};if(buckets.size>=1024)buckets.delete(buckets.keys().next().value);buckets.set(address,bucket);}
   if(++bucket.count>40){send(429,{code:'rate_limited'});req.resume();return;}
   const names=req.rawHeaders.filter((_,i)=>i%2===0).map(n=>n.toLowerCase());
   if(new Set(names).size!==names.length){send(400,{code:'duplicate_header'});req.resume();return;}
   const allowed=new Set([...Object.keys(headerMap),'host','content-type','content-length','connection','user-agent']);
   if(names.some(n=>!allowed.has(n))||req.headers['content-type']!=='application/json'||!req.headers['content-length']||!/^(0|[1-9][0-9]{0,3})$/.test(req.headers['content-length'])){send(400,{code:'malformed_headers'});req.resume();return;}
   const length=Number(req.headers['content-length']);if(length>MAX_BODY){send(413,{code:'payload_too_large'});req.resume();return;}
   const meta={method:req.method,path:req.url,audience:AUDIENCE};
   for(const [header,field]of Object.entries(headerMap))meta[field]=req.headers[header];
   const chunks=[];let total=0,overflow=false;
   for await(const chunk of req){total+=chunk.length;if(total>MAX_BODY){overflow=true;break;}chunks.push(chunk);}
   if(overflow||total!==length){send(413,{code:'payload_too_large'});return;}
   clearTimeout(timer);timer=setTimeout(()=>send(503,{code:'commit_not_confirmed'}),processingTimeoutMs);timer.unref();const result=await engine.submit(meta,Buffer.concat(chunks));
   send(result.status,result.body);
  }catch{send(503,{code:'commit_not_confirmed'});}
 });
 server.requestTimeout=5000;server.headersTimeout=10000;server.keepAliveTimeout=1000;
 return server;
}
async function listenLocal(server,port=0){await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});return server.address();}
module.exports={createIngestionServer,listenLocal,headerMap};
