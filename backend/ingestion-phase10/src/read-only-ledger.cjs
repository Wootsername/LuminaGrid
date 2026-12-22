'use strict';
const fs=require('node:fs'),{DatabaseSync,constants}=require('node:sqlite');
const {reject}=require('./errors.cjs');
const expected={
 devices:[['device_id','TEXT',1],['logical_node','TEXT',0],['sid','TEXT',0],['key_id','TEXT',0],['version','TEXT',0],['active','INTEGER',0]],
 requests:[['device_id','TEXT',1],['request_id','TEXT',2],['sid','TEXT',0],['reading_id','TEXT',0],['key_id','TEXT',0],['version','TEXT',0],['digest','TEXT',0],['body','TEXT',0],['state','TEXT',0],['owner','TEXT',0],['lease_until','INTEGER',0],['attempts','INTEGER',0],['next_at','INTEGER',0]],
 nonces:[['device_id','TEXT',1],['nonce','TEXT',2],['request_id','TEXT',0]]
};
function checkSchema(db){
 const objects=db.prepare("SELECT type,name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
 if(objects.length!==3||objects.some(o=>o.type!=='table'||!expected[o.name]))reject('ledger_incompatible');
 for(const [name,columns]of Object.entries(expected)){
  const found=db.prepare('PRAGMA table_info('+name+')').all().map(c=>[c.name,c.type.toUpperCase(),c.pk]);
  if(JSON.stringify(found)!==JSON.stringify(columns))reject('ledger_incompatible');
  const signatures=db.prepare('PRAGMA index_list('+name+')').all().filter(i=>i.unique).map(i=>db.prepare('PRAGMA index_info("'+i.name.replaceAll('"','""')+'")').all().map(v=>v.name).join(','));
  const needed=name==='devices'?['device_id','sid']:name==='requests'?['device_id,request_id','sid,reading_id']:['device_id,nonce'];
  if(needed.some(s=>!signatures.includes(s)))reject('ledger_incompatible');
 }
 if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')reject('ledger_incompatible');
}
function readAuthorizer(action,table,column,database,indirect){
 if(indirect||database&&database!=='main')return constants.SQLITE_DENY;
 if(action===constants.SQLITE_SELECT)return constants.SQLITE_OK;
 if(action===constants.SQLITE_READ&&['devices','requests'].includes(table))return constants.SQLITE_OK;
 return constants.SQLITE_DENY;
}
function openReadOnlyLedger(file,{scope='local-test'}={}){
 let db;
 try{
  const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())reject('ledger_unavailable');
  db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
  db.exec('PRAGMA query_only=ON;PRAGMA busy_timeout=5000;PRAGMA trusted_schema=OFF;');
  if(db.prepare('PRAGMA query_only').get().query_only!==1)reject('ledger_not_read_only');
  checkSchema(db);
  const version=db.prepare('SELECT sqlite_version() version').get().version;
  // SQLite documents a WAL-reset race fixed in3.51.3. Local read-only tests may
  // run the existing3.51.2; a future staging runtime must use a reviewed fix.
  const parts=version.split('.').map(Number);
  if(scope==='staging-review'&&(parts[0]<3||parts[0]===3&&(parts[1]<51||parts[1]===51&&parts[2]<3)))reject('sqlite_runtime_review_required');
  db.setAuthorizer(readAuthorizer);
  const device=db.prepare('SELECT device_id,logical_node,sid,key_id,version,active FROM devices WHERE device_id=?');
  const receipt=db.prepare('SELECT device_id,request_id,sid,reading_id,digest,body,state FROM requests WHERE device_id=? AND request_id=?');
  let closed=false;
  return Object.freeze({
   lookupDevice(id){if(closed)throw Error('ledger_closed');const r=device.get(id);return r?Object.freeze({...r}):null;},
   lookupReceipt(id,operation){if(closed)throw Error('ledger_closed');const r=receipt.get(id,operation);return r?Object.freeze({...r}):null;},
   close(){if(!closed){closed=true;db.close();}}
  });
 }catch(e){try{db?.close();}catch{}if(e.code&&e.message===e.code)throw e;reject('ledger_unavailable');}
}
module.exports={openReadOnlyLedger,readAuthorizer};
