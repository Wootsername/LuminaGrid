'use strict';
// Test-process-only fixture substitution. No source file or original JSON is rewritten.
const path=require('node:path'),fs=require('node:fs');
const root=path.resolve(__dirname,'../../../..'),fixtures=JSON.parse(fs.readFileSync(path.join(__dirname,'tls-fixtures.json'),'utf8'));
for(const n of [7,8]){
 const file=path.join(root,'backend/ingestion-phase'+n+'/validation/tls-fixture.json');
 const filename=require.resolve(file);require.cache[filename]={id:filename,filename,loaded:true,exports:fixtures['phase'+n]};
}
