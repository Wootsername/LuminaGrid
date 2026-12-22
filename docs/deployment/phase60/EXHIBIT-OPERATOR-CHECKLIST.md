# LuminaGrid Exhibit Operator Checklist (Dec 17, 2026)

## Pre-Exhibit Startup (At School Venue)
1. **Power & Lid:** Plug laptop into AC power; keep laptop lid **open** with unobstructed vents.
2. **Sign In:** Log into Windows user `ASUS` (required for `LuminaGrid-ManagementAPI` and `LuminaGrid-OperationHost`).
3. **Internet:** Connect to school Wi-Fi / Ethernet (keep phone hotspot ready as backup).
4. **Verify Host Health (Read-Only):** Double-click `CHECK_EXHIBIT.cmd`.
   - Confirm: `AC Power: YES`, `Cloudflared: Running`, `Management API: Local=HTTP 200 | Public=HTTP 200`, `SQLite: quick_check=ok, Unresolved=0, OpenRuns=0, Halts=0`.
5. **Connect Qualified Nodes:** Connect calibrated Nodes 1–4 via USB (close Arduino IDE Serial Monitor).
6. **Start Exhibit:** Double-click `START_EXHIBIT.cmd` (default scope: all four nodes `1,2,3,4`).
   - Verifies Cloudflared, Management API, SQLite ledger, all 4 nodes' HMAC calibration registry, and Firebase readiness before issuing a fresh permit and arming GPRS + SMS.
   - Opens `https://luminagrid-cf8c4.web.app`.
7. **Do NOT** edit `system_config` (`energy_rate_per_kwh` / `heartbeat_timeout_minutes`), deactivate `super`/`electrician` accounts, or run standalone `fault-worker.js` / `energy-worker.js` while ingestion is admitting.

## Clean Shutdown (Before Transport / End of Day)
1. Double-click `STOP_EXHIBIT.cmd` — finishes operation, disarms all nodes (`GPRS=DISARMED`, `SMS=DISARMED`), releases `OperationHost` (closes `:8443`), and verifies `0` unresolved receipts / `0` open runs.
2. Optional check: double-click `CHECK_EXHIBIT.cmd` to confirm `Operation: NONE`, `:8443 Listeners=0`, `Unresolved=0`, `OpenRuns=0`.
3. Shut down Windows normally (do **not** hard power-off). USB recovery drive is **not** needed for normal operation.
