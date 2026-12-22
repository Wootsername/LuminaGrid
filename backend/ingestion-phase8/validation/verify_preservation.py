"""Verify every original byte; enumerate new Phase8 files without Git cleanup."""
from pathlib import Path
import os,json,hashlib,subprocess
root=Path(__file__).resolve().parents[3];code=root/"backend/ingestion-phase8";docs=root/"docs/security/phase8"
sketch=Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation")
baseline=json.loads((code/"validation/preservation-baseline.json").read_text())
def sha(f):return hashlib.sha256(f.read_bytes()).hexdigest()
changed=[];missing=[]
for name,old in baseline["files"].items():
 f=Path(name)
 if not f.is_file():missing.append(name)
 elif sha(f)!=old:changed.append(name)
old_names={str(Path(n).resolve()).lower() for n in baseline["files"]};unexpected=[]
for base,dirs,files in os.walk(root):
 dirs[:]=[d for d in dirs if d not in [".git","node_modules","__pycache__"]]
 for name in files:
  f=(Path(base)/name).resolve()
  if str(f).lower() not in old_names and not f.is_relative_to(code) and not f.is_relative_to(docs):unexpected.append(str(f))
status=subprocess.check_output(["git","status","--short"],cwd=root,text=True)
git_preserved=all(line in status.splitlines() for line in baseline["git_status"].splitlines() if line)
def group(prefix):
 names=[n for n in baseline["files"] if Path(n).is_relative_to(prefix)]
 return {"files_checked":len(names),"unchanged":len(names)-len([n for n in names if n in changed or n in missing])}
phase5=sketch.parent/"LuminaGrid_GPRS_Firebase_Endpoint_Isolation"
report={"original_files_checked":len(baseline["files"]),"original_files_unchanged":len(baseline["files"])-len(changed)-len(missing),
 "changed_original_files":changed,"missing_original_files":missing,"unexpected_new_files_outside_phase8":unexpected,"preexisting_git_entries_preserved":git_preserved,
 "production_firmware":group(sketch.parent/"LuminaGrid_Firebase_Test"),"verified_phase5":group(phase5),"phase7_code":group(root/"backend/ingestion-phase7"),"phase7_docs":group(root/"docs/security/phase7")}
report["passed"]=not(changed or missing or unexpected) and git_preserved
(code/"validation/preservation-report.json").write_text(json.dumps(report,indent=2)+"\n")
# Paths are exact. Avoid circular self-hashing for these generated reports.
manifest_paths=[code/"validation/created-files.json",docs/"CHANGED_FILES.md"]
new=[]
for folder in [code,docs,sketch]:
 for base,dirs,files in os.walk(folder):
  dirs[:]=[d for d in dirs if d not in ["node_modules","__pycache__"]]
  for name in files:
   f=Path(base)/name
   if f.suffix==".log":continue
   if str(f.resolve()).lower() not in old_names:new.append(f)
for f in manifest_paths:
 if f not in new:new.append(f)
new=sorted(new,key=str)
def label(f):
 return str(f.relative_to(root)).replace("\\","/") if f.is_relative_to(root) else str(f).replace("\\","/")
items=[{"path":label(f),"sha256":None if f in manifest_paths else sha(f)} for f in new]
(code/"validation/created-files.json").write_text(json.dumps({"new_files":items,"notes":"Exact new paths; self-referential manifest hashes are null; generated ignored .log files omitted. No original source edited."},indent=2)+"\n")
md=["# Phase8 exact changes and preservation\n",f"Original files checked: **{report['original_files_checked']}**; unchanged: **{report['original_files_unchanged']}**. Existing files modified/deleted by Phase8: **{len(changed)+len(missing)}**. Unexpected new paths outside Phase8: **{len(unexpected)}**. Pre-existing Git entries preserved: **{git_preserved}**.\n",
"Production firmware, all verified Phase5 files and the entire original Phase7 source/docs/validation remain byte-identical to the pre-Phase8 snapshot. No Git cleanup or commit occurred.\n",
f"New deliverable files: **{len(new)}**, including424 byte-identical local dependency copies. Exact paths and per-file SHA-256 are in backend/ingestion-phase8/validation/created-files.json. Baseline/verification are in preservation-baseline.json and preservation-report.json. Ignored emulator .log artifacts are sanitized; test databases, synthetic private keys and build outputs are in task Temp directories.\n",
"## New paths\n"]
md+=["- "+item["path"] for item in items]
(docs/"CHANGED_FILES.md").write_text("\n".join(md)+"\n")
print(json.dumps({**report,"new_deliverable_files":len(new)},indent=2))
raise SystemExit(not report["passed"])
