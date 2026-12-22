[CmdletBinding()]
param([Parameter(Mandatory)][ValidatePattern('^four-node-[a-z0-9-]{4,39}$')][string]$RunId)

$ErrorActionPreference = 'Stop'
$stage = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60-four-node'
$file = Join-Path $stage ($RunId + '.status.json')
$lock = Join-Path $stage 'origin.lock'
$status = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
if ($status.runId -cne $RunId) { throw 'Four-node status identity differs from the requested run' }
if ($status.mode -ne 'released') {
    $owner = Get-Content -LiteralPath $lock -Raw | ConvertFrom-Json
    if ($owner.runId -cne $RunId -or !(Get-Process -Id $owner.pid -ErrorAction SilentlyContinue)) {
        throw 'Four-node status has no live owner'
    }
}
$status | ConvertTo-Json -Depth 16
