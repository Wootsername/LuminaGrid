@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0"
if "%~1"=="" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0backend\calibration\calibrate-luminagrid.ps1" -Mode Menu
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0backend\calibration\calibrate-luminagrid.ps1" %*
)
set "CAL_EXIT=%ERRORLEVEL%"
if not "%CAL_EXIT%"=="0" (
  echo.
  echo Calibration utility exited with error code %CAL_EXIT%. Review the message above.
  pause
)
exit /b %CAL_EXIT%
