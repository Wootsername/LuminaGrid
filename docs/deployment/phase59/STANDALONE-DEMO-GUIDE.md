# LuminaGrid Node 1 - Standalone Consultation & Cold-Start Guide (Phase 59B)

Operate LuminaGrid Node 1 (`P-001`, `COM8`) independently after any normal Windows shutdown or restart **without Antigravity, manual PowerShell commands, Run ID copying, or keeping Chrome open**.

- **Frozen Firmware:** Phase 49 (`a4faf7a8414078f5323020ce6f2a678401c31a6b9d8c77f771cbf97a5218abef`) - do not flash or recalibrate.
- **Persistent Runtime:** `%LOCALAPPDATA%\LuminaGrid\tools\node-24.22.3\node.exe` (SHA-256 verified at every launch; zero `%TEMP%` dependency).
- **Dynamic Cloudflare Discovery:** Automatically discovers the actual `cloudflared` loopback readiness port via verified Windows service PID ownership (never hardcoded to port `20243`) and waits up to `30 s` after a laptop reboot for ready tunnel connections.
- **Session Safety Limits:** Maximum **30 minutes (`1,800 s`)**, **40 telemetry commits**, **3 consecutive recoverable pre-HTTP transport failures** (automatically resets to `0` on any verified commit), `~45 s` target cadence, `>= 20 s` modem quiet interval, **no auto-renewal**.
- **Privilege Level:** Run all three launchers under your **standard Windows user account** (do not mix Administrator and standard-user windows).

---

## 1. One-Click Launchers (Repository Root)

Located directly inside `<repo-root>\`:

| Launcher | Purpose |
| :--- | :--- |
| **`CHECK_LUMINAGRID.cmd`** | Read-only system health check. Safe to double-click before, during, or after a demo. |
| **`START_LUMINAGRID.cmd`** | Prepares staging automatically if needed, syncs SIM800L UTC via NTP, starts live Node 1 monitoring, and waits for the first verified production receipt before displaying **`ONLINE`**. |
| **`STOP_LUMINAGRID.cmd`** | Automatically finds the running session (no Run ID needed), settles the modem, disarms GPRS & SMS, drains workers, reconciles receipts, and restores hidden staging (`HTTP 403`). |

*(You may optionally create Windows Desktop shortcuts to these three `.cmd` files; each launcher resolves the repository path automatically regardless of working directory.)*

---

## 2. Understanding Status Messages (`CHECK_LUMINAGRID.cmd`)

| Status | Meaning |
| :--- | :--- |
| **`READY`** | Staging (`HTTP 403`), internet, Cloudflare tunnel, COM8, runtime, and credentials are all healthy with `0` unresolved receipts. Double-click **`START_LUMINAGRID.cmd`** when ready. |
| **`STOPPED`** | System is cleanly stopped and healthy, but staging is not yet started (normal right after a laptop reboot). Double-click **`START_LUMINAGRID.cmd`** - it starts hidden staging automatically. |
| **`STARTING`** | Startup is in progress (NTP sync, 20 s quiet interval, or waiting for the first verified telemetry receipt). Keep the `START_LUMINAGRID` window open. |
| **`ONLINE`** | Node 1 is live and delivering verified production telemetry to `https://luminagrid-cf8c4--preview-phase24-k3e41pu3.web.app/dashboard.html` (ordinary browser/phone optional). |
| **`RECOVERING`** | A pre-HTTP cellular TLS/network timeout occurred with zero server admission; firmware backoff (`~20 s` / `40 s`) and automatic retry are in progress. No action needed. |
| **`ACTION REQUIRED`** | A prerequisite needs attention (for example: ESP32 unplugged, Arduino Serial Monitor open on `COM8`, Wi-Fi disconnected, Cloudflare service stopped, or unresolved receipts). Follow the exact remediation line printed in red. |

---

## 3. Normal Consultation Operating Steps

### Before Starting
1. Plug the Node 1 ESP32 USB cable into the laptop (`COM8`), ensure the SIM800L has power and cellular registration (~15 s after power-on), and confirm **Arduino IDE / Serial Monitor is closed**.
2. Set initial hardware state: **12 V power ON, streetlight bulb lit, LDR covered** (`NIGHT - NORMAL`, `Current >= 0.65 A`).
3. *(Optional)* Double-click **`CHECK_LUMINAGRID.cmd`** to verify **`READY`** or **`STOPPED`** with zero red actions.

### Start Monitoring
1. Double-click **`START_LUMINAGRID.cmd`**.
2. Leave the console window open. Startup runs automatically (~60-90 s including `NTP_TEST` and the mandatory `20 s` modem quiet interval):
   - `[1/8]` Verifies persistent Node `v24.22.3` SHA-256, frozen Phase 49 firmware, Phase 58B manifest, and credentials.
   - `[2/8]` Verifies internet and discovers the active `cloudflared` readiness port & ready connection count.
   - `[3/8]` Verifies or automatically starts hidden standard-user staging and confirms public `HTTP 403 staging_telemetry_disabled`.
   - `[4/8]` Confirms `COM8` identity and exclusive access.
   - `[5/8]` Runs read-only Firebase baseline and SQLite ledger preflight.
   - `[6/8]` Checks saved calibration, runs cold-start-tolerant `MODEM_CHECK`, confirms 6 stable `NIGHT - NORMAL` samples, synchronizes UTC via `NTP_TEST` (`pool.ntp.org`), verifies `SAPBR` closure, and waits `20 s`.
   - `[7/8]` Activates gateway, workers, and watchdog, and arms SMS + GPRS (`[STARTING]`).
   - `[8/8]` Confirms the **first verified production receipt** and displays **`[ONLINE]`**.
3. Open `https://luminagrid-cf8c4--preview-phase24-k3e41pu3.web.app/dashboard.html` in any normal browser or tablet if you want to show the live dashboard (closing the browser does **not** interrupt monitoring).
4. Accidentally double-clicking `START_LUMINAGRID.cmd` a second time safely prints **`[ALREADY RUNNING]`** without creating duplicate processes or disrupting the active session.

### Stop Monitoring Cleanly
1. Double-click **`STOP_LUMINAGRID.cmd`** (leave the `START_LUMINAGRID` window open while it shuts down).
2. Wait ~10-35 seconds for `STOP_LUMINAGRID` to confirm:
   - `GPRS disarmed : YES (verified)`
   - `SMS disarmed : YES (verified)`
   - `Workers stopped : YES (0 live workers)`
   - `Unresolved operations : 0 (clean)`
   - `Staging restored : YES (HTTP 403 verified)`
3. Press any key to close both console windows.

---

## 4. Cold-Start Laptop Reboot Rehearsal Procedure

Use this exact sequence to rehearse a full consultation cold start after rebooting Windows:

1. **Reboot Windows normally** and sign in to your standard Windows user account. Connect to Wi-Fi / internet.
2. **Power on Node 1** (ESP32 USB on `COM8`, SIM800L powered, 12 V supply ON, bulb illuminated, LDR covered; wait ~15 s for SIM800L registration).
3. Double-click **`CHECK_LUMINAGRID.cmd`**:
   - Verify internet `CONNECTED`, Cloudflare `READY` (showing dynamically discovered port, e.g. `20241`, and `readyConnections >= 1`), `COM8 AVAILABLE`, `0 unresolved`, and status **`STOPPED`** (staging not yet running) or **`READY`**.
4. Double-click **`START_LUMINAGRID.cmd`**:
   - Confirm automatic hidden staging startup (`HTTP 403`), automatic `NTP_TEST` UTC sync, arming (`[STARTING]`), and first verified production telemetry commit (**`[ONLINE]`**).
5. Double-click **`CHECK_LUMINAGRID.cmd`** while live:
   - Confirm **`OVERALL STATUS : ONLINE`**, `COM8 : OWNED_BY_SUPERVISOR`, healthy workers, and `Session commits >= 1`.
6. Double-click **`STOP_LUMINAGRID.cmd`**:
   - Confirm **`[STOPPED]`**, `GPRS/SMS disarmed : YES`, `0` unresolved operations, and staging `HTTP 403` restored.
7. Immediately verify restartability: double-click **`CHECK_LUMINAGRID.cmd`** and confirm **`READY`** (and optionally run a brief second `START_LUMINAGRID.cmd` -> `STOP_LUMINAGRID.cmd` cycle).

---

## 5. Quick Troubleshooting

| Message / Symptom | Fix |
| :--- | :--- |
| `COM8 is currently busy` | Close Arduino IDE / Serial Monitor or any serial terminal, then re-run `START_LUMINAGRID.cmd`. |
| `Node 1 USB interface (CP210x on COM8) is not connected` | Reconnect the ESP32 USB cable and verify it appears as `COM8`. |
| `Initial physical state is not stable NIGHT - NORMAL (>= 0.65 A)` | Turn ON the 12 V supply, verify the bulb is lit, and fully cover the LDR before starting. |
| `Cloudflared service is Stopped / 0 ready connections` | Confirm Wi-Fi/internet is active and wait ~10-20 s after Windows sign-in, then re-run `CHECK_LUMINAGRID.cmd`. |
| `Staging PID ... is running elevated (Administrator)` | Stop that PID in an Administrator PowerShell (`Stop-Process -Id <PID> -Force`), then use standard-user `START_LUMINAGRID.cmd`. |
| `ALREADY RUNNING` on `START_LUMINAGRID.cmd` | Monitoring is already active. Use `CHECK_LUMINAGRID.cmd` to view status or `STOP_LUMINAGRID.cmd` to stop safely. |
