# Phase9 plans and evidence

Start with [PHASE9_STAGING_READINESS_REPORT.md](PHASE9_STAGING_READINESS_REPORT.md).

Owner confirmed no approved staging environment. All real project/host/CA/provider values remain unconfigured; cloud Rules/IAM/token/billing evidence is NOT VERIFIED. No deployment, credential issuance, upload or live write occurred.

Deliverables:
- [Cloud inventory and creation plan](STAGING_CLOUD_INVENTORY.md)
- [Rules comparison](FIREBASE_RULES_COMPARISON.md)
- [Token issuer/refresh and URL-token gap](TOKEN_ISSUER_AND_REFRESH_DESIGN.md)
- [Hosting/durability and costs](HOSTING_AND_DURABILITY_DECISION.md)
- [TLS endpoint profile](STAGING_TLS_ENDPOINT_PROFILE.md)
- [Node1 provisioning procedure](NODE1_TEST_CREDENTIAL_PROVISIONING_RUNBOOK.md)
- [Non-writing hardware checklist](NON_WRITING_HARDWARE_TEST_CHECKLIST.md)
- [First-write blockers](FIRST_STAGING_WRITE_BLOCKERS.md)
- [Exact changes/preservation](CHANGED_FILES.md)

From repository root, reproduce local checks without changing earlier source/artifacts:
~~~
python docs/security/phase9/validation/rules_audit.py
python docs/security/phase9/validation/run_validation.py
python docs/security/phase9/validation/verify_preservation.py
~~~

Requirements reuse installed Node24.14, Python, Java21, OpenSSL and pinned Phase7 test tools. run_validation creates only Phase9 output/config and temporary synthetic certificates; a process-only preload redirects old tests to fresh fixtures. Original Phase7/8 files and old validation results are not rewritten. It uses only localhost demo emulators at19100/19200 and prior hub/log ports; do not stop unrelated processes occupying them.

Phase9 readiness/token helpers are preparation/model code, not a deployed issuer or cloud bootstrap. read-only-receipts opens an existing supplied ledger read-only and provides no dispatch/admission API. It does not provision keys or start a listener. Keep every real secret outside this tree. The current adapter's URL-token requirement gap remains a blocker for a future writing runtime.
