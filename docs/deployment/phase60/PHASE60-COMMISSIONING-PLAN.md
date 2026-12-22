# Phase 60 - Node 2 Implementation, Multi-Node Backend & Commissioning Plan

## 1. Preserved Node 1 Baseline (Untouched Fallback)
- Frozen Phase 49 firmware (`node1-phase49-ntp-fallback-app.bin`, SHA-256 `a4faf7a8414078f5323020ce6f2a678401c31a6b9d8c77f771cbf97a5218abef`).
- Frozen Phase 58B (`38/38` verified files) and Phase 59/59B one-click launchers (`START_LUMINAGRID.cmd`, `STOP_LUMINAGRID.cmd`, `CHECK_LUMINAGRID.cmd`) remain untouched as the verified Node 1-only fallback.
- Baseline hashes and Firebase counts recorded in `docs/deployment/phase60/node1-freeze-baseline.json`.

## 2. Preserved Existing Firebase Auth & `/device_authz` Mappings
| Node | Device ID | SID | Pole | Existing `/device_authz` UID | Status in RTDB | Local Runtime Creds |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Node 1 | `lg22-node001` | `1` | `P-001` | `4FpRdaZ4QzSJhEYTqWAZHVrJ4fH2` | `Active` (`node001`, `1`) | Present (`node1-firebase-auth.json`, `node1-hmac.hex`) |
| Node 2 | `lg22-node002` | `2` | `P-002` | `AUTxrmpmUka9R9w0SX42AlMdAc42` | `Active` (`node002`, `2`) | **Needed locally** (reuse existing account; generate unique `node2-hmac.hex`) |
| Node 3 | `lg22-node003` | `3` | `P-003` | `DMSNaGGlVlXi9YEfSQ6LuSIIqBv1` or `zT8cq05weaPxqYiXUla4QxhVwRZ2` | Blank (`""`, fail-closed) | Deferred until Node 3 commissioning |
| Node 4 | `lg22-node004` | `4` | `P-004` | Remaining UID of the two above | Blank (`""`, fail-closed) | Deferred until Node 4 commissioning |

## 3. Multi-Node Standalone Architecture (Decoupling from Single COM8)
1. **Shared Gateway + Per-Node Writers (`multi-node-gateway.cjs`):**
   - One HTTPS loopback ingress (`127.0.0.1:8443`) behind the existing Cloudflare Tunnel (`api.luminagridph.com`) serves all authorized nodes simultaneously.
   - Each request is authenticated with that node's unique 32-byte HMAC secret, checked against `payload.row.streetlight_id === node.streetlightId` (cross-node denied `403`), and written using that node's own least-privilege Firebase Auth UID (`/device_authz/{uid}`).
   - Per-node admission locks, reconciliation, and failure counters ensure a failure on Node 2 isolates Node 2 without halting Node 1 (except on shared security/data-integrity failures).
2. **Scoped Fault & Energy Workers (`multi-node-worker.cjs`):**
   - Reuses existing `backend/fault-worker.js` and `backend/energy-worker.js` with per-SID write-scope verification (`assertRootDiffStrictlyForSid`, `assertEnergyMonthlyDiffStrictlyForSid`), transaction-safe shared `counter.fault`/`counter.notification`, shared `energy_monthly/{YYYY-MM}` sums, and per-node `Node Offline` detection.
3. **Serial-Optional Remote Supervision for Standalone Launchers:**
   - **Why COM8 cannot supervise multiple nodes:** Both Node 1 and Node 2 CP210x bridges share the same USB InstanceId (`USB\VID_10C4&PID_EA60\0001`), and remotely deployed / independently powered nodes do not stay tethered by USB to the laptop.
   - **Two clean modes under the same launchers:**
     - **Commissioning / Bench Mode (optional `-SerialPort COMx -TargetNode 2`):** Explicit serial ownership for calibration, `STATUS`, `NTP_TEST`, and supervised disarm during initial board qualification.
     - **Production Multi-Node Fleet Mode (default for deployed nodes):** Gateway, per-node writers, scoped fault/energy workers, watchdog, and Cloudflare discovery run without requiring USB serial attachment — each deployed node runs its own Phase 49 firmware autonomously over SIM800L cellular, while `CHECK_LUMINAGRID.cmd` reports per-node last commit, online/offline status, pending faults, and worker health, and `STOP_LUMINAGRID.cmd` cleanly closes admission, drains workers, reconciles all authorized nodes, and restores hidden staging `HTTP 403`.
   - The verified Phase 59B Node 1-only mode stays preserved as an explicit fallback until multi-node qualification passes.

## 4. Exact Source Files Requiring Modification (Upon Separate Approval)
- **Firmware (Node 2 build only — Node 1 Phase 49 binary untouched):**
  - `backend/ingestion-phase22n/firmware/LuminaGrid_Phase22N_Standalone_Node/NodeProfiles.h` — update `node2ProvisionalProfile()` ONLY with physically verified Node 2 SIM800L baud, APN, relay mode, and GPIO pins (calibration stays NVS-provisioned via bench commands, `benchVerified=false` in source).
  - Build command compiles with `-DLUMINAGRID_NODE_SLOT=2` to an independent artifact `docs/deployment/phase60/node2-phase60-app.bin`.
- **Backend & Standalone Launchers (only after Node 2 isolated + staging tests pass):**
  - Wire `docs/deployment/phase60/multi-node-{registry,write-guard,store,gateway,worker}.cjs` into a Phase 60 runtime supervisor (`docs/deployment/phase60/pilot-runtime-60.cjs` + `activate-phase60.ps1` / `stop-phase60.ps1` / `check-phase60.ps1`), keeping Phase 59B scripts untouched as fallback.
  - Switch root `START_LUMINAGRID.cmd` / `STOP_LUMINAGRID.cmd` / `CHECK_LUMINAGRID.cmd` to multi-node mode ONLY after Stage 10 simultaneous Node 1 + Node 2 qualification passes.

## 5. Ten-Stage Commissioning Sequence for Node 2
1. **Read-Only Node 2 Inspection:** Confirm physical board on COM port, GPIOs, ACS712 variant + divider resistors, voltage divider, relay mode, SIM800L baud/power/carrier APN, and existing account credentials for UID `AUTxrmpmUka9R9w0SX42AlMdAc42`.
2. **Independent Node 2 Firmware Build:** Compile Phase 49 source with `-DLUMINAGRID_NODE_SLOT=2` and verified Node 2 profile into `node2-phase60-app.bin` (record SHA-256).
3. **Authorized Flashing & Secure Provisioning:** Flash Node 2 only; generate unique 32-byte `node2-hmac.hex`; create `%LOCALAPPDATA%\LuminaGrid\phase22n\runtime\node2-firebase-auth.json` reusing UID `AUTxrmpmUka9R9w0SX42AlMdAc42`; provision NVS (`hmac_key_hex`, endpoint `api.luminagridph.com`, CA root, APN, SMS recipient) with `GPRS=0`, `SMS=0`.
4. **Independent Bench Calibration:** Measure actual 12 V supply voltage and bulb current with multimeter; calibrate `vDiv`, bulb-OFF `zeroMv`, and `sensMvA`; save `benchVerified=true` to Node 2 NVS.
5. **Physical State Verification (Local Diagnostics):** Verify `DAYLIGHT`, `NIGHT - NORMAL`, `BULB FAULT`, and `POWER FAULT` transitions + optical debounce (2000 ms) + electrical settling (1500 ms).
6. **NTP & Secure Staging Telemetry:** Run `MODEM_CHECK`, `NTP_TEST` (`SAPBR` closed), `20 s` quiet interval, and signed `STAGING_PROBE` through `api.luminagridph.com` (zero Firebase writes).
7. **Isolated Backend Authorization & Cross-Node Security Tests:** Verify UID `AUTxrmpmUka9R9w0SX42AlMdAc42` writes only to SID 2, fails closed on SIDs 1/3/4/5, and passes all offline multi-node regression tests (completed in Phase 60 prep).
8. **Bounded Node 2 Production Qualification:** Confirm fresh `/sensor_reading/2` commit, automatic resolution of pending `f569` (`Bulb Fault`) and `f570` (`Node Offline`), `P-002` dashboard update (`Offline -> Active`), and `energy_monthly/2026-11/nodes/2` + shared total update without altering Node 1.
9. **Automatic SMS & Restoration Verification:** Trigger physical fault and restoration on Node 2; confirm handset SMS delivery, rate-limit protection, and zero GPRS/SMS modem overlap.
10. **Simultaneous Independent Node 1 & Node 2 Operation:** Operate Node 1 and Node 2 concurrently through the shared Cloudflare endpoint; verify independent telemetry, faults, energy totals, failure isolation, and clean shutdown.
