"""Read/hash originals; write only Phase 18 preservation evidence."""
from pathlib import Path
import hashlib,json,os,subprocess
p=Path(__file__).resolve().parent;root=p.parents[2];scopes=[p.parent,root/"docs/security/phase18"]
scopes.append(Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Node1_RAM_Lab_Test"))
roots=[root]
for arduino in [Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino"),Path(r"C:\Users\ASUS\Documents\Arduino")]:
 if arduino.exists():roots += sorted(d for d in arduino.glob("*LuminaGrid*") if d.is_dir())
def walk(base):
 for directory,dirs,files in os.walk(base):
  dirs[:]=[d for d in dirs if d not in [".git","node_modules","__pycache__"] and not any((Path(directory)/d).is_relative_to(scope) for scope in scopes)]
  for name in files:yield Path(directory)/name
def digest(file):return hashlib.sha256(file.read_bytes()).hexdigest()
baselinefile=p/"preservation-baseline.json"
if not baselinefile.exists():
 data={"roots":[str(r) for r in roots],"git_status":subprocess.run(["git","status","--short"],cwd=root,capture_output=True,text=True,check=True).stdout,"files":{str(f):digest(f) for r in roots for f in walk(r)}}
 baselinefile.write_text(json.dumps(data,indent=2)+"\n")
 print(json.dumps({"baseline_files":len(data["files"]),"protected_arduino_directories":len(roots)-1}))
else:
 b=json.loads(baselinefile.read_text());changed=[];missing=[]
 for name,sha in b["files"].items():
  file=Path(name)
  if not file.is_file():missing.append(name)
  elif digest(file)!=sha:changed.append(name)
 unexpected=[str(f) for r in map(Path,b["roots"]) for f in walk(r) if str(f) not in b["files"]]
 git=subprocess.run(["git","status","--short"],cwd=root,capture_output=True,text=True,check=True).stdout.splitlines()
 old_preserved=all(line in git for line in b["git_status"].splitlines())
 result={"original_files_checked":len(b["files"]),"unchanged":len(b["files"])-len(changed)-len(missing),"changed":changed,"missing":missing,"unexpected_new_outside_scope":unexpected,"preexisting_git_entries_preserved":old_preserved,"protected_arduino_directories":len(b["roots"])-1,"passed":not changed and not missing and not unexpected and old_preserved}
 (p/"preservation-report.json").write_text(json.dumps(result,indent=2)+"\n")
 print(json.dumps(result,indent=2));raise SystemExit(not result["passed"])
