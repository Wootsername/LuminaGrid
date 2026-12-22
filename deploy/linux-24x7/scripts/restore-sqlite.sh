#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "Usage: $0 <backup-dir-with-SHA256SUMS.txt> <target-ledger-dir>" >&2
  exit 2
fi

SRC_DIR="$1"
DST_DIR="$2"

if [ ! -f "${SRC_DIR}/SHA256SUMS.txt" ]; then
  echo "[ERROR] Missing SHA256SUMS.txt in ${SRC_DIR}" >&2
  exit 1
fi

echo "Verifying backup checksums..."
(cd "${SRC_DIR}" && sha256sum -c SHA256SUMS.txt)

mkdir -p "${DST_DIR}"
for db in "${SRC_DIR}"/*.sqlite; do
  [ -f "${db}" ] || continue
  base="$(basename "${db}")"
  if [ -f "${DST_DIR}/${base}-wal" ] || [ -f "${DST_DIR}/${base}-shm" ]; then
    echo "[ERROR] Active WAL/SHM sidecar detected for ${base}. Stop LuminaGrid services before restoring!" >&2
    exit 1
  fi
  sqlite3 "${db}" "PRAGMA integrity_check;" | grep -qx "ok"
  cp -a "${db}" "${DST_DIR}/${base}"
  echo "[OK] Restored ${base}"
done
echo "Restore complete. Verify PRAGMA integrity_check and replay history before opening production admission."
