"""Run the Phase 17 models without using disks other than repository evidence."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

here = Path(__file__).resolve().parent
root = here.parents[2]
pin = json.loads((root / "backend/ingestion-phase11/runtime-pin.json").read_text(encoding="utf-8"))
node = Path(os.environ["LOCALAPPDATA"]) / "Temp/LuminaGrid-Phase11-Node-24.22.3/node.exe"
if hashlib.sha256(node.read_bytes()).hexdigest() != pin["windows_x64"]["sha256"]:
    raise RuntimeError("pinned Node executable hash mismatch")

env = os.environ.copy()
for name in ["NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE", "GOOGLE_APPLICATION_CREDENTIALS",
             "FIREBASE_SERVICE_ACCOUNT", "FIREBASE_DATABASE_URL", "FIREBASE_TOKEN"]:
    env.pop(name, None)
runs = subprocess.run([
    str(node), "--test", "--test-reporter=tap",
    str(here / "authority.test.cjs"), str(here / "lab_model.test.cjs"),
], capture_output=True, text=True, env=env, timeout=25)
log = runs.stdout + runs.stderr
(here / "offline.tap.txt").write_text(log, encoding="utf-8")
counts = {name: int(value) for name, value in re.findall(r"^# (tests|pass|fail|skipped) (\d+)$", log, re.M)}
summary = {
    "scope": "Synthetic in-memory Ed25519 approval and one-shot Phase 7/10 receipt checks",
    "node_executable_sha256_verified": True,
    "results": counts,
    "exit_code": runs.returncode,
    "actual_usb_removal_or_restore": "NOT VERIFIED",
    "real_tls_funnel_or_physical_device": "NOT VERIFIED",
}
(here / "offline-results.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
print(json.dumps(summary, indent=2))
if runs.returncode:
    print("\n".join(log.splitlines()[-55:]))
raise SystemExit(runs.returncode or (counts != {"tests": 13, "pass": 13, "fail": 0, "skipped": 0}))
