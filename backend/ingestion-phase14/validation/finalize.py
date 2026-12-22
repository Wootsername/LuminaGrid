"""Verify Phase 14 evidence and enumerate every new repository file."""
from pathlib import Path
import ast
import hashlib
import json
import os
import re
import subprocess

here = Path(__file__).resolve().parent
root = here.parents[2]
phase = here.parent
docs = root / "docs/security/phase14"
previous = Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation")
sketch = phase / "firmware/LuminaGrid_Phase14_Receipt_Only"
manifest = here / "created-files.json"
checks = here / "static-checks.json"

def read_json(name):
    return json.loads((here / name).read_text(encoding="utf-8"))

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def require(condition, label):
    if not condition:
        raise RuntimeError(label)

subprocess.run(["python", str(here / "preservation.py")], check=True)
saved = read_json("preservation-report.json")
require(saved["passed"], "original file preservation")

compiled = read_json("compile-results.json")
require(compiled["exit_code"] == 0 and not compiled["upload_performed"], "compile result")
require(digest(Path(compiled["application_binary"])) == compiled["application_sha256"],
        "compiled binary fingerprint")
sdk_config = (Path(compiled["build_directory"]) / "sdkconfig").read_text(encoding="utf-8")
require("# CONFIG_SECURE_BOOT is not set" in sdk_config and
        "# CONFIG_SECURE_FLASH_ENC_ENABLED is not set" in sdk_config,
        "documented stock SDK secure-storage limitation")
native = read_json("native-build-results.json")
require(native["exit_code"] == 0 and Path(native["binary"]).is_file(), "native BearSSL compile")
relay = read_json("relay-results.json")
wsl = read_json("wsl-results.json")
require(relay["exit_code"] == 0 and relay["counts"] == {
    "tests": 6, "pass": 6, "fail": 0, "skipped": 0}, "BearSSL tests")
require(wsl["exit_code"] == 0 and wsl["tests"] == {
    "tests": 8, "pass": 8, "fail": 0, "skipped": 0} and wsl["ext4_non_root_read_only"] and
    wsl["windows_to_wsl_loopback"] == "PASS" and wsl["systemd_static"], "WSL tests")

headers = [path.name for path in sorted(sketch.glob("*.h")) if (previous / path.name).is_file()]
require(len(headers) == 8 and
        all(digest(sketch / name) == digest(previous / name) for name in headers),
        "Phase 8 copied transport/header fingerprints")
libraries = previous / "dependencies"
patch = libraries / "ESP_SSLClient-3.1.3/src/client/SSLClient.h"
require(re.search(r"_host\[\s*254\s*\]", patch.read_text(encoding="utf-8")), "reviewed hostname patch")
for source in here.glob("*.py"):
    ast.parse(source.read_text(encoding="utf-8"), filename=str(source))
node = Path(os.environ["LOCALAPPDATA"]) / "Temp/LuminaGrid-Phase11-Node-24.22.3/node.exe"
subprocess.run([str(node), "--check", str(phase / "test/relay.test.cjs")], check=True)

links = 0
for doc in docs.glob("*.md"):
    for target in re.findall(r"\]\(([^)]+)\)", doc.read_text(encoding="utf-8")):
        if target.startswith(("#", "https://")):
            continue
        linked = (doc.parent / target.split("#", 1)[0]).resolve()
        require(linked.is_file() or linked == manifest, f"broken link in {doc.name}: {target}")
        links += 1

proof = {
    "compiled_binary_sha256_verified": True,
    "stock_sdk_secure_boot_and_flash_encryption_disabled": True,
    "byte_identical_transport_headers": headers,
    "phase8_patched_sslclient_header_sha256": digest(patch),
    "tinygsm_library_properties_sha256": digest(libraries / "TinyGSM-0.12.0/library.properties"),
    "local_document_links_verified": links,
    "original_files_unchanged": saved["unchanged"],
    "relay_test_counts": relay["counts"],
    "wsl_test_counts": wsl["tests"],
    "hardware_or_public_funnel_validation": "NOT VERIFIED",
}
checks.write_text(json.dumps(proof, indent=2) + "\n", encoding="utf-8")
files = [file for area in (phase, docs) for file in area.rglob("*")
         if file.is_file() and "__pycache__" not in file.parts and file != manifest]
entries = {file.relative_to(root).as_posix(): digest(file) for file in sorted(files)}
result = {"new_files_including_this_manifest": len(entries) + 1, "sha256": entries,
          "self_excluded_from_hashes": manifest.relative_to(root).as_posix()}
manifest.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
print(json.dumps({"new_file_count": len(entries) + 1, **proof}, indent=2))
