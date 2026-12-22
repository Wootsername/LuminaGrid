@echo off
setlocal EnableExtensions DisableDelayedExpansion
REM Explicitly authorized 2-node exhibit launcher (SIDs 3, 4 + scoped Offline Watcher; Nodes 1 & 2 excluded/disarmed)
call "%~dp0START_EXHIBIT.cmd" -Sids "3,4" -WithOfflineWatcher %*
exit /b %ERRORLEVEL%
