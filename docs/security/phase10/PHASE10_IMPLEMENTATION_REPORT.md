# LuminaGrid Phase 10 implementation report

Date: 2026-11-18, Asia/Manila.

Phase10 is LOCALLY COMPLETE. The isolated receipt-only HTTPS bootstrap passed controlled localhost validation. Staging deployment, real credential provisioning, public endpoint operation, physical upload and cloud/hardware validation remain unperformed and require separate approvals.

STAGING FIREBASE PROJECT: NOT CONFIGURED
DEPLOYED RULES / IAM / GENUINE ID TOKENS / BILLING: NOT VERIFIED

No deployment, purchase, operational credential generation, firmware edit/build/upload, production record access/change or live Firebase request occurred. Local emulator requests are explicitly separate from cloud requests.

## Implemented result

The new backend/ingestion-phase10/src/bootstrap.cjs::startReceiptOnly composes the unchanged Phase7 protocol and HTTPS request handler with a new read-only receipt evaluator. It binds only localhost, requires explicit validated configuration and existing compatible SQLite state, and returns a frozen address/policy/stop facade. There is no reachable Engine, write-capable Ledger, Firebase adapter, telemetry writer, heartbeat modifier, nonce/admission API, outbox dispatcher, scheduler, recovery or provisioning API in the receipt process.

The supplied config/staging.disabled.json remains enabled=false with null hostname, ledger, TLS and protected references. src/cli.cjs refuses implicit startup and supports only explicit synthetic localhost mode. A real protected-provider launcher is deliberately not supplied or enabled; only its injectable contract and disabled hosting proposal are prepared.

| Implementation | Responsibility |
|---|---|
|src/config.cjs::validateConfig / readConfig|Strict copied/frozen profile, fixed audience, local bind, exact allowlist, production/Firebase/numeric host rejection, bounded limits, staging review assertions|
|src/tls-profile.cjs::loadTlsProfile|Root fingerprint, validity, chain signature, SAN hostname and key pairing before listening|
|src/read-only-ledger.cjs::openReadOnlyLedger / readAuthorizer|Existing regular file only; readOnly/query_only; schema/constraint/quick_check verification; SELECT-only capability, no raw DB or SQL exposed|
|src/receipt.cjs::createReceiptEvaluator|Original Phase7 metadata/HMAC/canonical payload/schema functions, identity/key version/revocation, registry sid binding, signed UTC and existing receipt lookup|
|src/logging.cjs::decisionLog|Allowlisted event/decision/status only; authenticated miss distinguished from wrong-route404 and rejected authentication|
|src/instance-lock.cjs::expectedInstanceLockPath / acquireInstanceLock|Ledger device/inode-bound lock, exclusive create, safe own-token release, no automatic stale-lock break|
|src/bootstrap.cjs::startReceiptOnly|Bounded TLS sockets/jobs/deadlines, exact SNI/Host, no session resumption, safe stop/drain and read-only resource cleanup|
|fixtures/synthetic-provider.cjs::createSyntheticProvider|PUBLIC offline Node1/Node3 provider only; no real key or provisioning|
|test/child.cjs|Fresh child process, forbidden-module graph check and instrumented outbound-call denial|
|deployment/luminagrid-receipt.service.disabled|Uninstalled Linux supervisor/filesystem/egress proposal; future protected driver remains an explicit prerequisite|

Only backend/ingestion-phase7/src/protocol.cjs and https-service.cjs are reused as runtime dependencies from older phases. Their bytes and all other previous files are unchanged. The separate test parent imports old writer/test helpers solely to seed disposable local fixtures; the receipt child does not.

## Authentication, receipt semantics and no-write evidence

Synthetic Node1 authenticates as the fixture bound to node001/sid"1"; synthetic Node3 independently binds to node003/sid"3". Each cross-streetlight attempt is denied. Physical Node1 remains owner-declared node001/string"1"/numeric1. Legitimate production reused Node3 configuration is preserved.

A valid unknown receipt returns404 receipt_not_found only after key possession, metadata/schema and sid checks. The accompanying safe event is:

~~~
{"event":"receipt_decision","decision":"authenticated_receipt_not_found","status":404}
~~~

A404 alone does not establish authentication. Invalid signatures/keys, revoked identities, wrong sid/route and internal errors have separate decisions without protected values.

Existing COMPLETE returns200 committed/replay=true; PENDING/INFLIGHT returns202 pending_not_committed; conflict and revoked receipt responses remain compatible. No lookup admits a nonce or operation, renews a heartbeat, delivers outbox work or repairs state. Duplicate queries remain read-only. An incoherent receipt fails closed.

Tests compare all devices/requests/nonces rows and main database SHA256 before/after representative successful, rejected, duplicate and existing-receipt requests. SQLite rejects writes, query_only removal, ATTACH and unauthorized nonce access. Mode/config mutation cannot introduce a capability that is absent. A fresh child imports no old writer/Firebase module, performs zero outbound calls through instrumented APIs and restarts cleanly without ledger-content changes.

These checks establish local logical no-write behavior. They do not claim that SQLite WAL/SHM bookkeeping bytes are immutable, that a trusted injected provider is a JavaScript sandbox, or that independently running workers have been stopped on an uninspected host. Independent worker quiescence remains a hardware-run precondition.

## TLS, process and secret-provider controls

Actual TLS1.2 and TLS1.3 are exercised with disposable local CA/leafs. Wrong CA, wrong hostname, missing SNI, inconsistent HTTP Host, missing/mismatched key/chain and invalid profile are rejected. Full handshakes retain explicit SNI on every retry; TLS resumption is disabled. The original strict handler rejects duplicate/forwarded headers and oversized bodies.

The provider interface accepts only a frozen kind/readKey object, device-specific reference and explicit version; active leases must echo all reference fields. Missing/revoked keys and provider errors/timeouts fail closed. The evaluator uses a bounded deadline/AbortSignal and zeroes its own key copy. Protected staging denies synthetic providers/references and known public fixture patterns. Real provider integration, key custody, revocation source and Linux secret permissions remain later work, not assumed verified.

Application concurrency and raw TLS connections are capped; handshake/request/provider/processing/shutdown timeouts are bounded. Atomic lock naming cannot be bypassed with an alternative configured filename for the same approved scope/ledger. A stale lock is preserved for operator review. Shutdown drains work, closes the read-only handle and releases only its own lock; no restart recovery dispatch occurs.

During development an initial50-test run had45 passes and5 failures exposing repeated-connection SNI/session behavior and decision-log timing. Those issues were corrected in NEW Phase10 code; subsequent expanded final tests pass. No original source/test was weakened to obtain passing results.

## Final test results

Command run from repository root:

~~~
python backend/ingestion-phase10/validation/run_validation.py
~~~

| Suite | Passed | Failed | Skipped | Actual scope |
|---|---:|---:|---:|---|
|New Phase10 receipt bootstrap|63|0|0|Actual localhost TLS1.2/1.3, synthetic HMAC, read-only SQLite, policy/provider errors, limits/locks, child process/restart|
|Original Phase7 protocol/durability|59|0|0|Disk models, process failures, signing and worker contracts|
|Original Phase7 HTTPS|9|0|0|Verified actual localhost HTTPS|
|Original Phase7 RTDB integration|15|0|0|Local emulator Rules/REST, concurrency and kill/recovery|
|Original Phase8 policy|6|0|0|Original receipt/concurrency/shutdown behavior|
|Original Phase8 end-to-end|26|0|0|Actual TLS1.2, native signed requests/parser, local RTDB and durable recovery|
|Original Phase8 native checks|47|0|0|Existing C++ signing/parser/journal/mocked modem transport executable|
|TOTAL|225|0|0|Local tests/checks only|

All seven suite exit codes are0. Results and sanitized transcripts are under backend/ingestion-phase10/validation/test-results.json and per-suite *-output.txt. Existing native binary was executed, not rebuilt. Fresh Phase7/8 certificates were substituted only in test-process memory; previous fixture JSON/logs stayed unchanged.

Additional static validation: all14 new CJS files passed node --check; all4 Python scripts parsed. Linux/systemd syntax/effective enforcement, actual mount behavior, power-loss/backup restore on a hosted volume, genuine cloud Auth/Rules/IAM/billing and physical cellular HMAC tests are NOT VERIFIED, not counted as passes. No ESP32 compilation was needed or performed; prior Phase8 build evidence remains unchanged.

Observed runtime is Node24.14.0 with experimental node:sqlite and bundled SQLite3.51.2. The new staging gate requires reviewed SQLite>=3.51.3; local disposable tests may run the existing runtime. SQLite's documented WAL race makes a patched-runtime review and repeat validation mandatory before staging, even though these tests pass. No update was installed. See HOSTING_AND_RECOVERY.md and its primary-source links.

## Prepared operating documents

- [ARCHITECTURE_AND_SECURITY.md](ARCHITECTURE_AND_SECURITY.md): capability/provider/authentication/TLS boundary and exact function references.
- [HOSTING_AND_RECOVERY.md](HOSTING_AND_RECOVERY.md): disabled Linux proposal, ownership/modes, persistent local volume, WAL-sidecar acceptance, lock review, certificate renewal, consistent backups and non-rollback recovery.
- [STAGING_CREATION_AND_APPROVALS.md](STAGING_CREATION_AND_APPROVALS.md): exact separate-project creation/inventory steps and explicit cloud evidence gaps.
- [NODE1_PROVISIONING_AND_NON_WRITING_RUNBOOK.md](NODE1_PROVISIONING_AND_NON_WRITING_RUNBOOK.md): future protected key ceremony and one authenticated404 hardware test with independent no-write evidence.
- [CHANGED_FILES.md](CHANGED_FILES.md): complete new-file list, group preservation counts and manifest references.
- [Local README](../../../backend/ingestion-phase10/README.md): reproducible commands and local CLI restrictions.

## Preservation and exact scope

1177 original files were compared to a pre-change SHA256 baseline:1177 unchanged,0 modified,0 missing,0 unexpected new files outside Phase10. Existing Git status entries/user changes remain preserved. Protected counts include production firmware1, verified Phase5 folder528, Phase8 sketch/dependencies/evidence435, old Phase7 repository files43, old Phase8 files35 and Phase9 reports/evidence44 (these named groups are subsets of the full baseline).

All additions are under backend/ingestion-phase10/ and docs/security/phase10/. The final exact new-file count/list and hashes are in CHANGED_FILES.md and validation/created-files.json; preservation details are in validation/preservation-report.json. The manifest self-hash is intentionally omitted to avoid recursion. Disposable private local TLS keys remain in task Temp, never committed source; fixtures are public synthetic test material.

No Git commit/cleanup, original module change, dashboard/worker edit, production Rule/configuration change, external deployment or hardware operation occurred.

## Remaining blockers and next actions

1. Review and authorize the separate project/hosting/endpoint plan. Supply independently verified hostname/chain/root and approve costs/ownership; keep staging disabled meanwhile.
2. Implement/review the operational protected-provider driver, provision a real Node1 test credential only under separate authorization, and validate a patched Node/SQLite runtime plus actual Linux mount/permissions/supervisor/backup behavior. The disabled service proposal cannot currently be deployed as a working protected service.
3. After distinct deployment and isolated firmware integration/upload approvals, run ONE non-writing physical Node1 receipt query. Require verified TLS, authenticated_receipt_not_found plus404, and independent unchanged ledger/remote observation evidence before recording hardware success.

The later writing service remains blocked by genuine cloud-token/Rules/IAM validation, the existing Phase7 adapter's ID-token-in-URL issue, remote/local reconciliation and an explicit first-write authorization. This task does not change the adapter, invent ID-token Bearer behavior, grant privileged Admin access or resolve writing with a configuration flag.
