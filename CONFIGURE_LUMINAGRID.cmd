@echo off
setlocal EnableExtensions DisableDelayedExpansion
title LuminaGrid - Guided Configuration
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\configure-luminagrid.ps1" %*
exit /b %ERRORLEVEL%
