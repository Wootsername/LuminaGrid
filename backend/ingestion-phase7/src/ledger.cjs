'use strict';
const {DatabaseSync}=require('node:sqlite');
const {randomUUID}=require('node:crypto');
const {deny}=require('./protocol.cjs');
class Ledger {
 constructor(file,{hook=()=>{}}={}){
  if(!file||file===':memory:')throw Error('A durable SQLite file is required');
  this.hook=hook;this.db=new DatabaseSync(file);
  this.db.exec('PRAGMA busy_timeout=5000;');
  this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
  this.db.exec('CREATE TABLE IF NOT EXISTS devices(device_id TEXT PRIMARY KEY,logical_node TEXT NOT NULL,sid TEXT NOT NULL UNIQUE,key_id TEXT NOT NULL,version TEXT NOT NULL,active INTEGER NOT NULL);'+
   'CREATE TABLE IF NOT EXISTS requests(device_id TEXT NOT NULL,request_id TEXT NOT NULL,sid TEXT NOT NULL,reading_id TEXT NOT NULL,key_id TEXT NOT NULL,version TEXT NOT NULL,digest TEXT NOT NULL,body TEXT NOT NULL,state TEXT NOT NULL,owner TEXT,lease_until INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(device_id,request_id),UNIQUE(sid,reading_id));'+
   'CREATE TABLE IF NOT EXISTS nonces(device_id TEXT NOT NULL,nonce TEXT NOT NULL,request_id TEXT NOT NULL,PRIMARY KEY(device_id,nonce));');
 }
 tx(fn){this.db.exec('BEGIN IMMEDIATE');try{const r=fn();this.db.exec('COMMIT');return r;}catch(e){try{this.db.exec('ROLLBACK');}catch{}throw e;}}
 provision({deviceId,logicalNode,sid,keyId,version='1'}){
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)||!/^node[0-9]{3}$/.test(logicalNode)||!/^[1-9][0-9]{0,5}$/.test(sid)||!/^[A-Za-z0-9_-]{1,64}$/.test(keyId)||!/^[1-9][0-9]{0,8}$/.test(version))throw Error('Invalid provisioning metadata');
  this.tx(()=>this.db.prepare('INSERT INTO devices VALUES(?,?,?,?,?,1)').run(deviceId,logicalNode,sid,keyId,version));
 }
 device(id){return this.db.prepare('SELECT * FROM devices WHERE device_id=?').get(id);}
 revoke(id){this.tx(()=>this.db.prepare('UPDATE devices SET active=0 WHERE device_id=?').run(id));}
 rotate(id,keyId,version){if(!/^[A-Za-z0-9_-]{1,64}$/.test(keyId)||!/^[1-9][0-9]{0,8}$/.test(version))throw Error('Invalid key metadata');this.tx(()=>{const d=this.device(id);if(!d||Number(version)<=Number(d.version))throw Error('Rotation must advance version');this.db.prepare('UPDATE devices SET key_id=?,version=? WHERE device_id=?').run(keyId,version,id);});}
 recover(id,keyId,version){
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(keyId)||!/^[1-9][0-9]{0,8}$/.test(version))throw Error('Invalid recovery metadata');
  this.tx(()=>{const d=this.device(id);if(!d||d.active!==0||Number(version)<=Number(d.version))throw Error('Recovery requires revoked identity and newer version');
   this.db.prepare('UPDATE devices SET key_id=?,version=?,active=1 WHERE device_id=?').run(keyId,version,id);});
 }
 request(deviceId,id){return this.db.prepare('SELECT * FROM requests WHERE device_id=? AND request_id=?').get(deviceId,id);}
 active(record){const d=this.device(record.device_id);return !!d&&d.active===1&&d.sid===record.sid&&d.key_id===record.key_id&&d.version===record.version;}
 accept(m,p,identity,now){
  return this.tx(()=>{
   const d=this.device(m.deviceId);
   if(!d||d.active!==1||d.key_id!==m.keyId||d.version!==m.version||d.sid!==identity.sid)deny('authentication_failed',401);
   if(p.row.streetlight_id!==Number(d.sid))deny('cross_node_denied',403);
   const previous=this.request(m.deviceId,m.requestId);
   if(previous){if(previous.digest!==p.digest||previous.sid!==d.sid)deny('idempotency_conflict',409);return previous;}
   const {utc}=require('./protocol.cjs');const authTime=utc(m.timestamp),sampleTime=utc(p.row.timestamp);
   if(authTime>now+15000||now-authTime>120000||sampleTime>now+15000||now-sampleTime>90000)deny('stale_timestamp',422);
   if(this.db.prepare('SELECT 1 FROM nonces WHERE device_id=? AND nonce=?').get(m.deviceId,m.nonce))deny('replay_denied',409);
   if(this.db.prepare("SELECT count(*) AS n FROM requests WHERE device_id=? AND state IN ('PENDING','INFLIGHT')").get(m.deviceId).n>=64)deny('queue_full',429);
   if(this.db.prepare('SELECT 1 FROM requests WHERE sid=? AND reading_id=?').get(d.sid,p.row.reading_id))deny('reading_conflict',409);
   this.db.prepare('INSERT INTO nonces VALUES(?,?,?)').run(m.deviceId,m.nonce,m.requestId);
   this.db.prepare("INSERT INTO requests(device_id,request_id,sid,reading_id,key_id,version,digest,body,state) VALUES(?,?,?,?,?,?,?,?,'PENDING')").run(m.deviceId,m.requestId,d.sid,p.row.reading_id,m.keyId,m.version,p.digest,p.body);
   this.hook('before_accept_commit');return this.request(m.deviceId,m.requestId);
  });
 }
 claim(deviceId,id,now){
  return this.tx(()=>{
   const r=this.request(deviceId,id);if(!r||r.state==='COMPLETE'||r.state==='CONFLICT'||r.state==='REVOKED'||r.next_at>now||r.state==='INFLIGHT'&&r.lease_until>now)return null;
   if(!this.active(r)){this.db.prepare("UPDATE requests SET state='REVOKED' WHERE device_id=? AND request_id=?").run(deviceId,id);return null;}
   const owner=randomUUID();
   this.db.prepare("UPDATE requests SET state='INFLIGHT',owner=?,lease_until=?,attempts=attempts+1 WHERE device_id=? AND request_id=?").run(owner,now+120000,deviceId,id);
   return this.request(deviceId,id);
  });
 }
 complete(r){return this.tx(()=>{if(!this.active(r))deny('revoked_during_delivery',403);
  const n=this.db.prepare("UPDATE requests SET state='COMPLETE',owner=NULL,lease_until=0 WHERE device_id=? AND request_id=? AND owner=? AND state='INFLIGHT'").run(r.device_id,r.request_id,r.owner).changes;
  if(n!==1)throw Error('Lease not owned');this.hook('before_complete_commit');return true;});}
 retry(r,now,terminal=false){this.tx(()=>{this.db.prepare("UPDATE requests SET state=?,owner=NULL,lease_until=0,next_at=? WHERE device_id=? AND request_id=? AND owner=? AND state='INFLIGHT'").run(terminal?'CONFLICT':'PENDING',now+Math.min(60000,1000*2**Math.min(6,r.attempts)),r.device_id,r.request_id,r.owner);});}
 pending(now,limit=64){return this.db.prepare("SELECT device_id,request_id FROM requests WHERE (state='PENDING' OR (state='INFLIGHT' AND lease_until<=?)) AND next_at<=? ORDER BY rowid LIMIT ?").all(now,now,limit);}
 close(){this.db.close();}
}
module.exports={Ledger};
