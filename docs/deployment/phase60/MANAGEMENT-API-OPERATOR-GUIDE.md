# LuminaGrid Management API (`:8787`) — Operator Guide

This guide covers day-to-day exhibit operation of the standalone **LuminaGrid Management API** (`backend/api-server.js` on `127.0.0.1:8787`, exposed at `https://api.luminagridph.com/api/v1/*` via Cloudflare Tunnel).

> **Scope note:** This supervision manages **only** `backend/api-server.js`. It does **not** start GSM ingestion (`:8443`), Fault Worker, Energy Worker, or Offline Watcher.

---

## 1. Starting the Management API
Double-click **[START_BACKEND_API.cmd](../../../START_BACKEND_API.cmd)** in the project root (or run from PowerShell):
```powershell
.\START_BACKEND_API.cmd
```
- Removes any intentional stop marker (`%LOCALAPPDATA%\LuminaGrid\logs\management-api.stop`).
- If `http://127.0.0.1:8787/api/v1/health` is already healthy, exits cleanly without creating a duplicate process.
- Otherwise starts the Windows Scheduled Task **`LuminaGrid-ManagementAPI`** and waits up to 20 seconds for `HTTP 200` confirmation.

## 2. Verifying Local and Public Health
```powershell
Invoke-RestMethod http://127.0.0.1:8787/api/v1/health
Invoke-RestMethod https://api.luminagridph.com/api/v1/health
```
Expected response from both:
```json
{"ok":true,"service":"luminagrid-backend-api","uptimeSec":123,"timestamp":"..."}
```
Quick status inspection (task, PID, lockfile, stop marker):
```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\backend\scripts\manage-api-task.ps1 -Action Status
```

## 3. Stopping the Management API Intentionally
Double-click **[STOP_BACKEND_API.cmd](../../../STOP_BACKEND_API.cmd)** in the project root (or run):
```powershell
.\STOP_BACKEND_API.cmd
```
- Writes `%LOCALAPPDATA%\LuminaGrid\logs\management-api.stop` first so the 1-minute watchdog **will not** relaunch the API while stopped.
- Signals `management-api-supervisor.cjs` and `backend/api-server.js` to exit cleanly and verifies port `8787` is closed.
- Run `START_BACKEND_API.cmd` whenever you want to bring the API back online.

## 4. How Automatic Recovery Works & Logon Requirement
- **Two-layer recovery:**
  1. **Process crash (`api-server.js` exits unexpectedly):** The supervisor (`management-api-supervisor.cjs`) restarts `api-server.js` automatically using bounded exponential backoff (`3 s -> 6 s -> 12 s -> 30 s`, capped at `60 s` cooldown after 5 rapid crashes in 5 minutes).
  2. **Supervisor exit (both supervisor and child killed):** The Windows Scheduled Task `LuminaGrid-ManagementAPI` has a 1-minute repeating trigger (`PT1M`, `ExecutionTimeLimit=PT0S`, `MultipleInstances=IgnoreNew`) that relaunches the supervisor automatically unless `management-api.stop` is present.
- **Windows Logon Requirement:** `LuminaGrid-ManagementAPI` runs under least-privilege **`Interactive` / `Limited`** user logon (`LAPTOP-URPJQNUJ\ASUS`).
  - **Automatic startup after user logon:** Supported (`AtLogOn` trigger).
  - **Unattended pre-logon boot recovery:** **Not supported** — the operator must sign in to Windows after a full PC reboot before the task starts. Locking the screen (`Win+L`) keeps the service running; signing out terminates interactive user processes.
- **Duplicate-process prevention:** Enforced at three layers — Scheduled Task `MultipleInstances=IgnoreNew`, atomic supervisor PID lockfile (`management-api.supervisor.lock`), and local `/api/v1/health` pre-check in both `START_BACKEND_API.cmd` and `START_DEFENSE.cmd`.

## 5. Logs and Bounded Retention
All logs are stored in `%LOCALAPPDATA%\LuminaGrid\logs\`:
- `management-api.stdout.log` — API startup/runtime stdout
- `management-api.stderr.log` — API warnings/errors stderr
- `management-api.supervisor.log` — Supervisor lifecycle & restart events (JSONL)
- `backend-audit.jsonl` / `backend-api-access.jsonl` / `backend-errors.jsonl` — API audit & access logs

Supervisor stdout, stderr, and lifecycle logs automatically rotate at **5 MB** with at most **3** archives (`.1`–`.3`) per file (~20 MB max per stream).

## 6. Inspecting the Scheduled Task & Troubleshooting Startup Failure
```powershell
Get-ScheduledTask -TaskName 'LuminaGrid-ManagementAPI' | Format-List TaskName, State, Triggers, Settings
Get-ScheduledTaskInfo -TaskName 'LuminaGrid-ManagementAPI'
Get-Content "$env:LOCALAPPDATA\LuminaGrid\logs\management-api.supervisor.log" -Tail 30
Get-Content "$env:LOCALAPPDATA\LuminaGrid\logs\management-api.stderr.log" -Tail 30
```
If startup fails:
1. Verify `%LOCALAPPDATA%\LuminaGrid\credentials\luminagrid-workers-sa.json` exists.
2. Verify `Cloudflared` Windows service is `Running` (`Get-Service Cloudflared`).
3. Verify no unrelated process holds port `8787` (`Get-NetTCPConnection -LocalPort 8787 -State Listen`).
4. Run `.\STOP_BACKEND_API.cmd`, wait 2 seconds, then run `.\START_BACKEND_API.cmd`.

## 7. Exact Rollback Procedure
To completely remove scheduled-task supervision and restore manual operation:
```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\backend\scripts\manage-api-task.ps1 -Action Uninstall
```
- The exported task XML backup is preserved at `%LOCALAPPDATA%\LuminaGrid\tasks\LuminaGrid-ManagementAPI.xml`.
- To run manually without supervision, invoke `node backend\api-server.js` with `GOOGLE_APPLICATION_CREDENTIALS=%LOCALAPPDATA%\LuminaGrid\credentials\luminagrid-workers-sa.json`, `LUMINAGRID_API_HOST=127.0.0.1`, and `LUMINAGRID_API_PORT=8787`.
