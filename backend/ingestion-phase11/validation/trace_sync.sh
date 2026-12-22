#!/usr/bin/env bash
# Extract an Ubuntu trace utility and the pinned runtime in an isolated lab path.
set -euo pipefail
umask 077
here=$(realpath "$(dirname "$0")")
archive=$(realpath "${1:?Supply the pinned Linux x64 Node archive}")
pin=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["linux_x64"]["sha256"])' "$here/../runtime-pin.json")
printf '%s  %s\n' "$pin" "$archive" | sha256sum --check --status
work=$(mktemp -d /var/tmp/LuminaGrid-Phase11-Sync-XXXXXXXX)
test "$(findmnt -n -o FSTYPE -T "$work")" = ext4
cd "$work"
apt-get -qq download strace=6.19+ds-0ubuntu5 libunwind8
package=(strace_*_amd64.deb)
test "${#package[@]}" = 1
dpkg-deb -x "${package[0]}" tools
lib=(libunwind8_*_amd64.deb)
test "${#lib[@]}" = 1
dpkg-deb -x "${lib[0]}" tools
mkdir runtime
tar -xJf "$archive" --strip-components=1 -C runtime node-v24.22.3-linux-x64/bin/node
unset NODE_OPTIONS NODE_COMPILE_CACHE
export NODE_DISABLE_COMPILE_CACHE=1
runtime/bin/node "$here/../src/runtime-probe.cjs"
LD_LIBRARY_PATH="$work/tools/usr/lib/x86_64-linux-gnu" tools/usr/bin/strace -qq -yy -o sync.trace -e trace=fsync,fdatasync runtime/bin/node -e '
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("sync.sqlite");
try {
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; CREATE TABLE audit(id INTEGER PRIMARY KEY)");
  assert.equal(db.prepare("PRAGMA synchronous").get().synchronous, 2);
  db.exec("BEGIN IMMEDIATE; INSERT INTO audit VALUES(1); COMMIT");
  assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0);
} finally { db.close(); }
'
python3 - <<'PY'
import json,re
from pathlib import Path
calls=Path("sync.trace").read_text().splitlines()
def count(pattern):
    return sum(bool(re.search(pattern+r">\)\s+= 0$", call)) for call in calls)
wal=count("sync[.]sqlite-wal")
main=count("sync[.]sqlite")
assert wal>0 and main>0, calls
print(json.dumps({"filesystem":"ext4","tool":"strace 6.19+ds-0ubuntu5","wal_sync_success":wal,"main_db_sync_success":main,"result":"PASS"}))
PY
