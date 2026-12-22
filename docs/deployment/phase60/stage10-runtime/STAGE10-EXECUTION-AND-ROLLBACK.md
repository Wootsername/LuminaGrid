# Stage 10 execution and rollback

Approvals `STAGE10-OFFLINE-BUILD-20261128`, `STAGE10-PRELIVE-READINESS-20261128`, and `STAGE10-PRELIVE-CLOSURE-20261128` cover offline tests, pre-live verification, host cleanup, real-clock watchdog proof, historical replay disposition proof, and dual-node staging preflight. Live Stage 10 remains blocked. This runbook supersedes the software readiness section of the [original Stage 10 runbook](../stage10-evidence/STAGE10-SIMULTANEOUS-OPERATION-RUNBOOK.md). It carries forward the physical qualification and engineering limits.

## Reproduce the offline qualification

From the repository root, run the following command with Node.js 24 or newer, the installed Phase 7 dependencies, Java, and the cached Firebase Realtime Database Emulator. If needed, set `LUMINAGRID_TEST_JAVA` and `LUMINAGRID_TEST_RTDB_JAR` to the local executable and JAR paths.

```powershell
node --test .\docs\deployment\phase60\stage10-runtime\test-stage10-emulator.cjs
node --test .\docs\deployment\phase60\stage10-runtime\test-stage10-prelive.cjs
node --test .\docs\deployment\phase60\stage10-runtime\test-stage10-historical-replay.cjs
```

Enable the real-clock Windows watchdog test in a separate PowerShell process. It runs for about 3 minutes and 30 seconds.

```powershell
$env:STAGE10_TEST_REAL_DEADLINES = '1'
node --test .\docs\deployment\phase60\stage10-runtime\test-stage10-emulator.cjs
Remove-Item Env:\STAGE10_TEST_REAL_DEADLINES
```

The tests own a disposable `demo-luminagrid-stage10` database, temporary ledgers, synthetic identities and `127.0.0.1:8443`. The suite refuses to bind over an existing owner. It installs the archived [rules projection](../../phase58/readiness-readonly.json) in the emulator. The launcher rejects the pre-live approval and any live invocation without a separate run-bound permit.

## Gates before requesting a live window

1. **CLOSED (`PASS`, 2026-11-28 06:29–06:35 Manila):** Quiesce any existing port `8443` listener (detached legacy `PID 30496` gracefully stopped; abandoned Stage 7 test `PIDs 17008/24208/27224` cleaned) and confirm `Get-NetTCPConnection -LocalPort 8443 -State Listen` is empty before running real-deadline tests (`26/26 PASS`), `snapshot-history.ps1` (`history-2501d29aba534a4689e2aa8d959b2c3e`), or live activation.
2. **CLOSED (`PASS`):** Run the pinned Windows launcher in `-Readiness` mode. Verify the credential ACLs, authentic sign-in, the pinned rules digest, both UID mappings, both pole identities, the excluded SID 3–5 allowlist, and an available origin. The Windows watchdog restores staging if its origin child dies and forces the child into staging if the controller IPC connection drops. Document the recovery procedure for simultaneous controller/origin termination or host reboot. The launcher does not install a persistent Windows service or scheduled task.
3. **CLOSED (`PASS`):** Quiesce prior owners and run `snapshot-history.ps1` on the commissioning host. It holds Windows read-only, no-write-share handles while copying sources and WAL, then performs an SQLite online backup on the isolated copies. Inspect the protected replay audit (`history-2501d29aba534a4689e2aa8d959b2c3e`) and check the source fingerprints again before activation. Keep the dedicated Stage 10 ledger across runs. Any unsettled receipt or incomplete replay inventory blocks startup.
4. **CLOSED (`PASS` via formal disposition & emulator proof):** Preserve the four Nov 27 SID 2 historical readings (`r_35978_c390fff`, `r_46667_a4834721`, `r_57355_25550ca8`, `r_68004_2f924972`, 19:42:01–19:42:33 Manila) as historical records with unverified signed provenance (zero qualification credit; no deletion, mutation, or reprocessing). Fail-closed replay protection is proven by `test-stage10-historical-replay.cjs` (`2/2 PASS`) across RTDB reading-ID import, HMAC timestamp/path validation, trusted host-clock freshness cutoff (`90 s` sample / `120 s` header), authoritative heartbeat monotonicity, and `103/103` historical ledger coverage.
5. **OPEN (pre-activation baseline):** Capture a fresh read-only baseline at the origin immediately before any separately approved live run. Include both nodes' rows, heartbeats, pole and fault state, active users, notifications and counters, worker journals, energy cursors, claims and daily/monthly totals, and sibling SID 3–5 digests. Verify the digest and credentials again and confirm no competing production workers.
6. **CLOSED (`PASS`, Blockers 3 & 4 complete):** Operator confirmed authenticated preview access for `P-001` and `P-002`. Both existing physical nodes passed staging-only preflight (`COM8 = node001 / sid=1` at `23:05` Manila: `requestId=cea201bd57dd27118d4fb708f750f666`, `HTTP 200`, `BEARSSL_TLS12_VERIFIED`, `CIPSHUT_OK`, Cloudflare `+1` `200`, `firebaseWritten=false`; `COM9 = node002 / sid=2` `2/2` at `22:10` and `22:48` Manila: `HTTP 200`, `BEARSSL_TLS12_VERIFIED`, `CIPSHUT_OK`, `firebaseWritten=false`), `/v1/device/telemetry` confirmed `HTTP 403`, port `8443` released (`PORT_8443_LISTEN=0`), and `9/9` Firebase RTDB branch SHA-256 digests unchanged (`zeroWrites=true`). All mandatory pre-live gates are satisfied; separate live Stage 10 execution approval may now be requested.

Run the credential and snapshot checks from the repository root.

```powershell
$stage10 = Join-Path $PWD 'docs\deployment\phase60\stage10-runtime'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$stage10\activate-stage10.ps1" -Readiness
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$stage10\snapshot-history.ps1"
```

### Connect and identify the existing devices

1. Keep both autonomous flags disarmed. Close Arduino Serial Monitor and any terminal or runtime that owns a device port. Leave the frozen wiring, loads, power rails, SIM800Ls and SIMs as qualified. Use the existing isolated 12 V lamp supplies and existing modem rails.
2. Label the existing Node 1 and Node 2 USB leads. Connect one known ESP32 USB lead at a time to an existing PC USB port. Run the enumeration command below and open the newly enumerated port, using the known device label as the operator cross-check. Do this for both nodes. The USB bridge identifier is shared, so record the mapping only after each `STATUS` response verifies the node. Recheck it after both leads are connected or after any reconnect.

```powershell
Get-PnpDevice -PresentOnly -Class Ports | Where-Object InstanceId -eq 'USB\VID_10C4&PID_EA60\0001'
$serial = [IO.Ports.SerialPort]::new('<verified COM port>',115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)
$serial.DtrEnable = $false
$serial.RtsEnable = $false
$serial.NewLine = "`n"
$serial.Open()
$serial.WriteLine('STATUS')
$serial.ReadExisting()
# Read again as needed, then free the port before moving to the other node.
$serial.Dispose()
```

3. Require Node 1 to return `node001,sid=1`, P-001's frozen Phase 49 firmware identity and qualified calibration. Require Node 2 to return `node002,sid=2`, the frozen Phase 60F firmware identity and the calibration listed below. Confirm `benchVerified=true` and `GPRS=DISARMED` / `SMS=DISARMED` on both. Halt on a duplicate SID, different firmware identity or unexpected flag.
4. Cover both LDRs using the existing test setup and wait for both existing bulbs to settle. Require `NIGHT - NORMAL` on both and physically confirm both bulbs are illuminated. Record consecutive `DIAG` readings and check stable voltage and a clear margin above the existing bulb-fault threshold. No firmware or hardware change is part of this check.
5. In a separately approved staging preflight, issue `MODEM_CHECK`, `NTP_TEST CLOUDFLARE` and, after confirming bearer closure and allowing 20 seconds of settle, one signed `STAGING_PROBE` on each verified device. Require a registered modem, credible UTC, verified TLS, HTTP 200, receipt verification, clean modem shutdown and zero Firebase telemetry writes. An unsigned test against the local staging route should return 403 for telemetry. Never substitute `TELEM_ONCE` for a staging probe.

### Prepare the hosted operator check

Open the corrected preview in the existing authorized electrician or super operator browser session. Confirm the exact preview origin and a valid authorized session. Select P-001 and P-002 individually. Record displayed pole ID, last-seen time and any available reading time. Compare both branches with the read-only baseline. An expired node may legitimately show no live values. Perform this preflight with the available historical data. During a separately approved live run, capture the fresh state and the transition to labeled stale state while still online, then record the configured offline transition. Use the dashboard and existing read-only audit views only. [Corrected hosted preview](https://luminagrid-cf8c4--preview-phase60-stale-telemetry-fyjyter2.web.app/dashboard.html)

## Proposed live sequence after separate approval

The Windows controls are implemented. A production command needs a separately issued, ACL-restricted `<runId>.live-approval.json` in the fixed Stage 10 state directory, with a live-only approval reference, valid scope, all gates marked PASS, a current time window and verified replay snapshot references. Keep the permit unissued until explicit live consent and the mandatory gates are recorded.

| Control | Required effect |
|---|---|
| `activate-stage10.ps1 -Production -ApproveStage10 -ApprovalReference <reference> -RunId <id>` | Revalidate replay and authorization gates, acquire the origin, bind only on 127.0.0.1:8443 and open one admission window for SID 1 and SID 2. |
| `check-stage10.ps1 -RunId <id>` | Report run status as JSON, including both admission counts, receipt states and worker proofs without writes. |
| `stop-stage10.ps1 -RunId <id>` | Close admission and drain admitted work within 30 seconds. |
| `stop-stage10.ps1 -RunId <id> -Emergency` | Close both admissions, cancel pending dispatch and disconnect the trusted worker write transport. The supervisor recognizes the run-specific `<id>.emergency` marker from its owning runtime directory. |
| `stop-stage10.ps1 -RunId <id> -Release` | Release the owned listener only after admission and workers have settled. |

1. Start a maximum 180-second admission window, measured by both wall and monotonic clocks. Issue exactly one manual `TELEM_ONCE` on each identified node in the first wave, within about five seconds of one another. Record TLS verification, authenticated receipt, atomic reading and heartbeat state, and both worker proofs before proceeding. Stop test sends if either receipt or worker is unclear.
2. When both devices remain in `NIGHT - NORMAL`, send the second manual `TELEM_ONCE` once for each device whose first sample is fully verified. Schedule approximately 40–45 seconds after its first sample. Require a strictly positive gap of no more than 60 seconds per SID for the energy interval. Keep within two manual requests and two admitted writes per node, four total. A lost response never authorizes another request.
3. On the fourth admission or the deadline, close telemetry, drain for at most 30 seconds and restore staging. Verify fresh telemetry for P-001 and P-002 in the authenticated hosted dashboard, including both independent readings and heartbeat times. Verify the stale presentation using the existing dashboard timing contract and the approved endpoint.

| Live acceptance criterion | Expected change |
|---|---|
| Atomic telemetry and heartbeat | Exactly two new children at each of `/sensor_reading/1` and `/sensor_reading/2`. Each corresponding `/streetlight/<sid>/last_seen` advances with the same atomic patch. All earlier children remain intact. |
| Faults and notifications | Only journals and status for the admitted SID may change. Resolve pending faults according to the existing confirmation policy. Exactly the expected active-user notifications, with unique IDs and correct shared counter movement. Healthy samples create zero new faults. |
| Energy | Each SID advances its own cursor and applies the positive qualifying interval once. Six-decimal per-SID, daily Manila and shared monthly totals agree with the qualified trapezoidal calculation. A preexisting cursor within 60 seconds can add an interval on the first sample. Inspect it in preflight and record the exact expected interval count before activation. Longer gaps contribute zero. |
| Scope and preservation | SIDs 3–5, rules, authorizations, archived readings, non-target fault data and unaffected months reconcile unchanged against the baseline. |
| Closeout | Two distinct qualified receipts per SID, zero unresolved, no duplicate records, restored staging 403 for both, independent Node 1 fallback available after controlled origin release. |

## Emergency cutoff and rollback

- Stop all manual sends immediately on a failed identity, security, readiness or receipt gate. A node-local transport or prerequisite failure closes that SID. Any shared integrity violation, origin lock loss, emergency marker or drain overrun closes both admissions. Treat a write already in progress as ambiguous until readback settles it.
- Keep the audit trail, SQLite files and any crash lock evidence. Use read-only recovery first. Reconcile the exact reading and heartbeat pair and separate fault and energy proof. An attempted write with absent or contradictory evidence remains held. A receipt with incomplete worker proof cannot qualify. Any production repair requiring another write needs separate approval.
- Check staging HTTP 403 and signed probes on both identities, and verify both autonomous flags are disarmed. Archive the sanitized approval reference, UTC and Manila times, two baseline snapshots, receipt and reading IDs, worker proofs and Firebase diff. Verify origin and worker ownership before releasing port 8443.
- Prefer staging until all ambiguity is resolved. If a separately approved Node 1 fallback is needed, verify the Stage 10 origin and workers have stopped and port 8443 is free. Recheck the frozen Phase 59B launchers and Node 1 ledger, then use the existing `START_LUMINAGRID.cmd` workflow with its own authorization and preflight. Never run the two origins side by side.
- On simultaneous controller/origin loss or host reboot, verify the public route is closed or unavailable, check that the recorded PID is dead and the listener is free, and preserve the stale lock and Stage 10 ledger. Restore only the approved staging origin. Do not reopen admission or remove a stale origin lock on the basis of age. Reconcile the journal read-only before any new activation.

## Engineering limits carried forward

The archived Stage 8 and Stage 9 reports record the functional telemetry and SMS results. Stage 8’s hosted UI proof and Node 2’s independent absolute current, power and energy accuracy remain open. The loaded Node 2 current shift from approximately 1.495 A to 1.14–1.20 A after modem activity remains documented. Keep the Phase 60F calibration `vDiv=5.1135`, `zeroMv=1649.22`, `sensMvA=90.986`, and `benchVerified=true` frozen. The qualification uses the existing power and modem hardware. Firmware flashing, hardware changes, a buck converter, an additional supply, a replacement SIM800L, rules or credential changes, Hosting changes and autonomous GPRS/SMS are outside this plan.
