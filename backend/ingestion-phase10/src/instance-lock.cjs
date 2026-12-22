'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{randomUUID,createHash}=require('node:crypto');
const {reject}=require('./errors.cjs');
function expectedInstanceLockPath(ledgerPath,scope='local-test'){
 const stat=fs.lstatSync(ledgerPath);if(!stat.isFile()||stat.isSymbolicLink())reject('ledger_unavailable');
 const identity=String(stat.dev)+':'+String(stat.ino);
 const name=createHash('sha256').update(identity).digest('hex')+'.lock';
 const dir=scope==='local-test'?path.join(os.tmpdir(),'LuminaGrid-Phase10-locks'):'/run/luminagrid-receipt';
 return path.join(dir,name);
}
function prepareInstanceLockPath(ledgerPath,file,scope='local-test'){
 let expected;try{expected=expectedInstanceLockPath(ledgerPath,scope);}catch{reject('ledger_unavailable');}
 if(path.resolve(file)!==expected)reject('ledger_lock_binding_invalid');
 const dir=path.dirname(expected);
 if(scope==='local-test'&&!fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700});
 const stat=fs.lstatSync(dir);if(!stat.isDirectory()||stat.isSymbolicLink())reject('instance_lock_unavailable');
}
function acquireInstanceLock(file){
 let fd,stat;const token=randomUUID();
 try{fd=fs.openSync(file,'wx',0o600);stat=fs.fstatSync(fd);fs.writeFileSync(fd,JSON.stringify({pid:process.pid,token})+'\n');fs.fsyncSync(fd);}
 catch{if(fd!==undefined){try{fs.closeSync(fd);}catch{}try{fs.unlinkSync(file);}catch{}}reject('instance_lock_unavailable');}
 let released=false;
 return Object.freeze({release(){
  if(released)return;released=true;
  try{const current=fs.lstatSync(file);if(current.isFile()&&current.ino===stat.ino&&current.dev===stat.dev){const content=JSON.parse(fs.readFileSync(file,'utf8'));if(content.token===token)fs.unlinkSync(file);}}
  finally{fs.closeSync(fd);}
 }});
}
module.exports={acquireInstanceLock,expectedInstanceLockPath,prepareInstanceLockPath};
