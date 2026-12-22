@echo off
setlocal
cd /d "%~dp0"

choice /C YN /M "Authorize live Node 1 operation"
if errorlevel 2 exit /b 0

call "%~dp0docs\deployment\phase59\START_LUMINAGRID_NODE1_COMPAT.cmd" -ExecuteAuthorizedPilot -CalibrationProfile dynamic-registry

exit /b %errorlevel%