"""Real localhost TLS and local RTDB only. Reuse pinned Phase7 dev tools read-only."""
from pathlib import Path
import os,subprocess,json,re
p=Path(__file__).resolve().parent.parent
subprocess.run(["python",str(p/"validation/prepare_tls.py")],check=True)
env=os.environ.copy();env.pop("DEBUG",None)
env["PATH"]=r"C:\Program Files\Android\openjdk\jdk-21.0.8\bin"+os.pathsep+env.get("PATH","")
env["CI"]="true";env["FIREBASE_CLI_DISABLE_USAGE_REPORTING"]="true"
env["FIREBASE_EMULATORS_PATH"]=str(Path(env["TEMP"])/"LuminaGrid-Phase6-Emulators")
for name in ["FIREBASE_SERVICE_ACCOUNT","GOOGLE_APPLICATION_CREDENTIALS","FIREBASE_DATABASE_URL"]:env.pop(name,None)
args=["node",str(p.parent/"ingestion-phase7/node_modules/firebase-tools/lib/bin/firebase.js"),"emulators:exec","--only","database","--project","demo-luminagrid-phase8","--config",str(p/"firebase.emulator.json"),"node --test --test-reporter=tap test/e2e.test.cjs"]
r=subprocess.run(args,cwd=p,env=env,capture_output=True,text=True)
output=re.sub(r"\beyJ[A-Za-z0-9_.-]+","[SYNTHETIC TOKEN REDACTED]",r.stdout+r.stderr)
output="\n".join(line for line in output.splitlines() if "Passing environment" not in line)
(p/"validation/e2e-output.txt").write_text(output,encoding="utf-8")
def count(label):
 m=re.findall(r"# "+label+r" (\d+)",output);return int(m[-1]) if m else None
result={"exit_code":r.returncode,"tests":count("tests"),"passed":count("pass"),"failed":count("fail"),"skipped":count("skipped"),"project":"demo-luminagrid-phase8","scope":"Native C++ signing/parsing, Node TLS1.2 sockets, original Phase7 engine/SQLite/restricted REST and actual local RTDB Rules; no physical modem or cloud IAM proof","live_database_operations":0}
(p/"validation/e2e-results.json").write_text(json.dumps(result,indent=2)+"\n")
for name in ["firebase-debug.log","database-debug.log"]:
 f=p/name
 if f.exists():f.write_text("Local emulator debug omitted; see sanitized validation/e2e-output.txt.\n")
print(json.dumps(result,indent=2))
if r.returncode:print("\n".join(output.splitlines()[-95:]))
raise SystemExit(r.returncode)
