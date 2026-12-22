#!/usr/bin/env bash
# No installation, external listener, persistent mount change, or service startup.
set -euo pipefail
umask 077
here=$(realpath "$(dirname "$0")")
root=$(realpath "$here/../../..")
archive=$(realpath "${1:?Supply the pinned Linux x64 Node archive}")
pin=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["linux_x64"]["sha256"])' "$here/../runtime-pin.json")
printf '%s  %s\n' "$pin" "$archive" | sha256sum --check --status
work=$(mktemp -d /var/tmp/LuminaGrid-Phase11-XXXXXXXX)
mkdir "$work/work" "$work/runtime"
tar -xJf "$archive" --strip-components=1 -C "$work/runtime" node-v24.22.3-linux-x64/bin/node
node="$work/runtime/bin/node"
unset NODE_OPTIONS NODE_COMPILE_CACHE DEBUG GOOGLE_APPLICATION_CREDENTIALS FIREBASE_SERVICE_ACCOUNT FIREBASE_DATABASE_URL FIREBASE_TOKEN
export TMPDIR="$work/work" NODE_DISABLE_COMPILE_CACHE=1
test "$(findmnt -n -o FSTYPE -T "$TMPDIR")" = ext4
printf 'Local filesystem: %s, UID: %s\n' "$(findmnt -n -o FSTYPE -T "$TMPDIR")" "$(id -u)"
"$node" "$here/../src/runtime-probe.cjs"
"$node" --test --test-reporter=tap "$here/../test/durability.test.cjs"
"$node" "$here/../test/linux-filesystem.cjs" permissions "$TMPDIR"
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 -keyout "$work/ca.key" -out "$work/ca.pem" -subj '/CN=Phase11 test CA' -addext 'basicConstraints=critical,CA:TRUE' >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -nodes -keyout "$work/leaf.key" -out "$work/leaf.csr" -subj '/CN=receipt.phase10.test' >/dev/null 2>&1
printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature,keyEncipherment' 'extendedKeyUsage=serverAuth' 'subjectAltName=DNS:receipt.phase10.test' > "$work/leaf.ext"
openssl x509 -req -in "$work/leaf.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial -out "$work/leaf.pem" -days 2 -sha256 -extfile "$work/leaf.ext" >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout "$work/wrong.key" -out "$work/wrong.pem" -subj '/CN=Phase11 untrusted CA' >/dev/null 2>&1
export PHASE11_TLS_FIXTURE="$work/tls.json"
python3 -c 'import json,sys; json.dump({"directory":sys.argv[1],"hostname":"receipt.phase10.test"},open(sys.argv[2],"w"))' "$work" "$PHASE11_TLS_FIXTURE"
export NODE_OPTIONS="--require \"$here/linux-preload.cjs\""
"$node" --test --test-reporter=tap "$root/backend/ingestion-phase10/test/phase10.test.cjs"
unset NODE_OPTIONS PHASE11_TLS_FIXTURE
# The unit remains disabled. Substitute only the unavailable ExecStart driver
# and runtime paths in the transient validation copy. No systemctl invocation.
sed "s@^ExecStart=.*@ExecStart=$node --version@" \
  "$root/backend/ingestion-phase10/deployment/luminagrid-receipt.service.disabled" > "$work/luminagrid-receipt.service"
systemd-analyze verify --man=no --generators=no --recursive-errors=no "$work/luminagrid-receipt.service"
printf 'systemd %s static unit verification: PASS (temporary ExecStart substitution)\n' "$(systemd-analyze --version | head -n 1)"
mkdir "$work/capped"
if unshare --user --map-root-user --mount --propagation private --fork sh -c '
  set -eu
  mount -t tmpfs -o size=1024k,mode=0700 tmpfs "$3"
  exec "$1" "$2" enospc "$3"
' sh "$node" "$here/../test/linux-filesystem.cjs" "$work/capped"; then
  printf 'Bounded filesystem drill: PASS\n'
else
  printf 'Bounded filesystem drill: FAILED or mount unavailable\n'
  exit 1
fi
