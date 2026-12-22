@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "TASK_SCRIPT=%~dp0backend\scripts\manage-api-task.ps1"
if not exist "%TASK_SCRIPT%" (
  echo [ERROR] Missing Management API task script: %TASK_SCRIPT%
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TASK_SCRIPT%" -Action Stop
exit /b %ERRORLEVEL%
