"""Verify the isolated SDK output without a serial connection."""
import json
import re
import subprocess
from pathlib import Path

here = Path(__file__).resolve().parent
project = "/var/tmp/luminagrid-phase19-sdk/phase19-project"
prefix = ["wsl.exe", "-d", "Ubuntu", "--exec"]
def local(*args):
    return subprocess.check_output(prefix + list(args), text=True, timeout=20).strip()

sdk = local("cat", project + "/sdkconfig.phase19")
symbols = local("cat", project + "/build/phase19-symbols.txt")
checks = {
    "core_dump_none": "CONFIG_ESP_COREDUMP_ENABLE_TO_NONE=y" in sdk,
    "silent_panic": "CONFIG_ESP_SYSTEM_PANIC_SILENT_REBOOT=y" in sdk,
    "debugger_aware_panic_off": "# CONFIG_ESP_DEBUG_OCDAWARE is not set" in sdk,
    "runtime_and_panic_gdb_off": all(f"# CONFIG_{key} is not set" in sdk
        for key in ["ESP_SYSTEM_GDBSTUB_RUNTIME", "ESP_SYSTEM_PANIC_GDBSTUB"]),
    "dump_and_stub_symbols_absent": not re.search(r"\besp_(?:core_dump|gdbstub)\w*", symbols),
    "sketch_and_bearssl_linked": "LabApplication4send" in symbols and "br_ssl_client_reset" in symbols,
    "hardware_guard_macro_in_compile": bool(re.search(
        r"LG18_ENABLE_PHYSICAL_PROFILE", local("grep", "-m", "1", "LG18_ENABLE_PHYSICAL_PROFILE",
                                              project + "/build/compile_commands.json"))),
    "scratch_interpreter_no_home_link": local("sh", "-c",
        'if [ -L "$HOME/.local/bin/python3.12" ]; then readlink "$HOME/.local/bin/python3.12"; fi')
        .find("/var/tmp/luminagrid-phase19-sdk") == -1,
}
if not all(checks.values()):
    raise RuntimeError(checks)
source = Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Node1_RAM_Lab_Test")
from hashlib import sha256
for file in source.iterdir():
    if file.suffix not in {".h", ".ino"}:
        continue
    staged = "firmware.cpp" if file.suffix == ".ino" else file.name
    assert sha256(file.read_bytes()).hexdigest() == local("sha256sum", project + "/main/" + staged).split()[0], staged
binary = project + "/build/luminagrid_phase19.bin"
report = {
    "result": "PASS", "board_target": "esp32", "idf": "5.5.5", "arduino": "3.3.12",
    "checks": checks, "phase18_sources_byte_identical": True,
    "app_binary": binary, "app_sha256": local("sha256sum",binary).split()[0],
    "sdkconfig_sha256": local("sha256sum", project+"/sdkconfig.phase19").split()[0],
    "binary_bytes": int(local("stat","-c","%s",binary)),
    "build_defaults_only": "2 MB, single app partition",
    "upload_performed": False, "real_device": "NOT VERIFIED",
}
(here/"sdk-evidence.json").write_text(json.dumps(report, indent=2)+"\n")
print(json.dumps(report, indent=2))
