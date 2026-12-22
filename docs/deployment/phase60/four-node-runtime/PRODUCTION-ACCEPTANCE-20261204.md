# LuminaGrid production acceptance — December 4, 2026

## Receipt #194 and runtime

**Receipt #194 is reconciled.** The recovery verified the SQLite backup and affected Firebase record backup before making a conditional write to `backend_state/energy/2`. The worker proof was committed through the normal ledger verification method after independent Firebase readback. A second read-only process confirmed zero unresolved receipts, SQLite integrity, the recorded worker proof, the cursor, the preserved Firebase data, and the replay digest.

- The only timestamped Node 2 reading after the old cursor through #194 was the receipt itself. A legacy uptime-only reading remained in history and was excluded under the existing UTC rules.
- The gap was 75,791 seconds. The energy engine permits at most a 60-second interval, so the expected increment was zero. There were no overlapping claims or day/month aggregate markers. Daily and monthly totals matched before and after recovery.
- Event 41 contained five recipients, exactly matching the fault worker role policy. Its five notifications and resolved fault were verified. Event 42, the original nine-recipient plan, telemetry, nonce, and other historical records were preserved. Recovery issued no notification writes or telemetry.
- The protected journal is under `%LOCALAPPDATA%\LuminaGrid\phase60-four-node\RECEIPT-194-WORKER-RECOVERY-20261204`. It contains `before.sqlite`, `firebase-before.json`, `write-intent.json`, `verified-worker-proof.json`, and `verdict.json`. The SQLite backup SHA-256 is `2afa66cf8a098afeec5ff2af6b932d0c377f1fb87f041f98d8ff59bf5eea9b33`. The replay digest is `26cda99fb17d40854143bc6d6ef6859806305fc301b94ea7a795edf6a2ec6c22`.
- The previous stopped origin was released under the startup exclusion, and the recovered system returned to staging as `four-node-receipt194-20261204`. The public telemetry route returned `403 staging_telemetry_disabled`. The standalone Management API returned HTTP 200 on port 8787 through Cloudflare. The production telemetry route continues to use its listener on port 8443.

## Software evidence

| Check | Result |
| --- | --- |
| Backend and database rules | Full `npm test` passed with the installed Windows tooling and the Firebase emulator. Coverage includes role isolation, fault logic, reconnect, notifications, energy replay, registry integrity and serial calibration fixtures. |
| Runtime gates and emulator | Seven runtime gate tests passed, including staging HTTP 403 and lock release. The four-node emulator passed simultaneous signed delivery, worker serialization, replay rejection, subset isolation, and safe staging on ephemeral loopback ports. The production port stayed reserved. |
| Dashboard and accepted integration | The dashboard browser test and all four tests at the accepted integration commit passed. The accepted preview served all 40 files with matching SHA-256 hashes. |
| Historical Phase 60 suite | All nine passed after two test corrections. The fault lifecycle test checks that the electrician alone receives the recovery and fault notifications in its fixture. The rollback test verifies the original hashes against pinned Git objects and checks the current root launchers against the accepted integration commit. The old release manifests are intact. |
| Live Firebase readiness | All four device sign-ins, SID and pole bindings, distinct HMAC keys, cross-node denial, and frozen production rules passed. |
| Signed-in browser | Pending a user-authorized session for privileged and restricted roles. Public health, hosted-origin CORS and unauthenticated denial have been observed. |

## Physical evidence

| Node | USB | Observed result |
| --- | --- | --- |
| 1 | COM20 | Identity and disarmed flags verified. Stored calibration `5.1959 / 709.84 / 16.172` failed registry verification after reload. The diagnostic window returned no settled sensor sample. |
| 2 | COM8 | Read-only production device readiness passed. Previously calibrated. Receipt #194 is authentic earlier live evidence. No calibration or device settings were changed. |
| 3 | COM18 | Read-only production device readiness passed. Previously calibrated. No calibration or device settings were changed. |
| 4 | COM11 | Identity and disarmed flags verified. Stored calibration `6.9388 / 708.38 / 63.897` failed registry verification after reload. Five settled daylight samples showed 0 V, 0 W, and 0.055–0.061 A indicated residual current. |

The original registry and both before/reload serial records are under `%LOCALAPPDATA%\LuminaGrid\calibration\node14-baseline-20261203T191427Z`. The devices are disarmed and the backup is ready. Work on one board at a time. With its LDR exposed, confirm the lamp is off before zero-current calibration. Cover the LDR and wait for the lamp to stabilize. Use the meter in DC voltage mode across the lamp terminals. Power down before inserting a correctly rated meter in series for DC current, then restore power and read the stabilized current. Record the literal readings and their units for the identified node. Repeat both readings independently for validation after computing the candidate. These observations do not establish calibration accuracy. Simultaneous physical telemetry, relay transitions, LDR behavior, live faults, and synchronized four-node dashboard refresh remain pending.

## Release and operation

The prepared Hosting version is `24ecce24ff70cb90` from commit `598ada17d50ae86ffcef45664fd8adf57acdfc07`. The exact server-side inventory contains the 40 manifest files and Firebase's generated `/__/firebase/init.js` and `/__/firebase/init.json`. Firebase reported `f90d19b2339424de` as the current live version and immediate rollback reference. The preview manifest’s earlier rollback reference predates the current live release. Permanent Hosting promotion remains gated on the signed-in software check. Two operator-controlled browser windows are prepared for that check. Hardware precision is tracked independently.

The integration tip is one commit ahead of the primary workspace tip. Of 41 overlapping local paths, 39 match the integration blobs after Git normalization. The other two are `START_BACKEND_API.cmd` and `js/data-service.js`. Reconciliation needs to retain the local standalone API launcher and the accepted frontend protections for hosted node deletion and account reactivation. Branches and workspace files were preserved while the software acceptance gate remains pending.

Use `START_BACKEND_API.cmd` to start the standalone port 8787 service when it is absent. Use `START_LUMINAGRID.cmd readiness 1234` for read-only Firebase/device checks. A new live window requires a fresh run permit and per-node physical validation. The normal operating command is `START_LUMINAGRID.cmd operate <RUN_ID> <APPROVAL_REFERENCE>`. For a normal authorized run, close admission and disarm selected devices through `STOP_LUMINAGRID.cmd <RUN_ID> finish`, verify settled staging and zero unresolved receipts, then use `STOP_LUMINAGRID.cmd <RUN_ID> release` when the origin can be relinquished. Using this normal arming path writes a GPRS flag, so a bounded manual qualification permit is required where device NVS must be preserved.
