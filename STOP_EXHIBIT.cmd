@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "SCRIPT=%~dp0docs\deployment\phase60\four-node-runtime\exhibit-stop.ps1"
if not exist "%SCRIPT%" (
  echo [ERROR] Missing exhibit stop script: %SCRIPT%
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" %*
exit /b %ERRORLEVEL%
