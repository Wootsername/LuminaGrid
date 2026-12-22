[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-z0-9-]{8,48}$')][string]$RunId,
    [switch]$Emergency
)

$ErrorActionPreference = 'Stop'
$state = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60-stage8'
$run = Join-Path $state "runs\$RunId"
$status = & (Join-Path $PSScriptRoot 'check-phase60.ps1') -RunId $RunId -Json | ConvertFrom-Json
if (!$status.originAlive) { throw 'The requested Phase 60 origin is inactive.' }
if ($status.mode -in @('staging', 'stopped')) {
    Write-Output "Phase 60 is already $($status.mode)."
    return
}
$marker = if ($Emergency) { 'emergency.request' } else { 'stop.request' }
$target = Join-Path $run $marker
try {
    $file = [IO.File]::Open($target, [IO.FileMode]::CreateNew)
    $file.Dispose()
} catch [IO.IOException] {
    if (!(Test-Path -LiteralPath $target -PathType Leaf)) { throw }
}
Write-Output "Phase 60 received $marker for $RunId. Check status for drain and staging restoration."
