"""Run the pinned Linux binary in the existing Ubuntu WSL distro, without installation."""
from pathlib import Path
import json
import os
import re
import subprocess

here = Path(__file__).resolve().parent
archive = Path(os.environ["LOCALAPPDATA"]) / "Temp/LuminaGrid-Phase11-Node-24.22.3/node-v24.22.3-linux-x64.tar.xz"
prefix = ["wsl.exe", "--distribution", "Ubuntu", "--exec"]
args = [subprocess.check_output(prefix + ["wslpath", "-a", str(p)], text=True).strip()
        for p in [here / "run_linux.sh", archive]]
result = subprocess.run(prefix + ["bash", *args], capture_output=True, text=True, timeout=180)
output = result.stdout + result.stderr
(here / "linux-output.txt").write_text(output, encoding="utf-8")
runtime = next((json.loads(line) for line in result.stdout.splitlines() if line.startswith('{"node"')), None)
counts = re.findall(r"^# pass (\d+)$", result.stdout, re.M)
summary = {
    "scope": "Ubuntu WSL ext4 plus a bounded temporary filesystem",
    "runtime": runtime,
    "tap_pass_counts": list(map(int, counts)),
    "tap_fail_counts": list(map(int, re.findall(r"^# fail (\d+)$", result.stdout, re.M))),
    "tap_skip_counts": list(map(int, re.findall(r"^# skipped (\d+)$", result.stdout, re.M))),
    "non_root_read_only": '"check":"non-root read-only snapshot","result":"PASS"' in result.stdout,
    "systemd_static": "static unit verification: PASS" in result.stdout,
    "filesystem_enospc": "Bounded filesystem drill: PASS" in result.stdout,
    "exit_code": result.returncode,
    "cloud_durability": "NOT VERIFIED",
}
(here / "linux-results.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
print(json.dumps(summary, indent=2))
if result.returncode:
    print("\n".join(output.splitlines()[-55:]))
    raise SystemExit(result.returncode)
