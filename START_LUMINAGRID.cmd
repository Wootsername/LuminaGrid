@echo off
setlocal EnableExtensions
title LuminaGrid Node 1 - START
set "REPO_DIR=%~dp0"
if "%REPO_DIR:~-1%"=="\" set "REPO_DIR=%REPO_DIR:~0,-1%"

set "NO_PAUSE=0"
set "PS_ARGS="
:parse_args
if "%~1"=="" goto run_script
if /I "%~1"=="--no-pause" (
    set "NO_PAUSE=1"
) else (
    set "PS_ARGS=%PS_ARGS% %1"
)
shift
goto parse_args

:run_script
pushd "%REPO_DIR%" >nul 2>&1
if errorlevel 1 (
    echo [ACTION REQUIRED] Unable to access LuminaGrid repository at "%REPO_DIR%".
    set "EXIT_CODE=1"
    goto finish
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%REPO_DIR%\docs\deployment\phase59\activate-phase59.ps1" -ExecuteAuthorizedPilot %PS_ARGS%
set "EXIT_CODE=%ERRORLEVEL%"
popd >nul 2>&1

:finish
if "%NO_PAUSE%"=="0" (
    echo.
    echo Press any key to close this window...
    pause >nul
)
exit /b %EXIT_CODE%
