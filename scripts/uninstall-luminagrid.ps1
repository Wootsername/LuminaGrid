[CmdletBinding()]
param(
    [switch]$RemoveDependencies,
    [switch]$NonInteractive,
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

Write-Host '========================================================================' -ForegroundColor Cyan
Write-Host '   LuminaGrid - Safe Uninstall & Rollback Utility                       ' -ForegroundColor Cyan
Write-Host '========================================================================' -ForegroundColor Cyan
Write-Host '  Safety guarantee: NEVER deletes production SQLite ledgers, calibration' -ForegroundColor Yellow
Write-Host '  registries, Firebase data, or your .env / serviceAccountKey.json.' -ForegroundColor Yellow
Write-Host ''

# 1. Stop Demo server if running
$stopDemo = Join-Path $PSScriptRoot 'stop-demo.ps1'
if (Test-Path -LiteralPath $stopDemo) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stopDemo -NoPause -Quiet | Out-Null
    Write-Host '  [PASS] Stopped isolated Demonstration Mode server (if running).' -ForegroundColor Green
}

# 2. Remove local installer & demo runtime scratch files
foreach ($rel in @('.luminagrid-demo', '.luminagrid-install.json', '.luminagrid-mode.json')) {
    $full = Join-Path $repoRoot $rel
    if (Test-Path -LiteralPath $full) {
        Remove-Item -LiteralPath $full -Recurse -Force
        Write-Host "  [PASS] Removed local state: $rel" -ForegroundColor Green
    }
}

# 3. Optionally remove installed node_modules
$doRemoveDeps = $RemoveDependencies.IsPresent
if (-not $doRemoveDeps -and -not $NonInteractive) {
    $ans = Read-Host 'Remove installed node_modules directories inside this project? (y/N)'
    if ($ans -match '^[Yy]') { $doRemoveDeps = $true }
}
if ($doRemoveDeps) {
    foreach ($nm in @('backend\node_modules', 'backend\ingestion-phase7\node_modules')) {
        $full = Join-Path $repoRoot $nm
        if (Test-Path -LiteralPath $full) {
            Remove-Item -LiteralPath $full -Recurse -Force
            Write-Host "  [PASS] Removed $nm" -ForegroundColor Green
        }
    }
} else {
    Write-Host '  [INFO] Retained node_modules (rerun with -RemoveDependencies to delete).' -ForegroundColor Gray
}

Write-Host ''
Write-Host '  [PASS] Safe uninstall/rollback complete. Existing .env, calibration, and SQLite data untouched.' -ForegroundColor Green
if (-not $NoPause -and -not $NonInteractive) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window' | Out-Null
}
exit 0
