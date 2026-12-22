'use strict';
const fs=require('node:fs'),path=require('node:path'),root=path.resolve(__dirname,'../../../..');
const old=JSON.parse(fs.readFileSync(path.join(__dirname,'tls-fixtures.json'),'utf8'));
const ten=JSON.parse(fs.readFileSync(path.join(__dirname,'tls-fixture.json'),'utf8'));
for(const n of [7,8,10]){
 const file=require.resolve(path.join(root,'backend/ingestion-phase'+n+'/validation/tls-fixture.json'));
 require.cache[file]={id:file,filename:file,loaded:true,exports:n===10?ten:old['phase'+n]};
}
