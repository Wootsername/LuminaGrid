# Exact new-file and preservation evidence

Only docs/security/storage-decision/ was added. No existing source, firmware, backend, previous report/evidence, Rules, dashboard, database configuration or user work was changed/deleted.

Original files checked: 1347. Unchanged: 1347. Changed: 0. Missing: 0. Unexpected new files outside scope: 0. Existing Git entries preserved: True.
All12 discovered LuminaGrid Arduino directories are included, covering previous transport/TLS/HTTP diagnostics, production Node1 firmware and the isolated Phase8 sketch/dependencies. .git/node_modules/__pycache__ are excluded; no installed-dependency or cloud-state attestation is implied.

| Preserved repository subset | Files |
|---|---:|
|Phase7 source/evidence|43|
|Phase8 source/evidence|35|
|Phase10 source/evidence|42|
|Phase6-10 previous reports|87|

Total new files: 46. validation/created-files.json contains exact byte counts and SHA256 for all except itself (self-hash intentionally null to avoid recursion). Baseline/report list full checked paths and comparison outcomes.

No commit, Git cleanup, migration, deployment, credential issuance, live Firebase request, firmware compilation or upload was performed. All code in validation/ is experiment/test tooling, not production implementation.

## All new files

- docs/security/storage-decision/ADR-STORAGE.md
- docs/security/storage-decision/CHANGED_FILES.md
- docs/security/storage-decision/COST_AND_CAPACITY.md
- docs/security/storage-decision/FIREBASE_ALTERNATIVE.md
- docs/security/storage-decision/IMPLEMENTATION_PLAN.md
- docs/security/storage-decision/README.md
- docs/security/storage-decision/TEST_EVIDENCE.md
- docs/security/storage-decision/validation/capacity-estimates.json
- docs/security/storage-decision/validation/created-files.json
- docs/security/storage-decision/validation/database-debug.log
- docs/security/storage-decision/validation/experiment-observations.json
- docs/security/storage-decision/validation/experiments.test.cjs
- docs/security/storage-decision/validation/finalize_evidence.py
- docs/security/storage-decision/validation/initial-experiments-output.txt
- docs/security/storage-decision/validation/initial-run-results.json
- docs/security/storage-decision/validation/intermediate-experiments-output.txt
- docs/security/storage-decision/validation/intermediate-run-results.json
- docs/security/storage-decision/validation/lab-child.cjs
- docs/security/storage-decision/validation/lab-model.cjs
- docs/security/storage-decision/validation/lab.emulator.json
- docs/security/storage-decision/validation/lab.rules.json
- docs/security/storage-decision/validation/phase10_receipt-output.txt
- docs/security/storage-decision/validation/phase7-candidate.rules.json
- docs/security/storage-decision/validation/phase7.emulator.json
- docs/security/storage-decision/validation/phase7_emulator-output.txt
- docs/security/storage-decision/validation/phase7_https-output.txt
- docs/security/storage-decision/validation/phase7_protocol-output.txt
- docs/security/storage-decision/validation/phase8-candidate.rules.json
- docs/security/storage-decision/validation/phase8.emulator.json
- docs/security/storage-decision/validation/phase8_emulator-output.txt
- docs/security/storage-decision/validation/phase8_native-output.txt
- docs/security/storage-decision/validation/phase8_policy-output.txt
- docs/security/storage-decision/validation/preload.cjs
- docs/security/storage-decision/validation/prepare_regression_tls.py
- docs/security/storage-decision/validation/prepare_report_data.py
- docs/security/storage-decision/validation/prepare_tls.py
- docs/security/storage-decision/validation/preservation-baseline.json
- docs/security/storage-decision/validation/preservation-report.json
- docs/security/storage-decision/validation/preservation.py
- docs/security/storage-decision/validation/run_validation.py
- docs/security/storage-decision/validation/source-review-index.json
- docs/security/storage-decision/validation/static-checks.json
- docs/security/storage-decision/validation/storage_experiments-output.txt
- docs/security/storage-decision/validation/test-results.json
- docs/security/storage-decision/validation/tls-fixture.json
- docs/security/storage-decision/validation/tls-fixtures.json
