@echo off
setlocal EnableExtensions DisableDelayedExpansion
title LuminaGrid - Stop Demonstration Mode
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop-demo.ps1" %*
exit /b %ERRORLEVEL%
