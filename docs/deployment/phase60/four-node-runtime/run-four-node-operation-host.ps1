[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^four-node-[a-z0-9-]{4,39}$')][string]$RunId,
    [Parameter(Mandatory)][ValidatePattern('^FOUR-NODE-OPERATE-\d{8}-[A-Z0-9-]{3,32}$')][string]$ApprovalReference
)
$ErrorActionPreference = 'Stop'

$stage = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60-four-node'
$log = Join-Path $stage "$RunId.host.log"
$handle = [IO.File]::Open($log, 'CreateNew', 'Write', 'Read')
$handle.Dispose()
Add-Content -LiteralPath $log -Value "host_started pid=$PID utc=$([DateTimeOffset]::UtcNow.ToString('o'))"
$status = 1
try {
    $activate = Join-Path $PSScriptRoot 'activate-four-node.ps1'
    & $activate -Production -ApproveFourNode -ScheduledHost -RunId $RunId -ApprovalReference $ApprovalReference *>> $log
    $status = $LASTEXITCODE
} catch {
    Add-Content -LiteralPath $log -Value "host_failed type=$($_.Exception.GetType().Name)"
} finally {
    Add-Content -LiteralPath $log -Value "host_exited code=$status utc=$([DateTimeOffset]::UtcNow.ToString('o'))"
}
exit $status
