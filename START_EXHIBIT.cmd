@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "SCRIPT=%~dp0docs\deployment\phase60\four-node-runtime\exhibit-start.ps1"
if not exist "%SCRIPT%" (
  echo [ERROR] Missing exhibit launcher script: %SCRIPT%
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" %*
exit /b %ERRORLEVEL%
