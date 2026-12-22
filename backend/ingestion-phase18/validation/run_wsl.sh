#!/usr/bin/env bash
# Disposable local-only harness. No service installation, Tailscale or Firebase.
set -euo pipefail
umask 077
root=$(realpath "$(dirname "$0")/../../..")
archive=$(realpath "$1")
pin=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["linux_x64"]["sha256"])' \
  "$root/backend/ingestion-phase11/runtime-pin.json")
printf '%s  %s\n' "$pin" "$archive" | sha256sum --check --status
work=$(mktemp -d /var/tmp/LuminaGrid-Phase18-XXXXXXXX)
trap 'case "$work" in /var/tmp/LuminaGrid-Phase18-????????) rm -rf -- "$work";; esac' EXIT
mkdir "$work/runtime" "$work/data"
tar -xJf "$archive" --strip-components=1 -C "$work/runtime" node-v24.22.3-linux-x64/bin/node
node="$work/runtime/bin/node"
unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_DEBUG NODE_DEBUG_NATIVE DEBUG GOOGLE_APPLICATION_CREDENTIALS \
  FIREBASE_SERVICE_ACCOUNT FIREBASE_DATABASE_URL FIREBASE_TOKEN NODE_EXTRA_CA_CERTS SSLKEYLOGFILE
export TMPDIR="$work/data" NODE_DISABLE_COMPILE_CACHE=1
test "$(findmnt -n -o FSTYPE -T "$TMPDIR")" = ext4
hostname=receipt.phase18.test
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 -keyout "$work/root.key" \
  -out "$work/ca.pem" -subj '/CN=LuminaGrid Phase18 disposable root' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:1' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -nodes -keyout "$work/intermediate.key" \
  -out "$work/intermediate.csr" -subj '/CN=LuminaGrid Phase18 disposable intermediate' >/dev/null 2>&1
printf '%s\n' 'basicConstraints=critical,CA:TRUE,pathlen:0' 'keyUsage=critical,keyCertSign,cRLSign' > "$work/intermediate.ext"
openssl x509 -req -in "$work/intermediate.csr" -CA "$work/ca.pem" -CAkey "$work/root.key" -CAcreateserial \
  -out "$work/intermediate.pem" -days 2 -sha256 -extfile "$work/intermediate.ext" >/dev/null 2>&1
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -keyout "$work/leaf.key" -out "$work/leaf.csr" -subj "/CN=$hostname" >/dev/null 2>&1
printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature' \
  'extendedKeyUsage=serverAuth' "subjectAltName=DNS:$hostname" > "$work/leaf.ext"
openssl x509 -req -in "$work/leaf.csr" -CA "$work/intermediate.pem" -CAkey "$work/intermediate.key" \
  -CAcreateserial -out "$work/cert.pem" -days 2 -sha256 -extfile "$work/leaf.ext" >/dev/null 2>&1
cat "$work/cert.pem" "$work/intermediate.pem" > "$work/leaf.pem"
openssl verify -purpose sslserver -verify_hostname "$hostname" -CAfile "$work/ca.pem" \
  -untrusted "$work/intermediate.pem" "$work/cert.pem" >/dev/null
printf '{"directory":"%s","hostname":"%s"}\n' "$work" "$hostname" > "$work/tls.json"
export PHASE18_TLS_FIXTURE="$work/tls.json"
"$node" "$root/backend/ingestion-phase18/validation/wsl_lab.cjs"
