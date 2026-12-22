"""Inspect compile resources and verify the firmware's crash-dump build guard."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

here = Path(__file__).resolve().parent
build = json.loads((here / "compile-results.json").read_text(encoding="utf-8"))
if build["exit_code"] != 0 or build["upload_performed"]:
    raise RuntimeError("expected the compiled, unflashed lab artifact")
directory = Path(build["build_directory"])
binary = Path(build["application_binary"])
if hashlib.sha256(binary.read_bytes()).hexdigest() != build["application_sha256"]:
    raise RuntimeError("application artifact hash mismatch")
sdk = (directory / "sdkconfig").read_text()
stack = int(re.search(r"^CONFIG_ARDUINO_LOOP_STACK_SIZE=(\d+)$", sdk, re.MULTILINE)[1])
dumps = "CONFIG_ESP_COREDUMP_ENABLE_TO_FLASH=y" in sdk
flash_options = (directory / "flash_args").read_text().splitlines()[0].strip()

tool = Path(os.environ["LOCALAPPDATA"]) / "Arduino15/packages/esp32/tools/esp-x32/2601/bin/xtensa-esp32-elf-g++.exe"
source = Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Node1_RAM_Lab_Test")
cases = [
    ("stock_profile_disabled", ["CONFIG_ESP_COREDUMP_ENABLE_TO_FLASH=1"], False, True),
    ("armed_flash_dump_rejected", ["LG18_ENABLE_PHYSICAL_PROFILE=1", "CONFIG_ESP_COREDUMP_ENABLE_TO_FLASH=1"], True, False),
    ("armed_uart_dump_rejected", ["LG18_ENABLE_PHYSICAL_PROFILE=1", "CONFIG_ESP_COREDUMP_ENABLE_TO_NONE=1",
                                  "CONFIG_ESP_COREDUMP_ENABLE_TO_UART=1"], True, False),
    ("armed_gdb_stub_rejected", ["LG18_ENABLE_PHYSICAL_PROFILE=1", "CONFIG_ESP_COREDUMP_ENABLE_TO_NONE=1",
                                 "CONFIG_ESP_SYSTEM_PANIC_GDBSTUB=1"], True, False),
    ("armed_no_dump_header_configuration_allowed", ["LG18_ENABLE_PHYSICAL_PROFILE=1",
                                                     "CONFIG_ESP_COREDUMP_ENABLE_TO_NONE=1"], True, True),
]
outcomes = {}
with tempfile.TemporaryDirectory(prefix="LuminaGrid-Phase18-guard-") as temp:
    for label, macros, armed, should_compile in cases:
        check = Path(temp) / "guard.cpp"
        check.write_text('#include "HardwareBuildGuard.h"\nstatic_assert(hardwareProfileEnabled == ' +
                         str(armed).lower() + ', "unexpected profile gate");\n')
        result = subprocess.run([str(tool), "-std=c++17", "-fsyntax-only", "-I", str(source),
                                 *("-D" + option for option in macros), str(check)],
                                capture_output=True, text=True, timeout=20)
        passed = ((result.returncode == 0) == should_compile and
                  (should_compile or "core dumps and panic GDB stub disabled" in result.stderr))
        outcomes[label] = passed
        if not passed:
            raise RuntimeError(label + "\n" + result.stderr)

report = {
    "result": "PASS",
    "compile_application_sha256_verified": True,
    "flash_bytes": build["flash_bytes"],
    "static_global_ram_bytes": build["global_ram_bytes"],
    "build_default_flags_not_board_inventory": flash_options,
    "stock_sdk_flash_core_dump_enabled": dumps,
    "loop_task_stack_bytes": stack,
    "tls_static_buffers_bytes": {"receive": 16709, "send": 16469},
    "minimum_free_heap_before_tls_bytes": 100000,
    "credential_binary_frame_bytes": 84,
    "firmware_wire_request_limit_bytes": 1536,
    "firmware_response_limit_bytes": 2304,
    "firmware_response_body_limit_bytes": 256,
    "build_guard_cases": outcomes,
    "verified_actual_board_stack_heap_and_flash_layout": "NOT VERIFIED",
}
(here / "resource-results.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
print(json.dumps(report, indent=2))
