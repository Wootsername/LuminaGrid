@echo off
setlocal EnableExtensions DisableDelayedExpansion
title LuminaGrid - Start Isolated Demonstration Mode
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-demo.ps1" %*
exit /b %ERRORLEVEL%
