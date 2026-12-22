'use strict';
const fs=require('node:fs'),tls=require('node:tls'),{X509Certificate,createPrivateKey}=require('node:crypto');
const {reject}=require('./errors.cjs');
function readBounded(file,max){const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>max)reject('tls_material_invalid');return fs.readFileSync(file);}
function loadTlsProfile(config,clock=Date.now){
 try{
  const cert=readBounded(config.tls.certPath,32768),key=readBounded(config.tls.keyPath,16384),rootBytes=readBounded(config.tls.rootPath,8192);
  const blocks=cert.toString().match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)||[];
  if(blocks.length<1||blocks.length>5)reject('tls_chain_invalid');
  const chain=blocks.map(p=>new X509Certificate(p)),root=new X509Certificate(rootBytes),leaf=chain[0];
  const fingerprint=root.fingerprint256.replaceAll(':','').toLowerCase();
  if(!root.ca||fingerprint!==config.tls.rootSha256||leaf.ca||!leaf.checkHost(config.hostname,{subject:'never'})||!leaf.checkPrivateKey(createPrivateKey(key)))reject('tls_identity_invalid');
  for(const c of [...chain,root])if(Date.parse(c.validFrom)>clock()||Date.parse(c.validTo)<=clock())reject('tls_certificate_time_invalid');
  for(let i=0;i<chain.length;i++){
   const issuer=i+1<chain.length?chain[i+1]:root;
   if(!issuer.ca||!chain[i].checkIssued(issuer)||!chain[i].verify(issuer.publicKey))reject('tls_chain_invalid');
  }
  const context=tls.createSecureContext({cert,key,minVersion:'TLSv1.2',maxVersion:'TLSv1.3'});
  return {cert,key,context};
 }catch(e){if(e.code&&e.message===e.code)throw e;reject('tls_material_invalid');}
}
module.exports={loadTlsProfile};
