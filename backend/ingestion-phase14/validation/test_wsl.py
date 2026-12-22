"""Use the existing Ubuntu WSL installation and disposable local fixtures."""
from pathlib import Path
import base64
import json
import os
import re
import socket
import subprocess
import threading
from queue import Queue

here = Path(__file__).resolve().parent
root = here.parents[2]
wsl = ["wsl.exe", "--distribution", "Ubuntu", "--exec"]
server = """
import socket
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    listener.settimeout(8)
    print(listener.getsockname()[1], flush=True)
    with listener.accept()[0] as connection:
        connection.settimeout(3)
        received = connection.makefile("rb").readline(100)
        connection.sendall(received)
"""
encoded = base64.b64encode(server.encode()).decode()
forwarding = "NOT VERIFIED"
forwarding_error = None
with subprocess.Popen(wsl + ["python3", "-u", "-c",
                      f"exec(__import__('base64').b64decode('{encoded}'))"],
                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as process:
    first = Queue()
    threading.Thread(target=lambda: first.put(process.stdout.readline()), daemon=True).start()
    try:
        port = int(first.get(timeout=15).strip())
        payload = b"LuminaGrid loopback byte probe\r\n"
        with socket.create_connection(("127.0.0.1", port), timeout=3) as client:
            client.sendall(payload)
            if client.makefile("rb").readline(100) == payload and process.wait(timeout=5) == 0:
                forwarding = "PASS"
            else:
                forwarding = "FAIL"
    except Exception as error:
        forwarding_error = type(error).__name__
    finally:
        if process.poll() is None:
            process.kill()
        process.communicate(timeout=5)

archive = Path(os.environ["LOCALAPPDATA"]) / "Temp/LuminaGrid-Phase11-Node-24.22.3/node-v24.22.3-linux-x64.tar.xz"
fixture_script = root / "backend/ingestion-phase13/validation/run_wsl_receipt.sh"
paths = [subprocess.check_output(wsl + ["wslpath", "-a", str(p)], text=True).strip()
         for p in [fixture_script, archive]]
run = subprocess.run(wsl + ["bash", *paths], capture_output=True, text=True, timeout=180)
(here / "wsl-output.txt").write_text(run.stdout + run.stderr, encoding="utf-8")
runtime = next((json.loads(line) for line in run.stdout.splitlines() if line.startswith('{"node"')), None)
counts = {key: int(value) for key, value in re.findall(r"^# (tests|pass|fail|skipped) (\d+)$", run.stdout, re.M)}
result = {
    "windows_to_wsl_loopback": forwarding,
    "forwarding_error": forwarding_error,
    "linux_runtime": runtime,
    "tests": counts,
    "ext4_non_root_read_only": '"check":"non-root read-only snapshot","result":"PASS"' in run.stdout,
    "systemd_static": "static unit verification: PASS" in run.stdout,
    "protected_live_mounts_and_custody": "NOT VERIFIED",
    "exit_code": run.returncode,
}
(here / "wsl-results.json").write_text(json.dumps(result, indent=2) + "\n")
print(json.dumps(result, indent=2))
raise SystemExit(run.returncode or (forwarding != "PASS"))
