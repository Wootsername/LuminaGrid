'use strict';
let outboundCalls=0;
const denied=()=>{outboundCalls++;throw Error('outbound_disabled_in_test');};
global.fetch=denied;require('node:net').connect=denied;require('node:net').createConnection=denied;
require('node:tls').connect=denied;require('node:http').request=denied;require('node:https').request=denied;
const fs=require('node:fs'),{startReceiptOnly}=require('../src/bootstrap.cjs');
const {createSyntheticProvider}=require('../fixtures/synthetic-provider.cjs');
const config=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
startReceiptOnly({config,provider:createSyntheticProvider().provider,clock:()=>Date.parse('2026-11-18T00:00:00.000Z'),logger:event=>process.stdout.write(JSON.stringify(event)+'\n')}).then(service=>{
 const forbidden=Object.keys(require.cache).some(name=>/firebase-adapter|firebase-admin|[\\/]ingestion-phase7[\\/]src[\\/](engine|ledger)\.cjs|fault-worker|energy-worker|[\\/]node_modules[\\/](@firebase|firebase)/.test(name));
 process.send({ready:true,port:service.address().port,forbiddenModulesLoaded:forbidden,policy:service.policy});
 process.once('message',async message=>{if(message==='stop'){await service.stop();process.send({stopped:true,outboundCalls});process.disconnect();}});
}).catch(()=>{process.send({failed:true});process.disconnect();process.exitCode=2;});
