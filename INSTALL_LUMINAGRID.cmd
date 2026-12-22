@echo off
setlocal EnableExtensions DisableDelayedExpansion
title LuminaGrid - Windows Guided Installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-luminagrid.ps1" %*
exit /b %ERRORLEVEL%
