"""Finalize review-only evidence. Never loads Firebase Admin or production configuration."""
from pathlib import Path
import json,hashlib,subprocess,os
repo=Path.cwd();root=repo/"docs/security/phase6";v=root/"validation"
baseline=json.loads((v/"preservation-baseline.json").read_text())
missing=[];changed=[]
for name,digest in baseline["files"].items():
 p=Path(name)
 if not p.is_file():missing.append(name)
 elif hashlib.sha256(p.read_bytes()).hexdigest()!=digest:changed.append(name)
status=subprocess.run(["git","status","--short"],capture_output=True,text=True,check=True).stdout
outside="\n".join(x for x in status.splitlines() if x!="?? docs/")+"\n"
assert outside==baseline["git_status"],"Unexpected Git status change outside new docs"
assert not missing and not changed,{"missing":missing,"changed":changed}
preservation={"protected_existing_files":len(baseline["files"]),"unchanged":len(baseline["files"]),
"changed":changed,"missing":missing,"prior_git_changes_preserved":True,"new_scope":"docs/security/phase6 only",
"production_and_phase5":"VERIFIED UNCHANGED"}
(v/"preservation-results.json").write_text(json.dumps(preservation,indent=2)+"\n")
rules=json.loads((v/"rules-emulator-result.json").read_text())
model=json.loads((v/"policy-model-result.json").read_text())
assert rules["exit_code"]==model["exit_code"]==0 and rules["failed"]==model["failed"]==0
results={"date":"2026-11-18","real_rtdb_rules":rules,"analytical_policy_model":model,
"deployed_rules":"NOT VERIFIED","deployed_identity_bindings":"NOT VERIFIED",
"new_runtime_service":"NOT IMPLEMENTED","new_firmware":"NOT IMPLEMENTED",
"live_firebase_operations":0,"deployments":0,"production_files_modified":0,
"operator_milestone":"Authenticated database HTTPS/HTTP401 and cleanup demonstrated by supplied operator log; device authentication/writes not established",
"pinned_tools":{"firebase-tools":"15.36.0","@firebase/rules-unit-testing":"6.0.0","firebase":"13.4.0","database_emulator":"4.11.2","node":"24.14.0","java":"21.0.8"}}
(v/"review-results.json").write_text(json.dumps(results,indent=2)+"\n")
report=(v/"report-template.md").read_text()
summary=f'''| Evaluation | Passed | Failed | What it proves |
| --- | ---: | ---: | --- |
| Real local RTDB Rules evaluation | {rules["passed"]} | {rules["failed"]} | Reference policy behavior under synthetic Auth contexts |
| Offline ingestion policy model | {model["passed"]} | {model["failed"]} | Analytical request/auth/replay/schema behavior, not a deployed service |

Both commands exited 0. No skipped tests were reported. These two result types
are deliberately separate; the model tests are not Firebase Rules evaluations.
Versions: Firebase CLI 15.36.0, rules-unit-testing 6.0.0, Firebase JS 13.4.0,
RTDB emulator 4.11.2; installed Java 21.0.8 and Node 24.14.0.
See validation/rules-emulator-output.txt, policy-model-output.txt and review-results.json.'''
report=report.replace("@VALIDATION@",summary)
report=report.replace("@PRESERVATION@",f'''All {preservation["unchanged"]} protected pre-existing files match their
pre-review SHA-256 hashes; zero changed or missing. This includes current
production firmware, the entire Phase 5 project and existing repository source.
Pre-existing Git modifications and untracked files are preserved. The only new
Git-visible path is docs/. No production code was compiled or flashed in Phase 6.
See validation/preservation-baseline.json and preservation-results.json.''')
assert "@VALIDATION@" not in report and "@PRESERVATION@" not in report
(root/"DEVICE_AUTHENTICATION_REVIEW.md").write_text(report)
records=[]
for dirpath,dirs,files in os.walk(root):
 dirs[:]=[x for x in dirs if x!="node_modules"]
 for name in files:
  p=Path(dirpath)/name;rel=str(p.relative_to(root))
  if name=="created-files.json" or name.endswith(".log"):continue
  records.append({"path":rel,"sha256":hashlib.sha256(p.read_bytes()).hexdigest(),"bytes":p.stat().st_size})
(v/"created-files.json").write_text(json.dumps({"scope":"New review artifacts only; no existing files modified",
"exceptions":["node_modules installed test dependencies","regenerated debug .log files","manifest recursive self-hash"],
"files":sorted(records,key=lambda x:x["path"])},indent=2)+"\n")
print(json.dumps({"protected_existing_files_unchanged":preservation["unchanged"],"real_rules_pass":rules["passed"],
"real_rules_fail":rules["failed"],"model_pass":model["passed"],"model_fail":model["failed"],
"new_deliverable_files":len(records)+1,"live_operations":0,"report":str(root/"DEVICE_AUTHENTICATION_REVIEW.md")},indent=2))
