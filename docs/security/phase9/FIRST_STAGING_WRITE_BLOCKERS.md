# First staging-write blockers

No live staging or production write was executed or authorized. Preparing a plan is not approving the following changes.

| Blocker | Evidence / required resolution |
|---|---|
| No approved staging environment | Owner confirmed none; create only after reviewing STAGING_CLOUD_INVENTORY.md and separate authorization. |
| Deployed Rules/IAM/Auth/billing unknown | No authorized CLI account, gcloud or ADC; obtain read-only evidence without sending credentials to chat. |
| No approved ingress hostname/certificate | Template null/disabled; independently verify real DNS, CA, SNI/Host and endpoint/audience binding. |
| No hosted bootstrap/storage guarantees | Review OptionA persistent single-host design, runtime pin, supervisor/locks/limits, backups/rollback barrier and missing-ledger refusal. |
| Public fixture firmware/provider | Replace under a separate controlled test-only provisioning task; no real key or identity issued here. |
| Existing Firebase ID-token URL | Current adapter auth query violates Phase9 no-token-in-URL policy. Review/implement and test a compatible protected transport separately; do not use Admin/OAuth bypass or assume undocumented ID-token Bearer REST support. |
| Measured telemetry source | The isolation firmware contains fixture sample values; reviewed real sensor/sample integration is required before a measured write. Do not present fixture values as hardware readings. |
| Actual issuer/refresh and genuine-token proof | Design exists; broker/service identity not provisioned. Cloud signature/expiry/revocation and URL/log safety NOT VERIFIED. |
| Receipt-only service has no live-write mode | Intentionally no Firebase credentials/dispatch for first hardware test; a normal staging-writing mode is another separately reviewed implementation/configuration. |
| No physical authentication evidence | Perform exactly one authorized non-writing test first;404 alone is insufficient without TLS and service-decision proof. |
| Physical journal/heap/cellular timing | Power-cut/endurance/full-store/stack/heap/GPRS recovery and autonomous DNS/time remain unverified; one-operation journal is not a continuous four-node queue. |

Do not combine project creation, Rules deployment, credential issuance, service deployment, firmware upload, device authentication and database mutation into one permission or unattended script.

Milestone sequence:
1. Review plans; separately authorize isolated staging infrastructure and read-only evidence collection.
2. Review/implement the missing non-secret bootstrap/profile/provider controls.
3. Separately authorize test-only Node1 credential custody and handoff.
4. Separately authorize receipt-only deployment, then hardware upload/test. Runtime has no Firebase write capability; independent dispatch is paused.
5. Review complete authenticated non-writing evidence.
6. Resolve token transport/issuer/cloud Rules and durability blockers for a writing runtime.
7. Separately authorize one measured eight-field Node1->sid1 staging write with independent stored-value/idempotency/cross-node checks and staging-only cleanup authority.

A later write must preserve sensor_reading/1/{reading_id}, numeric streetlight_id1, current/voltage numeric types, digital ambient0/1, instantaneous watts and valid UTC. Preserve the stable body/IDs after ambiguity; never reset energy totals, relabel a sample, delete Node3 or touch production.
