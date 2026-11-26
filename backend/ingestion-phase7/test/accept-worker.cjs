'use strict';
const {make,row,request}=require('./helpers.cjs');
const f=make({dir:process.argv[2]});
const r=request({sample:row(1,1),requestId:'1'.padStart(32,'0'),nonce:'2'.padStart(32,'0')});
f.engine.submit(r.meta,r.raw,{defer:true}).then(result=>{f.close();process.stdout.write(String(result.status));});
