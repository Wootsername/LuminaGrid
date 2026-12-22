# Unified START and STOP for normal operation

The repository-root START and STOP launchers were promoted on November 30 Manila. They forward to the unified runtime in this directory. `START_LUMINAGRID_NODE1.cmd` and `STOP_LUMINAGRID_NODE1.cmd` retain the byte-identical Phase 59 launchers and are the independent Node 1 fallback. Never run both origins at once.

## First continuous SID 3/4 activation

Run `four-node-operation-20261130-node34-01` started on November 30 under `FOUR-NODE-OPERATE-20261130-NODE34`. After the operator repaired a loose Node 4 wire and reported 28 healthy daylight samples, the COM8 and COM11 checks each returned three NIGHT - NORMAL samples with unchanged calibration. Only Nodes 3 and 4 were armed for GPRS. Both returned SMS DISARMED. The production baseline was captured at 05:08:27 Manila.

At 05:10:29 Manila, both nodes had produced two new autonomous readings. The matching device receipts, authenticated origin HTTP 200 records, Firebase readings and heartbeats, and worker proofs were verified. Node 3's first eligible interval added approximately 0.000209 kWh, and Node 4's added approximately 0.000175 kWh. Both workers kept the poles Active and produced no fault or notification changes for these healthy samples. SID 1 and 2 reading counts, heartbeat and worker branches matched the baseline, and the runtime reported both timed out. All four historical SID 2 readings remained present. There were zero unresolved receipts at the check. Authenticated hosted rendering of the new readings requires the operator session.

The runtime was left admitting after that check. Later inspection found that its origin had exited, the watchdog had entered staging, and the staging owner had also exited. The cause and exact time of the process loss are unverified. The final run held 16 qualified receipts, 10 on SID 3 and six on SID 4, with zero unresolved. Firebase matched all 16 readings, both latest heartbeats and energy cursors, and 11 applied interval claims. The operator confirmed authenticated hosted rendering for P-003 and P-004. SID 1/2 data and notification totals matched the baseline. The read-only evidence also shows Node 4's isolated autonomous HTTP timeout at 05:11 Manila had no matching ingress event or receipt; later Node 4 sends did succeed.

At 15:02 Manila, after verifying the recorded processes were gone and port 8443 was free, the operator workspace archived the stale lock and closed only the ended run in the local ledger under startup exclusion, with a protected SQLite backup. No production write occurred during that closeout. The protected evidence includes the before baseline, persistent origin trace, passive autonomous serial receipts, `.first-operational-check.json`, `.outage-readback.json`, `.pre-local-close.sqlite`, and `.local-crash-closeout.json`. The local closure timestamp is not an estimate of the actual process exit. Node 4's COM11 was absent at closeout. A fresh run ID, permit and device port/flag checks are required unambiguously before resuming. The original four-packet FAIL verdict is separate.

## Host reliability and dashboard closeout

The former START path ran the supervisor in the launching process tree. The origin used parent IPC for health. Its watchdog restored staging after exit, with no production listener left after staging also exited. A hidden process is still subject to the process tree or job that launched it. The missed IPC timer and child exit previously shared the same reported reason, and the origin's last audit had no cutoff or termination marker. Windows logs did not establish an application crash, shutdown, or sleep for this sequence. Parent or job termination is a plausible failure mode. The exact cause of the two exits remains unknown.

The earlier START registered a run-specific, on-demand Windows Scheduled Task named `LuminaGrid-<run-id>`. Its limited interactive token let a benign task survive closure of its launching process. The host lifecycle correction below supersedes that launcher design.

The protected runtime now records the watchdog's startup or heartbeat cutoff, child exit code/signal, controller loss and staging transitions in `<run-id>.lifecycle.jsonl`, and scheduled host start/exit in `<run-id>.host.log`. If the origin is lost, the watchdog serves staging HTTP 403, reports the receipt count as unverified, and requires read-only reconciliation before further admission. Normal STOP drains the origin. STOP release ends the scheduled task. Check Task Scheduler's Last Result if a host log ends without a final event.

COM8 verified Node 3 as armed, and `SET_FLAG GPRS 0` returned the expected Node 3 identity with GPRS and SMS disarmed and the same calibration. COM11 subsequently enumerated but returned no matching identity within 90 seconds. No Node 4 flag command was sent. Verify and disarm Node 4 before preparing a fresh startup permit.

Dashboard detail heartbeat expiry already used the configured 10-minute freshness policy. The Working count used the stored operational status alone. The local dashboard now counts an expired or missing heartbeat as Offline before checking the operational status. The node's stored status remains visible in its detail. Regression coverage includes the two inactive poles aging out with a network poll pending. The dashboard change requires a separate Hosting deployment to reach the hosted page.

## Daily two-command procedure

Node 4 has since identified correctly as `node004 / SID 4` on COM11 and acknowledged GPRS disarm. Node 3 was rechecked on COM8. Both reported GPRS and SMS disarmed with their saved calibration values unchanged. Before each start, keep the two verified USB data ports available, close serial monitors, leave Windows signed in and awake, and have the existing Cloudflare tunnel running.

Use the fresh run ID and approval reference supplied with the protected startup permit. The normal helpers cover the device flag steps and host controls from the repository root:

```powershell
.\START_LUMINAGRID.cmd operate $run $approval
.\STOP_LUMINAGRID.cmd $run finish
```

### First scheduled live operation

On November 30 at 15:41 Manila, Node 3 identified on COM8 and Node 4 identified on its new COM12. Both passed three nighttime samples and matched the saved calibration with GPRS/SMS disarmed. The promoted START discovered both ports and held the identity-verified serial connections across scheduled host startup. Both acknowledged GPRS ARMED and SMS DISARMED. The scheduled task reported Running with no execution time limit after the combined launcher exited.

At 15:45:32 Manila the protected readback matched three Node 4 readings, origin HTTP 200 finishes and completed worker proofs. Two eligible energy interval claims were applied. Two Node 4 device responses timed out after the associated requests committed, so their origin outcomes were reconciled without a manual resend. Node 3 reported TLS verification, registration and AT failures in successive observed attempts and had no new admitted reading at that snapshot. The run remained admitting with zero unresolved. Nodes 1, 2 and demo P-005 data and the deployed rules matched the baseline. The current verified dashboard inputs implied Total 5, Working 1, Offline 4. Live authenticated render confirmation remains separate from Firebase readback.

The last host status was written at 15:50:41 Manila. On follow-up, the task was Ready with result `0xC000013A`, both recorded processes were gone, and port 8443 had no listener. The origin lock and final `admitting` status were stale. The lifecycle log contained startup events only, so the source of the interruption and staging restoration could not be confirmed. No STOP or restart was issued during this follow-up.

Node 3 continued retrying without serial commands. At 15:54:02, it reported valid UTC, verified TLS and HTTP 502 with no verified receipt after the local origin was already down. This establishes autonomous recovery through TLS. A Firebase commit for SID 3 was never observed in run 03. Its earlier `TLS_VERIFY_FAILED` can represent transport closure or a timeout as well as certificate verification failure. `NOT_REGISTERED` also covers a missing registration-query response. The separate `AT_TIMEOUT` occurred before SIM registration checks. The firmware uses bounded session cleanup and a 20/40/60-second failure backoff. These observations establish independent retry and recovery through TLS while leaving the initial modem fault unclassified.

The two matched Node 4 HTTP 200 responses finished at the origin 21.160 and 21.716 seconds before the corresponding device timeouts. Both workers completed. The final read-only checks matched all eight Node 4 readings, heartbeat and cursor, and five distinct applied interval claims with five matching monthly markers. The monthly aggregate matched the sum of per-node totals. The SQLite ledger showed eight confirmed, completed receipts and zero unresolved. Origin finish confirms the server-side response completed. Delivery of those two receipts to the device remains unconfirmed.

Daily START and STOP finish discover only present, supported CP210x USB serial bridges. They use read-only STATUS probes, check that both logical identity and SID agree, and reject duplicate identities. START verifies both identities and saved settings before launching the host or arming either device. STOP closes admission before discovering and disarming the selected nodes. A missing identity leaves the host closed for manual disarm verification. Port numbers can change without editing the launcher. The protected run baseline, origin trace, passive serial and `.startup-operation-check.json` record the exact outcomes.

Run `four-node-operation-20261130-node34-02` used the approved combined root launcher. Both ports passed the physical preflight. Task Scheduler started the scoped host independently of the launcher. Node 3 armed and produced one verified autonomous HTTP 200 receipt, with matching Firebase reading `r_2074916_e6308bda`, heartbeat and completed worker proof. The previous cursor gap made this sample ineligible for energy integration. Node 4's second COM11 identity check timed out before its arming step, so the launcher closed admission through emergency STOP. It then confirmed both devices disarmed, and a subsequent read-only check on each port confirmed both identities and the unchanged calibrations and disarmed flags.

The task was still Running with an unlimited execution time after the launcher process exited, serving staging HTTP 403 with zero unresolved. The root STOP release command ended the scheduled task with result 0 and port 8443 free. Node 1, Node 2, Node 4 and P-005 baseline data matched, and notifications, monthly energy and rules were unchanged. There was no recurring two-node operation in run 02. The launcher now retries only the read-only STATUS command at 8 and 20 seconds, without repeating a flag write. The cause of the missing COM11 response remains unverified.

Production listed five poles. P-005 has no heartbeat and is included in Total and Offline while remaining excluded from telemetry admission. After the single Node 3 reading, the verified inputs implied Total 5, Working 1 and Offline 4; after that heartbeat expires the expected counts are Working 0 and Offline 5. In healthy two-node operation the expected counts are Total 5, Working 2 and Offline 3. A focused browser fixture verified the five-pole aggregate. The authenticated hosted view for run 02 remains unconfirmed.

Run 02 is released and its permit is consumed. Run 03 used approval `FOUR-NODE-OPERATE-20261130-NODE34-03`. Retain the previous verdicts and protected evidence. Any later start needs a fresh run ID and valid startup permit.

## Permanent host lifecycle correction

Run 03 ended with Task Scheduler result `0xC000013A` (`STATUS_CONTROL_C_EXIT`). The scheduled task used an interactive-token logon, had no restart policy, and launched a PowerShell wrapper that owned the Node supervisor. The Task Scheduler operational channel was disabled, Security process-termination events were unavailable, and neither the host `finally` record nor the supervisor exit record was written. No matching shutdown, reboot, sleep or application crash event was found. This establishes abrupt termination of the host process tree. The available records cannot identify which interactive console, job owner or cleanup mechanism sent the control event. Because the host, supervisor and origin disappeared together, the in-process watchdog could not restore staging.

The first version of the fixed `LuminaGrid-OperationHost` task launched the pinned Node executable directly. The task uses the signed-in user's limited InteractiveToken, which preserves network access without a password prompt or password storage. The task runs on demand and accepts one instance with an unlimited execution time. A one-minute trigger checks for recovery independently of the Windows failure-restart setting, which did not relaunch the test task after `0xC000013A`. Keep Windows signed in and awake and keep the Cloudflare tunnel running throughout operation.

Daily START writes a protected run request after checking the task's principal, action and trigger settings. On first invocation the task records the launch attempt and checks the live permit before opening admission. After a host failure it archives only the verified stale origin lock, starts authenticated staging with HTTP 403 for production telemetry, and performs read-only Firebase receipt classification against the SQLite ledger. Ambiguous or worker-incomplete receipts remain unresolved and block release. Intentional STOP writes the normal control and release markers. Periodic checks exit immediately when the request has been released or when there is no request.

The offline recovery suite passed 6/6 on November 30. It covers origin heartbeat loss, scheduled-host loss, stale-lock ownership, immediate staging HTTP 403, read-only ledger inspection, zero-unresolved recovery and repeated invocation after intentional release. The Windows InteractiveToken probe relaunched after `0xC000013A` and remained idle after intentional release through the next trigger. The permanent task was installed with InteractiveToken and limited privileges. With no run request it exited with result 0 and port 8443 stayed closed. A separate task using the same token reached Firebase Authentication and Realtime Database over TLS and Cloudflare Tunnel over TCP. For one-time provisioning on another host, run the following in ordinary PowerShell with production admission closed.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\docs\deployment\phase60\four-node-runtime\install-four-node-operation-task.ps1 -Probe
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\docs\deployment\phase60\four-node-runtime\install-four-node-operation-task.ps1
```

After installation, use the root START and STOP commands for daily operation. A new live run requires a fresh run ID and explicit activation approval.

### Run 03 local closeout and next permit

On November 30 at 20:36 Manila, read-only serial STATUS verified GPRS and SMS disarmed for Node 3 on COM8 and Node 4 on COM12. With the recorded origin process absent and port 8443 closed, run 03 was closed locally. The SQLite-consistent backup passed an integrity check and matched the pre-close receipt state. The stale lock was archived and the original status and logs were retained. Read-only Firebase reconciliation matched all eight committed SID 4 readings, eight completed worker receipts, the heartbeat and energy cursor, and five distinct energy intervals. The ledger had zero unresolved receipts. The closeout made zero Firebase writes. The protected backup and report use the `.pre-local-close.sqlite` and `.local-crash-closeout.json` suffixes.

The protected draft `four-node-operation-20261130-node34-04.startup-permit-draft.json` reserves reference `FOUR-NODE-OPERATE-20261130-NODE34-04` for continuous SIDs 3 and 4. The passwordless watchdog, read-only Firebase readiness and all three historical replay snapshots were verified. The draft has no issuance or expiration timestamps. Explicit approval, a fresh baseline and the normal physical preflight are required at activation. Port 8443 was closed with no live permit or active operation request for run 04.

### Run 04 startup

On December 1 at approximately 01:12 Manila, the explicitly approved run started under `LuminaGrid-OperationHost`. Automatic identity discovery mapped Node 3 to COM10 and Node 4 to COM8. Each passed three `NIGHT - NORMAL` samples, saved calibration and configuration checks. START confirmed GPRS armed and SMS disarmed on both devices. Firebase authorization, rules, replay snapshots and the reconciled ledger passed before admission. The scheduled Node supervisor remained active after START exited and its parent was the Windows service host. The authorized commands are:

```powershell
.\START_LUMINAGRID.cmd operate four-node-operation-20261130-node34-04 FOUR-NODE-OPERATE-20261130-NODE34-04
.\STOP_LUMINAGRID.cmd four-node-operation-20261130-node34-04 finish
```

The run ID and approval are single-use. A subsequent start requires a fresh permit.

At 01:15:55 Manila, run 04 was admitting with zero unresolved receipts. Read-only Firebase verification matched five authenticated Node 4 readings, five completed worker receipts and the 01:15:50 heartbeat. Four eligible energy intervals matched the source readings, and the monthly aggregate matched the sum of node totals. Node 3 remained armed with no accepted reading or new heartbeat. Passive serial capture showed `NOT_REGISTERED`, `SIM_NOT_READY`, then `NOT_REGISTERED` on autonomous attempts. The origin had no matching Node 3 request. The runtime remained active for Node 4 and Node 3's autonomous retries.

### Run 04 closeout and hidden Windows host

On December 1, the production host exited after Node 4's 01:16:36 Manila reading. Task Scheduler recovered to staging at 01:17:30 and again at 01:19:30 after the first staging host exited. Both recoveries showed zero unresolved receipts. The unified STOP identified Node 3 on COM10 and Node 4 on COM8, verified GPRS and SMS disarmed on both, verified staging HTTP 403, and released the listener. At 01:26:49, the run was closed locally after a SQLite-consistent backup and read-only comparison of six Node 4 readings, six completed workers, the final heartbeat and energy cursor, and five December energy intervals. The ledger had zero unresolved receipts and the closeout made zero Firebase writes. The protected backup and report use the `.pre-local-close.sqlite` and `.local-crash-closeout.json` suffixes.

Windows recorded no resource-exhaustion event, relevant crash or shutdown in the checked window. Available RAM measured approximately 775 MB after the event, with 20.3 GB committed against a 22.2 GB limit. These measurements establish later memory pressure. Memory at the exits and the identity of the terminating process or signal source remain unknown. The earlier origin started under the Windows service host. The available logs do not establish coding-agent cleanup. Task Scheduler Operational history was disabled, Security process-termination history was unavailable, and the previous hosts logged no graceful exit. `0x800710E0` observed during recovery was a scheduler request result. The scheduler had an unlimited execution time, `IgnoreNew`, and no battery or idle-stop condition in use. The repetition trigger had `StopAtDurationEnd` set despite having no duration. This flag is now explicitly off.

The fixed task runs `LuminaGridTaskHost.exe`, a Windows GUI-subsystem executable that starts the pinned Node process with `CreateNoWindow`. The child checks its Windows host parent and the existing permit, origin lock and recovery gates. Task Scheduler retains InteractiveToken, limited privileges and the one-minute repetition. The wrapper records child exit codes and samples process memory and system commit headroom every 15 seconds in `operation-host-windows-YYYY-MM-DD.log` under the protected runtime directory. Existing ingress, lifecycle and SQLite records remain the sources for telemetry and reconciliation. Daily operation uses automatic COM discovery and the root START and STOP launchers.

The updated scheduler action passed a 315-second offline observation through five timer ticks. The Windows Schedule service owned the wrapper and both wrapper and child window handles were zero. The wrapper recorded an injected `0xC000013A` and memory samples, the scheduler started a replacement, and the replacement exited cleanly after an intentional stop. All six recovery gate tests passed. The test used a synthetic child and production port 8443 stayed closed. Live lifetime under the updated action remains unverified.

### Run 05 permit draft

On December 1, automatic serial discovery verified Node 3 on COM10 and Node 4 on COM8 with GPRS and SMS disarmed. The console-free InteractiveToken task was ready, Cloudflare was running, and read-only Firebase readiness and all three replay snapshots passed. The prior request was released. SQLite showed zero open runs and zero unresolved receipts, and port 8443 was closed.

The protected draft `four-node-operation-20261201-node34-05.startup-permit-draft.json` reserves `FOUR-NODE-OPERATE-20261201-NODE34-05` for continuous operation of SIDs 3 and 4. After explicit approval, capture the fresh Firebase baseline and run the normal identity and physical gates before issuing the timed permit and invoking unified START. Observe each node's authenticated receipts, reading and heartbeat, eligible energy intervals and worker completion. If Node 3 reports a cellular failure, use its existing serial and ingress diagnostics while Node 4 continues operating. If the host exits, retain the Windows host log, lifecycle and ingress journals, and reconcile the ledger before any authorized return to production.

### Run 05 live operation

On December 1, unified START used the approved `FOUR-NODE-OPERATE-20261201-NODE34-05` permit and passed the fresh Firebase baseline, replay and physical checks. Automatic discovery identified Node 3 on COM10 and Node 4 on COM8. Each passed three `NIGHT - NORMAL` samples, and both reported GPRS armed and SMS disarmed. Task Scheduler continued admitting after START exited through the limited InteractiveToken host. The wrapper, supervisor and origin each reported a zero window handle.

At 01:42:28 Manila, read-only Firebase reconciliation matched two authenticated HTTP 200 origin receipts and two completed workers per node. Node 3's heartbeat advanced to 01:42:20 and Node 4's to 01:42:21. One eligible interval per node matched its source readings, and the monthly aggregate matched the sum of node totals. The ledger had zero unresolved receipts.

At 01:46:58 Manila, the same scheduled origin had remained active for more than 323 seconds after startup. Both nodes were online, with seven qualified receipts and six verified energy intervals for Node 3, and six qualified receipts and five verified energy intervals for Node 4. Firebase readback matched all 13 readings and 13 completed workers. The latest heartbeats were 01:46:12 and 01:45:20 respectively. The ledger had zero unresolved receipts. The Windows Schedule service owned the console-free host and the protected memory log was active. Production continued after verification.

```powershell
.\START_LUMINAGRID.cmd operate four-node-operation-20261201-node34-05 FOUR-NODE-OPERATE-20261201-NODE34-05
.\STOP_LUMINAGRID.cmd four-node-operation-20261201-node34-05 finish
```

The START permit is single-use. Use STOP to end the active run. A later START requires a fresh run ID and permit.

### Run 06 SMS-enabled operation

On December 1, Run 05 was found in emergency staging after a scheduled host exit. Both devices reported `sms=DISARMED,smsTo=SET`. The recovery ledger reported zero unresolved receipts and no open Run 05 ledger entry. Unified STOP verified both devices disarmed and staging HTTP 403 before releasing the listener.

The operator authorized Run 06 for both nodes. Unified START identified Node 3 on COM8 and Node 4 on COM9 and verified GPRS and SMS armed on both. The protected permit selects only SIDs 3 and 4 and enables SMS. Both nodes produced authenticated HTTP 200 telemetry with SMS armed. Node 3 subsequently reported cellular registration and TLS failures before an SMS event and resumed authenticated uploads at approximately 02:43 Manila.

At 02:56 Manila, Node 4 entered `BULB FAULT`. The modem acknowledged one autonomous alert, and the operator confirmed receiving the bulb fault SMS. Sixty unchanged serial fault samples produced no further send. An authenticated GPRS reading after the SMS updated the Firebase heartbeat and opened the corresponding bulb fault. At 02:58, the separate transition to `POWER FAULT` produced its own SMS submission. At 03:20, Node 4 transitioned from `POWER FAULT` to `NIGHT - NORMAL`. The modem acknowledged one restoration SMS and the operator confirmed one new delivery. The next authenticated GPRS reading advanced the heartbeat and the worker resolved the pending Firebase fault. The current firmware's automatic message body omits the node number.

At 03:17 Manila, Node 3 again reported both flags armed and `smsTo=SET` after the USB console reconnected. Its manual bulb checks showed daylight transitions or a nighttime current above the bulb-fault threshold. Later readings remained in daylight with zero voltage while the operator reported a lit bulb and a loose connection. The operator paused physical testing. Run 06 remained admitting, with fresh readings from both nodes and zero unresolved receipts at 03:25 Manila. Node 3's autonomous fault and restoration delivery remains pending a stable nighttime baseline.

#### Run 06 cutoff and closeout

Windows entered Modern Standby at 03:44:58 Manila (Kernel-Power 506) and exited at 04:12:17 (Kernel-Power 507). The last pre-standby host sample was at 03:45:02 and the final confirmed upload and completed worker followed at 03:45:03–04. The next host sample was at 04:12:24 and identified the same host and supervisor processes. At 04:12:18, the supervisor measured 1,627,415 ms since its last origin IPC message and sent `SIGKILL`. The origin's exit was recorded at 04:12:19 and staging returned at 04:12:20. The system standby stopped normal scheduling, and the watchdog treated that elapsed interval as an origin health failure on resume. The logs show a watchdog-initiated termination and provide no evidence of an independent origin crash or an awake origin stall. Keep the Windows host awake throughout continuous operation. The existing watchdog timings were retained.

Unified STOP discovered and disarmed both devices and released staging after HTTP 403 verification. The protected SQLite backup preceded closure of the single Run 06 ledger entry. All 47 Node 3 and 62 Node 4 receipts matched HTTP 200 and completed worker records. The ledger closed with zero unresolved receipts and zero Firebase writes.

Run 03 launch and shutdown commands:

```powershell
.\START_LUMINAGRID.cmd operate four-node-operation-20261130-node34-03 FOUR-NODE-OPERATE-20261130-NODE34-03
.\STOP_LUMINAGRID.cmd four-node-operation-20261130-node34-03 finish
```

Daily START checks the two devices and verifies that each has a valid stored SMS recipient. The console reports only `smsTo=SET`. Once the scheduled host is admitting, START arms GPRS and applies the permit's SMS policy to both devices. Daily STOP (`finish`) closes admission, waits for a steady serial sample stream if SMS is armed, then verifies SMS and GPRS disarmed on both devices. Keep the bulbs in a steady state during shutdown so pending SMS activity can finish. STOP then checks worker drain and staging HTTP 403 and releases the host. If either device is unreachable or receipt status is uncertain, STOP leaves admission closed and reports what needs verification. USB data is required for the daily flag steps. Data delivery between those steps uses the modem. Preserve continuous ESP32 power if USB supplies it.

The [Hosting release and rollback](DASHBOARD-COUNTS-HOSTING-RELEASE.md) is ready for separate approval. The first revised production startup also remains a separate live action. No permit was issued during the reliability closeout.

## Readiness and activation

Node 3 troubleshooting is closed within functional scope after the operator replaced wiring. The operator reported DAYLIGHT current 0.020–0.073 A, NIGHT voltage 11.70–11.84 V, current 1.316–1.418 A, power 15.44–16.79 W and correct DAYLIGHT / NIGHT - NORMAL transitions. The saved calibration reference remains `5.2495 / 792.14 / 39.689`; no new calibration was applied. This is functional evidence. The earlier measurement limitation remains in the record.

From the repository root, run `.\START_LUMINAGRID.cmd readiness 34` to check the deployed rules and sign in as the two selected Firebase devices. Use `readiness` without SID digits for all four. Readiness for SIDs 3 and 4 passed on November 30 at 04:54 Manila. The hosted preview returned HTTP 200 for its five checked assets, with matching local file digests. The last ledger check had zero unresolved receipts and zero open runs. The Firebase heartbeat freshness setting was 10 minutes. The November 30 Firebase readback showed both Nodes 1 and 2 beyond that timeout, with reading counts still 1313 and 529.

For the first normal activation, verify the unique serial ports and `STATUS` identities of the selected nodes only. Check existing supplies and bulbs, saved calibration reference, expected LDR state, HMAC and endpoint readiness, and GPRS/SMS disarmed. Keep the selected serial ports available for flag readback. Nodes 1 and 2 can stay disconnected and continue to appear on the dashboard. The operator confirmed COM8 for Node 3 and COM11 for Node 4. The read-only physical command accepts healthy daylight and nighttime readings without requiring a cover/uncover cycle:

```powershell
$four = Join-Path $PWD 'docs\deployment\phase60\four-node-runtime'
& "$four\preflight-node34-readonly.ps1" -Sid 3 -Port COM8 -NormalOperation
& "$four\preflight-node34-readonly.ps1" -Sid 4 -Port COM11 -NormalOperation
```

The November 30 05:03 Manila gates confirmed both identities, their saved calibration references, and GPRS/SMS disarmed. Node 3 passed with three daylight samples. Node 4 read DAYLIGHT, 0.00 V and 0.00 W, with indicated current 0.615–0.662 A, above the 0.50 A daylight readiness limit. Activation paused at this gate. The cause of the current indication is not established. Evidence is `evidence/prelive-node3-20261130-050307.log` and `evidence/prelive-node4-20261130-050313.log`. No permit was issued or telemetry enabled.

Capture a fresh protected Firebase baseline and audit the protected replay sources, then check the tunnel, free port 8443, and absence of an incumbent origin. Require zero unresolved receipts. Existing firmware targets roughly 45 seconds between starts after successful delivery. Firmware backoff may extend that cadence.

The approved operation scope covers continuous authenticated telemetry and normal worker effects from SID 3 and SID 4 until STOP. Use scope `four-node-operation`, ordered SIDs `["3","4"]`, `total=null`, `perSid=null`, `admissionSeconds=null`, `drainSeconds=30`, `gprs="ARMED"`, all required gates PASS and the audited replay folder. Set `sms="ARMED"` on the authorized permit for normal autonomous fault and restoration SMS, or `sms="DISARMED"` for GPRS-only operation. SMS arming through the daily launcher applies to the exact SID 3/4 scope. Issue the startup permit after readiness passes, with validity no longer than ten minutes. It authorizes startup for the new run ID. The operating session continues until STOP. Full four-node operation remains supported with an approved SMS-disarmed permit selecting `["1","2","3","4"]`. Qualification permits keep their original limits and require SMS disarmed.

```powershell
$four = Join-Path $PWD 'docs\deployment\phase60\four-node-runtime'
$run = 'four-node-operation-20261130-node34-01' # use the new run ID on subsequent starts
$approval = 'FOUR-NODE-OPERATE-20261130-NODE34'
.\START_LUMINAGRID.cmd production $run $approval
```

Daily START returns after the scheduled host reports admitting and both devices acknowledge their requested flag states. Run `& "$four\check-four-node.ps1" -RunId $run` for admission, receipt and heartbeat status. Daily START uses the identity-verified 115200 baud console and the supported `SET_FLAG GPRS 1` and, for an SMS-enabled permit, `SET_FLAG SMS 1` commands. The devices share the SIM800L UART between SMS and GPRS, with at least 20 seconds of modem quiet time after an SMS outcome before telemetry resumes. Dashboard notifications are Firebase records and do not depend on the device SMS flag.

Watch the authenticated hosted dashboard for independently advancing P-003 and P-004 heartbeats and readings, correct day/night state, and OFFLINE P-001 and P-002 after the configured timeout. Compare origin and worker proofs, fault and notification effects, and energy cursors with the baseline. The worker will advance the first cursor without adding energy if the gap exceeds 60 seconds. Later eligible positive-power intervals should increase only the appropriate node and monthly total. Observe naturally occurring fault and notification effects in production; offline tests cover fault creation and recovery without inducing a physical fault. The connectivity sampler exposes stale/never-seen states, and dashboard connection status ages independently of worker-owned operational status. Continuous mode uses the receipt worker for fault and notification writes. It does not introduce a separate writer that opens offline incidents during a telemetry outage. The summary exposes totals and a 20-receipt tail. Retain and monitor the protected ledger and ingress-log storage during operation.

USB data is used for identity checks, flag changes and local diagnostics. Once armed, the nodes send through their SIM800L modules independently of USB data. If USB is the ESP32's power source, leave it connected. Otherwise, use the existing independent power arrangement and keep USB accessible for deliberate disarming and readback. The Windows origin and tunnel must remain running to accept telemetry.

## Shutdown and fallback

```powershell
.\STOP_LUMINAGRID.cmd $run
& "$four\check-four-node.ps1" -RunId $run
```

Daily STOP closes backend admission and starts the 30-second drain. The `finish` path uses `SET_FLAG SMS 0` and `SET_FLAG GPRS 0` as needed and verifies both persisted flags on each identity-checked device. Use `.\STOP_LUMINAGRID.cmd $run emergency` for immediate host cutoff, then use the daily `finish` path for device disarm and settled release. Preserve any unresolved receipt for worker-only reconciliation.

When settled staging reports zero running telemetry/workers, verify that the telemetry route returns staging HTTP 403. Require zero unresolved for normal closeout. Then release and confirm the lock and port are free.

```powershell
$node = Join-Path $env:LOCALAPPDATA 'LuminaGrid\tools\node-24.22.3\node.exe'
& $node 'docs/deployment/phase60/stage10-runtime/diagnostics/verify-staging-disabled.cjs'
.\STOP_LUMINAGRID.cmd $run release
& "$four\check-four-node.ps1" -RunId $run
Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue
Get-ScheduledTaskInfo -TaskName LuminaGrid-OperationHost
```

Preserve the run ledger and trace. If a timeout follows a device dispatch, reconcile the identified request rather than resending it. Restore the Node 1 fallback only after unified release and its own approval gates.

## Verification limits

The loopback emulator accepted 24 signed packets in full scope and 10 in the SID 3/4 subset, beyond the former 180-second and eight-packet limits. It verified recurring reading/heartbeat updates, energy, inactive SID rejection, inactive pole preservation and timed-out/never-seen connectivity. The full-scope fixture also covered day/night status, fault creation and recovery notifications, rate rejection, bounded status history, SID 5 preservation and settled shutdown with zero unresolved. Gate, emulator and dashboard tests passed 80/80. The dashboard regression verified that updated P-003/P-004 readings render independently while the stale P-001/P-002 heartbeats render OFFLINE. The original four-packet FAIL, prior partial run verdicts, committed records and Super Admin migration separation remain in force.
