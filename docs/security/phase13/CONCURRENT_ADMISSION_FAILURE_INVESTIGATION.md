# Concurrent admission failure investigation

## Classification

**Confirmed startup lock-handling defects in the reproduced failures.** Five instrumented failures were in the Phase 7 test harness's disk storage model. One was in the real Phase 7 writable ledger startup. The exact subcause of the original Phase 12 child exit remains **UNRESOLVED** because the earlier harness discarded the diagnostic fields needed to distinguish the two.

This finding blocks turning on the later writing service until writable startup is addressed and requalified. It does not block the receipt-only host decision. The receipt process uses a separately approved closed snapshot in read-only mode, and its module graph excludes the writable constructor, disk storage model and admission engine.

## Original evidence and mechanism

Phase 12's first Windows run failed the test named "two actual processes atomically accept one durable request and nonce" in `backend/ingestion-phase7/test/unit.test.cjs:87`. The parent reported `child failed` after 104.7808 ms. The parent seeded and closed a disposable ledger, launched two real Node processes, ignored their stderr and treated every nonzero exit as the same error. It also resolved on the exit event rather than after pipe closure, a possible stdout collection weakness. The diagnosed failures were actual nonzero exits, with no missing stdout in the successful instrumented children. The separate Phase 12 rerun passed 59/59. [Original Phase 12 transcript](../../../backend/ingestion-phase12/validation/initial-phase7_protocol-output.txt)

Each unchanged `accept-worker.cjs` calls `make()` first, opening both the Phase 7 `Ledger` and test-only `DiskStorageModel`. Only after both constructors succeed does it call `engine.submit` with deferred dispatch. The first startup batch in both constructors tries `PRAGMA journal_mode=WAL` before it sets `busy_timeout=5000`. The pinned runtime reported a new connection default of **0 ms**. SQLite can return busy during a disputed WAL open or recovery before that later statement runs. The console captured the whole startup batch boundary and error code. It did not independently isolate every individual statement inside the batch. [SQLite busy timeout pragma](https://www.sqlite.org/pragma.html#pragma_busy_timeout) · [SQLite extended error codes](https://www.sqlite.org/rescode.html)

## Fixed observations

The Windows lab used the checksum-verified Node 24.22.3 x64 executable, SQLite 3.54.1, 16 logical CPUs, 16 GiB reported memory and a healthy NTFS temporary volume. All trials used fresh test databases. Serial means one parent at a time, with the original two concurrent admission children inside each parent. The overlapping run limited the lab to three active parents. It did not reproduce the exact Phase 12 WSL scheduling load.

| Fixed trial group | Passed | Failed | Median parent wall time |
|---|---:|---:|---:|
| Uninstrumented original test, serial parent runs | 10 | 2 | 281.61 ms |
| Original test with diagnostic preload, serial parent runs | 21 | 3 | 283.15 ms |
| Original test with diagnostic preload, up to three parents | 33 | 3 | 374.58 ms |
| **Original assertion results** | **64** | **8** | |
| Separate control installs the same 5,000 ms handler before startup, up to three parents | 36 | 0 | 513.87 ms |

The diagnostics saw 120 child closes for the sixty instrumented original trials. All eight failed parent trials reported the same `child failed` label as Phase 12. Every instrumented failure was a single child with exit 1, no signal, and no HTTP-style stdout status. In all six such trials the sibling exited 0 with 202. The failed children exited after approximately 78 to 172 ms.

| Exact failing stage | Count | Error |
|---|---:|---|
| Test-only storage-model startup batch, `helpers.cjs:12` | 5 | `ERR_SQLITE_ERROR`, 5 / `SQLITE_BUSY` |
| Writable ledger startup batch, `src/ledger.cjs:9` | 1 | `ERR_SQLITE_ERROR`, 261 / `SQLITE_BUSY_RECOVERY` |

The 261 error is an extended busy result associated with WAL recovery by another connection, rather than evidence of database corruption or the fixed WAL reset vulnerability. No instrumented failure occurred at admission `BEGIN IMMEDIATE`. Successful trials passed the original exactly-one request, exactly-one nonce and one recovery effect assertions. The failed parent stopped before those postconditions, so their results do not establish the database contents after failure. No traced trial showed an observer timeout or a spawn error. The higher elapsed times in overlap show scheduling sensitivity, but the failure occurred when running alone as well. No OS resource exhaustion or original Phase 12 scheduling cause was established.

The deliberate lock control held an exclusive lock on a **separate disposable** rollback-journal ledger before running the original worker, causing exit 1 with 5 at the writable startup batch. After releasing the lock, a distinct positive control got exit 0 and 202. This is an artificial lock test, not a reconstruction of the historical WAL recovery race.

The busy-first control installed the existing 5,000 ms SQLite busy handler earlier only through a test preload. It preserved the original assertions and added no retry or extended test timeout. Its 36/36 result supports the ordering diagnosis. It does not guarantee every kind of SQLite busy operation will invoke the handler, and it does not overwrite the 8 observed failures.

## Risk and disposition

- **Receipt-only:** no blocker from this failure mechanism. `backend/ingestion-phase12/src/service.cjs` checks a closed, signed snapshot before starting Phase 10. The service does not load the writer or model, refuses sidecars and starts under an exclusive ledger lock. The separate WSL check passed eight existing receipt and startup tests, plus the static unit check. Actual host enforcement still requires its own acceptance.
- **Later writing:** hold activation. Review a small fix to install the intended bounded busy handler before writable startup in both the real constructor and test fixture, and handle lock contention explicitly without dropping accepted work. Recheck exact SQLite startup and service ownership on the target host. Use the same focused test with child close-code/diagnostic capture and the original durable admission assertions. A reviewed writing-service fix and acceptance are separate work.
- **Changes in Phase 13:** only the new diagnostic tooling. Existing Phase 7 source and tests remain intact. The control modifies behavior only in the diagnostic process and produces a separate evidence file.

Run locally with the existing verified Phase 11 Windows binary:

~~~powershell
python backend/ingestion-phase13/validation/run_investigation.py
python backend/ingestion-phase13/validation/run_investigation.py --busy-first-control
~~~

The observer retains only a fixed event schema with stage, elapsed time, known SQLite code, exit/signal and numeric stdout status. It never stores raw stderr, SQL contents, keys, request bodies or production paths. [72 original trials and lock control](../../../backend/ingestion-phase13/validation/investigation-results.json) · [Busy-first differential](../../../backend/ingestion-phase13/validation/busy-first-control.json) · [WSL receipt evidence](../../../backend/ingestion-phase13/validation/receipt-wsl-results.json)
