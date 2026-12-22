# Four-node bounded production verification and rollback

**Authorization complete; live telemetry remains blocked.** Under `LUMINAGRID-NODE3-NODE4-PRODUCTION-AUTHZ-20261129`, the two exact mappings below were written after blank-value and ETag checks. Their protected before/after evidence is `authz-2026-11-29T08-25-33-273Z-27ef92ac-9d68-4ed3-804f-e1805fd12104.json` in `%LOCALAPPDATA%\LuminaGrid\phase60-four-node`. Rules, Node 1/2 mappings and all monitored non-authorization branches matched before and after. Telemetry, tunnel activation, physical commands and Hosting were not changed. Separate live four-node approval is still required. Earlier Stage 10 live02b retains its original overall FAIL verdict.

## Completed scoped authorization

The only production writes were these exact existing-account mapping values, each guarded by a fresh read that found the entry blank:

| Path | Applied value | Independent rollback |
| --- | --- | --- |
| `/device_authz/DMSNaGGlVlXi9YEfSQ6LuSIIqBv1` | `{ "node_id":"node003", "status":"Active", "streetlight_key":"3" }` | Restore the exact captured blank value for this UID only. |
| `/device_authz/zT8cq05weaPxqYiXUla4QxhVwRZ2` | `{ "node_id":"node004", "status":"Active", "streetlight_key":"4" }` | Restore the exact captured blank value for this UID only. |

Node 1 and Node 2 mappings and deployed rules were preserved. All four existing accounts signed in after the writes; the isolated `-Readiness` command passed with the frozen rules digest and sibling mapping reads denied. Cross-SID telemetry/heartbeat writes were denied in the Firebase Emulator using the matching deployed rules projection; no production test writes were attempted.

## Local commands and gates

Run from the repository root. These paths name candidate files; the root Node 1 `START_LUMINAGRID.cmd` and `STOP_LUMINAGRID.cmd` are unchanged.

```powershell
$four = Join-Path $PWD 'docs\deployment\phase60\four-node-runtime'
node --test "$four\test-four-node-gates.cjs" "$four\test-four-node-emulator.cjs"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$four\activate-four-node.ps1" -Readiness
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$four\snapshot-history-four-node.ps1"
node "$four\baseline-four-node-readonly.cjs" read-only
```

The read-only post-authorization baseline was saved as `%LOCALAPPDATA%\LuminaGrid\phase60-four-node\baseline-post-authz-20261129.json` at 16:26 Manila. It recorded reading counts SID 1=`1313`, SID 2=`529`, SID 3=`1`, SID 4=`1`, zero pending faults, `411` notifications, and all four unattributed SID 2 readings preserved. Repeat the baseline command **immediately before** a separately approved activation and after all four existing nodes are connected; these counts are preparation evidence, not a substitute for a fresh activation baseline. Save its output in the protected run folder. It records every SID's reading count and branch digest, pole status and heartbeat, pending-fault count, notification count and digest, counters, energy monthly state, and fault/energy worker cursor digests. Check the three-ledger snapshot audit for 101 + 2 + 4 complete request/nonce pairs, zero missing, intact original main/WAL digests, and zero unresolved receipts. Require no competing port 8443 listener or Phase 59B, Stage 8, or Stage 10 owner.

The production command is intentionally unusable without a separately issued, ACL-restricted `four-node-<id>.live-approval.json` in `%LOCALAPPDATA%\LuminaGrid\phase60-four-node` and a matching `FOUR-NODE-LIVE-YYYYMMDD-...` reference. Its required `scope` is `four-node-production`, `sids` are `["1","2","3","4"]`, `total=8`, `perSid=2`, `admissionSeconds=180`, `drainSeconds=30`, both autonomous flags are `DISARMED`, every required gate is `PASS`, and the protected replay folder must match the original source digests. No live approval file has been issued. Do not issue one until a separate live approval and all gates pass.

## Exact physical preparation for the live window

Connect the four **existing** ESP32 USB leads one at a time to available host USB ports, labeling each lead and recording the newly enumerated COM port. Open only that port at 115200 for ESP32 serial; use `STATUS` to prove `node001/sid=1`, `node002/sid=2`, `node003/sid=3`, or `node004/sid=4` before using it. COM numbers are not permanent. Keep DTR and RTS disabled, close each serial owner before another tool opens that port, and never infer a node from a shared USB bridge ID. Preserve each existing lamp and modem supply and wiring; require each node's saved calibration/firmware identity, `benchVerified=true`, and GPRS/SMS `DISARMED`. No reflashing, recalibration, wiring change, replacement modem or extra supply is part of this plan.

At night, cover each LDR using the already qualified control setup. Require each existing bulb visibly ON and `DIAG` showing `NIGHT - NORMAL`, stable voltage/current with margin above the existing bulb-fault threshold. Confirm modem registration, credible NTP UTC and secure TLS readiness from the already qualified local status/diagnostics; do not repeat physical staging probes merely to fill a checklist. Prepare the authenticated hosted dashboard with P-001 through P-004 visible, but do not send telemetry to test the frontend. Confirm a working shared emergency cutoff, staging HTTP 403 and rollback access. Abort on any identity, safety or readiness mismatch.

For each newly enumerated port, replace `<COMx>` with that port and run this **read-only** command block. Verify the `STATUS` identity before associating the port with a node. Close Arduino Serial Monitor first. Do not send `TELEM_ONCE` under the current authorization.

```powershell
Get-PnpDevice -PresentOnly -Class Ports | Where-Object FriendlyName -Match 'CP210|USB.*Serial|COM'
$port = '<COMx>'
$serial = [IO.Ports.SerialPort]::new($port,115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)
$serial.DtrEnable = $false
$serial.RtsEnable = $false
$serial.NewLine = "`n"
try {
    $serial.Open()
    $serial.DiscardInBuffer()
    $serial.WriteLine('STATUS')
    Start-Sleep -Milliseconds 600
    $serial.ReadExisting()
    $serial.WriteLine('DIAG')
    Start-Sleep -Milliseconds 600
    $serial.ReadExisting()
} finally { $serial.Dispose() }
```

## Bounded live sequence after separate approval

```powershell
& "$four\START_LUMINAGRID.cmd" production <four-node-run-id> <FOUR-NODE-LIVE-reference>
& "$four\check-four-node.ps1" -RunId <four-node-run-id>
& "$four\STOP_LUMINAGRID.cmd" <four-node-run-id>
& "$four\STOP_LUMINAGRID.cmd" <four-node-run-id> emergency
& "$four\STOP_LUMINAGRID.cmd" <four-node-run-id> release
```

The first command is run in its own supervised terminal after approval; `check` runs in another. `emergency` replaces normal stop on a failed gate; `release` is allowed only once status is settled staging. The supervisor owns one origin at `127.0.0.1:8443` behind the existing secure tunnel. Its wall and monotonic deadlines close admission after at most 180 seconds, and admitted workers drain for at most 30 seconds. The origin lock and Windows watchdog prevent concurrent owners and restore staging on failure.

1. Record the exact baseline counts and frozen artifacts. Open the four verified serial ports with separate operators or safe serialized control. Send **one manual `TELEM_ONCE` per SID** in Wave 1, as close together as practical. Record command time, modem/TLS result, HTTP result, request ID, reading ID and authenticated receipt. Wait for each reading+heartbeat pair and worker proof. A timeout or ambiguous response consumes that node's allowance and stops further sends; never retry blindly.
2. Only if all four Wave 1 receipts are confirmed and workers complete, send **one further `TELEM_ONCE` per SID** in Wave 2, each within 60 seconds of its first qualified reading. There are at most two manual commands and two admissions per SID, eight total. Keep autonomous GPRS and SMS disarmed. Stop immediately if any SID fails an identity, receipt, worker or transport gate; do not substitute another node's unused slot.
3. Admission closes on the eighth receipt, operator stop, or the 180-second deadline. Drain for at most 30 seconds. Verify eight distinct authenticated receipts, `worker=DONE` and proof on every receipt, and zero unresolved. Verify production telemetry then returns staging HTTP 403, workers and listener stop, and port 8443 is released after `release`.

| Expected Firebase effect for a successful 8/8 run | Acceptance |
| --- | --- |
| Eight atomic device PATCH commits | Exactly two new children under each `/sensor_reading/<sid>` for SIDs 1–4; each commit atomically advances `/streetlight/<sid>/last_seen` to that reading timestamp. Baseline counts rise by exactly two per SID and all old children remain intact. No SID 5 change. |
| Fault and notification worker paths | Only the admitted SID's pole/status, fault journal and fault records may change, with shared `/counter` and `/notification` changes only when dictated by the captured fault baseline and active-user fan-out. For the observed no-pending-fault baseline and healthy samples, expect no new fault or notification. Verify no duplicate ID or side effect. |
| Energy worker paths | Each SID's `/backend_state/energy/<sid>` cursor advances. At most one new qualifying interval from the second sample per SID under the current stale/no-cursor baseline; `/backend_state/energy/processed/<sid>` and `/energy_monthly/<Manila month>` reflect it once. Require positive per-SID interval and exact six-decimal agreement between node and shared monthly totals. Refresh the baseline first; a recent preexisting cursor changes the expected interval count. |
| Dashboard and connectivity | P-001 through P-004 show the matching pole identity, fresh telemetry and ONLINE state in the authenticated hosted dashboard. Connection ages independently by each `last_seen`; operational status remains worker-owned. |
| Isolation and archive | Node 1–4 preexisting readings and fault history, all four unattributed SID 2 readings, SID 5, rules, mappings, non-target months and earlier qualification ledgers stay preserved. Archive UTC/Manila times, sanitized logs, exact receipt IDs, worker proofs and before/after digests. |

The eight telemetry commits are the hard admission ceiling. Worker operations are limited by the reused per-SID path guards, serialized shared transactions, idempotent journal claims, per-operation timeout and 30-second drain; their exact transaction count depends on the fresh fault/energy baseline. Do not assert a fixed worker-write count without that baseline.

## Cutoff and rollback

On a failed gate, issue `STOP_LUMINAGRID.cmd <run-id> emergency`, stop all manual sends, preserve the ledger and logs, and treat any in-flight PATCH as ambiguous. Read the authoritative reading and heartbeat pair and then the independent worker proof; do not blindly retry or credit a `SKIPPED`, `HOLD` or unproved receipt. Shared integrity failure closes every SID. A node-local failure closes that SID while the other nodes are drained safely. Keep staging HTTP 403 until ambiguity is resolved. A host reboot or simultaneous supervisor/origin loss requires owner PID and lock inspection, read-only reconciliation, and staging restoration before any new admission.

After a clean settled shutdown, release the four-node origin. The earlier Node 1 fallback remains independent: confirm port 8443 and the four-node lock are free, then use the unchanged root Node 1 launcher and its own authorization/preflight. Do not run two origins at once. Firebase mapping rollback is per UID and requires the separately approved mapping write scope; never delete historical telemetry or ledgers.

## Known engineering limits

Node 2 Phase 60F retains its documented intermittent communication limitation. Earlier Stage 8 dashboard proof, independent absolute current/power/energy accuracy, and the actual capstone performance/UAT requirements retain their original evidence status. This bounded run is for four-node integration and does not create an always-on connectivity worker or authorize autonomous GPRS/SMS, SMS, Hosting deployment, rule changes, firmware or hardware changes.
