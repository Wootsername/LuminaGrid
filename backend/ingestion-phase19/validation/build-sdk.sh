#!/usr/bin/env bash
set -euo pipefail
umask 077
work=/var/tmp/luminagrid-phase19-sdk
export IDF_TOOLS_PATH="$work/tools" PATH="$work/env/bin:$PATH"
export IDF_PATH="$work/esp-idf"
export IDF_PYTHON_ENV_PATH="$(find "$IDF_TOOLS_PATH/python_env" -mindepth 1 -maxdepth 1 -type d -name "idf5.5_py3.12_env" -print -quit)"
test -x "$IDF_PYTHON_ENV_PATH/bin/python"
xtensa="$(find "$IDF_TOOLS_PATH/tools/xtensa-esp-elf" -name xtensa-esp32-elf-gcc -printf '%h\n' -quit)"
ulp="$(find "$IDF_TOOLS_PATH/tools/esp32ulp-elf" -name esp32ulp-elf-as -printf '%h\n' -quit)"
test -n "$xtensa"
test -n "$ulp"
export ESP_ROM_ELF_DIR="$(find "$IDF_TOOLS_PATH/tools/esp-rom-elfs" -type f -name 'esp32_rev0_rom.elf' -printf '%h\n' -quit)"
export PATH="$IDF_PYTHON_ENV_PATH/bin:$xtensa:$ulp:$PATH"
source_root="$1"
arduino="$2"
lab="$arduino/LuminaGrid_GPRS_Node1_RAM_Lab_Test"
libraries="$arduino/LuminaGrid_GPRS_Secure_Ingestion_Isolation/dependencies"
project="$work/phase19-project"
mkdir -p "$project/main/vendor/TinyGSM" "$project/main/vendor/ESP_SSLClient"
cp -a "$source_root/backend/ingestion-phase19/sdk/." "$project/"
cp "$lab/"*.h "$project/main/"
cp "$lab/LuminaGrid_GPRS_Node1_RAM_Lab_Test.ino" "$project/main/firmware.cpp"
cp -a "$libraries/TinyGSM-0.12.0/src" "$project/main/vendor/TinyGSM/"
cp -a "$libraries/ESP_SSLClient-3.1.3/src" "$project/main/vendor/ESP_SSLClient/"
cd "$project"
python "$IDF_PATH/tools/idf.py" -DIDF_TARGET=esp32 -DSDKCONFIG="$project/sdkconfig.phase19" build
grep -Fx 'CONFIG_ESP_COREDUMP_ENABLE_TO_NONE=y' sdkconfig.phase19
grep -Fx 'CONFIG_ESP_SYSTEM_PANIC_SILENT_REBOOT=y' sdkconfig.phase19
grep -Fx '# CONFIG_ESP_DEBUG_OCDAWARE is not set' sdkconfig.phase19
if grep -E '^CONFIG_(ESP_COREDUMP_ENABLE_TO_(FLASH|UART)|ESP_SYSTEM_PANIC_GDBSTUB|ESP_SYSTEM_GDBSTUB_RUNTIME)=y' sdkconfig.phase19; then exit 1; fi
xtensa-esp32-elf-nm --defined-only build/luminagrid_phase19.elf > build/phase19-symbols.txt
if grep -E '[[:space:]](esp_core_dump_write|esp_gdbstub_panic_handler)$' build/phase19-symbols.txt; then exit 1; fi
sha256sum build/luminagrid_phase19.bin sdkconfig.phase19
python "$IDF_PATH/tools/idf.py" size
