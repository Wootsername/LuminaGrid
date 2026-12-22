"""Build the isolated receipt sketch with the existing pinned ESP32 toolchain."""
from pathlib import Path
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile

here = Path(__file__).resolve().parent
sketch = Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Node1_RAM_Lab_Test")
previous = Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation")
cli = Path(os.environ["LOCALAPPDATA"]) / "Programs/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe"
out = Path(sys.argv[1]).resolve(strict=True) if len(sys.argv) == 2 else Path(tempfile.mkdtemp(prefix="LuminaGrid-Phase18-build-"))
core_dir = Path(os.environ["LOCALAPPDATA"]) / "Arduino15/packages/esp32/hardware/esp32/3.3.12"
if not core_dir.is_dir():
    raise RuntimeError("Expected the installed ESP32 core 3.3.12")
installed = subprocess.run([str(cli), "core", "list"], capture_output=True, text=True, check=True)
if not re.search(r"^esp32:esp32\s+3\.3\.12(?:\s|$)", installed.stdout, re.MULTILINE):
    raise RuntimeError("Arduino CLI did not select ESP32 core 3.3.12")
args = [str(cli), "compile", "--fqbn", "esp32:esp32:esp32", "--build-path", str(out), "--jobs", "4",
        "--library", str(previous / "dependencies/TinyGSM-0.12.0"),
        "--library", str(previous / "dependencies/ESP_SSLClient-3.1.3"), str(sketch)]
try:
    run = subprocess.run(args, capture_output=True, text=True, timeout=900)
except subprocess.TimeoutExpired as error:
    (here / "esp32-compile.txt").write_bytes((error.stdout or b"") + (error.stderr or b""))
    result = {"exit_code": 124, "build_directory": str(out), "board": "esp32:esp32:esp32",
              "core": "3.3.12", "upload_performed": False, "timeout_seconds": 900}
    (here / "compile-results.json").write_text(json.dumps(result, indent=2) + "\n")
    raise SystemExit(124)
(here / "esp32-compile.txt").write_text(run.stdout + run.stderr, encoding="utf-8")
result = {"exit_code": run.returncode, "build_directory": str(out),
          "board": "esp32:esp32:esp32", "core": "3.3.12", "upload_performed": False}
for label, pattern in [("flash_bytes", r"Sketch uses (\d+) bytes"), ("global_ram_bytes", r"Global variables use (\d+) bytes")]:
    found = re.search(pattern, run.stdout)
    if found:
        result[label] = int(found[1])
artifact = out / (sketch.name + ".ino.bin")
if artifact.is_file() and run.returncode == 0:
    result["application_binary"] = str(artifact)
    result["application_sha256"] = hashlib.sha256(artifact.read_bytes()).hexdigest()
(here / "compile-results.json").write_text(json.dumps(result, indent=2) + "\n")
print(json.dumps(result, indent=2), flush=True)
if run.returncode: print((run.stdout + run.stderr)[-6500:])
raise SystemExit(run.returncode)
