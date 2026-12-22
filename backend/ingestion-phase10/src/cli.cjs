'use strict';
const path=require('node:path'),{readConfig}=require('./config.cjs'),{startReceiptOnly}=require('./bootstrap.cjs');
async function main(args=process.argv.slice(2)){
 if(args.length!==3||args[0]!=='--config'||args[2]!=='--synthetic-local')throw Error('explicit_local_configuration_required');
 const config=readConfig(path.resolve(args[1]));
 if(config.scope!=='local-test')throw Error('protected_provider_integration_required');
 // This module is never imported by the protected programmatic bootstrap.
 const {createSyntheticProvider}=require('../fixtures/synthetic-provider.cjs');
 const {provider}=createSyntheticProvider();
 const service=await startReceiptOnly({config,provider,logger:event=>process.stdout.write(JSON.stringify(event)+'\n')});
 process.stdout.write('{"event":"receipt_bootstrap_ready","mode":"receipt-only","scope":"localhost-offline"}\n');
 const stop=async()=>{try{await service.stop();process.stdout.write('{"event":"receipt_bootstrap_stopped"}\n');}catch{process.stderr.write('{"event":"receipt_shutdown_failed"}\n');process.exitCode=1;}};
 process.once('SIGINT',()=>void stop());process.once('SIGTERM',()=>void stop());
 return service;
}
if(require.main===module)main().catch(()=>{process.stderr.write('{"event":"receipt_bootstrap_rejected"}\n');process.exitCode=2;});
module.exports={main};
