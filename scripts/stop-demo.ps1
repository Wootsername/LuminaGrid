[CmdletBinding()]
param(
    [switch]$Quiet,
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$pidFile = Join-Path $repoRoot '.luminagrid-demo\demo.pid'

if (-not $Quiet) {
    Write-Host '========================================================================' -ForegroundColor Cyan
    Write-Host '   LuminaGrid - Stop Isolated Demonstration Mode                        ' -ForegroundColor Cyan
    Write-Host '========================================================================' -ForegroundColor Cyan
}

if (Test-Path -LiteralPath $pidFile) {
    $rawPid = (Get-Content -LiteralPath $pidFile -Raw).Trim()
    if ($rawPid -match '^\d+$') {
        $proc = Get-Process -Id ([int]$rawPid) -ErrorAction SilentlyContinue
        if ($proc -and $proc.ProcessName -eq 'node') {
            Stop-Process -Id ([int]$rawPid) -Force
            Start-Sleep -Milliseconds 300
            if (-not $Quiet) { Write-Host "  [PASS] Stopped Demo Server (PID $rawPid)." -ForegroundColor Green }
        } else {
            if (-not $Quiet) { Write-Host '  [INFO] Demo Server process was already stopped.' -ForegroundColor Yellow }
        }
    }
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
} else {
    if (-not $Quiet) { Write-Host '  [INFO] No active Demonstration Mode PID found.' -ForegroundColor Yellow }
}

if (-not $NoPause -and -not $Quiet) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window' | Out-Null
}
exit 0
