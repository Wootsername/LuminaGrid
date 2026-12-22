'use strict';
// PUBLIC, PREDICTABLE OFFLINE FIXTURES ONLY. Never provision these onto hardware.
const devices=[
 {deviceId:'synthetic-device-a',logicalNode:'node001',sid:'1',keyId:'synthetic-key-a',version:'1',key:Buffer.alloc(32,0x11)},
 {deviceId:'synthetic-device-b',logicalNode:'node003',sid:'3',keyId:'synthetic-key-b',version:'1',key:Buffer.alloc(32,0x33)}
];
function provision(ledger){for(const {key,...metadata} of devices)if(!ledger.device(metadata.deviceId))ledger.provision(metadata);}
function syntheticSecrets(){return {get(deviceId,keyId,version){const d=devices.find(d=>d.deviceId===deviceId&&d.keyId===keyId&&d.version===version);return d?Buffer.from(d.key):null;}};}
module.exports={devices,provision,syntheticSecrets};
