[CmdletBinding(DefaultParameterSetName = 'Drain')]
param(
    [Parameter(Mandatory)][ValidatePattern('^four-node-[a-z0-9-]{4,39}$')][string]$RunId,
    [Parameter(ParameterSetName = 'Emergency', Mandatory)][switch]$Emergency,
    [Parameter(ParameterSetName = 'Release', Mandatory)][switch]$Release
)

$ErrorActionPreference = 'Stop'
$stage = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60-four-node'
$owner = Get-Content -LiteralPath (Join-Path $stage 'origin.lock') -Raw | ConvertFrom-Json
if ($owner.runId -cne $RunId -or !(Get-Process -Id $owner.pid -ErrorAction SilentlyContinue)) { throw 'Four-node runtime owner differs' }
if ($Release) {
    $status = Get-Content -LiteralPath (Join-Path $stage ($RunId + '.status.json')) -Raw | ConvertFrom-Json
    if ($status.runId -cne $RunId -or $status.mode -ne 'staging' -or -not $status.settled -or $status.workersRunning -or $status.telemetryRunning) {
        throw 'Four-node runtime must be in settled staging before release'
    }
    if ($status.reconcileReadOnly -and ($null -eq $status.unresolved -or $status.unresolved -ne 0)) {
        throw 'Recovery receipts must be verified and resolved before release'
    }
}
$suffix = if ($Emergency) { '.emergency' } elseif ($Release) { '.release' } else { '.stop' }
$marker = Join-Path $stage ($RunId + $suffix)
try {
    $handle = [IO.File]::Open($marker,'CreateNew','Write','Read')
    try { $handle.Flush($true) } finally { $handle.Dispose() }
} catch [IO.IOException] {
    if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) { throw }
}
Write-Output "Four-node control marker set for $RunId $suffix"
