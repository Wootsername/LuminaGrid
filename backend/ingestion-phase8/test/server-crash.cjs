'use strict';
const {setup,NOW}=require('./e2e-helpers.cjs');
setup({dir:process.argv[2],clock:()=>NOW,hook:stage=>{if(stage==='after_reading'){process.send('crash_ready');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);}}}).then(f=>process.send({port:f.port})).catch(()=>process.exitCode=2);
