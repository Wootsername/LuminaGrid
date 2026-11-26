'use strict';
const {make,row,request}=require('./helpers.cjs');
const [dir,stage]=process.argv.slice(2);
const crash=s=>{if(s===stage)process.exit(23);};
const f=make({dir,hook:crash,ledgerHook:crash});
const r=request({sample:row(1,1),requestId:'1'.padStart(32,'0'),nonce:'2'.padStart(32,'0')});
f.engine.submit(r.meta,r.raw).then(()=>process.exit(24)).catch(()=>process.exit(25));
