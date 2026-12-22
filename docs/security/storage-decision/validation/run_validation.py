"""Architecture review experiments and preserved Phase7/8/10 regressions; no migration."""
from pathlib import Path
import subprocess,os,json,re,shutil,sys
p=Path(__file__).resolve().parent;root=p.parents[3]
env=os.environ.copy()
for name in ["DEBUG","NODE_OPTIONS","GOOGLE_APPLICATION_CREDENTIALS","FIREBASE_SERVICE_ACCOUNT","FIREBASE_DATABASE_URL","FIREBASE_TOKEN"]:env.pop(name,None)
env["CI"]="true";env["FIREBASE_CLI_DISABLE_USAGE_REPORTING"]="true"
env["PATH"]=r"C:\Program Files\Android\openjdk\jdk-21.0.8\bin"+os.pathsep+env.get("PATH","")
env["FIREBASE_EMULATORS_PATH"]=str(Path(env["TEMP"])/"LuminaGrid-Phase6-Emulators")
results=[]
def run(args,timeout=90):
 try:return subprocess.run(args,cwd=p,env=env,capture_output=True,text=True,timeout=timeout)
 except subprocess.TimeoutExpired:return subprocess.CompletedProcess(args,124,"TEST RUNNER TIMEOUT: not a passing test.","")
def record(name,r,scope):
 output=re.sub(r"\beyJ[A-Za-z0-9_.-]+","[SYNTHETIC TOKEN REDACTED]",r.stdout+r.stderr)
 output="\n".join(line for line in output.splitlines() if "Passing environment" not in line)
 (p/(name+"-output.txt")).write_text(output,encoding="utf-8")
 counts={k:int(v) for k,v in re.findall(r"# (tests|pass|fail|skipped) (\d+)",output)}
 item={"suite":name,"exit_code":r.returncode,"tests":counts.get("tests"),"passed":counts.get("pass"),"failed":counts.get("fail"),"skipped":counts.get("skipped",0),"scope":scope}
 results.append(item);print(json.dumps(item),flush=True)
 if r.returncode:print("\n".join(output.splitlines()[-45:]),flush=True)
if "--experiments-only" in sys.argv:
 previous=json.loads((p/"test-results.json").read_text())
 results=[v for v in previous["suites"] if v["suite"]!="storage_experiments"]
 env["NODE_OPTIONS"]='--require "'+(p/"preload.cjs").as_posix()+'"'
else:
 subprocess.run(["python",str(p/"prepare_tls.py")],check=True,env=env)
 subprocess.run(["python",str(p/"prepare_regression_tls.py")],check=True,env=env)
 env["NODE_OPTIONS"]='--require "'+(p/"preload.cjs").as_posix()+'"'
 record("phase10_receipt",run(["node","--test","--test-reporter=tap",str(root/"backend/ingestion-phase10/test/phase10.test.cjs")]),"Actual localhost TLS1.2/TLS1.3, synthetic HMAC, read-only SQLite, child process, lock and shutdown")
 if "--phase10-only" not in sys.argv:
  env["NODE_OPTIONS"]='--require "'+(p/"preload.cjs").as_posix()+'"'
  for name,file,scope in [
   ("phase7_protocol",root/"backend/ingestion-phase7/test/unit.test.cjs","Original protocol, disk model, failure and worker-contract tests"),
   ("phase7_https",root/"backend/ingestion-phase7/test/https.test.cjs","Actual original localhost HTTPS with new temporary certificate"),
   ("phase8_policy",root/"backend/ingestion-phase8/test/controller.test.cjs","Original policy and concurrency")]:
   record(name,run(["node","--test","--test-reporter=tap",str(file)]),scope)
  for number,port,hub,log,file in [(7,19100,14410,14510,"emulator.test.cjs"),(8,19200,14420,14520,"e2e.test.cjs")]:
   candidate=p/("phase"+str(number)+"-candidate.rules.json")
   shutil.copyfile(root/"backend/ingestion-phase7/rules/staging-ingress.rules.json",candidate)
   config={"database":{"rules":candidate.name},"emulators":{"database":{"host":"127.0.0.1","port":port},"hub":{"host":"127.0.0.1","port":hub},"logging":{"host":"127.0.0.1","port":log},"ui":{"enabled":False},"singleProjectMode":True}}
   configfile=p/("phase"+str(number)+".emulator.json");configfile.write_text(json.dumps(config,indent=2)+"\n")
   testfile=root/("backend/ingestion-phase"+str(number)+"/test/"+file)
   command='node --test --test-reporter=tap "'+str(testfile)+'"'
   args=["node",str(root/"backend/ingestion-phase7/node_modules/firebase-tools/lib/bin/firebase.js"),"emulators:exec","--only","database","--project","demo-luminagrid-phase"+str(number),"--config",str(configfile),command]
   record("phase"+str(number)+"_emulator",run(args,180),"Actual local RTDB Rules/REST"+(" + real HTTPS/native receipt integration" if number==8 else " + process-kill recovery"))
   for name in ["firebase-debug.log","database-debug.log"]:
    f=p/name
    if f.exists():f.write_text("Local emulator debug omitted; see Phase10 sanitized suite outputs.\n")
  native=json.loads((root/"backend/ingestion-phase8/validation/native-fixture.json").read_text())["executable"]
  r=run([native],30);m=re.search(r"NATIVE TOTAL: (\d+) passed, (\d+) failed",r.stdout)
  (p/"phase8_native-output.txt").write_text(r.stdout+r.stderr)
  results.append({"suite":"phase8_native","exit_code":r.returncode,"tests":int(m[1])+int(m[2]) if m else None,"passed":int(m[1]) if m else None,"failed":int(m[2]) if m else None,"skipped":0,"scope":"Existing native C++ signing/parser/journal/mocked transport binary; no ESP32 hardware"})
config={"database":{"rules":"lab.rules.json"},"emulators":{"database":{"host":"127.0.0.1","port":19300},"hub":{"host":"127.0.0.1","port":14430},"logging":{"host":"127.0.0.1","port":14530},"ui":{"enabled":False},"singleProjectMode":True}}
labfile=p/"lab.emulator.json";labfile.write_text(json.dumps(config,indent=2)+"\n")
cmd='node --test --test-reporter=tap "'+str(p/"experiments.test.cjs")+'"'
args=["node",str(root/"backend/ingestion-phase7/node_modules/firebase-tools/lib/bin/firebase.js"),"emulators:exec","--only","database","--project","demo-luminagrid-storage-review","--config",str(labfile),cmd]
record("storage_experiments",run(args,180),"New isolated local RTDB ETags, SDK transactions, conditional Rules, durable CAS model, child kills and original SQLite revocation boundaries")
for name in ["firebase-debug.log","database-debug.log"]:
 f=p/name
 if f.exists():f.write_text("Local emulator debug omitted; see sanitized architecture suite outputs.\n")
version=run(["node","-e","const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(':memory:');console.log(JSON.stringify({node:process.versions.node,sqlite:d.prepare('SELECT sqlite_version() v').get().v}));d.close()"])
runtime=json.loads(version.stdout.strip())
summary={"scope":"Architecture review only; no migration","suites":results,"runtime":runtime,"passed":sum(x["passed"] or 0 for x in results),"failed":sum(x["failed"] or 0 for x in results),"skipped":sum(x["skipped"] for x in results),"all_passed":all(x["exit_code"]==0 and x["tests"] is not None and x["failed"]==0 for x in results),"cloud_tests":"NOT VERIFIED","hardware_tests":"NOT PERFORMED","live_database_operations":0,"prior_source_or_validation_outputs_modified":"Checked separately by preservation verifier"}
(p/("phase10-results.json" if "--phase10-only" in sys.argv else "test-results.json")).write_text(json.dumps(summary,indent=2)+"\n")
print(json.dumps(summary,indent=2),flush=True)
raise SystemExit(not summary["all_passed"])
