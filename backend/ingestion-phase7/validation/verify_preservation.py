"""Verify original bytes and enumerate exactly the authorized Phase7 deliverables."""
from pathlib import Path
import os,json,hashlib,subprocess
root=Path(__file__).resolve().parents[3]
code=root/"backend/ingestion-phase7";docs=root/"docs/security/phase7"
baseline=json.loads((code/"validation/preservation-baseline.json").read_text())
allowed={(root/name).resolve() for name in ["docs/security/phase6/DEVICE_AUTHENTICATION_REVIEW.md","docs/security/phase6/README.md","docs/security/phase6/validation/report-template.md"]}
def digest(file):return hashlib.sha256(file.read_bytes()).hexdigest()
changed=[];missing=[]
for name,old in baseline["files"].items():
 f=Path(name)
 if not f.is_file():missing.append(name)
 elif digest(f)!=old:changed.append({"path":name,"before_sha256":old,"after_sha256":digest(f),"authorized":f.resolve() in allowed})
unexpected_changes=[x["path"] for x in changed if not x["authorized"]]
old_paths={str(Path(n).resolve()).lower() for n in baseline["files"]}
unexpected_new=[]
for base,dirs,files in os.walk(root):
 dirs[:]=[d for d in dirs if d not in [".git","node_modules"]]
 for name in files:
  f=(Path(base)/name).resolve()
  if str(f).lower() not in old_paths and not f.is_relative_to(code) and not f.is_relative_to(docs):unexpected_new.append(str(f))
status=subprocess.check_output(["git","status","--short"],cwd=root,text=True)
previous=[line for line in baseline["git_status"].splitlines() if line]
preserved_git_status=all(line in status.splitlines() for line in previous)
firmware=r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_Firebase_Test"
phase5=r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Firebase_Endpoint_Isolation"
def group(prefix):
 paths=[n for n in baseline["files"] if n.lower().startswith(prefix.lower()+"\\")]
 altered=[n for n in paths if n in missing or any(x["path"]==n for x in changed)]
 return {"baseline_files":len(paths),"changed_or_missing":altered,"all_bytes_preserved":bool(paths) and not altered}
report={"original_files_checked":len(baseline["files"]),"original_files_unchanged":len(baseline["files"])-len(changed)-len(missing),"authorized_original_changes":changed,"unexpected_original_changes":unexpected_changes,"missing_original_files":missing,"unexpected_new_files_outside_phase7":unexpected_new,"preexisting_git_entries_preserved":preserved_git_status,"production_firmware":group(firmware),"verified_phase5_directory":group(phase5),"scope":"Repository excluding dependency/.git internals plus entire production firmware and verified Phase5 directories, as captured before Phase7"}
report["passed"]=not(unexpected_changes or missing or unexpected_new) and preserved_git_status and report["production_firmware"]["all_bytes_preserved"] and report["verified_phase5_directory"]["all_bytes_preserved"]
(code/"validation/preservation-report.json").write_text(json.dumps(report,indent=2)+"\n")
manifest=["# Phase 7 exact changed files and preservation\n","Generated from the before-implementation SHA-256 snapshot. No Git cleanup or automatic commit.\n","## Existing files changed (authorized documentation only)\n"]
for x in changed:manifest.append("- "+str(Path(x["path"]).relative_to(root)).replace("\\","/"))
manifest.extend(["\n## New deliverable files\n","All code, candidate Rules, fixtures, tests and validation artifacts are isolated below. Installed local node_modules and ignored emulator debug logs are generated tooling artifacts, excluded from this deliverable list. TLS private keys, test databases and build binaries are in local temporary storage, outside the repository.\n"])
new_files=[]
for folder in [code,docs]:
 for base,dirs,files in os.walk(folder):
  dirs[:]=[d for d in dirs if d!="node_modules"]
  for name in files:
   f=Path(base)/name
   if f.suffix==".log":continue
   new_files.append(str(f.relative_to(root)).replace("\\","/"))
# Include this generated manifest itself before writing it.
self_path="docs/security/phase7/CHANGED_FILES.md"
if self_path not in new_files:new_files.append(self_path)
for name in sorted(new_files):manifest.append("- "+name)
manifest.extend(["\n## Preservation result\n",f"- Original files checked: {report['original_files_checked']}; unchanged: {report['original_files_unchanged']}; authorized Phase6 documentation changes: {len(changed)}.",f"- Unexpected original changes: {len(unexpected_changes)}; missing original files: {len(missing)}; unexpected new files outside Phase7: {len(unexpected_new)}.",f"- Pre-existing Git status entries preserved: {preserved_git_status}.",f"- Production firmware directory: {report['production_firmware']['baseline_files']} files unchanged.",f"- Verified Phase5 directory: {report['verified_phase5_directory']['baseline_files']} files unchanged.","- No production Firebase access/writes, real credential issuance, deployment, IAM/Rules change or flashing was executed.","- Baseline and before/after hashes: backend/ingestion-phase7/validation/preservation-baseline.json and preservation-report.json."])
(docs/"CHANGED_FILES.md").write_text("\n".join(manifest)+"\n")
print(json.dumps({"passed":report["passed"],"original_files_checked":report["original_files_checked"],"original_files_unchanged":report["original_files_unchanged"],"authorized_documentation_changes":len(changed),"unexpected_changes":unexpected_changes,"missing":missing,"unexpected_new":unexpected_new,"new_deliverable_files":len(new_files),"production_firmware":report["production_firmware"],"verified_phase5_directory":report["verified_phase5_directory"]},indent=2))
raise SystemExit(not report["passed"])
