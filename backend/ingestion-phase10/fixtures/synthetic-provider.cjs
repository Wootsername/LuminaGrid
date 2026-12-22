'use strict';
// PUBLIC OFFLINE FIXTURES ONLY. No registry/ledger provisioning or real keys.
const descriptors=Object.freeze([
 Object.freeze({deviceId:'synthetic-device-a',keyId:'synthetic-key-a',version:'1',reference:'offline/node001/v1',byte:0x11}),
 Object.freeze({deviceId:'synthetic-device-b',keyId:'synthetic-key-b',version:'1',reference:'offline/node003/v1',byte:0x33})
]);
function createSyntheticProvider(){
 const revoked=new Set();
 const provider=Object.freeze({kind:'offline-synthetic',async readKey(ref){
  const d=descriptors.find(d=>['deviceId','keyId','version','reference'].every(k=>d[k]===ref[k]));
  if(!d)return Object.freeze({state:'missing'});
  if(revoked.has(d.deviceId))return Object.freeze({state:'revoked'});
  return Object.freeze({...ref,state:'active',key:Buffer.alloc(32,d.byte)});
 }});
 return Object.freeze({provider,control:Object.freeze({revokeDevice(id){revoked.add(id);}})});
}
module.exports={createSyntheticProvider,descriptors};
