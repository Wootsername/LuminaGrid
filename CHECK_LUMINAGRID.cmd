@echo off
setlocal EnableExtensions DisableDelayedExpansion
title LuminaGrid - System Readiness Check
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\check-luminagrid.ps1" %*
exit /b %ERRORLEVEL%
