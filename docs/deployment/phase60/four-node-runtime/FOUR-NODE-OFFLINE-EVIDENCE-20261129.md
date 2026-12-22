# Four-node production integration: offline evidence

**Historical offline state before scoped authorization.** The subsequent exact Node 3/4 mapping writes and current pre-live verdict are recorded in [FOUR-NODE-PRELIVE-CLOSEOUT-20261129.md](FOUR-NODE-PRELIVE-CLOSEOUT-20261129.md). Live ingestion remains blocked. Existing Phase 59B, Stage 7/8, Stage 10, firmware, calibration, rules, and production records were not changed by the offline build. Stage 10 live02b remains an overall FAIL against its original 4/4 criterion; its valid subsystem passes remain intact.

## Architecture

The candidate uses one loopback origin on port 8443 with an exclusive lock and Windows controller/origin watchdog. The existing generic multi-node gateway, atomic UID-bound writer, shared fault and energy workers, and per-SID scope guards are reused. The isolated registry admits only `node001`–`node004` with four distinct HMAC keys and verified Firebase UIDs. The dedicated `four-node.sqlite` ledger limits admission to two per SID and eight total, within 180 seconds and a 30-second worker drain. Shared worker processing remains serialized. An unresolved or unproven receipt cannot qualify. A node-local delivery failure halts that SID; shared integrity failure closes all admission. The supervisor samples each SID's heartbeat independently every five seconds for read-only connection status; an unreadable initial heartbeat state blocks startup. The existing staging listener returns HTTP 403 for valid telemetry after cutoff.

The candidate command files are inside this directory. The root `START_LUMINAGRID.cmd` and `STOP_LUMINAGRID.cmd`, and all earlier runtime implementations, remain untouched.

## Actual read-only identity and Firebase findings

At the 29 November read-only audit, all four existing accounts signed in and passed RS256 token verification and account self-lookup. All four HMAC keys were distinct. Each token could read its own mapping and was denied sibling mapping reads in the tested scope; none had an operator role. All four pole records matched their expected identity. The deployed rules digest was `e988755154f9fbbc4d529b0a63466e7517160b18e3d773d37a5f3b850885f9db`, with root write denied. The four historical unattributed SID 2 readings remain present.

| SID | Auth UID | Current mapping | Readiness |
| --- | --- | --- | --- |
| 1 | `4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2` | Active, node001/SID 1 | PASS |
| 2 | `AUTxrmpmUka9R9w0SX42AlMdAc42` | Active, node002/SID 2 | PASS |
| 3 | `DMSNaGGlVlXi9YEfSQ6LuSIIqBv1` | Blank | BLOCKED: scoped mapping write requires separate approval |
| 4 | `zT8cq05weaPxqYiXUla4QxhVwRZ2` | Blank | BLOCKED: scoped mapping write requires separate approval |

Node 4 UID came from a real sign-in with its existing protected credentials, token verification and self-lookup. The worker service account lacks Firebase Auth `getUser` permission, so no broad account enumeration or UID inference was used.

The read-only baseline tool observed reading counts of SID 1=`1313`, SID 2=`529`, SID 3=`1`, SID 4=`1`, SID 5=`0`. SID 3 and 4 were Offline with no heartbeat and no pending fault. SID 1 and 2 were Active with no pending fault. Notification count was `411`; all four historical SID 2 readings were present. This is a preparation snapshot, **not** the required fresh pre-activation baseline.

## Replay coverage and preservation

The protected SQLite snapshot `history-c81ad2770a8641d79437cd9661449b63` used read-only source handles, included the committed Stage 10 WAL through a SQLite online backup of its isolated copy, and passed `integrity_check` and the three-source replay import. Counts were Phase 58B/59B `101/101` requests/nonces, Stage 7/8 `2/2`, Stage 10 `4/4`; missing nonce count was zero in each. The Stage 10 source main file and WAL still matched their pre-snapshot digests after testing. Original Node 1 and Node 2 main-file digests also remained unchanged. The new four-node ledger has not been used against production.

## Offline and emulator verification

| Check | Actual result |
| --- | --- |
| Four-node synthetic Firebase emulator | 1/1 PASS: two signed readings per SID, eight qualified receipts, zero unresolved; concurrent four-node admission and serialized workers; cross-SID and SID 5 denial; wrong HMAC, malformed, stale and future request rejection; idempotent replay with no extra admission; SID 3 pending bulb fault recovery and one resolution notification; four positive node energy totals equal the shared monthly total; historical SID 5 fixture unchanged. |
| Four-node launch/staging gates | 2/2 PASS: exact permit/limit and three-history gates fail closed; missing live permit cannot open an origin; valid signed telemetry gets staging HTTP 403; port 8443 and lock release. |
| Inherited Stage 10 emulator suite | 25 PASS, 1 pre-existing long-duration test SKIPPED. Includes watchdog, 180-second/30-second simulated bounds, fault-counter concurrency, Manila month boundary, replay, ambiguous write, crash recovery and emergency shutdown on the unchanged shared core. |
| Dashboard local and browser fixtures | 78/78 PASS after running Chrome outside the restricted process sandbox. Tested telemetry freshness, independent connection display, map markers and details; this is not hosted production proof for P-003/P-004. |
| Source syntax and frozen ledgers | All candidate `.cjs` and `.ps1` syntax checks PASS; original Node 1, Node 2 and Stage 10 main-file digests and Stage 10 WAL preserved. |

The first restricted-sandbox dashboard run had two Chrome GPU/profile startup errors; the same tests passed in the permitted browser environment. While developing the new emulator cases, the test was corrected to wait for each node's completed first worker before its second admission and to expect the existing gateway's idempotent `200 replay=true` response for an exact duplicate. No production packet was sent.

## Current blockers

| Pre-live gate | Verdict |
| --- | --- |
| Frozen Node 1–4 app digests and historical ledger main/WAL digests | PASS |
| Four unique HMAC identities; four existing Auth sign-ins and token checks | PASS |
| Deployed rules digest and per-device read isolation | PASS |
| Active Node 3 and Node 4 scoped authorization | FAIL: both mappings remain blank |
| Three-source replay and nonce coverage | PASS |
| Four-node emulator, staging cutoff and inherited worker/watchdog regression | PASS, with one inherited real-duration test skipped |
| Local dashboard rendering and independent heartbeat display | PASS |
| Actual hosted P-003/P-004 authenticated view and simultaneous physical four-node run | UNVERIFIED |
| Fresh live baseline, issued live permit and production admission | BLOCKED |

1. Production `/device_authz` entries for Node 3 and Node 4 remain blank. The exact two scoped writes and their rollback need separate authorization. No rules change is needed on the observed rules digest.
2. A fresh read-only baseline, live approval permit, four-node physical identity and nighttime checks, authenticated hosted P-003/P-004 dashboard observation, and simultaneous eight-packet live qualification remain unexecuted. No live approval file has been issued.
3. The bounded candidate proves the qualification window. Continuous autonomous operation and background offline-fault creation outside that window need a separately scoped operating plan; the dashboard already computes each node's connection state independently from its heartbeat. Do not represent the bounded qualification candidate as an always-on production service.
4. Node 2's intermittent transport limitation remains documented. A failed or ambiguous response consumes its command allowance; no blind retry is permitted.
