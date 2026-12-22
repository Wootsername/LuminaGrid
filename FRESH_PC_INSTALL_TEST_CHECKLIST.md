# LuminaGrid — Fresh Windows Computer Installation Test Checklist

Use this checklist on a **separate, clean Windows 10/11 laptop** (no Git installed, no preinstalled Node.js, no Firebase credentials, no ESP32 hardware) to independently validate the end-user GitHub Release experience.

> **Current Verification Status:**
> - **Isolated folder test on development host (Node.js v24.14.0 preinstalled):** `PASS` (verified clean ZIP extract, SHA-256 match, `INSTALL` x2 rerun, `CONFIGURE`, `CHECK` 0 warnings, `START_DEMO`, fault scenarios, `STOP_DEMO`, `UNINSTALL`).
> - **Separate physical Windows laptop without Git or preinstalled Node.js:** **`UNVERIFIED`** (requires execution on an independent clean Windows computer using the checklist below).

---

## Pre-Test Machine State (Clean Windows Laptop)

- [ ] Windows 10/11 64-bit standard user account (non-admin)
- [ ] Git is **NOT** installed (`where git` returns not found) — **Status:** `UNVERIFIED`
- [ ] Node.js is **NOT** preinstalled (`where node` returns not found) — **Status:** `UNVERIFIED`
- [ ] No Firebase credentials, `.env`, or `%LOCALAPPDATA%\LuminaGrid` directory exist on the laptop — **Status:** `UNVERIFIED`
- [ ] Internet connection available for initial Node.js + `npm ci` download

---

## Test 1 — Missing Node.js Detection & Recovery Guidance

1. Copy `LuminaGrid-Windows.zip` and `SHA256SUMS.txt` to `C:\LuminaGrid-Test\`.
2. Verify SHA-256 checksum matches `SHA256SUMS.txt`:
   ```powershell
   Get-FileHash .\LuminaGrid-Windows.zip -Algorithm SHA256
   ```
3. Extract `LuminaGrid-Windows.zip` using Windows Explorer (`Extract All...`).
4. Double-click `INSTALL_LUMINAGRID.cmd` **before** installing Node.js.
5. **Expected Result:** Installer clearly reports `Missing prerequisite: Node.js >= 24.14.0`, displays the `https://nodejs.org/` download recovery instruction, exits cleanly without corrupting files, and does not request Administrator privileges.
- [ ] **Status on Fresh PC:** `UNVERIFIED`

---

## Test 2 — Installation Without Git (After Installing Node.js 24 LTS)

1. Install Node.js 24 LTS (`>= 24.14.0, < 25`, Windows x64 `.msi`) from `https://nodejs.org/`.
2. Double-click `INSTALL_LUMINAGRID.cmd` and select **`[1] Demonstration Mode`**.
3. **Expected Result:**
   - Detects Node.js 24.x and npm 11.x (`[PASS]`).
   - Reports Git not found as `[WARN]` (optional — does NOT block installation).
   - Installs backend packages cleanly from `backend/package-lock.json` (`npm ci`).
   - Does NOT create or modify any Windows Services or Scheduled Tasks.
   - Displays `LUMINAGRID INSTALLATION COMPLETED SUCCESSFULLY`.
4. Double-click `INSTALL_LUMINAGRID.cmd` a **second time** to verify safe rerun idempotency.
- [ ] **Status on Fresh PC:** `UNVERIFIED` *(Verified `PASS` on isolated folder on dev host)*

---

## Test 3 — Guided Configuration & Readiness Check

1. Double-click `CONFIGURE_LUMINAGRID.cmd` → select **`[1] Configure Demonstration Mode`**.
2. Double-click `CHECK_LUMINAGRID.cmd`.
3. **Expected Result:** Displays `Mode : DEMO` and `READINESS RESULT: PASS (Warnings: 0)`.
- [ ] **Status on Fresh PC:** `UNVERIFIED` *(Verified `PASS` on isolated folder on dev host)*

---

## Test 4 — Demo Startup & Role-Based UI Without Firebase Credentials

1. Double-click `START_DEMO.cmd`.
2. **Expected Result:**
   - Starts local demo server on `http://127.0.0.1:8090` and opens the browser to `dashboard.html`.
   - Top amber banner clearly displays **`SIMULATED DEMO — Isolated Synthetic Telemetry & Fault Sandbox — Zero Production Firebase / SQLite Access`**.
   - KPI cards show `Total Nodes: 4`, `Working: 4`, `Faulty: 0`, `Offline: 0` with green markers in Barangay Guadalupe.
3. Switch roles using the top **Role** selector and confirm role-appropriate navigation:
   - `Super Administrator` → all 7 nav tabs (`Dashboard`, `Energy`, `Notification`, `Report`, `History`, `Maintenance`, `Admin`)
   - `Barangay / LGU Administrator` → lands on `user-management.html`, `Admin` tab
   - `Maintenance Electrician` → `Dashboard`, `Notification`, `History`, `Maintenance`
   - `Budget / Finance Officer` → `Dashboard`, `Energy`, `Report`
- [ ] **Status on Fresh PC:** `UNVERIFIED` *(Verified `PASS` on isolated folder on dev host)*

---

## Test 5 — Simulated Power Fault, Bulb Fault, Offline, and Restoration

1. On `dashboard.html`, click **`Power Fault (P-003)`** in the amber demo toolbar:
   - Verify `Working: 3`, `Faulty: 1`, `Offline: 0`, P-003 marker turns red, P-003 card shows `FAULTY`, and top alert banner announces `Power Fault`.
2. Click **`Bulb Fault (P-004)`**:
   - Verify `Faulty: 2`, P-004 marker & badge turn `FAULTY`.
3. Click **`Offline (P-002)`**:
   - Verify `Offline: 1`, P-002 marker & badge turn grey `OFFLINE`.
4. Click **`Restore All`**:
   - Verify `Working: 4`, `Faulty: 0`, `Offline: 0`, all markers return to green `ACTIVE`, and Notifications shows Resolution entries.
- [ ] **Status on Fresh PC:** `UNVERIFIED` *(Verified `PASS` on isolated folder on dev host)*

---

## Test 6 — Safe Shutdown & Clean Uninstallation

1. Double-click `STOP_DEMO.cmd`.
2. Refresh `http://127.0.0.1:8090/dashboard.html` → confirm server is stopped (connection refused).
3. Double-click `UNINSTALL_LUMINAGRID.cmd`, answer `Y` when asked to remove `node_modules`.
4. **Expected Result:** Removes `.luminagrid-demo/`, `.luminagrid-install.json`, `.luminagrid-mode.json`, and `backend\node_modules` cleanly with zero Windows Service/Scheduled Task residue.
- [ ] **Status on Fresh PC:** `UNVERIFIED` *(Verified `PASS` on isolated folder on dev host)*
