param(
  [string]$Sids = '1,2,3,4',
  [int]$IntervalMs = 30000
)

$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$nodeExe = Join-Path $env:LOCALAPPDATA 'LuminaGrid\tools\node-24.22.3\node.exe'
if (-not (Test-Path $nodeExe)) {
  $nodeCmd = Get-Command node -ErrorAction Stop
  $nodeExe = $nodeCmd.Source
}
$supervisorScript = Join-Path $repoRoot 'backend\scripts\offline-watcher-supervisor.cjs'
if (-not (Test-Path $supervisorScript)) {
  throw "Offline Watcher supervisor script not found: $supervisorScript"
}

$env:LUMINAGRID_WATCH_SIDS = $Sids
$env:LUMINAGRID_OFFLINE_WATCH_MS = [string]$IntervalMs
$env:LUMINAGRID_LOG_DIR = Join-Path $env:LOCALAPPDATA 'LuminaGrid\logs'

& $nodeExe $supervisorScript "--sids=$Sids" "--interval-ms=$IntervalMs"
exit $LASTEXITCODE
