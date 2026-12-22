# Firebase Rules comparison

DEPLOYED RULES: NOT VERIFIED

No authorized cloud session was available, so neither staging nor production Rules were exported. There is no fabricated deployed-evidence copy. validation/rules-comparison.json contains only local source hashes and static grants.

## Confirmed local policy behavior

| Source | Identity/purpose | Findings |
|---|---|---|
| Phase6 candidate-direct-auth.rules.json | Alternative direct-device Firebase design | Not the selected ingestion architecture; do not mix its authorization model into Phase7. |
| Phase6 candidate-ingress-boundary.rules.json and ingress-authorization-policy.json | Proposed ingress-service UID plus human authorization hierarchy | Different UID from current implementation; broader browser/human workflow proposal, not known deployed. |
| Phase7 rules/staging-ingress.rules.json | phase7-ingress, service=telemetry-ingress, environment=phase7-staging, device!=true | Minimal dedicated-staging candidate. |
| Phase8 rules/emulator-only.rules.json | Exact Phase7 copy | Byte-identical; actual emulator tests rerun successfully. |

All four candidate roots have .read=false and .write=false. Phase7/8 grant only individual telemetry/heartbeat reads and restricted telemetry/heartbeat writes. Protected user/authz/roles/maintenance/fault/energy/backend-state/other streetlight metadata paths have no grant.

sensor_reading/{sid}/{rid} creation requires the expected service UID/claims, registered streetlight, numeric sid, matching rid, no existing record, non-null new value, all eight expected fields and no other fields. Record overwrite/deletion is denied. last_seen permits only a non-null ISO-pattern string under an existing streetlight.

Confirmed limits:
- The Firebase service token can access telemetry for multiple registered sids. Per-device Node1/Node3 isolation comes from the HMAC registry/ingestion engine, not that shared Firebase token.
- Calendar validity, freshness, P=VI and light-status consistency are stronger service checks than candidate Rules validation.
- Heartbeat monotonicity is enforced by the adapter, not Rules alone; the heartbeat rule also lacks the numeric-sid pattern used by telemetry.
- These minimal staging Rules do not authorize every existing dashboard/registration/worker workflow. Do not start unrestricted existing workers against staging or loosen Rules to accommodate them.
- Ordinary Admin SDK access is not bounded by ordinary client Rules. No Admin runtime or databaseAuthVariableOverride is used by the isolated ingestion implementation.

## Parent/inherited permission review

A true ancestor .read/.write can grant access that a deeper false cannot revoke; .validate has separate semantics. This is why testing only leaf snippets is insufficient. See [Firebase Rules cascading behavior](https://firebase.google.com/docs/database/security/core-syntax).

The local Phase7/8 candidate has no broad root/telemetry-parent write grant. Actual deployed ancestors, human-role grants, wildcard siblings and service IAM cannot be assessed without export. Local synthetic-token emulator results do not establish cloud token authenticity or IAM isolation.

## Required cloud comparison after access is authorized

1. Export actual staging and production Rules read-only, with UTC/method/project/instance/SHA-256. Keep raw files in an access-controlled evidence directory; publish only reviewed non-secret excerpts.
2. Enumerate every ancestor read/write grant for sensor_reading, streetlight/last_seen and protected branches. Examine true expressions and conditional human/service claims, not only literal booleans.
3. Compare the complete deployed tree against the intended dedicated-staging policy. Confirm the actual UID is phase7-ingress; do not silently substitute Phase6 ingress-service.
4. Use the exact exported staging policy in the emulator to test anonymous/device/wrong-service denial, create-only telemetry, cross-node service routing, deletion, extra fields and protected paths.
5. Independently review IAM and whether the runtime can acquire privileged Admin/ADC/minting credentials. Separate staging service authority from production at project and credential levels.
6. Review any policy correction as a separate change. This task deploys nothing and requests no additional privileges.

Cloud comparison and genuine-ID-token Rules enforcement remain NOT VERIFIED.
