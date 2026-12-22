@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "SCRIPT_DIR=%~dp0"
set "REPO_ROOT=%SCRIPT_DIR%..\..\..\..\"
if "%~1"=="" goto menu
if /I "%~1"=="readiness" goto readiness
if /I "%~1"=="snapshot" goto snapshot
if /I "%~1"=="staging" goto staging
if /I "%~1"=="production" goto production
if /I "%~1"=="operate" goto operate
echo Usage: START_LUMINAGRID.cmd [readiness [SID_DIGITS] ^| snapshot ^| staging RUN_ID ^| production RUN_ID LIVE_APPROVAL_REFERENCE ^| operate RUN_ID LIVE_APPROVAL_REFERENCE]
echo   SID_DIGITS example: 1, 2, 3, 4, 12, 34, 123, 1234
exit /b 2

:menu
echo ================================================================
echo         LuminaGrid - Presentation & Multi-Node Launcher
echo ================================================================
echo   1. Check 4-Node Readiness (read-only: Firebase, rules, 4 devices)
echo   2. Calibrate / Verify Physical Nodes (CALIBRATE_LUMINAGRID.cmd)
echo   3. Refresh Replay Snapshot (safe standalone -^> multi-node sync)
echo   4. Start standalone Backend Management API (port 8787)
echo   5. Start Standalone Node 1 (START_LUMINAGRID_NODE1.cmd)
echo   6. Start Multi-Node Operation (with authorized Run ID ^& Ref)
echo   7. Exit
echo ================================================================
set "PICK="
set /p "PICK=Select option [1-7]: "
if "%PICK%"=="1" goto readiness_all_pause
if "%PICK%"=="2" call "%REPO_ROOT%CALIBRATE_LUMINAGRID.cmd" & exit /b %ERRORLEVEL%
if "%PICK%"=="3" goto snapshot_pause
if "%PICK%"=="4" call "%REPO_ROOT%START_BACKEND_API.cmd" & exit /b %ERRORLEVEL%
if "%PICK%"=="5" call "%REPO_ROOT%START_LUMINAGRID_NODE1.cmd" & exit /b %ERRORLEVEL%
if "%PICK%"=="6" goto prompt_operate
if "%PICK%"=="7" exit /b 0
echo Invalid option.
goto menu

:readiness_all_pause
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%activate-four-node.ps1" -Readiness
pause
exit /b %ERRORLEVEL%

:snapshot_pause
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%snapshot-history-four-node.ps1"
pause
exit /b %ERRORLEVEL%

:prompt_operate
set "IN_RUN="
set "IN_REF="
set /p "IN_RUN=Enter authorized Run ID (e.g. four-node-demo-20261203): "
set /p "IN_REF=Enter Approval Reference (e.g. FOUR-NODE-OPERATE-20261203-01): "
if "%IN_RUN%"=="" exit /b 2
if "%IN_REF%"=="" exit /b 2
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%operate-nodes.ps1" -Action Start -RunId "%IN_RUN%" -ApprovalReference "%IN_REF%"
pause
exit /b %ERRORLEVEL%

:readiness
if not "%~3"=="" exit /b 2
if "%~2"=="" goto readiness_all
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%activate-four-node.ps1" -Readiness -Sids "%~2"
exit /b %ERRORLEVEL%
:readiness_all
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%activate-four-node.ps1" -Readiness
exit /b %ERRORLEVEL%
:snapshot
if not "%~2"=="" exit /b 2
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%snapshot-history-four-node.ps1"
exit /b %ERRORLEVEL%
:staging
if "%~2"=="" exit /b 2
if not "%~3"=="" exit /b 2
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%activate-four-node.ps1" -StagingOnly -RunId "%~2"
exit /b %ERRORLEVEL%
:production
if "%~2"=="" exit /b 2
if "%~3"=="" exit /b 2
if not "%~4"=="" exit /b 2
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%activate-four-node.ps1" -Production -ApproveFourNode -RunId "%~2" -ApprovalReference "%~3"
exit /b %ERRORLEVEL%
:operate
if "%~2"=="" exit /b 2
if "%~3"=="" exit /b 2
if not "%~4"=="" exit /b 2
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%operate-nodes.ps1" -Action Start -RunId "%~2" -ApprovalReference "%~3"
exit /b %ERRORLEVEL%
