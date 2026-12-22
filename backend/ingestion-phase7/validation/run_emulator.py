"""Run actual Rules/adapter integration against localhost demo RTDB only."""
from pathlib import Path
import os,subprocess,json,re
p=Path(__file__).resolve().parent.parent
env=os.environ.copy()
env["PATH"]=r"C:\Program Files\Android\openjdk\jdk-21.0.8\bin"+os.pathsep+env.get("PATH","")
env.pop("DEBUG",None)
env["CI"]="true";env["FIREBASE_CLI_DISABLE_USAGE_REPORTING"]="true"
env["FIREBASE_EMULATORS_PATH"]=str(Path(env["TEMP"])/"LuminaGrid-Phase6-Emulators")
for name in ["FIREBASE_SERVICE_ACCOUNT","GOOGLE_APPLICATION_CREDENTIALS","FIREBASE_DATABASE_URL"]:env.pop(name,None)
args=["node",str(p/"node_modules/firebase-tools/lib/bin/firebase.js"),"emulators:exec","--only","database","--project","demo-luminagrid-phase7","--config",str(p/"firebase.emulator.json"),"node --test test/emulator.test.cjs"]
r=subprocess.run(args,cwd=p,env=env,capture_output=True,text=True)
output=re.sub(r"\beyJ[A-Za-z0-9_.-]+","[SYNTHETIC TOKEN REDACTED]",r.stdout+r.stderr)
output="\n".join(line for line in output.splitlines() if "Passing environment" not in line)
(p/"validation/emulator-output.txt").write_text(output,encoding="utf-8")
def count(label):
 m=re.findall(r"\b"+label+r" (\d+)",output);return int(m[-1]) if m else None
result={"exit_code":r.returncode,"tests":count("tests"),"passed":count("pass"),"failed":count("fail"),"project":"demo-luminagrid-phase7","host":"127.0.0.1:19100","production_operations":0,"scope":"Actual local RTDB Rules + REST ETag adapter, SQLite and process crash integration; cloud IAM/JWT issuance NOT VERIFIED"}
(p/"validation/emulator-results.json").write_text(json.dumps(result,indent=2)+"\n")
for logfile in ["firebase-debug.log","database-debug.log"]:
 f=p/logfile
 if f.exists():f.write_text("Local emulator debug output omitted. See validation/emulator-output.txt for sanitized results.\n")
print(json.dumps(result,indent=2))
if r.returncode:print("\n".join(output.splitlines()[-90:]))
raise SystemExit(r.returncode)
