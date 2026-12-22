# Node 4 worker-only reconciliation approval candidate

## Production result

**PASS under `NODE4-WORKER-RECONCILIATION-20261130-04`.** The original committed device reading and heartbeat matched before and after. The reconciler made exactly one production write to `/backend_state/energy/4`, advanced the cursor, verified Firebase independently, and completed ledger sequence 3. The worker proof was Active with no fault event, resolutions, notifications or energy interval. The second pass was read-only and returned already qualified, zero additional writes and zero unresolved receipts. The exact replay nonce, previously committed reading and all other Firebase data matched the preservation digest. No telemetry origin was opened.

Protected artifacts are named `NODE4-WORKER-RECONCILIATION-20261130-04.*` in the four-node runtime directory. The SQLite-consistent before snapshot SHA-256 is `e84bc4e94a1097c4d14af03428d96ed43174f7681e84d3467847c57bfe8d3626`. The original four-packet FAIL remains documented. The approved action below is historical and its write has been consumed.

Proposed approval reference `NODE4-WORKER-RECONCILIATION-20261130-04`. This covers the existing worker receipt only. It authorizes no telemetry admission and no new reading.

| Binding | Value |
| --- | --- |
| Ledger | Protected `phase60-four-node/four-node.sqlite` |
| Run and sequence | `four-node-node4-20261130-03`, seq 3 |
| Identity | SID 4, `lg22-node004` |
| Request | `242b091faac37a61c7d633668cbd0cf8` |
| Reading | `r_3384212_ac59a3f2` |
| Reading and heartbeat timestamp | `2026-11-29T17:53:45.000Z` |

## Read-only inspection

Node 4's authenticated device receipt, HTTP 200 origin finish and committed reading remain accepted transport evidence. The sole unresolved ledger entry is `CONFIRMED / STARTED`, sent once, with one replay nonce and null plan and proof. The full Firebase reading matches the ledger body, and the heartbeat matches its timestamp. P-004 is Active. SID 4's applied fault state is sequence 2 and there is no `4|3` fault event. No energy claim exists for SID 4. Its cursor still points at `r_689545_21de7ba7` at `2026-11-29T17:08:56.000Z`. The 2,689-second gap exceeds the 60-second interval limit. The origin lock is absent. The recorded run shows the host asserted scope on a lifecycle event and interrupted the worker before its plan was saved.

## Approved action, if separately authorized

1. Acquire the existing Windows startup exclusion and exclusive origin ownership without binding a listener. Confirm port 8443 is free and no supervisor is running. Preserve a protected SQLite-consistent before snapshot and its digest. Capture fresh Firebase preservation digests and reread the exact pair and worker branches. Require this tuple to be the sole unresolved entry. Stop on state drift.
2. Use the existing `reconcileConfirmedWorkerReceipt` function from `../stage10-runtime/reconcile-stage10-worker.cjs` with the exact tuple above, the four-node store, and only the trusted worker connection. Use the existing bounded admin reader. Bind database writes to one `set` on `/backend_state/energy/4`. Require its new cursor to identify the confirmed reading and timestamp. Refuse all transactions and other write paths for this action. The qualified worker evaluates the original receipt timestamp and performs independent readback before saving proof.
3. The only expected Firebase change is advancing the SID 4 cursor. The local ledger may save the plan and proof, mark sequence 3 DONE and clear its resolved `worker_unverified` halt. Preserve the reading and heartbeat, previous cursor evidence in the baseline, previous readings, replay nonce, fault and notification branches and counters, monthly energy, energy claims, and all other SIDs. Require empty fault, notification and interval effects in the proof and zero unresolved receipts.
4. Invoke the same function a second time with writes disabled. Require `alreadyQualified=true`, zero unresolved, and identical post-first-pass Firebase and ledger digests. If an operation becomes ambiguous, preserve the evidence and inspect any cursor or ledger change read-only. Release the ownership markers after checks. Archive the before and after digests, write count, proof and verdict.

## Offline qualification and promotion gate

The supervisor now keeps lifecycle events in its logs and publishes only full mode snapshots to the status file. The runner also tolerates the normal count cutoff event while reading the terminal serial result. The loopback emulator verified a one-packet SID 4 cutoff returning HTTP 403 to further admission while a paused worker remained eligible to drain. It reached one qualified receipt, zero unresolved and no emergency. A second synthetic case interrupted an admitted worker, then used the same worker-only reconciler at the exact 2,689-second gap. It advanced exactly one cursor and preserved every other Firebase branch. The second invocation produced zero writes. The combined gate and emulator suites passed 3/3.

After production reconciliation reaches zero unresolved, prepare unified START/STOP promotion using the isolated candidates and keep the independent Phase 59 Node 1 fallback. The original four-packet FAIL remains documented. The account ID migration is outside this approval.
