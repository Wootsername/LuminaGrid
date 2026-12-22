'use strict';
// Reviewed preparation helper only; never auto-starts a listener/provisions a device.
const path=require('node:path'),fs=require('node:fs'),{DatabaseSync}=require('node:sqlite');
const root=path.resolve(__dirname,'../../../..'),{Engine}=require(path.join(root,'backend/ingestion-phase7/src/engine.cjs'));
function openReadOnlyReceiptEngine(file,{secrets,clock=Date.now}){
 if(!secrets||typeof secrets.get!=='function')throw Error('Explicit secret provider required');
 let db;try{
  if(!fs.statSync(file).isFile())throw Error();
  db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA query_only=ON;PRAGMA busy_timeout=5000;');
  const device=db.prepare('SELECT * FROM devices WHERE device_id=?'),request=db.prepare('SELECT * FROM requests WHERE device_id=? AND request_id=?');
  const ledger=Object.freeze({device:id=>device.get(id),request:(id,operation)=>request.get(id,operation),pending:()=>[]});
  const storage=Object.freeze({ensureReading(){throw Error('dispatch_disabled');},ensureHeartbeat(){throw Error('dispatch_disabled');}});
  const engine=new Engine({ledger,secrets,storage,clock});
  return {engine,async close(){await engine.waitIdle();db.close();},readOnly:true};
 }catch{try{db?.close();}catch{}throw Error('receipt_store_unavailable');}
}
module.exports={openReadOnlyReceiptEngine};
