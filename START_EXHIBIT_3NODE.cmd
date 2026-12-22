@echo off
setlocal EnableExtensions DisableDelayedExpansion
REM Explicitly authorized 3-node exhibit contingency launcher (SIDs 2, 3, 4 + scoped Offline Watcher; Node 1 kept disarmed)
call "%~dp0START_EXHIBIT.cmd" -Sids "2,3,4" -WithOfflineWatcher %*
exit /b %ERRORLEVEL%
