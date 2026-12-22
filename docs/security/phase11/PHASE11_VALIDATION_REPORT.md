# LuminaGrid Phase 11 local validation report

**Option A remains the provisional architecture for the four-node pilot.** Phase 11 identified a fixed runtime and verified the existing receipt service on Windows and Ubuntu WSL. The candidate for local acceptance is **Node.js 24.22.3 LTS x64 with embedded SQLite 3.54.1**. Approval of a real Linux host and its storage remains separate.

This review builds on the [storage decision](../storage-decision/ADR-STORAGE.md), [Phase 9 security report](../phase9/PHASE9_STAGING_READINESS_REPORT.md), and [Phase 10 receipt bootstrap report](../phase10/PHASE10_IMPLEMENTATION_REPORT.md). No staging service, credentials, public networking, firmware changes, or live Firebase operations were part of this phase.

## Candidate selection and pin

| Runtime | Embedded SQLite evidence | Disposition |
|---|---|---|
| Node 24.14.0, installed developer binary | SQL reports 3.51.2 | Kept as the global installation. Fails the Phase 10 staging fix gate. |
| Node 24.15.0 LTS | Release notes identify 3.51.3 | First identified fixed build in the existing major line. Documentary comparison only. |
| Node 24.22.3 LTS x64, Windows and Linux | Both binaries report 3.54.1 and the same upstream SQLite source ID | Pinned, verified and exercised locally. |

SQLite documents a WAL reset race through 3.51.2 when concurrent connections write or checkpoint. The upstream 3.51.3 release includes the fix. Node 24.22.3 was the current Node 24 LTS security release on 2026-11-18. It includes later TLS security fixes and satisfies the existing Phase 10 Node 24 constraint. [SQLite WAL issue](https://www.sqlite.org/wal.html) · [Node 24.15.0 release](https://nodejs.org/en/blog/release/v24.15.0) · [Node 24.22.3 release and checksums](https://nodejs.org/en/blog/release/v24.22.3)

Verification used official HTTPS downloads and SHA-256 values published in the Node release announcement. The Windows executable and Linux archive matched. The lab did not independently verify the announcement's OpenPGP signature. The two SQL probes reported this upstream 3.54.1 source ID:

~~~
2026-10-16 14:45:20 555e07ef33f69a0957d24d8e555b702464a131d6f1607f4c3c1e4551e8e6ca76
~~~

The pin belongs to Phase 11. It records platform-specific artifacts and expected SQL identity. Use an absolute binary path and check the checksum on each run. Before a later deployment, verify the selected artifact against the signed upstream manifest using trusted Node release keys and review security releases since this pin. Requalify a replacement on the target architecture and filesystem. The candidate still emits the Node SQLite experimental warning. [SQLite 3.54.1 release](https://sqlite.org/releaselog/3_54_1.html) · [Runtime pin](../../../backend/ingestion-phase11/runtime-pin.json)

## API compatibility

| API or behavior | Source evidence and result |
|---|---|
| DatabaseSync, prepare/get/all/run, binding | Phase 11 verified positional and named binding, NULL, BLOB and numeric values, literal text handling, constraint failure and changes counts. The existing Phase 7 Ledger queries passed unchanged. |
| Transactions and constraints | Existing admission and competing-process tests passed. The Phase 11 lab verified concurrent BEGIN IMMEDIATE commits, UNIQUE rejection, and rollback of a failed real Phase 7 admission under SQLITE_FULL. |
| readOnly, query_only, and setAuthorizer | Phase 10 openReadOnlyLedger and readAuthorizer passed on both OS targets. The tests deny writes, PRAGMA changes, ATTACH and nonce reads, and expose only the lookup and close methods. |
| WAL/FULL and concurrent readers | Separate writer processes committed 160 rows while another process held a reader snapshot and a fourth requested checkpoints. Releasing the reader allowed TRUNCATE to clear the WAL. A second contention case requested RESTART without the pinned reader. Both verified exact row counts and integrity_check. |
| Sync and process termination | Linux strace recorded four successful WAL sync calls and two main database sync calls in a small WAL/FULL commit and checkpoint drill. Killing a writer after one commit and during another transaction preserved the committed WAL row and omitted the unfinished transaction after reopening. |
| Backup and restore | Node's backup API read current data including committed WAL frames. The restored copy retained all registry, request, and nonce rows. The existing Phase 10 staging-mode ledger gate accepted the fixed runtime without requiring cloud configuration. |
| Existing receipt behavior | The unchanged Phase 10 service passed localhost TLS 1.2/1.3 and retained its exact Phase 7 HMAC protocol. Phase 11 independently checked restored committed, pending and revoked receipts. |

The sync and process tests establish behavior in this lab. Target-host power-loss durability, the virtual disk's flush guarantees, and reproduction of SQLite's rare timing race remain unverified. The fix decision rests on matching upstream source provenance as well as runtime tests.

## Final validation

| Suite | Windows passed | Ubuntu WSL passed |
|---|---:|---:|
| Phase 7 protocol and durability | 59 | |
| Phase 7 HTTPS | 9 | |
| Phase 7 RTDB emulator | 15 | |
| Phase 8 policy | 6 | |
| Phase 8 end-to-end emulator | 26 | |
| Phase 8 prebuilt native checks | 47 | |
| Phase 9 readiness and token model | 36 | |
| Phase 10 receipt-only | 63 | 63 |
| Phase 11 focused SQLite tests | 7 | 7 |
| **Suite executions passed** | **268** | **70** |

Final suite failures and skips were zero. The Windows total contains 261 prior checks and seven new checks. The 47 native checks ran the existing C++ executable, which executes independently of Node. The WSL column repeats the two storage and receipt suites as platform verification. It is not a count of additional unique cases. The emulator suites used separate localhost demo namespaces. Fresh TLS material was disposable and substituted in test processes.

Four additional Linux checks passed outside the TAP totals. These checked non-root file permissions, static systemd unit validation with a temporary ExecStart substitution, real kernel ENOSPC on a capped tmpfs in a private mount namespace, and WAL/main-file sync calls on ext4. Linux used the existing Ubuntu WSL distribution as a non-root user for the ext4 and receipt runs. The ENOSPC test mapped the lab user only inside its private namespace.

The initial new durability harness had two fixture errors. A writer reused a value with a UNIQUE constraint, and a key-reference fixture retained a field that the receipt evaluator correctly rejected. Both were corrected in Phase 11 tests. The prior code passed throughout. The initial optional syscall trace also needed the Ubuntu libunwind dependency extracted beside strace. The final trace passed. The initial and final outputs are retained. [Windows results](../../../backend/ingestion-phase11/validation/test-results.json) · [Linux results](../../../backend/ingestion-phase11/validation/linux-results.json) · [Linux sync transcript](../../../backend/ingestion-phase11/validation/linux-sync-output.txt)

## Receipt-only security and rollback

The original Phase 10 tests verified synthetic Node 1 mapped to node001 and streetlight 1, with a separate synthetic Node 3 identity. Both cross-node directions, bad or revoked credentials, duplicate requests, and missing ledgers were exercised. Valid unknown receipts returned 404 with the authenticated receipt_not_found decision. Pending and committed responses preserved state. The fresh process had no Firebase adapter, admission, telemetry, heartbeat, nonce-write or recovery capability. The tests compared before and after ledger rows and file hashes and checked shutdown, lock ownership and restart.

A schema-valid older backup reopened successfully and contained an active copy of an identity later revoked. A current digest retained independently of the database blocked that rollback. Only a closed, single-file, approved receipt snapshot could pass the new Phase 11 guard. The published snapshot can use SQLite rollback-journal mode for read-only open with no sidecar writes. The administrative source retains WAL/FULL, with no schema change. The guard is a local component tested separately from the existing bootstrap. Integration against a real protected approval source remains a hosting task. [Host and recovery acceptance](HOST_AND_RECOVERY.md)

## Open conditions for later staging

- Approved host, persistent local volume, effective supervisor/network/filesystem confinement and a platform-specific restore and power-loss drill remain **NOT VERIFIED**. Static systemd checks do not exercise kernel enforcement.
- The protected key-provider driver, independent current snapshot approval, verified endpoint and certificate, and operator procedures remain pending. Staging stays disabled. Physical Node 1 authentication was **NOT PERFORMED**.
- A writing service remains a separate scope. The existing Firebase adapter puts its ID token in an auth query parameter. Evaluate a supported ordinary Firebase Auth SDK transport with enforced WebSocket behavior, no token-bearing URL fallback, and verified logging/egress controls. Cloud Rules, IAM and genuine token handling remain unverified. The writing service requires separate review and approval. [Phase 9 token design](../phase9/TOKEN_ISSUER_AND_REFRESH_DESIGN.md) · [Firebase REST authentication](https://firebase.google.com/docs/database/rest/auth)

The exact new files and preservation checks are in [CHANGED_FILES.md](CHANGED_FILES.md). Local reproduction and acquisition details are in the [Phase 11 README](../../../backend/ingestion-phase11/README.md).
