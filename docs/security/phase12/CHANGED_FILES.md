# Phase 12 exact changed-file and preservation evidence

Phase 12 added 55 files across backend/ingestion-phase12 and docs/security/phase12.
SHA-256 verified 1443 existing files across the repository and 12 LuminaGrid Arduino directories.
All baseline files match. The check found no missing files or additions outside Phase 12, and the previous Git status entries remain present.

The baseline excludes .git, node_modules and __pycache__. Runtime binaries and disposable databases, synthetic credentials and certificates were kept in lab temporary directories.
The manifest has SHA-256 and byte counts for the new paths. Its self-hash is omitted.

## Added files

- backend/ingestion-phase12/.gitignore
- backend/ingestion-phase12/README.md
- backend/ingestion-phase12/deployment/luminagrid-receipt.service.disabled
- backend/ingestion-phase12/deployment/node-linux.sha256
- backend/ingestion-phase12/deployment/profile.disabled.json
- backend/ingestion-phase12/src/approval.cjs
- backend/ingestion-phase12/src/cli.cjs
- backend/ingestion-phase12/src/linux-layout.cjs
- backend/ingestion-phase12/src/protected-files.cjs
- backend/ingestion-phase12/src/provider.cjs
- backend/ingestion-phase12/src/runtime.cjs
- backend/ingestion-phase12/src/service.cjs
- backend/ingestion-phase12/test/fixtures.cjs
- backend/ingestion-phase12/test/protected-receipt.test.cjs
- backend/ingestion-phase12/test/receipt-child.cjs
- backend/ingestion-phase12/validation/created-files.json
- backend/ingestion-phase12/validation/database-debug.log
- backend/ingestion-phase12/validation/finalize.py
- backend/ingestion-phase12/validation/initial-phase7_protocol-output.txt
- backend/ingestion-phase12/validation/initial-test-results.json
- backend/ingestion-phase12/validation/linux-output.txt
- backend/ingestion-phase12/validation/linux-preload.cjs
- backend/ingestion-phase12/validation/linux-results.json
- backend/ingestion-phase12/validation/old-runtime-rejected.json
- backend/ingestion-phase12/validation/phase10_receipt-output.txt
- backend/ingestion-phase12/validation/phase11_durability-output.txt
- backend/ingestion-phase12/validation/phase12_protected_receipt-output.txt
- backend/ingestion-phase12/validation/phase7-candidate.rules.json
- backend/ingestion-phase12/validation/phase7.emulator.json
- backend/ingestion-phase12/validation/phase7_emulator-output.txt
- backend/ingestion-phase12/validation/phase7_https-output.txt
- backend/ingestion-phase12/validation/phase7_protocol-output.txt
- backend/ingestion-phase12/validation/phase8-candidate.rules.json
- backend/ingestion-phase12/validation/phase8.emulator.json
- backend/ingestion-phase12/validation/phase8_emulator-output.txt
- backend/ingestion-phase12/validation/phase8_native-output.txt
- backend/ingestion-phase12/validation/phase8_policy-output.txt
- backend/ingestion-phase12/validation/phase9_readiness-output.txt
- backend/ingestion-phase12/validation/preload.cjs
- backend/ingestion-phase12/validation/prepare_regression_tls.py
- backend/ingestion-phase12/validation/prepare_tls.py
- backend/ingestion-phase12/validation/preservation-baseline.json
- backend/ingestion-phase12/validation/preservation-report.json
- backend/ingestion-phase12/validation/preservation.py
- backend/ingestion-phase12/validation/run_linux.sh
- backend/ingestion-phase12/validation/run_windows.py
- backend/ingestion-phase12/validation/run_wsl.py
- backend/ingestion-phase12/validation/static-checks.json
- backend/ingestion-phase12/validation/test-results.json
- backend/ingestion-phase12/validation/tls-fixture.json
- backend/ingestion-phase12/validation/tls-fixtures.json
- backend/ingestion-phase12/validation/windows-runtime.json
- docs/security/phase12/CHANGED_FILES.md
- docs/security/phase12/HOST_AND_NODE1_CHECKLIST.md
- docs/security/phase12/PHASE12_VALIDATION_REPORT.md
