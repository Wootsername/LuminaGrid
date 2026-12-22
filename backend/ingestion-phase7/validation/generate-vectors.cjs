'use strict';
// Predictable, public fixture keys. Never use these for a physical/staging identity.
const fs=require('node:fs'),path=require('node:path'),p=require('../src/protocol.cjs');
const {devices}=require('../fixtures/synthetic.cjs');
const vectors=devices.map((device,i)=>{
 const sample={current:1.8,voltage:12,ambient_light:1,power_consumption:21.6,light_status:'ON',timestamp:'2026-11-18T00:00:00.000Z',reading_id:'r_'+(i+1)+'_abcd',streetlight_id:Number(device.sid)};
 const body=p.canonicalPayload(sample),digest=p.sha(body),meta={method:'POST',path:p.PATH,audience:p.AUDIENCE,deviceId:device.deviceId,keyId:device.keyId,version:'1',timestamp:sample.timestamp,nonce:String(i+1).padStart(32,'0'),requestId:String(i+11).padStart(32,'0')};
 return {sample,meta,body,digest,canonical:p.canonical(meta,digest),signature:p.mac(device.key,meta,digest),syntheticByte:i?0x33:0x11};
});
fs.writeFileSync(path.join(__dirname,'../fixtures/signing-vectors.json'),JSON.stringify({synthetic_only:true,vectors},null,2)+'\n');
const quote=JSON.stringify;
let header='#pragma once\n// Generated public OFFLINE synthetic vectors; no issued credentials.\n#include "SigningCore.h"\nstruct SyntheticVector {lg7::Sample sample;lg7::Meta meta;const char *body,*digest,*canonical,*signature;uint8_t syntheticByte;};\nstatic const SyntheticVector vectors[]={\n';
for(const v of vectors){const {sample:s,meta:m}=v;header+='{ {1800,1200,2160,1,'+quote(s.timestamp)+','+quote(s.reading_id)+','+s.streetlight_id+'}, {'+[m.deviceId,m.keyId,m.version,m.timestamp,m.nonce,m.requestId].map(quote).join(',')+'}, '+[v.body,v.digest,v.canonical,v.signature].map(quote).join(',')+', '+v.syntheticByte+'},\n';}
header+='};\n';fs.writeFileSync(path.join(__dirname,'../firmware/LuminaGrid_Phase7_Signing_Prototype/SyntheticVectors.h'),header);
process.stdout.write('Generated 2 public synthetic signing vectors; no credentials printed.\n');
