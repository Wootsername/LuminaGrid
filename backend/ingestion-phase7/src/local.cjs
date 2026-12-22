'use strict';
// Explicit synthetic localhost launcher only. No production credential loader.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Ledger}=require('./ledger.cjs'),{Engine}=require('./engine.cjs');
const {createIngestionServer,listenLocal}=require('./https-service.cjs');
const {createRestrictedFirebaseAdapter}=require('./firebase-adapter.cjs');
const fixture=require('../fixtures/synthetic.cjs');
async function main(args=process.argv.slice(2)){
 if(args.length!==7||args[0]!=='--synthetic-emulator'||args[1]!=='--ledger'||args[3]!=='--cert'||args[5]!=='--key')throw Error('Explicit synthetic-emulator, ledger and TLS fixture arguments required');
 if(process.env.FIREBASE_DATABASE_EMULATOR_HOST!=='127.0.0.1:19100')throw Error('Expected localhost demo emulator only');
 if(['FIREBASE_SERVICE_ACCOUNT','GOOGLE_APPLICATION_CREDENTIALS','FIREBASE_DATABASE_URL'].some(n=>process.env[n]))throw Error('Production credential environment forbidden');
 const ledgerFile=path.resolve(args[2]),relative=path.relative(os.tmpdir(),ledgerFile);
 if(relative.startsWith('..')||path.isAbsolute(relative)||!relative.startsWith('LuminaGrid-Phase7-')||path.basename(ledgerFile)!=='ledger.sqlite')throw Error('Use an explicit Phase7 temporary ledger');
 const {createMockUserToken}=require('@firebase/util');
 const ledger=new Ledger(ledgerFile);fixture.provision(ledger);
 const storage=createRestrictedFirebaseAdapter({origin:'http://127.0.0.1:19100',namespace:'demo-luminagrid-phase7',
  getIdToken:()=>createMockUserToken({sub:'phase7-ingress',service:'telemetry-ingress',environment:'phase7-staging'},'demo-luminagrid-phase7')});
 const engine=new Engine({ledger,secrets:fixture.syntheticSecrets(),storage});
 const server=createIngestionServer({key:fs.readFileSync(args[6]),cert:fs.readFileSync(args[4]),engine,
  logger:event=>process.stdout.write(JSON.stringify(event)+'\n')});
 const bound=await listenLocal(server);
 process.stdout.write(JSON.stringify({event:'synthetic_localhost_only',port:bound.port})+'\n');
 let stopping=false,timer,finish,loopDone=new Promise(r=>{finish=r;});
 async function pass(){
  try{await engine.recoverPending();}catch{process.stdout.write('{"event":"recovery_error"}\n');}
  if(stopping){finish();return;}timer=setTimeout(pass,2000);
 }
 void pass();
 async function stop(){
  if(stopping)return;stopping=true;
  if(timer){clearTimeout(timer);finish();}
  await new Promise(resolve=>server.close(resolve));
  await loopDone;await engine.waitIdle();ledger.close();
 }
 process.once('SIGINT',()=>void stop());process.once('SIGTERM',()=>void stop());
 return {server,engine,stop};
}
if(require.main===module)main().catch(()=>{process.stderr.write('Phase7 local startup rejected or failed; inspect documented local configuration.\n');process.exitCode=2;});
module.exports={main};
