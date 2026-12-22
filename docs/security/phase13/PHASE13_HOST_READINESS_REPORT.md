# LuminaGrid Phase 13 host readiness report

**Phase 13 preparation is complete. Actual staging and physical Node 1 authentication are pending owner authorization and verification.** The proposed setup is a Singapore x64 VM, two separate ext4 devices and a bounded TCP 443 relay to the existing Phase 12 loopback receipt service. No approved domain, certificate, public IPv4 or operational credential exists for this task.

## Decision and scope

Option A remains in force. ESP32 and SIM800L use authenticated HTTPS to the ingestion service. SQLite keeps private durable operation state. Firebase remains the planned application database for a separately authorized future writing service. The immediate receipt test uses only the independently approved SQLite snapshot, Phase 7 device HMAC and Phase 12 protected provider. It requires no staging RTDB instance, Firebase runtime identity, telemetry writer, heartbeat writer, nonce admission, outbox dispatcher or recovery workflow.

The physical board remains owner-declared Node 1 with intended node001, string "1" and numeric 1. The legitimate reused production node003 configuration and independent Node 3 credentials stay intact. The earlier cellular/TLS milestones stand. Phase 12's 285 Windows and 87 WSL passing executions, real local TLS, signed approval, protected-provider and read-only evidence remain local results. They do not claim physical board authentication.

## Writable startup investigation

The original Windows failure reproduced eight times in 72 fixed focused trials. Six instrumented child exits were diagnosed at SQLite startup. Five hit SQLITE_BUSY in the Phase 7 test storage model, and one hit SQLITE_BUSY_RECOVERY in the writable ledger constructor. Both attempt WAL setup before the 5,000 ms handler and the default connection timeout observed was 0 ms. This establishes test harness and writable startup lock-handling defects in the reproduced cases. The exact Phase 12 historical subtype remains unresolved because that run discarded child stderr and detailed exit state.

A separate 36-run control moved the same existing busy handler before the startup batch in disposable workers. All 36 passed with the original assertions. An artificial exclusive lock also produced a writable startup failure in isolation and reverted to an accepted response after release. The approved next scope for writing must address startup handling and requalify on the selected host. The Phase 7 source and tests remain unchanged. [Full failure investigation](CONCURRENT_ADMISSION_FAILURE_INVESTIGATION.md)

The receipt path is independently scoped. The new WSL check exercised eight selected original Phase 12 tests with **8 passed, 0 failed, 0 skipped**, plus a non-root read-only check and static review of the disabled unit. Tested cases covered runtime pin, authentic Node 1/3 unknown receipt, wrong key/version/cross-node denial, stale snapshot, substituted/public key fail-closed, public bind/production host refusal, and graceful/abrupt single-instance behavior. No old full suite was repeated. [Targeted WSL evidence](../../../backend/ingestion-phase13/validation/receipt-wsl-results.json)

## Host, endpoint and physical acceptance

| Review area | Proposed next acceptance |
|---|---|
| Hosting | DigitalOcean Basic Regular x64 Singapore (SGP1), 2 GiB RAM, 50 GiB boot SSD, two separately attached 5 GiB ext4 volumes. Published base estimate **USD 13.00/month**, or **USD 15.40/month** with weekly boot backup, before volume/off-host backup, domain, tax and unusual traffic. The reviewed alternative is Lightsail Singapore. |
| Linux and runtime | Verify signed Node 24.22.3 x64 archive, installed executable digest and embedded SQLite 3.54.1/source ID. Exercise the actual mounted filesystems, service user, effective systemd/network policy and restore workflow. WSL syntax and local permission checks do not establish production host enforcement or power-loss durability. |
| Independent authority | Distinct on-host snapshot and head mounts, separately retained authoritative current generation outside host rollback, offline Ed25519 signer and protected device-key custody. Same-host disks alone do not prove external rollback protection. |
| HTTPS | Owner-controlled hostname, approved public IPv4 TCP 443, DNS-01 renewal, exact CA/SAN/SNI/Host alignment and ESP32-managed TLS 1.2. The Phase 12 origin remains 127.0.0.1:8443. The public relay is reviewed separately for byte transparency and bounded exposure. |
| Node 1 | Review and approve a new isolated firmware artifact with a protected nonfixture credential provider, exact node001/sid1 binding and preserved HMAC/receipt/TLS contracts. The current Phase 8 sketch still has a disabled real-network credential gate. |
| Non-writing proof | One signed unknown receipt. Require matching HTTP 404 `receipt_not_found`, corresponding safe `authenticated_receipt_not_found` event, unchanged snapshot/nonce/request state, no cooperating writer, and verified modem cleanup. |

Four operator decisions remain. Approve host and spend, select the domain and exposure window, assign independent approval and key custody, and later authorize the reviewed artifact and one physical run. Firebase token-in-URL and the proven startup race remain separate writing-service blockers. [Exact decisions and costs](REMAINING_APPROVALS_AND_COSTS.md)

## Deliverables

- [Concurrent admission failure investigation](CONCURRENT_ADMISSION_FAILURE_INVESTIGATION.md)
- [Hosting provider decision](HOSTING_PROVIDER_DECISION.md)
- [Host deployment approval and inspection checklist](HOST_DEPLOYMENT_APPROVAL_CHECKLIST.md)
- [Public TLS approval checklist](PUBLIC_TLS_ENDPOINT_CHECKLIST.md)
- [Node 1 firmware and provisioning readiness](NODE1_PROVISIONING_READINESS.md)
- [First physical receipt test runbook](FIRST_PHYSICAL_RECEIPT_TEST_RUNBOOK.md)
- [Remaining approvals and costs](REMAINING_APPROVALS_AND_COSTS.md)
- [Exact files and preservation evidence](CHANGED_FILES.md)

Phase 13 added only its documentation and targeted validation artifacts. No change to firmware, dashboard, original test or runtime source, worker behavior, records, Firebase Rules, or Git index occurred. No deployment, purchase, public listener, real credential issuance, certificate enrollment, hardware upload or live Firebase operation occurred. Provider guarantees, actual host enforcement, real custody and physical HMAC remain **NOT VERIFIED**.
