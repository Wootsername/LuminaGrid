@echo off
setlocal EnableExtensions DisableDelayedExpansion
title LuminaGrid - Safe Uninstall / Rollback
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\uninstall-luminagrid.ps1" %*
exit /b %ERRORLEVEL%
