#!/usr/bin/env bash
set -euo pipefail
umask 077

pinned=/var/tmp/luminagrid-phase19-sdk
prior="$pinned/phase19-project"
work=/var/tmp/luminagrid-phase20c-sdk
source_root="$(cd -- "$(dirname -- "$0")" && pwd)"
export IDF_PATH="$pinned/esp-idf" IDF_TOOLS_PATH="$pinned/tools" IDF_COMPONENT_MANAGER=1
export IDF_PYTHON_ENV_PATH="$(find "$IDF_TOOLS_PATH/python_env" -mindepth 1 -maxdepth 1 -type d -name 'idf5.5_py3.12_env' -print -quit)"
xtensa="$(find "$IDF_TOOLS_PATH/tools/xtensa-esp-elf" -name xtensa-esp32-elf-gcc -printf '%h\n' -quit)"
ulp="$(find "$IDF_TOOLS_PATH/tools/esp32ulp-elf" -name esp32ulp-elf-as -printf '%h\n' -quit)"
export ESP_ROM_ELF_DIR="$(find "$IDF_TOOLS_PATH/tools/esp-rom-elfs" -name esp32_rev0_rom.elf -printf '%h\n' -quit)"
test -x "$IDF_PYTHON_ENV_PATH/bin/python"
test -n "$xtensa"
test -n "$ulp"
test -n "$ESP_ROM_ELF_DIR"
export PATH="$IDF_PYTHON_ENV_PATH/bin:$xtensa:$ulp:$pinned/env/bin:$PATH"
test "$(readlink /proc/self/ns/net)" != "$(readlink /proc/1/ns/net)"
test "$(ip -o link show | awk -F': ' '{print $2}')" = lo
mkdir -p "$work/project/main" "$work/project/managed_components"
cp -a "$source_root/sdk/." "$work/project/"
cp -a "$prior/managed_components/." "$work/project/managed_components/"
cp "$prior/dependencies.lock" "$work/project/dependencies.lock"
cp -a "$prior/main/"*.h "$prior/main/firmware.cpp" "$work/project/main/"
cp -a "$prior/main/vendor" "$work/project/main/"
cmp -s "$prior/main/firmware.cpp" "$work/project/main/firmware.cpp"
for file in "$prior/main/"*.h; do cmp -s "$file" "$work/project/main/$(basename "$file")"; done
diff -qr "$prior/main/vendor" "$work/project/main/vendor" >/dev/null
cd "$work/project"
python "$IDF_PATH/tools/idf.py" -DIDF_TARGET=esp32 -DSDKCONFIG="$work/project/sdkconfig.phase20c" app
python -m esp_idf_size "$work/project/build/luminagrid_phase20c.map"
mkdir -p "$work/app-only"
install -m 600 "$work/project/build/luminagrid_phase20c.bin" "$work/app-only/luminagrid_phase20c-app-only.bin"
cmp -s "$work/project/build/luminagrid_phase20c.bin" "$work/app-only/luminagrid_phase20c-app-only.bin"
