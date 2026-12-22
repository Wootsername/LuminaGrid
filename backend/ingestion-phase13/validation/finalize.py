"""Check preserved originals and write a manifest of Phase 13 additions."""
from hashlib import sha256
from pathlib import Path
import ast
import json
import os
import re
import subprocess
import sys

here = Path(__file__).resolve().parent
root = here.parents[2]
backend = here.parent
docs = root / "docs/security/phase13"
subprocess.run([sys.executable, str(here / "preservation.py")], check=True)
preservation = json.loads((here / "preservation-report.json").read_text())
assert preservation["passed"]
from collections import Counter

observed = json.loads((here / "investigation-results.json").read_text())
mitigation = json.loads((here / "busy-first-control.json").read_text())
linux = json.loads((here / "receipt-wsl-results.json").read_text())
assert sum(g["planned"] for g in observed["groups"]) == 72
assert sum(g["failed"] for g in observed["groups"]) == 8
errors = Counter((e["stage"], e["sqliteCode"]) for t in observed["trials"]
    for c in t.get("children", []) if c["type"] == "close"
    for e in c["events"] if e["type"] == "sql" and not e["ok"])
assert errors == {("storage_model_startup_pragmas", 5): 5, ("ledger_startup_pragmas", 261): 1}
assert mitigation["groups"][0]["passed"] == 36 and mitigation["groups"][0]["failed"] == 0
assert observed["lockControl"]["exit"] == 1 and observed["lockControl"]["releasedAccepted"]
assert linux["exit_code"] == 0 and linux["tap_pass_counts"] == [8]
assert linux["tap_fail_counts"] == [0] and linux["tap_skip_counts"] == [0]
assert linux["non_root_read_only"] and linux["systemd_static"]

node = Path(os.environ["LOCALAPPDATA"]) / "Temp/LuminaGrid-Phase11-Node-24.22.3/node.exe"
pin = json.loads((root / "backend/ingestion-phase11/runtime-pin.json").read_text())
assert sha256(node.read_bytes()).hexdigest() == pin["windows_x64"]["sha256"]
js = sorted(backend.rglob("*.cjs"))
python = sorted(backend.rglob("*.py"))
for file in js:
    subprocess.run([str(node), "--check", str(file)], capture_output=True, check=True)
for file in python:
    ast.parse(file.read_text(encoding="utf-8"))
shell = sorted(backend.rglob("*.sh"))
for file in shell:
    mapped = subprocess.check_output(
        ["wsl.exe", "--distribution", "Ubuntu", "--exec", "wslpath", "-a", str(file)], text=True
    ).strip()
    subprocess.run(
        ["wsl.exe", "--distribution", "Ubuntu", "--exec", "bash", "-n", mapped], check=True
    )

listing = docs / "CHANGED_FILES.md"
manifest = here / "created-files.json"
for file in [listing, manifest]:
    if not file.exists():
        file.touch()
for file in docs.glob("*.md"):
    for target in re.findall(r"\]\(([^)]+)\)", file.read_text(encoding="utf-8")):
        if not target.startswith(("http://", "https://", "#")):
            assert (file.parent / target.split("#")[0]).exists(), (file, target)

checks = {
    "new_cjs_syntax_passed": len(js),
    "new_python_parse_passed": len(python),
    "new_shell_syntax_passed": len(shell),
    "local_doc_links": "PASS",
    "initial_observed_failure_preserved": True,
}
(here / "static-checks.json").write_text(json.dumps(checks, indent=2) + "\n")

files = sorted(
    (f for scope in [backend, docs] for f in scope.rglob("*")
     if f.is_file() and "__pycache__" not in f.parts),
    key=lambda f: f.relative_to(root).as_posix(),
)
originals = preservation["original_files_checked"]
lines = [
    "# Phase 13 exact changed-file and preservation evidence",
    "",
    f"Phase 13 added {len(files)} files across backend/ingestion-phase13 and docs/security/phase13.",
    f"SHA-256 verified {originals} existing files across the repository and "
    f"{preservation['protected_arduino_directories']} LuminaGrid Arduino directories.",
    "All baseline files match. The check found no missing files or additions outside Phase 13, "
    "and the previous Git status entries remain present.",
    "",
    "The baseline excludes .git, node_modules and __pycache__. Runtime binaries and "
    "disposable databases, synthetic credentials and certificates were kept in lab temporary directories.",
    "The manifest has SHA-256 and byte counts for the new paths. Its self-hash is omitted.",
    "",
    "## Added files",
    "",
    *["- " + file.relative_to(root).as_posix() for file in files],
]
listing.write_text("\n".join(lines) + "\n", encoding="utf-8")
entries = [
    {"path": file.relative_to(root).as_posix(),
     "bytes": None if file == manifest else file.stat().st_size,
     "sha256": None if file == manifest else sha256(file.read_bytes()).hexdigest()}
    for file in files
]
manifest.write_text(json.dumps({"file_count": len(entries), "files": entries}, indent=2) + "\n")
print(json.dumps({"new_files": len(entries), "unchanged": originals, "original_trial_pass": 64,
                  "original_trial_fail": 8, "busy_first_control_pass": 36,
                  "linux_tap_pass": sum(linux["tap_pass_counts"]), **checks}, indent=2))
