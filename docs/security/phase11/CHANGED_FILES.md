# Phase 11 exact changed-file and preservation evidence

Phase 11 added 50 files across backend/ingestion-phase11 and docs/security/phase11.
SHA-256 verified 1393 existing files across the repository and 12 LuminaGrid Arduino directories.
All baseline files match. The check found no missing files or additions outside Phase 11, and the previous Git status entries remain present.

The baseline excludes .git, node_modules and __pycache__. Runtime binaries and disposable databases and certificates were kept in lab temporary directories.
The manifest has SHA-256 and byte counts for the new paths. Its self-hash is omitted.

## Added files

- backend/ingestion-phase11/README.md
- backend/ingestion-phase11/runtime-pin.json
- backend/ingestion-phase11/src/runtime-probe.cjs
- backend/ingestion-phase11/src/snapshot-guard.cjs
- backend/ingestion-phase11/test/durability.test.cjs
- backend/ingestion-phase11/test/ledger-child.cjs
- backend/ingestion-phase11/test/linux-filesystem.cjs
- backend/ingestion-phase11/validation/created-files.json
- backend/ingestion-phase11/validation/database-debug.log
- backend/ingestion-phase11/validation/finalize.py
- backend/ingestion-phase11/validation/initial-linux-output.txt
- backend/ingestion-phase11/validation/initial-linux-results.json
- backend/ingestion-phase11/validation/initial-linux-sync-output.txt
- backend/ingestion-phase11/validation/initial-phase11_durability-output.txt
- backend/ingestion-phase11/validation/initial-test-results.json
- backend/ingestion-phase11/validation/linux-output.txt
- backend/ingestion-phase11/validation/linux-preload.cjs
- backend/ingestion-phase11/validation/linux-results.json
- backend/ingestion-phase11/validation/linux-sync-output.txt
- backend/ingestion-phase11/validation/phase10_receipt-output.txt
- backend/ingestion-phase11/validation/phase11_durability-output.txt
- backend/ingestion-phase11/validation/phase7-candidate.rules.json
- backend/ingestion-phase11/validation/phase7.emulator.json
- backend/ingestion-phase11/validation/phase7_emulator-output.txt
- backend/ingestion-phase11/validation/phase7_https-output.txt
- backend/ingestion-phase11/validation/phase7_protocol-output.txt
- backend/ingestion-phase11/validation/phase8-candidate.rules.json
- backend/ingestion-phase11/validation/phase8.emulator.json
- backend/ingestion-phase11/validation/phase8_emulator-output.txt
- backend/ingestion-phase11/validation/phase8_native-output.txt
- backend/ingestion-phase11/validation/phase8_policy-output.txt
- backend/ingestion-phase11/validation/phase9_readiness-output.txt
- backend/ingestion-phase11/validation/preload.cjs
- backend/ingestion-phase11/validation/prepare_regression_tls.py
- backend/ingestion-phase11/validation/prepare_tls.py
- backend/ingestion-phase11/validation/preservation-baseline.json
- backend/ingestion-phase11/validation/preservation-report.json
- backend/ingestion-phase11/validation/preservation.py
- backend/ingestion-phase11/validation/run_linux.sh
- backend/ingestion-phase11/validation/run_windows.py
- backend/ingestion-phase11/validation/run_wsl.py
- backend/ingestion-phase11/validation/static-checks.json
- backend/ingestion-phase11/validation/test-results.json
- backend/ingestion-phase11/validation/tls-fixture.json
- backend/ingestion-phase11/validation/tls-fixtures.json
- backend/ingestion-phase11/validation/trace_sync.sh
- backend/ingestion-phase11/validation/windows-runtime.json
- docs/security/phase11/CHANGED_FILES.md
- docs/security/phase11/HOST_AND_RECOVERY.md
- docs/security/phase11/PHASE11_VALIDATION_REPORT.md
