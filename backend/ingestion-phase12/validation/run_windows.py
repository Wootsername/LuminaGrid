"""Run unchanged Phase7-10 suites with the verified isolated Windows binary."""
from pathlib import Path
import subprocess,os,json,re,shutil,sys
p=Path(__file__).resolve().parent;root=p.parents[2]
env=os.environ.copy()
for name in ["DEBUG","NODE_OPTIONS","NODE_ENV","NODE_COMPILE_CACHE","FIREBASE_DATABASE_EMULATOR_HOST","FIREBASE_AUTH_EMULATOR_HOST","GOOGLE_APPLICATION_CREDENTIALS","FIREBASE_SERVICE_ACCOUNT","FIREBASE_DATABASE_URL","FIREBASE_TOKEN"]:env.pop(name,None)
env["CI"]="true";env["FIREBASE_CLI_DISABLE_USAGE_REPORTING"]="true"
env["PATH"]=r"C:\Program Files\Android\openjdk\jdk-21.0.8\bin"+os.pathsep+env.get("PATH","")
env["FIREBASE_EMULATORS_PATH"]=str(Path(env["TEMP"])/"LuminaGrid-Phase6-Emulators")
pin=json.loads((root/"backend/ingestion-phase11/runtime-pin.json").read_text())
from hashlib import sha256
node=Path(os.environ["LOCALAPPDATA"])/"Temp/LuminaGrid-Phase11-Node-24.22.3/node.exe"
if sha256(node.read_bytes()).hexdigest()!=pin["windows_x64"]["sha256"]:raise RuntimeError("Pinned Windows binary checksum mismatch")
env["PATH"]=str(node.parent)+os.pathsep+env["PATH"]
env["NODE_DISABLE_COMPILE_CACHE"]="1"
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
probe="console.log(JSON.stringify(require(process.argv[1]).preflight(process.execPath)))"
version=run([str(node),"-e",probe,str(p.parent/"src/runtime.cjs")])
global_node=shutil.which("node")
old_version=subprocess.check_output([global_node,"--version"],text=True).strip()
if old_version=="v24.14.0":
 r=run([global_node,"-e",probe,str(p.parent/"src/runtime.cjs")])
 if r.returncode==0 or "runtime_preflight_rejected" not in r.stderr:raise RuntimeError("Old runtime was not rejected")
 (p/"old-runtime-rejected.json").write_text(json.dumps({"node":old_version,"refused":True,"exit_code":r.returncode},indent=2)+"\n")

if version.returncode:raise RuntimeError("Pinned runtime API probe failed")
runtime=json.loads(version.stdout)
(p/"windows-runtime.json").write_text(json.dumps(runtime,indent=2)+"\n")
if "--rerun-phase12" in sys.argv:
 previous=json.loads((p/"test-results.json").read_text())
 results=[suite for suite in previous["suites"] if suite["suite"]!="phase12_protected_receipt"]
 env["NODE_OPTIONS"]='--require "'+(p/"preload.cjs").as_posix()+'"'
 record("phase12_protected_receipt",run([str(node),"--test","--test-reporter=tap",str(p.parent/"test/protected-receipt.test.cjs")]),"Final Phase12 integration cases")
elif "--retry-phase7-protocol" in sys.argv:
 previous=json.loads((p/"test-results.json").read_text())
 results=[suite for suite in previous["suites"] if suite["suite"]!="phase7_protocol"]
 record("phase7_protocol",run([str(node),"--test","--test-reporter=tap",str(root/"backend/ingestion-phase7/test/unit.test.cjs")]),"Separate rerun of original protocol and durability suite after one competing-child failure")
else:
 subprocess.run(["python",str(p/"prepare_tls.py")],check=True,env=env)
 subprocess.run(["python",str(p/"prepare_regression_tls.py")],check=True,env=env)
 env["NODE_OPTIONS"]='--require "'+(p/"preload.cjs").as_posix()+'"'
 record("phase10_receipt",run([str(node),"--test","--test-reporter=tap",str(root/"backend/ingestion-phase10/test/phase10.test.cjs")]),"Actual localhost TLS1.2/TLS1.3, synthetic HMAC, read-only SQLite, child process, lock and shutdown")
 if "--focused-only" not in sys.argv:
  env["NODE_OPTIONS"]='--require "'+(p/"preload.cjs").as_posix()+'"'
  for name,file,scope in [
   ("phase9_readiness",root/"docs/security/phase9/validation/readiness.test.cjs","Unchanged Phase9 security and token-model tests"),
   ("phase7_protocol",root/"backend/ingestion-phase7/test/unit.test.cjs","Original protocol, disk model, failure and worker-contract tests"),
   ("phase7_https",root/"backend/ingestion-phase7/test/https.test.cjs","Actual original localhost HTTPS with new temporary certificate"),
   ("phase8_policy",root/"backend/ingestion-phase8/test/controller.test.cjs","Original policy and concurrency")]:
   record(name,run([str(node),"--test","--test-reporter=tap",str(file)]),scope)
  for number,port,hub,log,file in [(7,19100,14410,14510,"emulator.test.cjs"),(8,19200,14420,14520,"e2e.test.cjs")]:
   candidate=p/("phase"+str(number)+"-candidate.rules.json")
   shutil.copyfile(root/"backend/ingestion-phase7/rules/staging-ingress.rules.json",candidate)
   config={"database":{"rules":candidate.name},"emulators":{"database":{"host":"127.0.0.1","port":port},"hub":{"host":"127.0.0.1","port":hub},"logging":{"host":"127.0.0.1","port":log},"ui":{"enabled":False},"singleProjectMode":True}}
   configfile=p/("phase"+str(number)+".emulator.json");configfile.write_text(json.dumps(config,indent=2)+"\n")
   testfile=root/("backend/ingestion-phase"+str(number)+"/test/"+file)
   command='node --test --test-reporter=tap "'+str(testfile)+'"'
   args=[str(node),str(root/"backend/ingestion-phase7/node_modules/firebase-tools/lib/bin/firebase.js"),"emulators:exec","--only","database","--project","demo-luminagrid-phase"+str(number),"--config",str(configfile),command]
   record("phase"+str(number)+"_emulator",run(args,180),"Actual local RTDB Rules/REST"+(" + real HTTPS/native receipt integration" if number==8 else " + process-kill recovery"))
   for name in ["firebase-debug.log","database-debug.log"]:
    f=p/name
    if f.exists():f.write_text("Local emulator debug omitted; see Phase12 sanitized suite outputs.\n")
  native=json.loads((root/"backend/ingestion-phase8/validation/native-fixture.json").read_text())["executable"]
  r=run([native],30);m=re.search(r"NATIVE TOTAL: (\d+) passed, (\d+) failed",r.stdout)
  (p/"phase8_native-output.txt").write_text(r.stdout+r.stderr)
  results.append({"suite":"phase8_native","exit_code":r.returncode,"tests":int(m[1])+int(m[2]) if m else None,"passed":int(m[1]) if m else None,"failed":int(m[2]) if m else None,"skipped":0,"scope":"Existing native C++ signing/parser/journal/mocked transport binary; no ESP32 hardware"})
 record("phase11_durability",run([str(node),"--test","--test-reporter=tap",str(root/"backend/ingestion-phase11/test/durability.test.cjs")]),"Disposable SQLite WAL, crash, backup, rollback seal and failure tests")
 record("phase12_protected_receipt",run([str(node),"--test","--test-reporter=tap",str(p.parent/"test/protected-receipt.test.cjs")]),"New signed approval, protected credential, HTTPS, rejection and process lifecycle integration")
summary={"scope":"Phase12 candidate Windows validation","suites":results,"runtime":runtime,"passed":sum(x["passed"] or 0 for x in results),"failed":sum(x["failed"] or 0 for x in results),"skipped":sum(x["skipped"] for x in results),"all_passed":all(x["exit_code"]==0 and x["tests"] is not None and x["failed"]==0 for x in results),"cloud_tests":"NOT VERIFIED","hardware_tests":"NOT PERFORMED","live_database_operations":0,"prior_source_or_validation_outputs_modified":"Checked separately by preservation verifier"}
(p/("focused-results.json" if "--focused-only" in sys.argv else "test-results.json")).write_text(json.dumps(summary,indent=2)+"\n")
print(json.dumps(summary,indent=2),flush=True)
raise SystemExit(not summary["all_passed"])
