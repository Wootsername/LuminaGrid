"""Demo-only localhost Rules evaluation. No Firebase login/deploy/live URL."""
from pathlib import Path
import os,subprocess,json,re
p=Path(__file__).resolve().parent
env=os.environ.copy()
env["PATH"]=r"C:\Program Files\Android\openjdk\jdk-21.0.8\bin"+os.pathsep+env.get("PATH","")
env["CI"]="true";env["FIREBASE_CLI_DISABLE_USAGE_REPORTING"]="true"
env["FIREBASE_EMULATORS_PATH"]=str(Path(env["TEMP"])/"LuminaGrid-Phase6-Emulators")
env.pop("FIREBASE_SERVICE_ACCOUNT",None);env.pop("GOOGLE_APPLICATION_CREDENTIALS",None);env.pop("FIREBASE_DATABASE_URL",None)
args=["node",str(p/"node_modules/firebase-tools/lib/bin/firebase.js"),"emulators:exec","--only","database","--project","demo-luminagrid-phase6","--config",str(p.parent/"firebase.emulator.json"),"node --test rules.test.mjs"]
r=subprocess.run(args,cwd=p,env=env,capture_output=True,text=True)

output=re.sub(r"\beyJ[A-Za-z0-9_.-]+","[SYNTHETIC TOKEN REDACTED]",r.stdout+r.stderr)
(p/"rules-emulator-output.txt").write_text(output,encoding="utf-8")
def count(label):
 matches=re.findall(r"\b"+label+r" (\d+)",output)
 return int(matches[-1]) if matches else None
result={"exit_code":r.returncode,"tests":count("tests"),"passed":count("pass"),"failed":count("fail"),
 "project":"demo-luminagrid-phase6","host":"127.0.0.1:19000","live_operations":0,
 "evaluation":"Real local RTDB Rules evaluation with synthetic Auth contexts; no deployed Rules/JWT proof"}
(p/"rules-emulator-result.json").write_text(json.dumps(result,indent=2)+"\n")
print(json.dumps(result,indent=2))
if r.returncode:print("\n".join(output.splitlines()[-30:]))
raise SystemExit(r.returncode)
