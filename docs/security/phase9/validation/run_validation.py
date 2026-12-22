"""Rerun immutable Phase7/8 tests; all new outputs/config are Phase9-local."""
from pathlib import Path
import subprocess,os,json,re,shutil
p=Path(__file__).resolve().parent;root=p.parents[3]
subprocess.run(["python",str(p/"prepare_tls.py")],check=True)
env=os.environ.copy()
for name in ["DEBUG","GOOGLE_APPLICATION_CREDENTIALS","FIREBASE_SERVICE_ACCOUNT","FIREBASE_DATABASE_URL","FIREBASE_TOKEN"]:env.pop(name,None)
env["NODE_OPTIONS"]='--require "'+(p/"preload.cjs").as_posix()+'"'
env["CI"]="true";env["FIREBASE_CLI_DISABLE_USAGE_REPORTING"]="true"
env["PATH"]=r"C:\Program Files\Android\openjdk\jdk-21.0.8\bin"+os.pathsep+env.get("PATH","")
env["FIREBASE_EMULATORS_PATH"]=str(Path(env["TEMP"])/"LuminaGrid-Phase6-Emulators")
results=[]
def record(name,r,scope,pattern=r"# (tests|pass|fail|skipped) (\d+)"):
 output=re.sub(r"\beyJ[A-Za-z0-9_.-]+","[SYNTHETIC TOKEN REDACTED]",r.stdout+r.stderr)
 output="\n".join(line for line in output.splitlines() if "Passing environment" not in line)
 (p/(name+"-output.txt")).write_text(output,encoding="utf-8")
 counts={k:int(v) for k,v in re.findall(pattern,output)}
 item={"suite":name,"exit_code":r.returncode,"tests":counts.get("tests"),"passed":counts.get("pass"),"failed":counts.get("fail"),"skipped":counts.get("skipped",0),"scope":scope}
 results.append(item);print(json.dumps(item),flush=True)
 if r.returncode:print("\n".join(output.splitlines()[-65:]),flush=True)
for name,file,scope in [
 ("phase9_readiness",p/"readiness.test.cjs","Offline configuration/token model and original receipt policy with temporary disk storage"),
 ("phase7_protocol",root/"backend/ingestion-phase7/test/unit.test.cjs","Original protocol, disk model, process failure and worker-contract tests"),
 ("phase7_https",root/"backend/ingestion-phase7/test/https.test.cjs","Actual verified localhost HTTPS; fresh Phase9-only certificate fixture"),
 ("phase8_policy",root/"backend/ingestion-phase8/test/controller.test.cjs","Original receipt-only/concurrency policy tests")]:
 r=subprocess.run(["node","--test","--test-reporter=tap",str(file)],cwd=p,env=env,capture_output=True,text=True,timeout=90);record(name,r,scope)
for number,port,hub,log,file in [(7,19100,14410,14510,"emulator.test.cjs"),(8,19200,14420,14520,"e2e.test.cjs")]:
 candidate=p/("phase"+str(number)+"-candidate.rules.json")
 shutil.copyfile(root/"backend/ingestion-phase7/rules/staging-ingress.rules.json",candidate)
 config={"database":{"rules":candidate.name},"emulators":{"database":{"host":"127.0.0.1","port":port},"hub":{"host":"127.0.0.1","port":hub},"logging":{"host":"127.0.0.1","port":log},"ui":{"enabled":False},"singleProjectMode":True}}
 configfile=p/("phase"+str(number)+".emulator.json");configfile.write_text(json.dumps(config,indent=2)+"\n")
 testfile=root/("backend/ingestion-phase"+str(number)+"/test/"+file)
 command='node --test --test-reporter=tap "'+str(testfile)+'"'
 args=["node",str(root/"backend/ingestion-phase7/node_modules/firebase-tools/lib/bin/firebase.js"),"emulators:exec","--only","database","--project","demo-luminagrid-phase"+str(number),"--config",str(configfile),command]
 r=subprocess.run(args,cwd=p,env=env,capture_output=True,text=True,timeout=180)
 record("phase"+str(number)+"_emulator",r,"Actual local RTDB Rules/REST"+(" + real HTTPS/native request/receipt integration" if number==8 else " + process-kill recovery"))
 for name in ["firebase-debug.log","database-debug.log"]:
  f=p/name
  if f.exists():f.write_text("Local emulator debug omitted; see Phase9 sanitized suite outputs.\n")
native=json.loads((root/"backend/ingestion-phase8/validation/native-fixture.json").read_text())["executable"]
r=subprocess.run([native],cwd=p,env=env,capture_output=True,text=True,timeout=30)
m=re.search(r"NATIVE TOTAL: (\d+) passed, (\d+) failed",r.stdout)
(p/"phase8_native-output.txt").write_text(r.stdout+r.stderr)
results.append({"suite":"phase8_native","exit_code":r.returncode,"tests":int(m[1]) if m else None,"passed":int(m[1]) if m else None,"failed":int(m[2]) if m else None,"skipped":0,"scope":"Existing native C++ signing/parser/journal/mocked transport binary, no ESP32 hardware"})
summary={"suites":results,"passed":sum(x["passed"] or 0 for x in results),"failed":sum(x["failed"] or 0 for x in results),"skipped":sum(x["skipped"] for x in results),"all_passed":all(x["exit_code"]==0 and x["tests"] is not None for x in results),"cloud_tests":"NOT VERIFIED","hardware_tests":"NOT PERFORMED","live_database_operations":0,"prior_source_or_validation_outputs_modified":False}
(p/"test-results.json").write_text(json.dumps(summary,indent=2)+"\n")
print(json.dumps(summary,indent=2))
raise SystemExit(not summary["all_passed"])
