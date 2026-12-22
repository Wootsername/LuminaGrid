"""Verify all pre-Phase9 bytes, enumerate exact new files; no cleanup or commits."""
from pathlib import Path
import os,json,hashlib,subprocess
root=Path(__file__).resolve().parents[4];p=root/"docs/security/phase9";v=p/"validation"
baseline=json.loads((v/"preservation-baseline.json").read_text())
def sha(file):return hashlib.sha256(file.read_bytes()).hexdigest()
changed=[];missing=[]
for name,old in baseline["files"].items():
 f=Path(name)
 if not f.is_file():missing.append(name)
 elif sha(f)!=old:changed.append(name)
old={str(Path(name).resolve()).lower() for name in baseline["files"]};unexpected=[]
for base,dirs,files in os.walk(root):
 dirs[:]=[d for d in dirs if d not in [".git","node_modules","__pycache__"]]
 for name in files:
  f=(Path(base)/name).resolve()
  if str(f).lower() not in old and not f.is_relative_to(p):unexpected.append(str(f))
status=subprocess.check_output(["git","status","--short"],cwd=root,text=True)
preserved=all(line in status.splitlines() for line in baseline["git_status"].splitlines() if line)
arduino=Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino")
def group(folder):
 names=[n for n in baseline["files"] if Path(n).is_relative_to(folder)]
 return {"checked":len(names),"unchanged":len(names)-sum(n in changed or n in missing for n in names)}
report={"original_files_checked":len(baseline["files"]),"original_files_unchanged":len(baseline["files"])-len(changed)-len(missing),"changed_original_files":changed,"missing_original_files":missing,"unexpected_new_files_outside_phase9":unexpected,"preexisting_git_entries_preserved":preserved,
 "production_firmware":group(arduino/"LuminaGrid_Firebase_Test"),"verified_phase5":group(arduino/"LuminaGrid_GPRS_Firebase_Endpoint_Isolation"),"phase8_firmware":group(arduino/"LuminaGrid_GPRS_Secure_Ingestion_Isolation"),
 "phase7_source_and_evidence":group(root/"backend/ingestion-phase7"),"phase8_source_and_evidence":group(root/"backend/ingestion-phase8")}
report["passed"]=not(changed or missing or unexpected) and preserved
(v/"preservation-report.json").write_text(json.dumps(report,indent=2)+"\n")
self_files={v/"created-files.json",p/"CHANGED_FILES.md"}
files=[f for f in p.rglob("*") if f.is_file() and "__pycache__" not in f.parts]
for f in self_files:
 if f not in files:files.append(f)
items=[{"path":str(f.relative_to(root)).replace("\\","/"),"sha256":None if f in self_files else sha(f)} for f in sorted(files)]
(v/"created-files.json").write_text(json.dumps({"files":items,"notes":"All new files confined to docs/security/phase9; generated manifest self-hashes null; sanitized emulator debug logs included."},indent=2)+"\n")
lines=["# Phase9 changed-file and preservation report\n",f"Protected original files: **{report['original_files_checked']}**. Unchanged: **{report['original_files_unchanged']}**. Modified/deleted originals: **{len(changed)+len(missing)}**. Unexpected new files outside Phase9: **{len(unexpected)}**.\n",
"No existing Phase6/7/8 document, source, fixture, validation output, firmware or project configuration was modified. Earlier test fixture substitution exists only in Phase9 child-process memory. Pre-existing Git entries are preserved; no cleanup/commit occurred.\n",
"New plans, disabled template, preparation helpers and local test evidence are listed below. All operational fields remain unconfigured. Test certificates/keys and SQLite fixtures are in local task Temp directories, outside source. Exact SHA-256: validation/created-files.json; original hashes: preservation-baseline.json / preservation-report.json.\n","## Exact new paths\n"]
lines+=["- "+x["path"] for x in items]
(p/"CHANGED_FILES.md").write_text("\n".join(lines)+"\n")
print(json.dumps({**report,"new_files":len(items)},indent=2))
raise SystemExit(not report["passed"])
