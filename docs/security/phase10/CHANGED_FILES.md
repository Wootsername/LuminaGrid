# Phase 10 exact changed-file and preservation evidence

Only NEW files under backend/ingestion-phase10/ and docs/security/phase10/ were added. No pre-existing file was modified/deleted. No commit, cleanup, deploy or upload was performed.

Baseline: 1177 existing files; unchanged: 1177. Changed: 0; missing: 0; unexpected new files outside scope: 0. Existing Git entries preserved: True.

| Preserved group | Checked | Unchanged |
|---|---:|---:|
|production_firmware|1|1|
|verified_phase5|528|528|
|phase8_firmware|435|435|
|phase7_source_and_evidence|43|43|
|phase8_source_and_evidence|35|35|
|phase9_reports_and_evidence|44|44|

Exact new-file count: 48. Each non-manifest file has SHA256/byte count in ../../../backend/ingestion-phase10/validation/created-files.json. Its self-hash is intentionally null to avoid recursion; that manifest includes this listing and the preservation report.

Baseline covers repository files excluding .git/node_modules/__pycache__, plus all files in the three protected Arduino folders (including vendored dependencies and old evidence). It does not certify uninspected live cloud records or installed dependency bytes. All baseline paths were read and hashed; no credential contents are printed.

## All new files

- backend/ingestion-phase10/.gitignore
- backend/ingestion-phase10/README.md
- backend/ingestion-phase10/config/staging.disabled.json
- backend/ingestion-phase10/deployment/README.md
- backend/ingestion-phase10/deployment/luminagrid-receipt.service.disabled
- backend/ingestion-phase10/fixtures/synthetic-provider.cjs
- backend/ingestion-phase10/package.json
- backend/ingestion-phase10/src/bootstrap.cjs
- backend/ingestion-phase10/src/cli.cjs
- backend/ingestion-phase10/src/config.cjs
- backend/ingestion-phase10/src/errors.cjs
- backend/ingestion-phase10/src/instance-lock.cjs
- backend/ingestion-phase10/src/logging.cjs
- backend/ingestion-phase10/src/read-only-ledger.cjs
- backend/ingestion-phase10/src/receipt.cjs
- backend/ingestion-phase10/src/tls-profile.cjs
- backend/ingestion-phase10/test/child.cjs
- backend/ingestion-phase10/test/helpers.cjs
- backend/ingestion-phase10/test/phase10.test.cjs
- backend/ingestion-phase10/validation/created-files.json
- backend/ingestion-phase10/validation/database-debug.log
- backend/ingestion-phase10/validation/phase10_receipt-output.txt
- backend/ingestion-phase10/validation/phase7-candidate.rules.json
- backend/ingestion-phase10/validation/phase7.emulator.json
- backend/ingestion-phase10/validation/phase7_emulator-output.txt
- backend/ingestion-phase10/validation/phase7_https-output.txt
- backend/ingestion-phase10/validation/phase7_protocol-output.txt
- backend/ingestion-phase10/validation/phase8-candidate.rules.json
- backend/ingestion-phase10/validation/phase8.emulator.json
- backend/ingestion-phase10/validation/phase8_emulator-output.txt
- backend/ingestion-phase10/validation/phase8_native-output.txt
- backend/ingestion-phase10/validation/phase8_policy-output.txt
- backend/ingestion-phase10/validation/preload.cjs
- backend/ingestion-phase10/validation/prepare_regression_tls.py
- backend/ingestion-phase10/validation/prepare_tls.py
- backend/ingestion-phase10/validation/preservation-baseline.json
- backend/ingestion-phase10/validation/preservation-report.json
- backend/ingestion-phase10/validation/run_validation.py
- backend/ingestion-phase10/validation/test-results.json
- backend/ingestion-phase10/validation/tls-fixture.json
- backend/ingestion-phase10/validation/tls-fixtures.json
- backend/ingestion-phase10/validation/verify_preservation.py
- docs/security/phase10/ARCHITECTURE_AND_SECURITY.md
- docs/security/phase10/CHANGED_FILES.md
- docs/security/phase10/HOSTING_AND_RECOVERY.md
- docs/security/phase10/NODE1_PROVISIONING_AND_NON_WRITING_RUNBOOK.md
- docs/security/phase10/PHASE10_IMPLEMENTATION_REPORT.md
- docs/security/phase10/STAGING_CREATION_AND_APPROVALS.md
