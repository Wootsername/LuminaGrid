# Stage 10 offline qualification evidence

## Pre-live readiness audit

Approvals `STAGE10-PRELIVE-READINESS-20261128` and `STAGE10-PRELIVE-CLOSURE-20261128` authorized the Windows launcher build, isolated lifecycle verification, host cleanup, real-clock watchdog proof, historical replay disposition proof, and read-only production checks on November 28, 2026 Manila time. No live production origin, firmware or hardware changes, production telemetry, SMS, Firebase writes, rules changes, Hosting deployment, commit or push occurred. The original 129/129 offline result below remains the accepted baseline.

| Gate | Result | Evidence |
|---|---|---|
| Credential use and launch interlock | PASS for readiness | The pinned PowerShell launcher ran in read-only mode. Its ACL gate accepted the two separate HMAC files, two separate device Auth files and trusted worker credential. `test-stage10-prelive.cjs` (`4/4 PASS`) rejected the pre-live approval as an activation reference, a missing live permit, an invalid scope or time limit, a failed readiness gate and cross-UID dispatch. No live permit was issued. |
| Windows origin, watchdog and real-clock deadlines | PASS | Re-verified after host cleanup under `STAGE10_TEST_REAL_DEADLINES=1` (`test-stage10-emulator.cjs`, **`26/26 PASS, 0 FAIL, 0 SKIPPED`**, `249.5 s`): real-clock `180 s` admission cutoff (`admissionMs=180024`), real-clock `30 s` worker drain cutoff (`drainMs=29990`, `lateWorkerWrites=0`), staging restoration (`stagedHttp=403`), missing-heartbeat watchdog restore, IPC-disconnect fail-close, emergency marker, exclusive lock and occupied-port rejection all verified. |
| Host origin & ledger lock cleanliness (Blocker 1) | PASS | Reverified and gracefully stopped detached legacy Phase 22N staging `PID 30496` (`run-phase22n-ingress.cjs --mode staging --port 8443`, started `06:16:56` Manila, not a Windows service) via `taskkill /PID 30496`, and cleaned independently verified abandoned Stage 7 test `PIDs 17008, 24208, 27224` (`11/27 23:55:10`). Confirmed `127.0.0.1:8443` has `0` listeners (`Port8443ListenCount=0`) and both original ledgers pass exclusive-read (`FileShare.None`) checks with frozen SHA-256 digests intact (`node1-ledger.sqlite` `de714f2c1cb850c071aa25568dcbd8c70ed947f5d921cb4f8151d6a77b02e7cd`, `node2-qualification.sqlite` `46af4cf0feabfdde714e48d92a1ee3a8e59eb1558d440a40f13241a3227b0240`, both `0 B` WAL). |
| Actual qualification-ledger replay coverage | PASS | Fresh `snapshot-history.ps1` capture `history-2501d29aba534a4689e2aa8d959b2c3e` (`2026-11-27T22:29:58.498Z` / `06:29:58` Manila, `pass=true`): `phase58b-phase59b` `101/101` complete + `101` nonces + `0` missing; `stage7-stage8` `2/2` complete + `2` nonces + `0` missing. Byte-identical normalized SHA-256 digests and preserved original source hashes. |
| Historical replay disposition for four Nov 27 SID 2 records (Blocker 2) | PASS (preserved, unverified signed provenance; fail-closed replay proven) | The four Nov 27 SID 2 readings (`r_35978_c390fff`, `r_46667_a4834721`, `r_57355_25550ca8`, `r_68004_2f924972`, `19:42:01–19:42:33` Manila) are preserved untouched (`historicalCount=4`), formally classified as **historical records with unverified signed provenance**, and awarded zero qualification credit. Dedicated offline/emulator proof ([test-stage10-historical-replay.cjs](test-stage10-historical-replay.cjs), **`2/2 PASS`**) verified against the unmodified Stage 10 runtime that neither those four records nor any unrecorded historical packet can be replayed or redispatched: (1) RTDB reading-ID import blocks re-signed reuse of all 4 IDs (`HTTP 409 previous_runtime_replay`), (2) HMAC-SHA256 binds `x-lg-timestamp`, `row.timestamp`, and `m.path` (tampering or `/v1/device/staging-probe` cross-route replay returns `HTTP 401 authentication_failed`), (3) trusted host-clock freshness cutoff (`sampleTime` within `[now-90s, now+15s]`, `authTime` within `[now-120s, now+15s]`) blocks any unseen historical packet even with no RTDB heartbeat (`HTTP 422 stale_timestamp`), and (4) authoritative RTDB heartbeat monotonicity (`sampleTime <= last_seen`) and historical ledger checks (`103/103` requests/nonces) block replay (`HTTP 422 non_monotonic_timestamp` / `HTTP 409 previous_runtime_replay`). Note: `stage10-store.cjs` stays unmodified and enforces the trusted host-clock 90 s/120 s cutoff rather than an additional `sampleTime >= run.started` check; pre-window telemetry is prevented operationally by `GPRS=DISARMED`, zero pre-activation `TELEM_ONCE`, and HMAC path binding on `STAGING_PROBE`. |
| Legacy regressions | PASS for safe cases | Three of the nine formerly excluded cases passed live on this host (`59B-4`, `59B-5`, `59B-10`). Six partially covered or excluded cases (`Phase 59 #10` PARTIAL; `59B-6`, `59B-7`, `59B-8`, `59B-9`, `59B-12` EXCLUDED) remain individually documented below. |
| Current deployed Firebase | PASS | Re-verified at 06:21:49 Manila (`2026-11-27T22:21:49.831Z`): both device accounts signed in, verified RS256 token signatures, passed account self-lookup and matched active SID, UID and pole mappings. Both device tokens could read only their own mapping in the tested lookup (`crossReadsDenied=true`). Neither account had an application operator role. The canonical rules digest matched `e988755154f9fbbc4d529b0a63466e7517160b18e3d773d37a5f3b850885f9db`, with root write denied. All 4 historical SID 2 records intact (`historicalCount=4`). Stage 10 admits only SIDs 1 and 2 (`excluded=["3","4","5"]`). |
| Hosted preview availability and bytes | PASS | Re-verified at 06:22:39 Manila: 14/14 core HTML, CSS and JS assets returned HTTP 200 and matched the corresponding local SHA-256 digests. All 9/9 checked excluded paths returned HTTP 404. The existing preview received only public GET requests. |
| Authenticated two-pole operator check (Blocker 3) | PASS | Operator confirmed authenticated access on `preview-phase60-stale-telemetry`: both `P-001` and `P-002` markers and details panels are accessible. |
| Two-device physical readiness (Blocker 4) | PASS | Verified for both existing nodes in settled `NIGHT - NORMAL` with `gprs=DISARMED` and `sms=DISARMED`: **`COM9` = `node002 / sid=2`** (frozen Phase 60F `vDiv=5.1135, zeroMv=1649.22, sensMvA=90.986`) passed `2/2` (`22:10` and `22:48` Manila: `sim=READY, creg=REGISTERED, csq=26–29, cops=SMART_Gold`; `NTP_TEST CLOUDFLARE` `utcSynced=YES, SAPBR_CLOSED=YES`; `STAGING_PROBE` `BEARSSL_TLS12_VERIFIED` `4.3 s`, `HTTP 200 RECEIPT_COMMITTED` `1.3–1.6 s`, `CIPSHUT_OK`, `firebaseWritten=false`). **`COM8` = `node001 / sid=1`** (frozen Phase 49 `vDiv=5.0785, zeroMv=1579.77, sensMvA=128.215`) passed on the controlled post-power-cycle retry at `23:04–23:05` Manila (`2026-11-28T15:04–15:05Z`) with full 3-layer correlation: `MODEM_CHECK` (`uart=OK @ 9600, sim=READY, creg=REGISTERED, csq=28, cops=SMART_Gold, cgatt=ATTACHED`), `NTP_TEST CLOUDFLARE` (`+CNTP: 1`, `utc=2026-11-28T15:04:36.000Z`, `SAPBR_CLOSED=YES`), `STAGING_PROBE` (`BEARSSL_TLS12_VERIFIED` `12055 ms, rx=3705, urc=2, sslErr=0`, `HTTP 200 RECEIPT_COMMITTED` `3118 ms`, `CIPSHUT_OK` `2543 ms`), Cloudflare Tunnel (`total_requests 18->19`, `status_code=200 11->12`, `request_errors=0`), ingress server (`requestId=cea201bd57dd27118d4fb708f750f666`, `status=200`, `code=committed`, `firebaseWritten=false`, `/v1/device/telemetry` confirmed `HTTP 403 staging_telemetry_disabled`), post-probe `STATUS` `gprs=DISARMED, sms=DISARMED`, settled `NIGHT - NORMAL` (`11.39–11.52 V / 1.676–1.687 A`), port `8443` released (`PORT_8443_LISTEN=0`, `ORIGIN_LOCK_EXISTS=False`), and `9/9` Firebase RTDB branch SHA-256 digests unchanged (`zeroWrites=true` at `2026-11-28T15:06:05.100Z`). |
| Live Stage 10 (`stage10-20261128-live01`, `STAGE10-LIVE-20261128-001`) | FAIL — HALTED CLEANLY AFTER WAVE 1 | Executed `23:15–23:21` Manila. Node 1 (`COM8`) hit `TLS_TIMEOUT_TCP_UP_ERR_0` (`admitted=0`); Node 2 (`COM9`) committed atomic reading `r_2208204_941c3497` (`HTTP 200`, `15:16:25Z`), then its worker halted (`worker_unverified`, `plan=null, proof=null`, zero worker writes) due to `production-firebase.cjs`/`qualification-firebase.cjs` calling `firebase-admin` `db.ref('')` from `stage10-workers.cjs`. Wave 2 was not dispatched (`2/4` cmds, `0` retries), staging `HTTP 403` was restored and verified for both nodes, port `8443` was released (`PORT_8443_LISTEN=0`), and `stage10.sqlite` (`unresolved=1`) plus both frozen prior ledgers remain intact. See [STAGE10-CLOSEOUT-REPORT-20261128.md](../stage10-evidence/STAGE10-CLOSEOUT-REPORT-20261128.md). |
| Bounded Production Reconciliation (`STAGE10-RECONCILE-20261128-001`) | PASS (`seq=1` reconciled, `unresolved=0`; `live01` remains `FAIL`) | Executed `23:34–23:35` Manila (`2026-11-28T15:34–15:35Z`) with `PORT_8443_LISTEN=0`, zero device credentials, SQLite-consistent backup (`stage10-pre-reconcile-20261128.sqlite`, `202c0d62...c267`), actual live root read `704 ms <= 4000 ms`, single-path write guard (`backend_state/energy/2` only), Pass 1 `qualified=true / worker=DONE / unresolved=0`, Pass 2 `alreadyQualified=true` with zero Firebase and zero SQLite proof writes, `18/19` RTDB branches byte-identical (`backend_state/energy/2` -> `r_2208204_941c3497`, `15:16:25Z`, `13.18 W`, zero invalid energy across ~19 h gap), frozen `node1-ledger.sqlite` & `node2-qualification.sqlite` hashes unchanged. Original `live01` remains `FAIL`; any new live Stage 10 run requires separate approval. |

The trusted worker account's first revocation-check attempt returned `auth/insufficient-permission` for admin user lookup. The final check used password sign-in, RS256 verification and each device's own read-only account lookup, including disabled status and valid-since time. No IAM or device credential changes were made. [Identity Platform account lookup](https://docs.cloud.google.com/identity-platform/docs/reference/rest/v1/accounts/lookup) · [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens)

### Actual replay snapshots

The source originals were opened only with Windows read access and no write sharing. Both WAL files were present and zero bytes at capture. No original was opened by SQLite. A separate synthetic case proved that snapshot normalization retained a committed nonempty WAL transaction and excluded its uncommitted row. The latest protected post-cleanup capture is `history-2501d29aba534a4689e2aa8d959b2c3e` (`2026-11-27T22:29:58.498Z`, superseding `history-f1b809a287c3466b880472f5c7deb231` with byte-identical normalized digests) under the local Stage 10 state directory. Its replay audit includes both snapshot digests and the nonces remain in the restricted files.

| Snapshot | Requests | Complete | Nonces | Missing | Normalized SHA-256 |
|---|---:|---:|---:|---:|---|
| Phase 58B/59B | 101 | 101 | 101 | 0 | `dd31c15a2c13694765df938e0f68ba8fd1f0f037d7369e66be2cea082242e14e` |
| Stage 7/8 | 2 | 2 | 2 | 0 | `40a15f75bb48f2a548192539d3afa5eb57d02ea47b00e5f7f31a221f7d573413` |

### The nine previously excluded legacy cases

| Case | Outcome | Evidence or exclusion |
|---|---|---|
| Phase 59 #10 | PARTIAL | Stream RPC parity passed. The unchanged WMI Job Object subcase starts the staging runner with the original Node 1 ledger in write-capable SQLite mode, so that subcase stays excluded. |
| Phase 59B #4 | PASS | Node and PowerShell discovered the same running Cloudflare service, process and readiness endpoint. |
| Phase 59B #5 | PASS | Pinned runtime and authorized file existence checks passed. Missing and tampered fixtures were rejected. |
| Phase 59B #6 | EXCLUDED | The unchanged WMI staging runner opens the frozen Node 1 ledger in write-capable mode. |
| Phase 59B #7 | EXCLUDED | The case calls the live START launcher and relies on a test lock to prevent activation. |
| Phase 59B #8 | EXCLUDED | The production STOP launcher can remove stale metadata and open the original SQLite read-only with possible sidecar effects. |
| Phase 59B #9 | EXCLUDED | The live CHECK launcher may open the physical COM port and the original SQLite with possible sidecar effects. |
| Phase 59B #10 | PASS | An isolated mock lease verified atomic and repeated operator stop. |
| Phase 59B #12 | EXCLUDED | Opens physical COM8 and checks occupancy. The available bridge was only enumerated. |

### New and changed files for pre-live readiness

- `activate-stage10.ps1`, `check-stage10.ps1`, `stop-stage10.ps1`, `windows-stage10.cjs` and `live-approval.cjs` implement the pinned Windows launcher, status and cutoff, process watchdog and explicit live permit checks.
- `production-readiness.cjs`, `production-firebase.cjs` and `atomic-stage10-writer.cjs` implement the read-only live identity audit and the launcher candidate's segregated Firebase transports. Emulator and live modes share the same two-path writer guard.
- `snapshot-history.ps1` and `snapshot-history.cjs` copy and verify the actual historical ledgers through disposable SQLite inputs.
- `pilot-runtime-stage10.cjs`, `stage10-store.cjs`, `emulator-firebase.cjs`, `test-stage10-emulator.cjs` and new `test-stage10-prelive.cjs` cover lifecycle, restricted production admission, real Windows process deadlines, WAL and credential isolation.
- This evidence report and [Stage 10 execution and rollback runbook](STAGE10-EXECUTION-AND-ROLLBACK.md) record the readiness boundary and operator steps. Existing runtime implementations and frozen source files received no edits.

## Accepted offline baseline

Run date November 28, 2026, Manila. Approval reference `STAGE10-OFFLINE-BUILD-20261128`. The Stage 10 qualification used synthetic HMAC credentials, synthetic Firebase UIDs and a disposable Realtime Database emulator on loopback. It made zero production Firebase writes. No live sign-in, device command, SMS, firmware operation, hardware change, rule deployment, Hosting deployment, Git commit or push was part of this qualification.

## Architecture and changed files

The supervisor binds one loopback origin at port 8443 and holds an exclusive lock. The inherited gateway authenticates and scopes each node independently. Each device writer performs one Firebase atomic patch for its reading and heartbeat using its own Firebase UID. Shared fault and energy writes pass through one worker queue. Completion needs independent Firebase readback and a durable local proof. The SQLite ledger records a dispatch attempt before network I/O. It rejects historical request IDs, nonces and reading IDs, and separately protects existing Firebase reading IDs. Local transport or prerequisite failures close a single SID. Shared integrity failures, lock loss or a drain overrun close the origin.

| File | Role |
|---|---|
| [pilot-runtime-stage10.cjs](pilot-runtime-stage10.cjs) | Admission, worker serialization, origin lock, timers, cutoff, staging and read-only crash watchdog |
| [stage10-store.cjs](stage10-store.cjs) | Dedicated SQLite receipts, proof, replay history and conservative reconciliation |
| [emulator-firebase.cjs](emulator-firebase.cjs) | Loopback-only Firebase connection, independent synthetic UID writers, canonical mapping verification and trusted readback |
| [stage10-workers.cjs](stage10-workers.cjs) | Existing scoped worker execution with persisted fault and energy plans and checked readback |
| [test-stage10-emulator.cjs](test-stage10-emulator.cjs) | Firebase Rules, SQLite, network and process-level recovery fixtures |
| [STAGE10-EXECUTION-AND-ROLLBACK.md](STAGE10-EXECUTION-AND-ROLLBACK.md) | Offline command, live gates, bounded acceptance and rollback procedures |
| [STAGE10-OFFLINE-EVIDENCE.md](STAGE10-OFFLINE-EVIDENCE.md) | This report |

## Final test counts

| Suite | Passed | Failed | Coverage |
|---|---:|---:|---|
| Stage 10 Firebase RTDB emulator | 21 | 0 | Synthetic identities and readings, actual rules evaluation, actual SQLite and process exits |
| Phase 59 validation | 10 | 0 | Cases 1–9 and 11. Case 10 uses Windows WMI and the legacy host runtime. |
| Phase 59B standalone | 4 | 0 | Cases 1–3 and 11. Cases 4–10 and 12 depend on host services, legacy launchers or runtime state, local credentials or COM8. |
| Phase 60 multi-node and staging, Stage 7 runtime, Phase 7 ingestion | 87 | 0 | Includes all 10 assertions in the staging script, counted as one test file by the Node test runner |
| Stage 7 SDK and RTDB rules regression | 1 | 0 | Archived rules projection on a separate local emulator |
| Phase 60F native and protocol regression | 4 | 0 | Both firmware compile slots, protocol interoperability and static security |
| Backend fault and energy regression | 2 | 0 | Two Node test runner files completed successfully |
| **Total executed in the final verification suites** | **129** | **0** | Nine host-dependent legacy cases were excluded from the scoped regression runs. |

An earlier broad legacy run encountered Windows host access and PowerShell policy failures. The final scoped run excludes the live-host and legacy runtime cases. The final loopback suite also supersedes development runs that exposed emulator token transport, transaction cache and Windows crash fixture issues.

## Stage 10 emulator acceptance

| Test | Actual result |
|---|---|
| 1. Offline-only entry and inputs | Production invocation, a real-looking UID and a non-loopback endpoint all rejected. |
| 2. Exclusive origin | Second owner refused by the lock. Separate-directory bind refused by the occupied port. Firebase baseline unchanged. |
| 3. Ingress authentication | Wrong HMAC, signed SID spoofing, malformed JSON, stale sample or envelope, future envelope and SID 3–5 attempts denied. Zero admitted and no Firebase diff. |
| 4. RTDB authorization | Each independent UID was denied the other SID, SIDs 3–5, mixed-SID atomic patches, status writes and worker paths. The baseline stayed unchanged. |
| 5. UID mapping preflight | Cross-bound device mapping refused startup before admission. |
| 6. Legacy replays | Request, nonce and reading IDs from synthetic Phase 58B and Stage 8 ledger snapshots rejected. Existing RTDB-only reading IDs also rejected. |
| 7. Legacy evidence integrity | Missing, swapped, wrong-digest and incomplete-proof snapshots prevented startup. Fixtures' hashes stayed unchanged. |
| 8. Concurrent healthy requests | Two independent SID 1 / SID 2 pairs produced four atomic reading and heartbeat updates, four verified worker completions and zero unresolved. Exact duplicate returned its prior receipt. Conflicting digest, nonce and reading ID added no writes. The extra admission was denied. |
| 9. Manila midnight | SID 1 contributed `0.000033 kWh` to each of November 29 and 30, `0.000066 kWh` in November and one interval marker. |
| 10. Concurrent new faults | Two unique fault IDs and four fault notifications allocated to two active fixture users. Repeated fault samples made no more fault records or notices. |
| 11. Stage 10 ledger reopen | Prior accepted receipt returned idempotently. New use of its nonce or reading ID and a conflicting request ID were rejected. Zero new admissions and no Firebase diff. |
| 12. Kill before PATCH | Watchdog restored staging HTTP 403. Undispatched intent became `ABSENT` with zero qualified and zero unresolved. Firebase baseline unchanged. |
| 13. Kill after worker cursor commit | Watchdog restored staging and verified one completed receipt using authoritative readback. No additional notification or telemetry dispatch. |
| 14. Ambiguous node-local dispatch | SID 1 remained `HOLD/WAITING` with no automatic retry. SID 2 completed `CONFIRMED/DONE`. One unresolved was expected for this failure fixture. |
| 15. Local worker prerequisite failure | SID 1 closed with its confirmed receipt unqualified. SID 2 proved completion. The shared cutoff remained open for the unaffected SID. |
| 16. Partial shared worker write | An applied-to-Firebase but unacknowledged fault journal closed the shared origin. It stayed incomplete and unqualified on read-only reconciliation. |
| 17. Time and drain bounds | Monotonic 180-second admission cutoff restored HTTP 403. A blocked worker crossed the 30-second drain gate, triggered cutoff and made no late fault write. |
| 18. Emergency marker | Both SIDs returned staging HTTP 403 and the database matched its original state. |
| 19. Kill after telemetry commit | Exact committed reading and heartbeat reconciled without another telemetry PATCH. Bounded emulator worker resume resulted in one qualified receipt and zero unresolved. Repeated reconciliation left the notification counter unchanged. |
| 20. Kill during month split | The existing November contribution survived restart without being applied twice. December's contribution was applied once and the single claim finalized. |
| 21. Runtime UID revocation | The revoked SID remained on hold without changing its reading or heartbeat. The other SID still completed. |

In the clean concurrent case both seeded hardware faults resolved. The notification counter moved from 500 to 504 and the fault counter stayed 503. Both poles reached `Active`. A 20-second gap crossing midnight on December 1 Manila time gave each month `0.000033 kWh` for SID 1 and `0.000067 kWh` for SID 2, exactly `0.000100 kWh` combined. The queue recorded alternating start and verified events with one worker active at a time. Historical October energy, seeded historical readings and the SID 3–5 readings and streetlight data remained unchanged. Staging denied both devices' telemetry and accepted both synthetic signed staging probes.

In the split-month crash fixture SID 2's November `0.000067 kWh` was already present and stayed unchanged after recovery. December ended at `0.000067 kWh` with one finalized interval and zero unresolved. Clean runs and recoverable crash scenarios reached zero unresolved. Deliberately ambiguous and partial failure cases retained their unresolved status and were excluded from qualification counts.

## Freeze and live readiness

The fresh manifest audit matched 38/38 Phase 58B files, 14/14 Phase 59B files and root launchers, 2/2 frozen Node 1 firmware binaries, 5/5 Phase 60F build files and 13/13 Phase 60F evidence files. The Node 1 ledger main file was 122880 bytes and matched the frozen digest `de714f2c…e7cd`. The Stage 8 ledger main file was 73728 bytes with digest `46af4cf0…0240`. Both had zero-byte WAL files during the read-only filesystem check. Their SQLite contents were outside the emulator fixture set. The Stage 7/8 implementations, physical systems and frozen files received no edits.

Remaining live gates include the credentialed production launcher and controls, real host watchdog ownership and restoration, consistent snapshots of both prior ledgers, verified replay inventory and zero pending work at the public origin, current production rules and mappings, two independently identified healthy devices with valid TLS and UTC, and the actual hosted dashboard. The archived Stage 8 and 9 outcomes and Node 2's documented metrology limitations are carried forward in the runbook. Stage 10 live operation requires its own explicit approval after the gates close.
