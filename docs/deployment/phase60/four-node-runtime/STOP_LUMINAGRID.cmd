@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "SCRIPT_DIR=%~dp0"
if "%~1"=="" goto usage
if "%~3"=="" goto dispatch
goto usage
:dispatch
if "%~2"=="" goto normal
if /I "%~2"=="emergency" goto emergency
if /I "%~2"=="release" goto release
if /I "%~2"=="finish" goto finish
goto usage
:normal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%stop-four-node.ps1" -RunId "%~1"
exit /b %ERRORLEVEL%
:emergency
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%stop-four-node.ps1" -RunId "%~1" -Emergency
exit /b %ERRORLEVEL%
:release
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%stop-four-node.ps1" -RunId "%~1" -Release
exit /b %ERRORLEVEL%
:finish
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%operate-nodes.ps1" -Action Stop -RunId "%~1"
exit /b %ERRORLEVEL%
:usage
echo Usage: STOP_LUMINAGRID.cmd RUN_ID [emergency ^| release ^| finish]
exit /b 2
