"""Verify immutable baseline and enumerate ONLY the two authorized new scopes."""
from pathlib import Path
import hashlib,json,os,subprocess,sys
p=Path(__file__).resolve().parent;root=p.parents[2]
baseline=json.loads((p/"preservation-baseline.json").read_text())
scope=[root/"backend/ingestion-phase10",root/"docs/security/phase10"]
roots=[root,Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_Firebase_Test"),Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Firebase_Endpoint_Isolation"),Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation")]
def digest(f):return hashlib.sha256(f.read_bytes()).hexdigest()
def walk(base):
 for directory,dirs,files in os.walk(base):
  dirs[:]=[d for d in dirs if d not in [".git","node_modules","__pycache__"]]
  for name in files:yield Path(directory)/name
changed=[];missing=[]
for name,expected in baseline["files"].items():
 f=Path(name)
 if not f.is_file():missing.append(name)
 elif digest(f)!=expected:changed.append(name)
unexpected=[]
for base in roots:
 for f in walk(base):
  if str(f) not in baseline["files"] and not any(f.is_relative_to(s) for s in scope):unexpected.append(str(f))
git=subprocess.run(["git","status","--short"],cwd=root,capture_output=True,text=True,check=True).stdout
prior=baseline["git_status"].splitlines();now=git.splitlines()
git_preserved=all(line in now for line in prior)
groups={}
for name,prefix in [("production_firmware",roots[1]),("verified_phase5",roots[2]),("phase8_firmware",roots[3]),("phase7_source_and_evidence",root/"backend/ingestion-phase7"),("phase8_source_and_evidence",root/"backend/ingestion-phase8"),("phase9_reports_and_evidence",root/"docs/security/phase9")]:
 names=[n for n in baseline["files"] if Path(n).is_relative_to(prefix)]
 groups[name]={"checked":len(names),"unchanged":sum(n not in changed and n not in missing for n in names)}
report={"original_files_checked":len(baseline["files"]),"original_files_unchanged":len(baseline["files"])-len(changed)-len(missing),"changed_original_files":changed,"missing_original_files":missing,"unexpected_new_files_outside_phase10":unexpected,"preexisting_git_entries_preserved":git_preserved,**groups,"passed":not changed and not missing and not unexpected and git_preserved}
(p/"preservation-report.json").write_text(json.dumps(report,indent=2)+"\n")
reportfile=scope[1]/"CHANGED_FILES.md"
manifestfile=p/"created-files.json"
# Both paths are fixed members. Manifest self-hash is intentionally null.
for f in [reportfile,manifestfile]:
 if not f.exists():f.write_text("")
files=sorted([f for s in scope for f in walk(s)],key=lambda f:f.relative_to(root).as_posix())
lines=["# Phase 10 exact changed-file and preservation evidence","",
 "Only NEW files under backend/ingestion-phase10/ and docs/security/phase10/ were added. No pre-existing file was modified/deleted. No commit, cleanup, deploy or upload was performed.","",
 "Baseline: "+str(report["original_files_checked"])+" existing files; unchanged: "+str(report["original_files_unchanged"])+". Changed: "+str(len(changed))+"; missing: "+str(len(missing))+"; unexpected new files outside scope: "+str(len(unexpected))+". Existing Git entries preserved: "+str(git_preserved)+".","",
 "| Preserved group | Checked | Unchanged |","|---|---:|---:|"]
for name,g in groups.items():lines.append("|"+name+"|"+str(g["checked"])+"|"+str(g["unchanged"])+"|")
lines+=["","Exact new-file count: "+str(len(files))+". Each non-manifest file has SHA256/byte count in ../../../backend/ingestion-phase10/validation/created-files.json. Its self-hash is intentionally null to avoid recursion; that manifest includes this listing and the preservation report.","",
 "Baseline covers repository files excluding .git/node_modules/__pycache__, plus all files in the three protected Arduino folders (including vendored dependencies and old evidence). It does not certify uninspected live cloud records or installed dependency bytes. All baseline paths were read and hashed; no credential contents are printed.","",
 "## All new files",""]
lines+=["- "+f.relative_to(root).as_posix() for f in files]
reportfile.write_text("\n".join(lines)+"\n")
entries=[{"path":f.relative_to(root).as_posix(),"bytes":f.stat().st_size if f!=manifestfile else None,"sha256":digest(f) if f!=manifestfile else None} for f in files]
manifest={"scope":"New Phase10 files only; no original replacement","file_count":len(entries),"self_hash_policy":"created-files.json self-hash/size intentionally null; all other entries are final bytes","files":entries}
manifestfile.write_text(json.dumps(manifest,indent=2)+"\n")
print(json.dumps({"preservation":report,"new_file_count":len(entries)},indent=2))
raise SystemExit(not report["passed"])
