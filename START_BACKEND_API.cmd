@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "TASK_SCRIPT=%~dp0backend\scripts\manage-api-task.ps1"
if exist "%TASK_SCRIPT%" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TASK_SCRIPT%" -Action Start
  exit /b %ERRORLEVEL%
)
set "SA=%LOCALAPPDATA%\LuminaGrid\credentials\luminagrid-workers-sa.json"
if not exist "%SA%" (
  echo [ERROR] Missing worker service account: %SA%
  exit /b 1
)
set "GOOGLE_APPLICATION_CREDENTIALS=%SA%"
set "LUMINAGRID_API_HOST=127.0.0.1"
set "LUMINAGRID_API_PORT=8787"
echo Starting standalone LuminaGrid Management API at http://%LUMINAGRID_API_HOST%:%LUMINAGRID_API_PORT% ...
node "%~dp0backend\api-server.js"
exit /b %ERRORLEVEL%
