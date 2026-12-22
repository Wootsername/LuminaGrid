# LuminaGrid Offline Watcher — Opt-In Operator Guide

> **Phase 2D Status:** Prepared and verified in isolated tests + local Firebase RTDB Emulator. **Disabled and NOT registered in production by default** until controlled live validation is separately authorized after hardware recalibration.

## 1. Architecture & Isolation

- **Independent process:** Runs separately from `LuminaGrid-ManagementAPI` so a watcher issue cannot interrupt the Management API (`127.0.0.1:8787`).
- **Strict offline-only ownership:** `backend/offline-watcher.js` evaluates ONLY allowlisted commissioned SIDs (subset of `1,2,3,4`) and commits ONLY `TIMED_OUT` offline transitions in ONE atomic root RTDB transaction (`phase: 'applied'`). It NEVER runs hardware fault classification (`Power Fault` / `Bulb Fault`) or recovery on online nodes (owned exclusively by the embedded `stage10-workers.cjs` worker inside `windows-four-node.cjs`).
- **Credentials:** Loaded via `GOOGLE_APPLICATION_CREDENTIALS` pointing to `%LOCALAPPDATA%\LuminaGrid\credentials\luminagrid-workers-sa.json`. Zero secrets are passed in CLI arguments or scheduled-task definitions.
- **Windows Logon Requirement:** When installed, `LuminaGrid-OfflineWatcher` uses `LogonType = Interactive`, `RunLevel = Limited` (same least-privilege model as `LuminaGrid-ManagementAPI`). It starts after interactive user logon, **not** unattended before Windows logon.

## 2. Operator Commands (PowerShell)

All commands run from the repository root (`c:\Users\ASUS\OneDrive\Desktop\luminagrid-dashboard`).

| Action | Command |
|---|---|
| Check status (read-only) | `powershell -NoProfile -ExecutionPolicy Bypass -File backend\scripts\manage-offline-watcher-task.ps1 -Action status` |
| Install task in **DISABLED** state (default SIDs `1,2,3,4`) | `powershell -NoProfile -ExecutionPolicy Bypass -File backend\scripts\manage-offline-watcher-task.ps1 -Action install-disabled -Sids "1,2,3,4" -IntervalMs 30000` |
| Install task scoped to specific SIDs (e.g., `2,3`) | `powershell -NoProfile -ExecutionPolicy Bypass -File backend\scripts\manage-offline-watcher-task.ps1 -Action install-disabled -Sids "2,3" -IntervalMs 30000` |
| Enable scheduled task (after separate live approval) | `powershell -NoProfile -ExecutionPolicy Bypass -File backend\scripts\manage-offline-watcher-task.ps1 -Action enable` |
| Start watcher (clears `.stop` marker) | `powershell -NoProfile -ExecutionPolicy Bypass -File backend\scripts\manage-offline-watcher-task.ps1 -Action start` |
| Stop watcher intentionally (sets `.stop` marker; suppresses `PT1M` watchdog) | `powershell -NoProfile -ExecutionPolicy Bypass -File backend\scripts\manage-offline-watcher-task.ps1 -Action stop` |
| Disable scheduled task | `powershell -NoProfile -ExecutionPolicy Bypass -File backend\scripts\manage-offline-watcher-task.ps1 -Action disable` |
| Uninstall task completely (rollback) | `powershell -NoProfile -ExecutionPolicy Bypass -File backend\scripts\manage-offline-watcher-task.ps1 -Action uninstall` |

## 3. Logs & State Files

All runtime files live under `%LOCALAPPDATA%\LuminaGrid\logs\`:

- `offline-watcher.supervisor.log` (bounded: 5 MB × 3 archives)
- `offline-watcher.stdout.log` (bounded: 5 MB × 3 archives)
- `offline-watcher.stderr.log` (bounded: 5 MB × 3 archives)
- `offline-watcher.supervisor.lock` (live-PID single-instance guard)
- `offline-watcher.stop` (intentional shutdown marker)
- Task XML backup (created on `install-disabled`): `%LOCALAPPDATA%\LuminaGrid\tasks\LuminaGrid-OfflineWatcher.xml`

## 4. Safety Guarantees

1. `START_BACKEND_API.cmd` is **NOT** modified and continues running only `backend/api-server.js`.
2. Installing via `-Action install-disabled` creates the task in `Disabled` state AND writes `offline-watcher.stop` so it cannot auto-start accidentally.
3. `-Action start` refuses to start while the task is `Disabled`.
4. Existing `Power Fault` and `Bulb Fault` records remain untouched when a node goes offline.
5. **Operational Rollback:** Run `-Action stop` and `-Action uninstall` to stop and remove `LuminaGrid-OfflineWatcher` cleanly (safe operational fallback). Note: `backend/offline-watcher.js` is currently an untracked working-tree file with no pre-Phase-2D Git commit snapshot, so `git checkout -- backend/offline-watcher.js` is not applicable; disabling/uninstalling the watcher is the authoritative rollback path.
