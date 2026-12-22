"""Offline ESP32 compilation & complete upload artifact set verification for Phase 22D (Node 1).

Uses ONLY already-installed arduino-cli + ESP32 core 3.3.12 + TinyGSM 0.12.0 + ESP_SSLClient 3.1.3.
Exports the COMPLETE uploadable Node 1 artifact set required by ESP32 platform.txt
(bootloader.bin @ 0x1000, partitions.bin @ 0x8000, boot_app0.bin @ 0xe000, application .ino.bin @ 0x10000,
merged.bin, flash_args, build.options.json, and SHA-256 manifest) and verifies offline that
arduino-cli upload --input-dir will resolve every required binary.
Performs ZERO uploads and ZERO COM port access.
"""
from pathlib import Path
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
SKETCH = HERE.parent / "firmware" / "LuminaGrid_Phase22M2_Standalone_Node"
DEPS = Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation\dependencies")
CLI = Path(os.environ["LOCALAPPDATA"]) / "Programs/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe"
CORE_DIR = Path(os.environ["LOCALAPPDATA"]) / "Arduino15/packages/esp32/hardware/esp32/3.3.12"
BOOT_APP0 = CORE_DIR / "tools/partitions/boot_app0.bin"
PLATFORM_TXT = CORE_DIR / "platform.txt"

assert CLI.is_file(), f"Missing installed arduino-cli: {CLI}"
assert CORE_DIR.is_dir(), f"Missing installed ESP32 core 3.3.12: {CORE_DIR}"
assert BOOT_APP0.is_file(), f"Missing boot_app0.bin: {BOOT_APP0}"
assert PLATFORM_TXT.is_file(), f"Missing platform.txt: {PLATFORM_TXT}"
assert (DEPS / "TinyGSM-0.12.0").is_dir(), "Missing pinned TinyGSM 0.12.0"
assert (DEPS / "ESP_SSLClient-3.1.3").is_dir(), "Missing pinned ESP_SSLClient 3.1.3"

SHARED_BUILD = Path(tempfile.gettempdir()) / "LuminaGrid-Phase22M2-ESP32-Build"
NODE1_ARTIFACT_DIR = Path(tempfile.gettempdir()) / "LuminaGrid-Phase22M2-Node1-Upload-Artifacts"
SHARED_BUILD.mkdir(parents=True, exist_ok=True)


def extract_warnings_and_errors(text: str):
    warnings = []
    errors = []
    for line in text.splitlines():
        s = line.strip()
        if "warning:" in s and len(warnings) < 25:
            warnings.append(s)
        if ("error:" in s or "#error" in s) and len(errors) < 15:
            errors.append(s)
    return warnings, errors


def sha256_file(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def export_and_verify_node1_upload_set() -> dict:
    if NODE1_ARTIFACT_DIR.exists():
        shutil.rmtree(NODE1_ARTIFACT_DIR)
    NODE1_ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)

    proj = SKETCH.name + ".ino"
    required_build_files = [
        (proj + ".bootloader.bin", "0x1000"),
        (proj + ".partitions.bin", "0x8000"),
        (proj + ".bin", "0x10000"),
    ]
    optional_build_files = [
        proj + ".merged.bin",
        proj + ".elf",
        "flash_args",
        "build.options.json",
    ]

    artifacts = {}
    for fname, flash_addr in required_build_files:
        src = SHARED_BUILD / fname
        assert src.is_file() and src.stat().st_size > 0, f"Missing required ESP32 upload artifact: {src}"
        dst = NODE1_ARTIFACT_DIR / fname
        shutil.copy2(src, dst)
        artifacts[fname] = {
            "flash_offset": flash_addr,
            "bytes": dst.stat().st_size,
            "sha256": sha256_file(dst),
            "required_by_esptool": True,
        }

    # Export boot_app0.bin (0xe000) alongside the sketch artifacts for standalone esptool recovery/verification
    dst_boot_app0 = NODE1_ARTIFACT_DIR / "boot_app0.bin"
    shutil.copy2(BOOT_APP0, dst_boot_app0)
    artifacts["boot_app0.bin"] = {
        "flash_offset": "0xe000",
        "bytes": dst_boot_app0.stat().st_size,
        "sha256": sha256_file(dst_boot_app0),
        "required_by_esptool": True,
    }

    for fname in optional_build_files:
        src = SHARED_BUILD / fname
        if src.is_file() and src.stat().st_size > 0:
            dst = NODE1_ARTIFACT_DIR / fname
            shutil.copy2(src, dst)
            artifacts[fname] = {
                "flash_offset": "0x0" if fname.endswith(".merged.bin") else "metadata",
                "bytes": dst.stat().st_size,
                "sha256": sha256_file(dst),
                "required_by_esptool": False,
            }

    # Offline verification against ESP32 core 3.3.12 platform.txt upload pattern (ZERO COM port access!)
    plat_text = PLATFORM_TXT.read_text(encoding="utf-8", errors="replace")
    m = re.search(r"^tools\.esptool_py\.upload\.pattern_args=(.+)$", plat_text, re.MULTILINE)
    assert m, "Could not locate tools.esptool_py.upload.pattern_args in platform.txt"
    pattern_args = m.group(1).strip()

    # Check that all three {build.path}/{build.project_name}.* files + boot_app0.bin referenced in pattern_args exist
    assert "{build.path}/{build.project_name}.bootloader.bin" in pattern_args
    assert "{build.path}/{build.project_name}.partitions.bin" in pattern_args
    assert "{runtime.platform.path}/tools/partitions/boot_app0.bin" in pattern_args
    assert "{build.path}/{build.project_name}.bin" in pattern_args

    manifest = {
        "fqbn": "esp32:esp32:esp32:UploadSpeed=921600,CPUFreq=240,FlashFreq=80,FlashMode=qio,FlashSize=4M,PartitionScheme=default,DebugLevel=none,PSRAM=disabled,LoopCore=1,EventsCore=1,EraseFlash=none",
        "arduino_cli_path": str(CLI),
        "esp32_core_version": "3.3.12",
        "esptool_version": "5.3.1",
        "sketch_project_name": proj,
        "input_dir": str(NODE1_ARTIFACT_DIR),
        "platform_upload_pattern_verified": True,
        "upload_performed": False,
        "artifacts": artifacts,
    }
    (NODE1_ARTIFACT_DIR / "node1-artifact-manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )
    return manifest


def compile_slot(slot: int, expect_success: bool, expected_err_substr: str = ""):
    sketch_obj = SHARED_BUILD / "sketch"
    if sketch_obj.exists():
        shutil.rmtree(sketch_obj, ignore_errors=True)

    args = [
        str(CLI), "compile",
        "--fqbn", "esp32:esp32:esp32",
        "--build-path", str(SHARED_BUILD),
        "--jobs", "4",
        "--warnings", "default",
        "--build-property", f"compiler.cpp.extra_flags=-DLUMINAGRID_NODE_SLOT={slot}",
        "--library", str(DEPS / "TinyGSM-0.12.0"),
        "--library", str(DEPS / "ESP_SSLClient-3.1.3"),
        str(SKETCH),
    ]
    run = subprocess.run(args, capture_output=True, text=True, timeout=600)
    combined = run.stdout + "\n" + run.stderr
    warnings, errors = extract_warnings_and_errors(combined)
    rec = {
        "slot": slot,
        "expected_success": expect_success,
        "exit_code": run.returncode,
        "upload_performed": False,
        "warning_count": len(warnings),
        "warnings": warnings,
        "errors": errors,
    }
    if expect_success:
        if run.returncode == 0:
            for label, pat in [
                ("flash_bytes", r"Sketch uses (\d+) bytes \((\d+)%\) of program storage space\. Maximum is (\d+) bytes"),
                ("global_ram_bytes", r"Global variables use (\d+) bytes \((\d+)%\) of dynamic memory.*?Maximum is (\d+) bytes"),
            ]:
                m = re.search(pat, run.stdout)
                if m:
                    rec[label] = int(m[1])
                    rec[label + "_pct"] = int(m[2])
                    rec[label + "_max"] = int(m[3])
            if slot == 1:
                manifest = export_and_verify_node1_upload_set()
                rec["artifact_dir"] = str(NODE1_ARTIFACT_DIR)
                rec["artifact_count"] = len(manifest["artifacts"])
                rec["artifacts"] = manifest["artifacts"]
                rec["platform_upload_pattern_verified"] = manifest["platform_upload_pattern_verified"]
        else:
            rec["output_tail"] = combined[-1500:]
    else:
        rec["fail_closed_verified"] = (run.returncode != 0) and (expected_err_substr in combined)
    print(f"SLOT_{slot}_RESULT=" + json.dumps(rec), flush=True)
    return rec


slots = [int(a) for a in sys.argv[1:]] if len(sys.argv) > 1 else [1, 2, 3, 4, 5]
plan = {
    1: (True, ""),
    2: (True, ""),
    3: (False, "Node 3 hardware profile is UNCONFIGURED"),
    4: (False, "Node 4 hardware profile is UNCONFIGURED"),
    5: (False, "Node 5 is a demo database record only"),
}
results = [compile_slot(s, plan[s][0], plan[s][1]) for s in slots]
print("SUMMARY=" + json.dumps({"board": "esp32:esp32:esp32", "core": "3.3.12", "results": results}), flush=True)
ok = all(
    (r["exit_code"] == 0 if r["expected_success"] else r.get("fail_closed_verified") is True)
    for r in results
)
raise SystemExit(0 if ok else 1)
