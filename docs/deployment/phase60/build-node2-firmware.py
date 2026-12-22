"""Phase 60A - Offline Independent Node 2 Firmware Build & Image Integrity Verification.

Compiles the frozen Phase 49 firmware source with -DLUMINAGRID_NODE_SLOT=2 using the
exact pinned toolchain (ESP32 core 3.3.12, TinyGSM 0.12.0, ESP_SSLClient 3.1.3),
exports the independent Node 2 application binary and metadata under docs/deployment/phase60/,
verifies the binary offline with esptool 5.3.1 image_info (ZERO COM port access, ZERO flashing),
verifies Slots 3/4/5 remain fail-closed at compile time, and verifies frozen Node 1 artifacts
remain byte-identical.
"""
from pathlib import Path
from datetime import datetime, timezone
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile

REPO = Path(__file__).resolve().parents[3]
OUT_DIR = Path(__file__).resolve().parent
SKETCH = REPO / "backend/ingestion-phase22n/firmware/LuminaGrid_Phase22N_Standalone_Node"
DEPS = Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation\dependencies")
CLI = Path(os.environ["LOCALAPPDATA"]) / "Programs/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe"
CORE_DIR = Path(os.environ["LOCALAPPDATA"]) / "Arduino15/packages/esp32/hardware/esp32/3.3.12"
ESPTOOL = Path(os.environ["LOCALAPPDATA"]) / "Arduino15/packages/esp32/tools/esptool_py/5.3.1/esptool.exe"
BOOT_APP0 = CORE_DIR / "tools/partitions/boot_app0.bin"

FQBN = (
    "esp32:esp32:esp32:UploadSpeed=921600,CPUFreq=240,FlashFreq=80,FlashMode=qio,"
    "FlashSize=4M,PartitionScheme=default,DebugLevel=none,PSRAM=disabled,"
    "LoopCore=1,EventsCore=1,EraseFlash=none"
)
APP0_PARTITION_BYTES = 1310720


def sha256_file(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest().lower()


def main():
    assert CLI.is_file(), f"Missing arduino-cli: {CLI}"
    assert CORE_DIR.is_dir(), f"Missing ESP32 core 3.3.12: {CORE_DIR}"
    assert ESPTOOL.is_file(), f"Missing esptool 5.3.1: {ESPTOOL}"
    assert (DEPS / "TinyGSM-0.12.0").is_dir(), "Missing TinyGSM 0.12.0"
    assert (DEPS / "ESP_SSLClient-3.1.3").is_dir(), "Missing ESP_SSLClient 3.1.3"

    build_dir = Path(tempfile.gettempdir()) / "LuminaGrid-Phase60A-Node2-Build"
    build_dir.mkdir(parents=True, exist_ok=True)
    sketch_obj = build_dir / "sketch"
    if sketch_obj.exists():
        shutil.rmtree(sketch_obj, ignore_errors=True)

    # 1. Compile independent Node 2 candidate (LUMINAGRID_NODE_SLOT=2)
    args = [
        str(CLI), "compile",
        "--fqbn", FQBN,
        "--build-path", str(build_dir),
        "--jobs", "4",
        "--warnings", "default",
        "--build-property", "compiler.cpp.extra_flags=-DLUMINAGRID_NODE_SLOT=2",
        "--library", str(DEPS / "TinyGSM-0.12.0"),
        "--library", str(DEPS / "ESP_SSLClient-3.1.3"),
        str(SKETCH),
    ]
    run = subprocess.run(args, capture_output=True, text=True, timeout=600)
    combined = (run.stdout + "\n" + run.stderr).strip()
    (OUT_DIR / "node2-esp32-build.txt").write_text(combined + "\n", encoding="utf-8")
    assert run.returncode == 0, f"Node 2 compile failed (exit {run.returncode}):\n{combined[-1500:]}"

    warnings = [l.strip() for l in combined.splitlines() if "warning:" in l]
    proj = SKETCH.name + ".ino"
    app_src = build_dir / (proj + ".bin")
    boot_src = build_dir / (proj + ".bootloader.bin")
    part_src = build_dir / (proj + ".partitions.bin")
    assert app_src.is_file() and boot_src.is_file() and part_src.is_file()

    app_dst = OUT_DIR / "node2-phase60a-app.bin"
    boot_dst = OUT_DIR / "node2-phase60a-bootloader.bin"
    part_dst = OUT_DIR / "node2-phase60a-partitions.bin"
    bootapp0_dst = OUT_DIR / "node2-phase60a-boot_app0.bin"
    shutil.copy2(app_src, app_dst)
    shutil.copy2(boot_src, boot_dst)
    shutil.copy2(part_src, part_dst)
    shutil.copy2(BOOT_APP0, bootapp0_dst)

    app_bytes = app_dst.stat().st_size
    sector_rounded = ((app_bytes + 4095) // 4096) * 4096
    assert sector_rounded <= APP0_PARTITION_BYTES, f"Binary {sector_rounded} exceeds app0 {APP0_PARTITION_BYTES}"

    # 2. Offline esptool image_info check (ZERO COM port access!)
    img = subprocess.run(
        [str(ESPTOOL), "--chip", "esp32", "image-info", str(app_dst)],
        capture_output=True, text=True, timeout=30
    )
    if img.returncode != 0:
        img = subprocess.run(
            [str(ESPTOOL), "--chip", "esp32", "image_info", str(app_dst)],
            capture_output=True, text=True, timeout=30
        )
    assert img.returncode == 0, f"esptool image_info failed: {img.stdout}\n{img.stderr}"
    (OUT_DIR / "node2-image-verification.txt").write_text(img.stdout, encoding="utf-8")
    assert "Checksum:" in img.stdout and "(valid)" in img.stdout
    assert "Validation hash:" in img.stdout and "(valid)" in img.stdout

    # Extract flash/RAM summary
    m_flash = re.search(r"Sketch uses (\d+) bytes \((\d+)%\) of program storage space\. Maximum is (\d+) bytes", run.stdout)
    m_ram = re.search(r"Global variables use (\d+) bytes \((\d+)%\) of dynamic memory.*?Maximum is (\d+) bytes", run.stdout)

    # 3. Verify Slots 3, 4, 5 remain fail-closed at compile time via ESP32 cross-compiler preprocessor (instant, zero core recompile)
    xtensa_gpp = next((Path(os.environ["LOCALAPPDATA"]) / "Arduino15/packages/esp32/tools").rglob("xtensa-esp32-elf-g++.exe"), None)
    assert xtensa_gpp and xtensa_gpp.is_file(), "Missing xtensa-esp32-elf-g++.exe"
    fail_closed = {}
    for bad_slot, expected_msg in [
        (3, "Node 3 hardware profile is UNCONFIGURED"),
        (4, "Node 4 hardware profile is UNCONFIGURED"),
        (5, "Node 5 is a demo database record only"),
    ]:
        r = subprocess.run([
            str(xtensa_gpp), "-x", "c++", "-E",
            f"-I{SKETCH}",
            f"-DLUMINAGRID_NODE_SLOT={bad_slot}",
            str(SKETCH / "NodeProfiles.h"),
        ], capture_output=True, text=True, timeout=15)
        fail_closed[f"slot{bad_slot}"] = (r.returncode != 0) and (expected_msg in (r.stdout + r.stderr))
        assert fail_closed[f"slot{bad_slot}"], f"Slot {bad_slot} did not fail closed as expected! stderr={r.stderr}"

    # 4. Write manifest & SHA256SUMS.txt
    app_sha = sha256_file(app_dst)
    boot_sha = sha256_file(boot_dst)
    part_sha = sha256_file(part_dst)
    bootapp0_sha = sha256_file(bootapp0_dst)

    manifest = {
        "release": "Phase 60A Independent Node 2 Firmware Candidate",
        "builtUtc": datetime.now(timezone.utc).isoformat(),
        "builtSlot": 2,
        "flashed": False,
        "uploadPerformed": False,
        "comPortAccessed": False,
        "expectedBootIdentity": {
            "slot": 2,
            "logicalNode": "node002",
            "deviceId": "lg22-node002",
            "sid": "2",
            "streetlightId": 2,
            "poleNumber": "P-002",
            "keyId": "k_node002_v1",
            "keyVersion": "1",
            "existingFirebaseAuthUid": "AUTxrmpmUka9R9w0SX42AlMdAc42",
        },
        "hardwareProfile": {
            "voltageAdcPin": 34,
            "currentAdcPin": 35,
            "ldrDigitalPin": 27,
            "relayControlPin": -1,
            "relayControlMode": "HARDWARE_LDR_CONTROL",
            "sim800RxPin": 16,
            "sim800TxPin": 17,
            "sim800Baud": 115200,
            "cellularApn": "internet",
            "acs712Variant": "5A_nominal_10k_20k_divider",
            "nominalVoltageDividerRatio": 5.0,
            "nominalZeroMv": 1666.667,
            "nominalSensitivityMvPerA": 123.3333,
            "benchVerified": False,
            "gprsDefaultArmed": False,
            "smsDefaultArmed": False,
        },
        "application": {
            "file": "node2-phase60a-app.bin",
            "bytes": app_bytes,
            "sectorRoundedBytes": sector_rounded,
            "sha256": app_sha,
            "offset": "0x10000",
            "fitsApp0Partition": sector_rounded <= APP0_PARTITION_BYTES,
            "programStorageBytes": int(m_flash[1]) if m_flash else None,
            "programStoragePct": int(m_flash[2]) if m_flash else None,
            "globalRamBytes": int(m_ram[1]) if m_ram else None,
            "globalRamPct": int(m_ram[2]) if m_ram else None,
        },
        "flashPartitionLayout": {
            "scheme": "default (4MB flash)",
            "bootloader": {"file": "node2-phase60a-bootloader.bin", "offset": "0x1000", "bytes": boot_dst.stat().st_size, "sha256": boot_sha},
            "partitions": {"file": "node2-phase60a-partitions.bin", "offset": "0x8000", "bytes": part_dst.stat().st_size, "sha256": part_sha},
            "bootApp0": {"file": "node2-phase60a-boot_app0.bin", "offset": "0xe000", "bytes": bootapp0_dst.stat().st_size, "sha256": bootapp0_sha},
            "app0": {"file": "node2-phase60a-app.bin", "offset": "0x10000", "maxBytes": APP0_PARTITION_BYTES},
            "nvs": {"label": "nvs", "offset": "0x9000", "size": "0x5000", "note": "Preserved by EraseFlash=none; private Node 2 NVS keys provisioned separately via Serial commands"},
        },
        "compiler": {
            "fqbn": FQBN,
            "extraFlags": "-DLUMINAGRID_NODE_SLOT=2",
            "esp32Core": "3.3.12",
            "tinyGsm": "0.12.0",
            "espSslClient": "3.1.3",
            "esptool": "5.3.1",
            "warningCount": len(warnings),
        },
        "compileTimeFailClosed": fail_closed,
        "sourceModifications": [
            {
                "path": "backend/ingestion-phase22n/firmware/LuminaGrid_Phase22N_Standalone_Node/NodeProfiles.h",
                "sha256": sha256_file(SKETCH / "NodeProfiles.h"),
                "summary": "Updated node2ProvisionalProfile() with confirmed hardware (ACS712 5A nominal 10k/20k divider 1666.667mV / 123.3333mV/A, benchVerified=false, Smart APN internet, 115200 baud, HARDWARE_LDR_CONTROL, GPIO26 unused). Node 1/3/4 profiles unchanged.",
            },
            {
                "path": "backend/ingestion-phase22n/firmware/LuminaGrid_Phase22N_Standalone_Node/LuminaGrid_Phase22N_Standalone_Node.ino",
                "sha256": sha256_file(SKETCH / "LuminaGrid_Phase22N_Standalone_Node.ino"),
                "summary": "Generalized 8 gProfile.slot == 1 cadence/telemetry gates to gProfile.slot >= 1 && gProfile.slot <= 4 so Node 2 uses the validated Phase 49 7-stage cellular path, 45s nominal cadence, 20s modem quiet interval, and 20s->40s->60s exponential backoff.",
            },
            {
                "path": "backend/ingestion-phase22n/test/phase22a-native.cpp",
                "sha256": sha256_file(REPO / "backend/ingestion-phase22n/test/phase22a-native.cpp"),
                "summary": "Updated Node 2 APN assertion and added testNode2UncalibratedProductionArmingRejection() verifying uncalibrated/unprovisioned arming rejection and sid=2 canonical payload generation.",
            },
        ],
        "frozenNode1Reference": {
            "file": "docs/deployment/phase49/node1-phase49-ntp-fallback-app.bin",
            "sha256": sha256_file(REPO / "docs/deployment/phase49/node1-phase49-ntp-fallback-app.bin"),
            "matchesPhase49FrozenHash": sha256_file(REPO / "docs/deployment/phase49/node1-phase49-ntp-fallback-app.bin") == "a4faf7a8414078f5323020ce6f2a678401c31a6b9d8c77f771cbf97a5218abef",
        },
        "esptoolVerified": True,
        "flashReadyForSeparateAuthorization": True,
    }
    (OUT_DIR / "node2-release-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "SHA256SUMS.txt").write_text(
        f"{app_sha}  node2-phase60a-app.bin\n"
        f"{boot_sha}  node2-phase60a-bootloader.bin\n"
        f"{part_sha}  node2-phase60a-partitions.bin\n"
        f"{bootapp0_sha}  node2-phase60a-boot_app0.bin\n",
        encoding="utf-8",
    )
    print(json.dumps({
        "ok": True,
        "appBytes": app_bytes,
        "sectorRoundedBytes": sector_rounded,
        "appSha256": app_sha,
        "warnings": len(warnings),
        "failClosed": fail_closed,
        "node1FrozenIntact": manifest["frozenNode1Reference"]["matchesPhase49FrozenHash"],
    }, indent=2))


if __name__ == "__main__":
    main()
