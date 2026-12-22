'use strict';
const https=require('node:https'),{constants:cryptoConstants}=require('node:crypto'),{AsyncLocalStorage}=require('node:async_hooks');
const p=require('../../ingestion-phase7/src/protocol.cjs');
const {createIngestionServer}=require('../../ingestion-phase7/src/https-service.cjs');
const {validateConfig}=require('./config.cjs'),{openReadOnlyLedger}=require('./read-only-ledger.cjs');
const {loadTlsProfile}=require('./tls-profile.cjs'),{acquireInstanceLock,prepareInstanceLockPath}=require('./instance-lock.cjs');
const {createReceiptEvaluator}=require('./receipt.cjs'),{decisionLog}=require('./logging.cjs'),{reject,BootstrapError}=require('./errors.cjs');
async function startReceiptOnly({config,provider,logger=()=>{},clock=Date.now}){
 const c=validateConfig(config);
 const [major,minor]=process.versions.node.split('.').map(Number);if(major!==24||minor<14)reject('node_runtime_unsupported');
 const descriptors=provider?Object.getOwnPropertyDescriptors(provider):{};
 if(!provider||!Object.isFrozen(provider)||Reflect.ownKeys(provider).some(k=>!['kind','readKey'].includes(k))||descriptors.kind?.get||descriptors.readKey?.get||typeof descriptors.readKey?.value!=='function')reject('provider_interface_invalid');
 if(c.scope==='local-test'&&provider.kind!=='offline-synthetic'||c.scope==='staging-review'&&provider.kind!=='protected-reference')reject('provider_scope_rejected');
 if(['GOOGLE_APPLICATION_CREDENTIALS','FIREBASE_SERVICE_ACCOUNT','FIREBASE_DATABASE_URL','FIREBASE_TOKEN'].some(k=>process.env[k]))reject('firebase_environment_forbidden');
 const material=loadTlsProfile(c);let lock,store,server;
 try{
  prepareInstanceLockPath(c.ledgerPath,c.lockPath,c.scope);
  lock=acquireInstanceLock(c.lockPath);
  store=openReadOnlyLedger(c.ledgerPath,{scope:c.scope});
  const evaluator=createReceiptEvaluator({store,provider,keyReferences:c.keyReferences,scope:c.scope,providerMs:c.limits.providerMs,clock});
  const contexts=new AsyncLocalStorage(),jobs=new Set(),sockets=new Set();
  let stopping=false,stopPromise,active=0;
  const facade=Object.freeze({async submit(meta,raw){
   const context=contexts.getStore();
   if(stopping){if(context)context.decision='service_stopping';return {status:503,body:{code:'service_stopping'}};}
   if(active>=c.limits.maxConcurrent){if(context)context.decision='concurrency_limited';return {status:429,body:{code:'concurrency_limited'}};}
   active++;const job=evaluator.evaluate(meta,raw);jobs.add(job);
   try{const result=await job;if(context){context.decision=result.decision;if(!context.logged){context.logged=true;decisionLog(logger,result.decision,result.status);}}return result;}
   finally{active--;jobs.delete(job);}
  }});
  // Adopt the validated Phase7 HTTP parsing/response handler without importing
  // its broad Engine or instantiating a write-capable ledger.
  const reference=createIngestionServer({key:material.key,cert:material.cert,engine:facade,processingTimeoutMs:c.limits.processingMs});
  const handlers=reference.listeners('request');
  if(handlers.length!==1)reject('http_contract_changed');
  reference.removeAllListeners('request');
  server=https.createServer({key:material.key,cert:material.cert,minVersion:'TLSv1.2',maxVersion:'TLSv1.3',maxHeaderSize:8192,secureOptions:cryptoConstants.SSL_OP_NO_TICKET,handshakeTimeout:c.limits.handshakeMs,ALPNProtocols:['http/1.1'],
   SNICallback(name,callback){name===c.hostname?callback(null,material.context):callback(Error('tls_identity_rejected'));}},(req,res)=>{
   const context={decision:null,logged:false};
   const log=()=>{if(context.logged)return;context.logged=true;decisionLog(logger,context.decision||(res.statusCode===503?'internal_failure':'invalid_operation'),res.headersSent?res.statusCode:null);};
   res.once('finish',log);res.once('close',log);
   function early(status,code,decision){
    context.decision=decision;const body=JSON.stringify({code});
    res.writeHead(status,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),'Connection':'close','Cache-Control':'no-store'});res.end(body);req.resume();
   }
   if(req.socket.servername!==c.hostname){context.decision='tls_identity_rejected';req.socket.destroy();return;}
   if(stopping){early(503,'service_stopping','service_stopping');return;}
   if(req.headers.host!==c.hostname){early(421,'host_not_allowed','http_host_rejected');return;}
   if(req.method!=='POST'||req.url!==p.PATH){early(404,'contract_rejected','wrong_route');return;}
   contexts.run(context,()=>{void handlers[0](req,res);});
  });
  // Full handshakes retain an explicit SNI identity on every retry.
  server.on('resumeSession',(_id,callback)=>callback(null,null));
  server.on('newSession',(_id,_session,callback)=>callback());
  server.requestTimeout=5000;server.headersTimeout=5000;server.keepAliveTimeout=1000;server.maxConnections=c.limits.maxConnections;
  server.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));});
  server.on('secureConnection',socket=>{if(socket.servername!==c.hostname){decisionLog(logger,'tls_identity_rejected',null);socket.destroy();}});
  server.on('tlsClientError',()=>decisionLog(logger,'tls_rejected',null));
  server.on('clientError',(_error,socket)=>{decisionLog(logger,'invalid_operation',400);socket.destroy();});
  server.on('drop',()=>decisionLog(logger,'connection_limited',null));
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen({host:'127.0.0.1',port:c.port,exclusive:true},resolve);});
  const address=Object.freeze({host:'127.0.0.1',port:server.address().port});
  // No mode/provider/store/DB/socket/engine reference is exposed.
  return Object.freeze({
   address:()=>address,
   policy:Object.freeze({mode:'receipt-only',firebase:false,admission:false,dispatch:false,recovery:false,provisioning:false}),
   stop(){
    if(stopPromise)return stopPromise;stopping=true;
    stopPromise=(async()=>{
     let force;const closed=new Promise(resolve=>server.close(resolve));
     force=setTimeout(()=>{for(const socket of sockets)socket.destroy();},c.limits.shutdownMs);force.unref();
     try{await closed;await Promise.allSettled([...jobs]);}
     finally{clearTimeout(force);try{store.close();}finally{lock.release();}}
    })();return stopPromise;
   }
  });
 }catch(error){
  try{server?.close();}catch{}try{store?.close();}catch{}try{lock?.release();}catch{}
  if(error instanceof BootstrapError)throw error;
  reject('bootstrap_start_failed');
 }
}
module.exports={startReceiptOnly};
