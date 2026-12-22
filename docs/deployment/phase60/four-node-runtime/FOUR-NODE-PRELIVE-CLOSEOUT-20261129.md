# Four-node production authorization and pre-live closeout

**Verdict:** Node 3/4 scoped authorization PASS; four-node software readiness PASS; live activation **NOT AUTHORIZED**. This closeout does not change the original Stage 10 live02b overall FAIL verdict.

**Later physical update:** Node 3's first reported recalibration `5.1397 / 815.10 / 39.699` was present only in RAM; `RELOAD_CFG` restored its old NVS values. The operator then performed a later manual calibration, confirmed `SAVE_CAL` success, and direct `STATUS` and `RELOAD_CFG` both reported persisted `5.0671 / 816.47 / 39.899`. Calibration persistence now passes. The earlier physical `POWER FAULT` remains historical evidence. The current Node 3 modem scan timed out at all five supported baud rates, and `MODEM_CHECK` returned `AT_TIMEOUT`; registration is not verified. Current SID 3/4-only pre-live status and the four-packet plan are in [NODE34-PRODUCTION-FIRST-READINESS-20261129.md](NODE34-PRODUCTION-FIRST-READINESS-20261129.md). The new profile passed its focused emulator rerun, but Node 3 physical readiness remains FAIL. No live approval request is appropriate yet.

## Authorized production change

Approval `LUMINAGRID-NODE3-NODE4-PRODUCTION-AUTHZ-20261129` was used once at 16:25 Manila on 29 November 2026. Both existing UID paths were read with Firebase ETags and found to contain only blank `node_id`, `status`, and `streetlight_key` fields. Their exact original objects and ETags were saved before any write in the protected local evidence file `authz-2026-11-29T08-25-33-273Z-27ef92ac-9d68-4ed3-804f-e1805fd12104.json` under `%LOCALAPPDATA%\LuminaGrid\phase60-four-node`.

| UID path | Exact applied value | Result |
| --- | --- | --- |
| `/device_authz/DMSNaGGlVlXi9YEfSQ6LuSIIqBv1` | `{ "node_id":"node003", "status":"Active", "streetlight_key":"3" }` | Conditional ETag write and readback PASS |
| `/device_authz/zT8cq05weaPxqYiXUla4QxhVwRZ2` | `{ "node_id":"node004", "status":"Active", "streetlight_key":"4" }` | Conditional ETag write and readback PASS |

The post-write audit passed all four existing device sign-ins, UID/SID/pole mappings, own-mapping reads, sibling-mapping read denials, distinct HMAC keys and absence of operator roles. The deployed rules digest remained `e988755154f9fbbc4d529b0a63466e7517160b18e3d773d37a5f3b850885f9db`. Node 1 and Node 2 mappings, and the monitored streetlight, sensor-reading, fault, notification, energy, backend-state, counter, user and operator-authorization branches matched the pre-write digests. No rollback was needed. The same frozen rules projection denied cross-SID telemetry and heartbeat writes for each mapped synthetic device in the Firebase Emulator. No production test write was sent to establish denial.

## Read-only production and hosted checks

The protected post-authorization baseline `baseline-post-authz-20261129.json` was captured at 16:26 Manila. Reading counts were SID 1=`1313`, SID 2=`529`, SID 3=`1`, SID 4=`1`; all four pending-fault counts were zero; notification count was `411`; and the four unattributed historical SID 2 readings remained present. The baseline includes branch and worker-cursor digests. It must be refreshed immediately before a live window.

The existing hosted preview returned HTTP 200 for `dashboard.html`, `js/dashboard.js`, `js/data-service.js`, `js/firebase-config.js`, and `js/telemetry-time.js`; all five SHA-256 digests matched the local assets. Its dashboard code enumerates streetlights and loads readings by each node's SID. In the existing authenticated operator session, the user confirmed both P-003 and P-004 markers and detail panels show the correct pole identities. This proves hosted registration and identity display; fresh P-003/P-004 production telemetry has not yet been sent or observed.

## Consolidated readiness matrix

| Gate | Actual result |
| --- | --- |
| Frozen Node 1–4 firmware artifact digests | PASS: all four expected SHA-256 values match |
| Four unique HMAC keys and actual Firebase Auth identities | PASS |
| Node 3/4 mappings; Node 1/2 preservation | PASS: two exact mappings applied; Node 1/2 unchanged |
| Deployed rules digest; own/cross authorization | PASS: read-only production checks and synthetic emulator write-denial checks |
| Three-source replay coverage | PASS: 101 + 2 + 4 historical request/nonce pairs, zero missing; Stage 10 WAL included |
| Original qualification ledgers | PASS: Node 1, Node 2, Stage 10 main and Stage 10 WAL digests unchanged |
| Isolated four-node runtime | PASS: 3/3 focused synthetic tests, eight qualified receipts, zero unresolved, staging HTTP 403 and port release |
| Reused Stage 10 core regression | 25 PASS, 1 existing real-duration timing test SKIPPED |
| Hosted P-003/P-004 registration and asset integrity | PASS: five hosted assets match; authenticated operator manually confirmed both poles and detail panels |
| Production origin and port cleanliness | PASS: port 8443 has zero listeners; four-node origin lock absent |
| Simultaneous physical nighttime readiness | OPEN: operator confirmed the four-node setup is not physically ready yet; four current COM identities and NIGHT/NORMAL readings remain to be checked |
| Fresh pre-activation baseline and separate live approval | OPEN: no live permit issued and no live telemetry sent |

## Minimum physical preparation before asking for live activation

1. At the intended nighttime window, leave all four qualified boards, existing wiring, bulbs, modem supplies, SIMs, firmware and calibration unchanged. Keep autonomous GPRS and SMS **DISARMED**. Do not issue `TELEM_ONCE` yet.
2. Connect the four existing ESP32 USB leads **one at a time** and label each newly enumerated COM port. The USB bridge identifier is shared and COM numbers can change. Close Arduino Serial Monitor and other port owners. On each port, use read-only `STATUS` to prove exactly one of `node001/sid=1`, `node002/sid=2`, `node003/sid=3`, `node004/sid=4`; record the port-to-SID table. Reject duplicate or unexpected identities.
3. With each existing lamp supply on and LDR covered, require the bulb visibly lit and read-only `DIAG` showing `NIGHT - NORMAL` and stable voltage/current with margin above the existing bulb-fault threshold. Keep the modem rails and wiring as commissioned. Do not repeat staging probes or manual calibration.
4. Confirm a working emergency-stop terminal, current staging HTTP 403, the authenticated hosted P-001 through P-004 view, and that all four serial ports are free for the planned manual send sequence. Re-run `activate-four-node.ps1 -Readiness`, the protected replay source-digest check, and `baseline-four-node-readonly.cjs read-only` immediately before activation. Archive the fresh baseline.

The [four-node execution and rollback runbook](FOUR-NODE-EXECUTION-AND-ROLLBACK.md) is the bounded live procedure: at most two manual telemetry commands per SID, eight admitted packets total, 180-second admission, 30-second drain, no blind retry, automatic staging restoration, and independent Node 1 fallback. A separate explicit live approval is mandatory. Node 2's documented intermittent transport limitation remains.
