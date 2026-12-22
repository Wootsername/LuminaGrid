# LuminaGrid — Presentation & Demonstration Operator Guide

This guide covers everything needed to transport, verify, manually calibrate with a multimeter, start, demonstrate, and shut down LuminaGrid independently under a standard Windows user account — **no source-code edits or AI assistance required**.

## Root-Level Launchers

| Launcher | Purpose | Activates Live Telemetry? |
| --- | --- | --- |
| `CALIBRATE_LUMINAGRID.cmd` | Interactive 9-option calibration, multimeter verification, history & rollback utility | **No** (Maintenance only; requires GPRS/SMS DISARMED) |
| `START_LUMINAGRID.cmd` | Interactive menu (or CLI: `readiness`, `snapshot`, `staging`, `production`, `operate`) | Only on explicit `production` / `operate` with permit |
| `STOP_LUMINAGRID.cmd` | Stops multi-node host (`STOP_LUMINAGRID.cmd <RUN_ID> finish` disarms GPRS/SMS & stops cleanly) | Stops live telemetry |
| `START_LUMINAGRID_NODE1.cmd` | One-click standalone Node 1 (P-001) live startup using the dynamic calibration registry | **Yes** (after confirmation prompt) |
| `STOP_LUMINAGRID_NODE1.cmd` | Safe standalone Node 1 shutdown, GPRS/SMS disarm & staging restoration | Stops live telemetry |
| `START_BACKEND_API.cmd` | Starts the standalone Management API (`127.0.0.1:8787`) | No |

---

## 1. Before a Presentation (Transport & Calibration Check)

1. Connect power supplies (12 V lamp supply + stable 4.0–4.2 V / >=2 A SIM800L supply), GSM antennas, LDR sensors, and USB cables for the nodes you intend to run.
2. Double-click **`CALIBRATE_LUMINAGRID.cmd`**.
3. Select **Option 6 (`Verify calibration readiness for all connected nodes`)**.
   - Automatic USB COM discovery identifies each physical board by its actual `node00X / sid=X` banner (never assumes COM port order).
   - If a node shows **`[PASS]`**, its persisted calibration matches your authorized profile — **no recalibration is needed**.
   - Optional: Select **Option 5** to compare live sensor readings against your multimeter against the approved **±5.0%** tolerance without overwriting NVS.
4. **Only if a node fails verification**, select **Option 1–4** for that node and follow the guided prompts:
   - **Step 1 (Zero Current):** Expose the LDR to daylight/bright light, visually verify the bulb is **OFF (0.00 A)**, confirm `CAL_ZERO`.
   - **Step 2 (Voltage — PARALLEL):** Cover the LDR (bulb **ON**), set multimeter to **DC Volts (V⎓)** across the lamp load terminals, enter the **actual** reading (do not assume `12.00 V`).
   - **Step 3 (Current — SERIES):** Keep bulb **ON**, wire multimeter **IN SERIES** with the lamp wire (**10A DC mode**). **WARNING: NEVER connect an ammeter across the 12 V supply!** Enter the actual amps.
   - **Step 4 (Save + Independent Verification):** Type `SAVE`, wait for `RELOAD_CFG` readback, then take a **fresh independent multimeter measurement** to confirm **<= ±5.0%** error before the utility signs and registers the new authorized profile in `%LOCALAPPDATA%\LuminaGrid\calibration\registry.json`.
5. Select **Option 9 (`Exit safely`)**.

---

## 2. During a Presentation

### Option A: Standalone Node 1 Only (P-001)
1. Double-click **`START_BACKEND_API.cmd`** to start the Management API.
2. Double-click **`START_LUMINAGRID_NODE1.cmd`** and press `Y` to authorize live Node 1 operation.
3. Open **`https://luminagrid-cf8c4.web.app`** on your laptop or mobile device.

### Option B: Multi-Node Operation (2, 3, or 4 Selected Nodes)
1. If you ran standalone Node 1 since the last multi-node run, refresh the quiesced replay snapshot once:
   ```cmd
   START_LUMINAGRID.cmd snapshot
   ```
2. Verify read-only readiness for your chosen node subset (e.g. `13` for Nodes 1 & 3, or `1234` for all four):
   ```cmd
   START_LUMINAGRID.cmd readiness 1234
   ```
   Confirm `"pass": true`.
3. Double-click **`START_BACKEND_API.cmd`** in a separate window.
   Keep the fault and energy workers under the multi-node runtime's ownership. Running the standalone offline watcher or background fault and energy workers at the same time can conflict with receipt processing.
4. Start live multi-node operation using your authorized Run ID and Approval Reference:
   ```cmd
   START_LUMINAGRID.cmd operate <RUN_ID> <APPROVAL_REFERENCE>
   ```
   *(All explicitly requested nodes must be connected and pass dynamic calibration verification; the launcher refuses partial startups rather than silently hiding a failed node.)*
5. Open **`https://luminagrid-cf8c4.web.app`** to demonstrate live monitoring, automatic LDR day/night control, faults, notifications, direct hardware SMS, maintenance tracking, and energy analytics/exports.

---

## 3. After a Presentation (Safe Shutdown)

1. For Multi-Node:
   ```cmd
   STOP_LUMINAGRID.cmd <RUN_ID> finish
   ```
   For Standalone Node 1: double-click **`STOP_LUMINAGRID_NODE1.cmd`**.
2. Confirm `gprs=DISARMED`, `sms=DISARMED`, and `unresolved: 0`.
3. Close the `START_BACKEND_API.cmd` window (`Ctrl+C`).
4. Safely power down and disconnect the prototypes.

---

## 4. Quick Recovery Reference

- **Temporary RAM calibration mismatch on startup:** Run `CALIBRATE_LUMINAGRID.cmd` -> Option 6 (automatically runs `RELOAD_CFG` to restore persisted NVS without recalibrating).
- **Persisted calibration mismatch:** Run `CALIBRATE_LUMINAGRID.cmd` -> Option 5 (verify with multimeter) or Options 1–4 (guided recalibration) or Option 8 (rollback to a previously verified profile).
- **Standalone -> Multi-Node replay digest notice:** Run `START_LUMINAGRID.cmd snapshot` while idle (port `8443` closed) to safely capture the latest quiesced Node 1 ledger into multi-node replay protection.
- **What requires your Windows PC to stay on:** While hosted locally, `Cloudflared`, GSM ingestion (`127.0.0.1:8443`), workers, and `START_BACKEND_API.cmd` (`127.0.0.1:8787`) require this Windows PC to stay awake. The permanent website (`https://luminagrid-cf8c4.web.app`) and Firebase RTDB/Auth stay online 24/7.
