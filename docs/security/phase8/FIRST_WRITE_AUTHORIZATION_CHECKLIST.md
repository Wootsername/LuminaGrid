# Controlled first Node1 staging-write checklist: NOT AUTHORIZED / NOT EXECUTED

This checklist prepares a later explicit decision. Phase8 authorized only isolated implementation and local/emulator validation. Do not deploy, flash, issue real credentials, alter Rules/IAM or write live data based on this document alone.

Before requesting write authorization, assemble reviewable evidence:

- [ ] Owner confirms the inventoried physical Node1 and intended node001 / string sid"1" / numeric1. Actual credential handoff and trusted registry binding have been independently verified.
- [ ] Exact separate staging project/database, region and ingestion hostname are approved and recorded privately. Production database/project aliases are excluded by configuration and the restricted adapter.
- [ ] Authorized read-only exports establish deployed staging Rules and cloud IAM; deny-by-default and protected paths are verified. Neither candidate Rules nor emulator mock claims are accepted as deployed proof.
- [ ] Service ID-token UID, issuer/audience, claims, expiry, refresh, revocation and least-privilege secret-provider separation are verified. No Admin/service-account/database-secret bypass exists in the listener or ESP32.
- [ ] The approved endpoint's CA DER fingerprint, complete certificate chain, exact hostname/SNI/HTTP Host and TLS1.2 policy are verified. Autonomous DNS/time are resolved or the explicitly temporary laboratory workaround is approved.
- [ ] The public synthetic provider has been replaced under a separate reviewed provisioning task with a protected test-only Node1 credential; no key appears in source, Serial output or command history. No production credential is issued.
- [ ] The delivered single-operation fixture path has been reviewed for the measured sample/provider integration. There is no automatic journal erasure or mutation of an ambiguous operation. The first non-writing receipt-only test has passed without database/ledger changes.
- [ ] Physical heap/stack/timeout/GPRS behavior and cleanup are measured. NVS preparation/receipt interruption tests are approved and performed separately; continuous queue wear/backpressure remains a blocker until reviewed.
- [ ] A persistent single-host ledger volume, consistent backups, rollback barrier, missing-ledger startup refusal, bounded concurrency, shutdown, restart/supervision, retention/capacity and monitoring are approved.
- [ ] Any service policy change from receipt-only to permitted staging writing is a separately reviewed implementation/configuration. Phase8's positive-write bootstrap permits only localhost emulator writes; it does not provide a cloud-write switch.

The authorization request must specify exactly:
1. Physical/logical Node1 identity, non-secret device/key-version handle, staging project/database/region/host, operator and test window.
2. One fresh measured canonical eight-field record for sensor_reading/1/<reading_id>, with instantaneous watts, digital ambient0/1 and trusted UTC. No node_id or unrelated fields.
3. One stable cryptographically random operation ID and reading ID, persisted before transmission. Nonce and signing UTC may change on retries; original body/timestamp/IDs must not.
4. Authorized matching streetlight/1/last_seen behavior and an independently authorized reader for before/after verification.
5. Explicit cross-node/protected-path rejection checks, response/timeout limits, stop conditions and redacted evidence collection.
6. Staging-only rollback/test-data cleanup authority separated from the restricted ingestion runtime.

After future authorization:
- Independently establish that the selected reading path is absent and capture the previous heartbeat. Freeze unrelated activity on the isolated test node if needed.
- Submit exactly one operation.200 requires a valid committed receipt and stored-value comparison;202/503/disconnect require the SAME body/operation on retry. Never reset totals, invent a replacement reading or use a public write rule.
- Verify all eight stored fields/types at sid1, no sid3/privileged mutation and heartbeat equal to the measurement UTC or a newer already-authorized value.
- Repeat the same operation once and verify one row/unchanged heartbeat. Preserve the durable receipt across the approved restart check.
- Reject Node1->sid3. Use synthetic/emulator Node3->sid1 proof unless a separately approved real second credential exists; do not assume another physical board.
- Pause/drain/revoke the staging test identity and reconcile pending outcomes before cleanup. Retain replay/receipt evidence. The ingestion identity cannot delete/overwrite telemetry.
- Under a separate authorized staging operator, remove only the one approved test reading if policy requires. Restore heartbeat only after proving no newer legitimate update would be lost. Never delete Node3 records, faults, energy totals or production data.

The earlier Phase7 STAGING_WRITE_RUNBOOK.md remains valid background. This checklist adds the combined cellular-client and guaranteed receipt-only preflight requirements. No live step above has been executed.
