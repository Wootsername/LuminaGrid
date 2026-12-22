[CmdletBinding(DefaultParameterSetName = 'Status')]
param(
    [Parameter(ParameterSetName = 'Status', Mandatory)]
    [Parameter(ParameterSetName = 'Probe', Mandatory)]
    [ValidatePattern('^[a-z0-9-]{8,48}$')][string]$RunId,
    [Parameter(ParameterSetName = 'Status')][switch]$Json,
    [Parameter(ParameterSetName = 'Probe', Mandatory)][switch]$VerifyStaging,
    [Parameter(ParameterSetName = 'Snapshot', Mandatory)][switch]$FirebaseSnapshot
)

$ErrorActionPreference = 'Stop'
$site = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$node = Join-Path $site 'tools\node-24.22.3\node.exe'
$runtime = Join-Path $PSScriptRoot 'pilot-runtime-60.cjs'
if ($FirebaseSnapshot -or $VerifyStaging) {
    $expected = '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'
    if (!(Test-Path -LiteralPath $node -PathType Leaf) -or (Get-FileHash -LiteralPath $node).Hash -ne $expected) {
        throw 'Pinned Node runtime is missing or fails its checksum.'
    }
}
if ($FirebaseSnapshot) {
    & $node $runtime snapshot staging readonly-snapshot
    if ($LASTEXITCODE -ne 0) { throw 'Read-only Firebase snapshot failed.' }
    return
}
$state = Join-Path $site 'phase60-stage8'
$run = Join-Path $state "runs\$RunId"
$file = Join-Path $run 'status.json'
if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "No Phase 60 status for $RunId." }
$status = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
if ($status.runId -ne $RunId -or $status.sid -ne '2') { throw 'Unexpected Phase 60 status identity.' }
$ownerFile = Join-Path $state 'origin.lock'
$alive = $false
if (Test-Path -LiteralPath $ownerFile -PathType Leaf) {
    $owner = Get-Content -LiteralPath $ownerFile -Raw | ConvertFrom-Json
    if ($owner.runId -eq $RunId -and $owner.pid -eq $status.originPid) {
        $process = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$owner.pid)"
        $alive = [bool]($process -and $process.CommandLine -match 'pilot-runtime-60\.cjs' -and
            $process.CommandLine -match ('(?:^|\s)' + [regex]::Escape($RunId) + '(?:\s|$)'))
    }
}
$status | Add-Member -NotePropertyName originAlive -NotePropertyValue $alive
if ($VerifyStaging) {
    if (!$alive -or $status.mode -ne 'staging') { throw 'Verified Phase 60 staging origin is unavailable.' }
    & $node $runtime verify-staging staging $RunId
    if ($LASTEXITCODE -ne 0) { throw 'Phase 60 staging HTTP cutoff check failed.' }
    return
}
if ($Json) { $status | ConvertTo-Json -Depth 20; return }

$summary = if ($status.reconciliation) { $status.reconciliation } else { $status.qualification }
Write-Output "Phase 60 run $RunId | SID 2 | mode=$($status.mode) | originAlive=$alive"
if ($status.blocker) { Write-Output "Blocker $($status.blocker)" }
if ($summary) {
    Write-Output "Admitted $($summary.admitted) | worker-verified $($summary.qualified) | unresolved $($summary.unresolved)"
    Write-Output "Telemetry operations $($summary.telemetryOperations) | worker operations $($summary.workerOperations)"
    foreach ($receipt in $summary.results) {
        Write-Output "$($receipt.request_id) $($receipt.outcome) $($receipt.worker) qualified=$($receipt.qualified)"
    }
}
