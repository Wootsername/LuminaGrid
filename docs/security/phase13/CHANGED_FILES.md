# Phase 13 exact changed-file and preservation evidence

Phase 13 added 24 files across backend/ingestion-phase13 and docs/security/phase13.
SHA-256 verified 1498 existing files across the repository and 12 LuminaGrid Arduino directories.
All baseline files match. The check found no missing files or additions outside Phase 13, and the previous Git status entries remain present.

The baseline excludes .git, node_modules and __pycache__. Runtime binaries and disposable databases, synthetic credentials and certificates were kept in lab temporary directories.
The manifest has SHA-256 and byte counts for the new paths. Its self-hash is omitted.

## Added files

- backend/ingestion-phase13/validation/admission-probe.cjs
- backend/ingestion-phase13/validation/busy-first-control.json
- backend/ingestion-phase13/validation/created-files.json
- backend/ingestion-phase13/validation/finalize.py
- backend/ingestion-phase13/validation/investigation-results.json
- backend/ingestion-phase13/validation/lock-control.cjs
- backend/ingestion-phase13/validation/preservation-baseline.json
- backend/ingestion-phase13/validation/preservation-report.json
- backend/ingestion-phase13/validation/preservation.py
- backend/ingestion-phase13/validation/receipt-wsl-output.txt
- backend/ingestion-phase13/validation/receipt-wsl-results.json
- backend/ingestion-phase13/validation/run_investigation.py
- backend/ingestion-phase13/validation/run_wsl_receipt.py
- backend/ingestion-phase13/validation/run_wsl_receipt.sh
- backend/ingestion-phase13/validation/static-checks.json
- docs/security/phase13/CHANGED_FILES.md
- docs/security/phase13/CONCURRENT_ADMISSION_FAILURE_INVESTIGATION.md
- docs/security/phase13/FIRST_PHYSICAL_RECEIPT_TEST_RUNBOOK.md
- docs/security/phase13/HOSTING_PROVIDER_DECISION.md
- docs/security/phase13/HOST_DEPLOYMENT_APPROVAL_CHECKLIST.md
- docs/security/phase13/NODE1_PROVISIONING_READINESS.md
- docs/security/phase13/PHASE13_HOST_READINESS_REPORT.md
- docs/security/phase13/PUBLIC_TLS_ENDPOINT_CHECKLIST.md
- docs/security/phase13/REMAINING_APPROVALS_AND_COSTS.md
