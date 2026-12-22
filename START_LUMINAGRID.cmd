@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "LAUNCHER=%~dp0docs\deployment\phase60\four-node-runtime\START_LUMINAGRID.cmd"
if not exist "%LAUNCHER%" exit /b 1
call "%LAUNCHER%" %*
exit /b %ERRORLEVEL%
