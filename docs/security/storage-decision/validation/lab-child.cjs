'use strict';
// Deliberately interrupt only this synthetic localhost experiment process.
const m=require('./lab-model.cjs');
(async()=>{
 const r=m.request({n:1}),stage=process.argv[2];
 await m.admit('1',r);
 await m.project('1',r.meta.requestId,{hook:async at=>{if(at===stage){process.send('checkpoint');await new Promise(()=>{});}}});
 process.exitCode=2;
})().catch(()=>{process.send?.('failed');process.exitCode=2;});
