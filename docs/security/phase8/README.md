# LuminaGrid Phase8 deliverables

Start with [STAGING_READINESS_REPORT.md](STAGING_READINESS_REPORT.md).

- [Architecture, protocol preservation, credential proposal, journal and hosting decision](ARCHITECTURE_AND_OPERATIONS.md)
- [Proposed hardware validation; non-writing first](HARDWARE_VALIDATION_RUNBOOK.md)
- [Controlled first-write authorization checklist; not executed](FIRST_WRITE_AUTHORIZATION_CHECKLIST.md)
- [Exact file changes and original-file preservation](CHANGED_FILES.md)
- [Local implementation/validation commands](../../../backend/ingestion-phase8/README.md)

The physical test unit remains owner-declared Node1, intended node001/"1"/1. Historical node003 production source and verified Phase5 transport are preserved. No real credential issuance, flashing, deployment, Rules/IAM change or live Firebase write occurred.

DEPLOYED FIREBASE RULES: NOT VERIFIED. Staging infrastructure and the actual issuer/refresh path remain NOT VERIFIED. Local compilation, native signing, actual localhost HTTPS and RTDB emulator results do not establish physical/cloud readiness.
