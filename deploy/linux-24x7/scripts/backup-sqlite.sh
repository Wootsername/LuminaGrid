#!/usr/bin/env bash
set -euo pipefail

LEDGER_DIR="${LUMINAGRID_LEDGER_DIR:-/var/lib/luminagrid/ledgers}"
BACKUP_ROOT="${LUMINAGRID_BACKUP_DIR:-/var/backups/luminagrid}"
RETENTION_DAYS="${LUMINAGRID_BACKUP_RETENTION_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="${BACKUP_ROOT}/${STAMP}"

mkdir -p "${DEST}"
chmod 700 "${DEST}"

for db in "${LEDGER_DIR}"/*.sqlite; do
  [ -f "${db}" ] || continue
  base="$(basename "${db}")"
  sqlite3 "${db}" ".backup '${DEST}/${base}'"
  sha256sum "${DEST}/${base}" >> "${DEST}/SHA256SUMS.txt"
done

find "${BACKUP_ROOT}" -mindepth 1 -maxdepth 1 -type d -mtime "+${RETENTION_DAYS}" -exec rm -rf {} +
echo "Backup complete: ${DEST}"
