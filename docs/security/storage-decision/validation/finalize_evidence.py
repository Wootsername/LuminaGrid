"""Finalize exact new-file hashes and check preserved originals, never old outputs."""
from pathlib import Path
import json,hashlib,subprocess,ast,re
p=Path(__file__).resolve().parent;scope=p.parent;root=p.parents[3]
subprocess.run(["python",str(p/"preservation.py")],check=True)
js=sorted(scope.rglob("*.cjs"));py=sorted(scope.rglob("*.py"))
for f in js:subprocess.run(["node","--check",str(f)],capture_output=True,check=True)
for f in py:ast.parse(f.read_text())
links=[]
for f in scope.glob("*.md"):
 for target in re.findall(r"\]\(([^)]+)\)",f.read_text()):
  if not target.startswith(("https://","http://","#")) and not (f.parent/target.split("#")[0]).exists():links.append(f.name+":"+target)
# CHANGED_FILES is generated below, so its incoming link is expected on first run.
links=[v for v in links if not v.endswith(":CHANGED_FILES.md")]
if links:raise RuntimeError("Broken review document links: "+str(links))
checks={"new_CJS_syntax_passed":len(js),"new_Python_parse_passed":len(py),"broken_document_links":links}
(p/"static-checks.json").write_text(json.dumps(checks,indent=2)+"\n")
listing=scope/"CHANGED_FILES.md";manifest=p/"created-files.json"
for f in [listing,manifest]:
 if not f.exists():f.write_text("")
files=sorted((f for f in scope.rglob("*") if f.is_file() and "__pycache__" not in f.parts),key=lambda f:f.relative_to(root).as_posix())
b=json.loads((p/"preservation-baseline.json").read_text());pres=json.loads((p/"preservation-report.json").read_text())
groups={}
for n,prefix in [("Phase7 source/evidence",root/"backend/ingestion-phase7"),("Phase8 source/evidence",root/"backend/ingestion-phase8"),("Phase10 source/evidence",root/"backend/ingestion-phase10"),("Phase6-10 previous reports",root/"docs/security")]:
 names=[f for f in b["files"] if Path(f).is_relative_to(prefix)];groups[n]=len(names)
lines=["# Exact new-file and preservation evidence","","Only docs/security/storage-decision/ was added. No existing source, firmware, backend, previous report/evidence, Rules, dashboard, database configuration or user work was changed/deleted.","",
 "Original files checked: "+str(pres["original_files_checked"])+". Unchanged: "+str(pres["unchanged"])+". Changed: "+str(len(pres["changed"]))+". Missing: "+str(len(pres["missing"]))+". Unexpected new files outside scope: "+str(len(pres["unexpected_new_outside_scope"]))+". Existing Git entries preserved: "+str(pres["preexisting_git_entries_preserved"])+".",
 "All12 discovered LuminaGrid Arduino directories are included, covering previous transport/TLS/HTTP diagnostics, production Node1 firmware and the isolated Phase8 sketch/dependencies. .git/node_modules/__pycache__ are excluded; no installed-dependency or cloud-state attestation is implied.","",
 "| Preserved repository subset | Files |","|---|---:|"]
lines += ["|"+n+"|"+str(c)+"|" for n,c in groups.items()]
lines += ["","Total new files: "+str(len(files))+". validation/created-files.json contains exact byte counts and SHA256 for all except itself (self-hash intentionally null to avoid recursion). Baseline/report list full checked paths and comparison outcomes.","",
 "No commit, Git cleanup, migration, deployment, credential issuance, live Firebase request, firmware compilation or upload was performed. All code in validation/ is experiment/test tooling, not production implementation.","","## All new files",""]
lines += ["- "+f.relative_to(root).as_posix() for f in files]
listing.write_text("\n".join(lines)+"\n")
entries=[{"path":f.relative_to(root).as_posix(),"bytes":f.stat().st_size if f!=manifest else None,"sha256":hashlib.sha256(f.read_bytes()).hexdigest() if f!=manifest else None} for f in files]
manifest.write_text(json.dumps({"scope":"Architecture report + local experiments only","file_count":len(entries),"self_hash_policy":"Manifest entry self-size/hash intentionally null","files":entries},indent=2)+"\n")
print(json.dumps({"new_files":len(files),"static_checks":checks,"originals_unchanged":pres["unchanged"],"preservation_passed":pres["passed"]}))
