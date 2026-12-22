# Phase 7 exact changed files and preservation

Generated from the before-implementation SHA-256 snapshot. No Git cleanup or automatic commit.

## Existing files changed (authorized documentation only)

- docs/security/phase6/DEVICE_AUTHENTICATION_REVIEW.md
- docs/security/phase6/README.md
- docs/security/phase6/validation/report-template.md

## New deliverable files

All code, candidate Rules, fixtures, tests and validation artifacts are isolated below. Installed local node_modules and ignored emulator debug logs are generated tooling artifacts, excluded from this deliverable list. TLS private keys, test databases and build binaries are in local temporary storage, outside the repository.

- backend/ingestion-phase7/.gitignore
- backend/ingestion-phase7/README.md
- backend/ingestion-phase7/firebase.emulator.json
- backend/ingestion-phase7/firmware/LuminaGrid_Phase7_Signing_Prototype/LuminaGrid_Phase7_Signing_Prototype.ino
- backend/ingestion-phase7/firmware/LuminaGrid_Phase7_Signing_Prototype/SigningCore.h
- backend/ingestion-phase7/firmware/LuminaGrid_Phase7_Signing_Prototype/SyntheticVectors.h
- backend/ingestion-phase7/fixtures/signing-vectors.json
- backend/ingestion-phase7/fixtures/synthetic.cjs
- backend/ingestion-phase7/package-lock.json
- backend/ingestion-phase7/package.json
- backend/ingestion-phase7/rules/staging-ingress.rules.json
- backend/ingestion-phase7/src/engine.cjs
- backend/ingestion-phase7/src/firebase-adapter.cjs
- backend/ingestion-phase7/src/https-service.cjs
- backend/ingestion-phase7/src/ledger.cjs
- backend/ingestion-phase7/src/local.cjs
- backend/ingestion-phase7/src/protocol.cjs
- backend/ingestion-phase7/test/accept-worker.cjs
- backend/ingestion-phase7/test/crash-worker.cjs
- backend/ingestion-phase7/test/emulator-crash.cjs
- backend/ingestion-phase7/test/emulator.test.cjs
- backend/ingestion-phase7/test/helpers.cjs
- backend/ingestion-phase7/test/https.test.cjs
- backend/ingestion-phase7/test/signing-core.cpp
- backend/ingestion-phase7/test/unit.test.cjs
- backend/ingestion-phase7/validation/actual_localhost_https-output.txt
- backend/ingestion-phase7/validation/compile-results.json
- backend/ingestion-phase7/validation/compile_prototype.py
- backend/ingestion-phase7/validation/emulator-output.txt
- backend/ingestion-phase7/validation/emulator-results.json
- backend/ingestion-phase7/validation/firmware-compile.txt
- backend/ingestion-phase7/validation/generate-vectors.cjs
- backend/ingestion-phase7/validation/native-tests.txt
- backend/ingestion-phase7/validation/prepare_tls.py
- backend/ingestion-phase7/validation/preservation-baseline.json
- backend/ingestion-phase7/validation/preservation-report.json
- backend/ingestion-phase7/validation/protocol_and_disk_model-output.txt
- backend/ingestion-phase7/validation/run_emulator.py
- backend/ingestion-phase7/validation/run_tests.py
- backend/ingestion-phase7/validation/test-results.json
- backend/ingestion-phase7/validation/tls-fixture.json
- backend/ingestion-phase7/validation/verify_preservation.py
- docs/security/phase7/ADR-007.md
- docs/security/phase7/CHANGED_FILES.md
- docs/security/phase7/IMPLEMENTATION_REPORT.md
- docs/security/phase7/PROTOCOL_AND_PROVISIONING.md
- docs/security/phase7/README.md
- docs/security/phase7/STAGING_WRITE_RUNBOOK.md

## Preservation result

- Original files checked: 608; unchanged: 605; authorized Phase6 documentation changes: 3.
- Unexpected original changes: 0; missing original files: 0; unexpected new files outside Phase7: 0.
- Pre-existing Git status entries preserved: True.
- Production firmware directory: 1 files unchanged.
- Verified Phase5 directory: 528 files unchanged.
- No production Firebase access/writes, real credential issuance, deployment, IAM/Rules change or flashing was executed.
- Baseline and before/after hashes: backend/ingestion-phase7/validation/preservation-baseline.json and preservation-report.json.
