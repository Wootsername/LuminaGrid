#!/usr/bin/env bash
set -euo pipefail
umask 077
work=/var/tmp/luminagrid-phase19-sdk
mkdir -p "$work"
export IDF_TOOLS_PATH="$work/tools" UV_PYTHON_INSTALL_DIR="$work/python" UV_CACHE_DIR="$work/cache" UV_PYTHON_BIN_DIR="$work/bin" PIP_CACHE_DIR="$work/pip-cache"
cd "$work"
if [ ! -x ./uv ]; then
python3 - <<'PY'
import hashlib, io, json, pathlib, urllib.request, zipfile
data=json.load(urllib.request.urlopen("https://pypi.org/pypi/uv/0.9.30/json", timeout=30))
item=next(x for x in data["urls"] if x["filename"].endswith("manylinux_2_17_x86_64.manylinux2014_x86_64.whl"))
with urllib.request.urlopen(item["url"], timeout=45) as src: payload=src.read()
assert hashlib.sha256(payload).hexdigest()==item["digests"]["sha256"]
with zipfile.ZipFile(io.BytesIO(payload)) as archive:
    binary=next(name for name in archive.namelist() if name.endswith("/scripts/uv"))
    dest=pathlib.Path("uv")
    dest.write_bytes(archive.read(binary))
    dest.chmod(0o700)
PY
fi
if [ ! -d esp-idf/.git ]; then
  git clone --depth 1 --branch v5.5.5 --recursive --shallow-submodules -j 8 https://github.com/espressif/esp-idf.git esp-idf &
  clone_pid=$!
fi
./uv python install 3.12.12
if [ ! -x env/bin/python ]; then ./uv venv --python 3.12.12 --seed env; fi
./uv pip install --python env/bin/python cmake==4.4.5 ninja==1.13.2
export PATH="$work/env/bin:$PATH"
if [ -n "${clone_pid:-}" ]; then wait "$clone_pid"; fi
test "$(git -C esp-idf rev-parse HEAD)" = b774170ff46c393eeb5e495ea37936038d3f4f4f
git -C esp-idf describe --exact-match --tags
cd esp-idf
env_cfg="$work/env/bin/python"
"$env_cfg" tools/idf_tools.py install xtensa-esp-elf esp32ulp-elf esp-rom-elfs --targets esp32
"$work/python/cpython-3.12.12-linux-x86_64-gnu/bin/python3.12" tools/idf_tools.py install-python-env
