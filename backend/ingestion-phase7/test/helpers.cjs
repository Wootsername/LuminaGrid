'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const p=require('../src/protocol.cjs');
const {Ledger}=require('../src/ledger.cjs');
const {Engine}=require('../src/engine.cjs');
const fixture=require('../fixtures/synthetic.cjs');
const {StorageFault}=require('../src/firebase-adapter.cjs');
const NOW=Date.parse('2026-11-18T00:00:00.000Z');
function directory(){return fs.mkdtempSync(path.join(os.tmpdir(),'LuminaGrid-Phase7-'));}
class DiskStorageModel {
 constructor(file){this.db=new DatabaseSync(file);this.db.exec('PRAGMA busy_timeout=5000;');this.db.exec('PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;CREATE TABLE IF NOT EXISTS rows(path TEXT PRIMARY KEY,body TEXT);');this.readCalls=0;this.heartbeatCalls=0;}
 tx(fn){this.db.exec('BEGIN IMMEDIATE');try{const r=fn();this.db.exec('COMMIT');return r;}catch(e){this.db.exec('ROLLBACK');throw e;}}
 get(path){const row=this.db.prepare('SELECT body FROM rows WHERE path=?').get(path);return row?JSON.parse(row.body):null;}
 async ensureReading(sid,row){this.readCalls++;await new Promise(r=>setTimeout(r,1));this.tx(()=>{const target='sensor_reading/'+sid+'/'+row.reading_id,previous=this.get(target);
  if(previous){if(p.canonicalPayload(previous)!==p.canonicalPayload(row))throw new StorageFault('conflict');return;}
  this.db.prepare('INSERT INTO rows VALUES(?,?)').run(target,JSON.stringify(row));});}
 async ensureHeartbeat(sid,time){this.heartbeatCalls++;this.tx(()=>{const target='streetlight/'+sid+'/last_seen',previous=this.get(target);
  if(previous&&p.utc(previous)>=p.utc(time))return;this.db.prepare('INSERT INTO rows VALUES(?,?) ON CONFLICT(path) DO UPDATE SET body=excluded.body').run(target,JSON.stringify(time));});}
 close(){this.db.close();}
}
function make({dir=directory(),hook=()=>{},ledgerHook=()=>{},clock=()=>NOW,storage,secrets}={}){
 const ledger=new Ledger(path.join(dir,'ledger.sqlite'),{hook:ledgerHook});fixture.provision(ledger);
 storage||=new DiskStorageModel(path.join(dir,'storage-model.sqlite'));
 return {dir,ledger,storage,engine:new Engine({ledger,storage,secrets:secrets||fixture.syntheticSecrets(),clock,hook}),close(){ledger.close();storage.close?.();}};
}
let count=100;
function row(sid=1,n=++count,time=NOW){return {current:1.8,voltage:12,ambient_light:1,power_consumption:21.6,light_status:'ON',timestamp:new Date(time).toISOString(),reading_id:'r_'+n+'_abcd',streetlight_id:sid};}
function request({device=fixture.devices[0],sample=row(Number(device.sid)),requestId=(++count).toString(16).padStart(32,'0'),nonce=(++count).toString(16).padStart(32,'0'),timestamp=new Date(NOW).toISOString(),raw}={}){
 raw=raw||Buffer.from(p.canonicalPayload(sample));
 const meta={method:'POST',path:p.PATH,audience:p.AUDIENCE,deviceId:device.deviceId,keyId:device.keyId,version:device.version,timestamp,nonce,requestId};
 meta.signature=p.mac(device.key,meta,p.sha(raw));return {meta,raw,sample};
}
function headers(r){const {headerMap}=require('../src/https-service.cjs');const out={'content-type':'application/json','content-length':r.raw.length};
 for(const [header,field]of Object.entries(headerMap))out[header]=r.meta[field];return out;}
module.exports={NOW,directory,make,row,request,headers,DiskStorageModel,fixture};
