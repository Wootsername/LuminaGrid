# Phase 60 Stage 7 and proposed Stage 8 qualification

Stage 8 awaits explicit approval. The Phase 60F app, hardware, calibration, credentials, deployed rules, and the Node 1 fallback are frozen. Both autonomous upload and SMS remain disarmed. All acceptance writes in Stage 7 used temporary fixtures or a disposable Firebase emulator bound to `127.0.0.1`.

## Stage 7 evidence

- The existing Node 2 account signed in with its password. The signature and expiry of its RS256 token were verified for `luminagrid-cf8c4`, authenticated UID `AUTxrmpmUka9R9w0SX42AlMdAc42`, and password provider. An authenticated GET of its own mapping returned active `node002`, SID `2`. All five heartbeat reads using that device token were denied. Token expiry observed during verification was `2026-11-28 00:47:00` Manila time.
- The deployed Realtime Database rules snapshot SHA-256 was `c560a84d02bd821377564142a15a5161c4e0a15e692df56db958b3f7d9a45771`. The isolated rules test exercises both SID 2 write paths, individually denies the reading and heartbeat branches for SIDs 1, 3, 4, and 5, denies mixed-SID atomic patches entirely, and rejects duplicate creation and device writes to worker-owned paths. The snapshot command uses the canonical rules digest `e988755154f9fbbc4d529b0a63466e7517160b18e3d773d37a5f3b850885f9db`.
- The ledger distinguishes a confirmed atomic update from verified fault and energy completion. A receipt with either proof missing stays unresolved, including legacy `SKIPPED` rows. An uncertain attempted delivery with absent or contradictory readback stays `HOLD`. Only a receipt proved absent before dispatch is terminal `ABSENT`. Reconciliation reads Firebase and can credit existing worker effects when independently verified. A live worker crash restores staging and starts read-only reconciliation. A future production repair that needs new writes requires separate scope and approval.
- The Nov 28 `00:01:40` Manila preflight snapshot found 296 SID 2 readings, P-002 `Offline`, `f569` and `f570` pending, 77 fault records, 408 notifications, counters `fault=582` and `notification=429`, three active users, and SID 2 energy cursor `2026-10-23T09:18:43.000Z`. November SID 1 and shared totals were both `0.006287 kWh`. SID 2 had no November aggregate. Refresh this baseline at activation.

| Offline acceptance | Result |
|---|---|
| Activation, cutoff, normal drain, emergency stop and staging restoration | Passed with separate controller and worker processes. Ordinary telemetry returned `403/staging_telemetry_disabled` after each stop. A signed staging probe still returned `200` after the worker crash. |
| Durable ledger, duplicate and replay checks, crash recovery | Passed with real SQLite process exits before dispatch, after the update acknowledgment, during the fault journal, during the monthly transaction, and after the energy cursor write. Confirmed-only and `SKIPPED` work remained unqualified. Repeated reconciliation made no extra telemetry writes. |
| Fault creation, offline detection, recovery and energy | Passed. Repeated hardware-fault samples produced one open fault. A healthy-night fixture resolved both targeted faults in the rules emulator. The 45-second, 17.48 W interval gave about `0.0002185 kWh`, stored as SID 2 `0.000219 kWh` and shared `0.006506 kWh`. The end-to-end emulator result was two confirmed receipts, two verified worker completions and zero unresolved. |
| Existing regression and freeze checks | The combined suite passed `165/165`, including 18 new runtime tests. The immutable artifact check passed `38/38` Phase 58B files, `14/14` Phase 59 files and launchers, both Node 1 reference binaries, `5/5` Phase 60F build files and `13/13` Phase 60F evidence files. All three PowerShell entry points parsed cleanly. |

The frozen Phase 58B rehearsal passed `17/17` on a separate run. Earlier attempts encountered an intermittent Windows `EPERM` while replacing the temporary test clock and an emergency fixture subprocess exit. The successful run used a retry restricted to the disposable clock fixture and a process-only PowerShell policy. The 40-slot case verified 40 writer dispatches, 40 worker passes, and 38 energy intervals. The frozen test, runtime, scripts, and launchers retained their original hashes.

The fault and energy SDK test also used the deployed rules snapshot and a local disposable emulator. It verified the Firebase SDK root transaction behavior and both worker proof records. The production rules received only GET requests. [Firebase multi-path update contract](https://firebase.google.com/docs/database/rest/save-data#section-update) · [Firebase ID-token authentication](https://firebase.google.com/docs/database/rest/auth#authenticate_with_an_id_token)

Run the local process and recovery rehearsal with `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\docs\deployment\phase60\stage7-runtime\activate-phase60.ps1 -Rehearse`. To repeat the rules check, set `LUMINAGRID_STAGE7_RULES_SNAPSHOT` to a temporary read-only copy of the deployed rules and run `node --test .\docs\deployment\phase60\stage7-runtime\test-deployed-rules-local.cjs`. The test starts its own loopback-only emulator with the synthetic `demo-phase60-stage7` project.

### Files added

- Runtime and control files `pilot-runtime-60.cjs`, `activate-phase60.ps1`, `check-phase60.ps1`, `stop-phase60.ps1`
- Runtime dependencies `qualification-firebase.cjs`, `qualification-store.cjs`, `qualification-workers.cjs`
- Tests `test-stage7-runtime.cjs`, `test-deployed-rules-local.cjs`
- Evidence and operating procedure `STAGE7-CLOSEOUT-AND-STAGE8-RUNBOOK.md`

### Prior SID 2 reading provenance

| Manila time on November 27, 2026 | Reading ID |
|---|---|
| 19:42:01 | `r_35978_c390fff` |
| 19:42:12 | `r_46667_a4834721` |
| 19:42:23 | `r_57355_25550ca8` |
| 19:42:33 | `r_68004_2f924972` |

All four are under `/sensor_reading/2`. The current heartbeat is `2026-11-27T11:42:34Z`. The exact IDs and the nearby timestamp window were searched across 253 accessible receipt, telemetry, and gateway text files in the relevant local and repository deployments. Six SQLite artifacts were inspected from scratch copies. The Node 1 ledger had 101 requests and no match. The three local Phase 60 and 60F staging ledgers had zero requests. The two archived Stage 6 SQLite artifacts contained no request tables. The Stage 6 receipt log covers the later staging test and records zero Firebase writes. No matching signed receipt, ledger request, or gateway log was found. **Source unresolved.** Preserve all four as existing data and use the refreshed baseline to calculate qualification deltas.

## Proposed Stage 8 execution

### Preflight after explicit approval

1. Confirm the operator has approved a SID 2-only window and record the approval reference. Verify only Node 2 is attached to the serial session. Both nodes have CP210x bridges, so a COM port number alone is insufficient. Verify the Phase 60F banner, `node002,sid=2`, calibration, `benchVerified=true`, and `gprs=DISARMED,sms=DISARMED` with `STATUS`. Keep the load in the qualified `NIGHT - NORMAL` state for both samples.
2. Confirm no Node 1 Phase 59B session owns the origin and port `8443` is available. Leave Node 1, its Cloudflare service configuration, and both root and Phase 59B launchers in place. Open the existing [P-002 dashboard preview](https://luminagrid-cf8c4--preview-phase24-k3e41pu3.web.app/dashboard.html) in the authenticated operator session.
3. Capture the read-only Firebase baseline and confirm the active mapping, canonical rule digest, targeted faults, energy state, and no pending SID 2 fault journal. If the current Manila month differs from `2026-11`, resolve the commissioning plan's November acceptance path before opening a window. Avoid crossing a Manila month boundary.

```powershell
$phase60 = Join-Path $PWD 'docs\deployment\phase60\stage7-runtime'
$run = 'stage8-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
$stage = "$run-staging"
$out = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60-stage8'
New-Item -Path $out -ItemType Directory -Force | Out-Null
Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\check-phase60.ps1" -FirebaseSnapshot |
    Set-Content -LiteralPath (Join-Path $out "$run-before.json")
```

4. With approval and the port free, start the staging-only origin in a dedicated terminal using `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\activate-phase60.ps1" -StagingOnly -RunId $stage`. From the operator terminal run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\check-phase60.ps1" -RunId $stage -VerifyStaging` and expect `HTTP 403 staging_telemetry_disabled`.
5. On the verified Node 2 serial session, issue `MODEM_CHECK`, `NTP_TEST CLOUDFLARE`, then wait 20 seconds after confirming `SAPBR_CLOSED:YES`. Issue `STAGING_PROBE` and require `tls=VERIFIED,http=200,receipt=VERIFIED`, clean modem shutdown, and a matching staging audit receipt. Keep both flags disarmed. If a modem, TLS, receipt, identity, or security gate fails, stop here. End the staging-only origin with Ctrl+C in its own terminal and verify `8443` is free again.

To use the verified serial port directly from PowerShell, open it at 115200 8N1 with DTR and RTS low. Keep it exclusively open in the operator terminal. Run each command only when the corresponding gate is reached and read the returned serial response between commands.

```powershell
$serial = [IO.Ports.SerialPort]::new('COM8', 115200, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)
$serial.DtrEnable = $false
$serial.RtsEnable = $false
$serial.NewLine = "`n"
$serial.Open()
$serial.WriteLine('STATUS')
$serial.ReadExisting()
```

Use `$serial.WriteLine('MODEM_CHECK')`, `$serial.WriteLine('NTP_TEST CLOUDFLARE')` and `$serial.WriteLine('STAGING_PROBE')` at their approved gates. For each bounded send, use `$serial.WriteLine('TELEM_ONCE')` once. Use `$serial.WriteLine('STATUS')` again at shutdown and `$serial.Dispose()` after recording the response. Repeatedly read output as needed without issuing another send.

### Bounded two-sample window

Use the same `$run` in all terminals and substitute the actual approval reference. Use the dedicated Phase 60 terminal for activation and a separate terminal for status and cutoff.

```powershell
$approval = 'REPLACE-WITH-RECORDED-APPROVAL'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\activate-phase60.ps1" `
    -Production -ApproveStage8 -ApprovalReference $approval -RunId $run
```

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\check-phase60.ps1" -RunId $run -Json
```

1. Wait for `mode=production`, `sid=2`, `originAlive=true`, `admission=open`. Startup is capped at 30 seconds. Issue `TELEM_ONCE` exactly once on the identified Node 2 serial session. This manual command sends to production with the autonomous flags disarmed. Require verified TLS, HTTP `200`, verified receipt, and matching `rid`, request ID and UTC timestamp. Confirm worker completion with `check-phase60.ps1` before sending again.
2. Issue the second `TELEM_ONCE` around 45 seconds after the first device sample timestamp and no later than 60 seconds between the two device timestamps. Allow for modem time. Stop if the first send is unconfirmed, the worker has not finished in time, the load changes, or the second sample would fall outside the bound. The runtime rejects a non-healthy sample and closes after the second admission. Do not send a third command.
3. Admission closes on the second sample, explicit stop, shared integrity failure, or the 120-second wall/monotonic deadline. One telemetry request and one worker pass are allowed in flight, and each receipt finishes before the next is admitted. Database reads time out after 4 seconds, telemetry PATCH after 7 seconds, and a worker SDK operation after 8 seconds. Transaction callbacks are limited to three attempts. Clean worker drain is at most 30 seconds, followed by a 20-second supervisor reconciliation allowance. A normal clean run expects two atomic PATCHes and seven worker SDK operation starts. Hard caps are two admitted telemetry operations and twelve worker operation starts per run.

### Shutdown and acceptance

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\stop-phase60.ps1" -RunId $run
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\check-phase60.ps1" -RunId $run -Json
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\check-phase60.ps1" -RunId $run -VerifyStaging
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\check-phase60.ps1" -FirebaseSnapshot |
    Set-Content -LiteralPath (Join-Path $out "$run-after.json")
```

Require all criteria below before accepting the production run. Match receipt IDs and UTC timestamps across the serial log, runtime `audit.jsonl`, and Firebase snapshot. Keep the staged origin alive through the final cutoff check, then use Ctrl+C only if the dedicated Phase 60 listener needs to release port `8443`.

| Criterion | Required evidence |
|---|---|
| Telemetry and heartbeat | Exactly two new `/sensor_reading/2/{reading_id}` records with healthy-night samples and the second sample timestamp at `/streetlight/2/last_seen`. All baseline SID 2 reading digests and sibling telemetry digests match. One atomic two-path PATCH per reading. |
| Faults and notifications | `f569` and `f570` transition to `Resolved` with timestamps. No new faults or changes to `counter/fault`. SID 2 fault state shows an applied event. Exactly one new resolution notification per active user in the baseline, currently three, with the shared notification counter advancing accordingly. Preserve prior notification records except independent user read actions, which must be attributed. |
| Dashboard | Live P-002 shows `Active` and connection `ONLINE`. The existing marker and metadata identify SID 2 and the newest row populates the current, voltage, power, LDR and light fields. The display proof must be captured while the reading is fresh. |
| Energy | The first receipt sets the new baseline cursor without bridging the October gap. The second creates exactly one processed interval at `/backend_state/energy/processed/2/{intervalKey}`, finalizes it `applied`, advances `/backend_state/energy/2`, and adds the corresponding `_applied` marker, SID 2 subtotal and Manila day allocation in `/energy_monthly/2026-11`. Compare the trapezoidal interval against the actual watts and elapsed UTC time, and verify the six-decimal shared sum and preserved sibling energy. |
| Qualification count | `admitted=2`, `qualified=2`, `unresolved=0`, `telemetryOperations=2`, both receipts `CONFIRMED/DONE` with their own fault and energy proof, and no blocker. No extra nonces or retries may create writes. |
| Preservation and shutdown | `mode=staging`, the loopback check returns `403/staging_telemetry_disabled`, signed Node 2 `STAGING_PROBE` still works, and `STATUS` shows GPRS and SMS `DISARMED`. Compare pre/post sibling hashes, rules, authorization, Node 1 software and ledger, and prior-month energy. Production run logs stay under `LuminaGrid\phase60-stage8\runs\<run-id>`. |

### Emergency cutoff and rollback

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\stop-phase60.ps1" -RunId $run -Emergency
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\check-phase60.ps1" -RunId $run -Json
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$phase60\check-phase60.ps1" -RunId $run -VerifyStaging
```

Stop serial transmissions immediately on any failed gate. Emergency cutoff closes admission, aborts the device writer and disconnects the worker write connection. A submitted operation may already have reached Firebase. Preserve the ledger and use read-only reconciliation. Treat a missing worker proof, `HOLD`, unrelated write, or failed dashboard/energy check as a failed qualification. Keep the existing Firebase records and worker journals for review.

If the production worker dies, the running controller switches the origin back to staging and starts read-only reconciliation. If the whole origin process is lost, admission fails closed. Verify nothing is listening on `8443` and the recorded process is gone before archiving any stale `origin.lock` and starting the Stage 8-approved staging-only command with a new run ID. Preserve the original run directory and `node2-qualification.sqlite` for reconciliation. The independent Phase 59B fallback can be selected through the original root launchers once the shared origin is released and a Node 1 activation is separately authorized.

Node 2 rollback for a backend failure ends the bounded run and restores staging. An independently authorized firmware rollback uses the checksum-verified Phase 60A app only at `0x10000`, preserving the NVS partition and calibration as documented in [Phase 60F rollback](../../phase60f/PHASE60F-CANDIDATE-REVIEW-AND-ROLLBACK.md#7-rollback-procedure-to-validated-phase-60a-binary). The Phase 60F firmware is the frozen baseline for this work.
