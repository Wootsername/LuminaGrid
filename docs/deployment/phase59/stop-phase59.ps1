[CmdletBinding()]
param(
    [string]$RunId = '',
    [switch]$NoWait,
    [ValidateRange(5, 180)][int]$WaitTimeoutSec = 75
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'phase59-lib.ps1')
$paths = Get-LuminaGridPaths

if (-not $NoWait) {
    Write-Host '======================================================================' -ForegroundColor Cyan
    Write-Host '  LuminaGrid Node 1 (P-001) - Safe Autonomous Shutdown (Phase 59)' -ForegroundColor Cyan
    Write-Host '======================================================================' -ForegroundColor Cyan
}

$active = $null
if ([string]::IsNullOrWhiteSpace($RunId)) {
    $active = Get-ActivePhase59Session -Paths $paths
    if (-not $active.Active) {
        $procs = Get-RunningLuminaGridProcesses
        if ($procs.LiveCount -eq 0 -and -not $procs.Port8443IsGateway) {
            if (Test-Path -LiteralPath $paths.ActiveSessionFile -PathType Leaf) {
                Remove-Item -LiteralPath $paths.ActiveSessionFile -Force -ErrorAction SilentlyContinue
            }
            $ledger = Get-LedgerReadOnlySummary -Paths $paths
            $stgMsg = if ($procs.Port8443IsStaging) { "Running (PID=$($procs.Port8443Pid))" } else { 'Not running (will auto-start on START_LUMINAGRID)' }
            $pubMsg = 'Skipped (staging not running)'
            if ($procs.Port8443IsStaging) {
                $pub = Test-StagingPublicRoute -TimeoutSec 6
                $pubMsg = $pub.Reason
            }
            Write-Host ''
            Write-Host '[STOPPED] LuminaGrid Node 1 is already stopped (no active production session).' -ForegroundColor Green
            Write-Host "  Live production workers : 0"
            Write-Host "  Staging origin          : $stgMsg"
            Write-Host "  Public telemetry route  : $pubMsg"
            if ($ledger.Ok) {
                Write-Host "  Unresolved receipts     : $($ledger.UnresolvedCount)"
            }
            if ($ledger.Ok -and $ledger.UnresolvedCount -gt 0) {
                Write-Host '[ACTION REQUIRED] Unresolved receipts exist in SQLite ledger. Inspect before restarting.' -ForegroundColor Red
                exit 1
            }
            exit 0
        }
        $pids = ($procs.LiveProcesses | ForEach-Object { $_.ProcessId }) -join ', '
        Write-Host "[ACTION REQUIRED] No active Phase 59 session metadata found, but live LuminaGrid worker processes exist (PIDs: $pids)." -ForegroundColor Red
        Write-Host '  Refusing to terminate unknown processes automatically. Inspect running Node processes manually.' -ForegroundColor Red
        exit 1
    }
    $RunId = $active.RunId
    Write-Host "Discovered active session: $RunId"
} else {
    if ($RunId -notmatch '^[a-z0-9-]{8,64}$') {
        Write-Host "[ACTION REQUIRED] Invalid RunId format: $RunId" -ForegroundColor Red
        exit 1
    }
}

$directory = Join-Path $paths.Phase59Dir $RunId
$lease = Join-Path $directory 'lease.json'
if (-not (Test-Path -LiteralPath $lease -PathType Leaf)) {
    Write-Host "[ACTION REQUIRED] No issued Phase 59 lease found for $RunId." -ForegroundColor Red
    exit 1
}
if ((Get-Content -LiteralPath $lease -Raw | ConvertFrom-Json).runId -cne $RunId) {
    Write-Host '[ACTION REQUIRED] Phase 59 lease identity differs from the requested run.' -ForegroundColor Red
    exit 1
}

$marker = "$lease.stop"
try {
    $bytes = [Text.Encoding]::UTF8.GetBytes('{"reason":"operator_stop"}')
    $stream = [IO.File]::Open($marker, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
} catch [IO.IOException] {
    if (-not (Test-Path -LiteralPath $marker)) { throw }
}

if ($NoWait) {
    Write-Output "Stop requested for $RunId. Inspect closeout.json and supervisor-result.json in $directory for verified shutdown."
    exit 0
}

Write-Host "Stop signal written for $RunId."
Write-Host 'Waiting for active modem settle, GPRS/SMS disarm, worker drain, receipt reconciliation, and staging restore...'

$closeoutPath = Join-Path $directory 'closeout.json'
$supResultPath = Join-Path $directory 'supervisor-result.json'
$receiptPath = Join-Path $directory 'receipt-closeout.json'
$supPidToWatch = if ($active -and $active.SupervisorPid -gt 0) { [int]$active.SupervisorPid } else { 0 }
if ($supPidToWatch -eq 0 -and (Test-Path -LiteralPath $paths.ActiveSessionFile -PathType Leaf)) {
    try {
        $meta = Get-Content -LiteralPath $paths.ActiveSessionFile -Raw | ConvertFrom-Json
        if ($meta.runId -ceq $RunId -and $meta.supervisorPid) { $supPidToWatch = [int]$meta.supervisorPid }
    } catch {}
}
$deadline = [DateTimeOffset]::UtcNow.AddSeconds($WaitTimeoutSec)
$done = $false

while ([DateTimeOffset]::UtcNow -lt $deadline) {
    $hasClose = Test-Path -LiteralPath $closeoutPath -PathType Leaf
    $hasSup = Test-Path -LiteralPath $supResultPath -PathType Leaf
    $supRunning = $false
    if ($supPidToWatch -gt 0) {
        try { $null = Get-Process -Id $supPidToWatch -ErrorAction Stop; $supRunning = $true } catch {}
    }
    if ($hasClose -and $hasSup -and -not $supRunning) {
        Start-Sleep -Milliseconds 300
        $done = $true
        break
    }
    Start-Sleep -Milliseconds 500
}

$issues = [Collections.Generic.List[string]]::new()
$closeout = $null
$supResult = $null
$receipt = $null

if (Test-Path -LiteralPath $closeoutPath -PathType Leaf) {
    try { $closeout = Get-Content -LiteralPath $closeoutPath -Raw | ConvertFrom-Json } catch { $issues.Add('Could not parse closeout.json.') }
} else {
    $issues.Add("Timed out waiting for closeout.json after ${WaitTimeoutSec}s.")
}
if (Test-Path -LiteralPath $supResultPath -PathType Leaf) {
    try { $supResult = Get-Content -LiteralPath $supResultPath -Raw | ConvertFrom-Json } catch { $issues.Add('Could not parse supervisor-result.json.') }
} else {
    $issues.Add("Timed out waiting for supervisor-result.json after ${WaitTimeoutSec}s.")
}
if (Test-Path -LiteralPath $receiptPath -PathType Leaf) {
    try { $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json } catch {}
}

$cf = Find-CloudflaredReadiness -WaitSeconds 5
$stg = Ensure-StandardUserStaging -Paths $paths
$procs = Get-RunningLuminaGridProcesses
$ledger = Get-LedgerReadOnlySummary -Paths $paths

$gprsOk = ($supResult -and $supResult.gprsDisarmVerified -eq $true) -and ($closeout -and $closeout.gprsDisarmVerified -eq $true)
$smsOk = ($supResult -and $supResult.smsDisarmVerified -eq $true) -and ($closeout -and $closeout.smsDisarmVerified -eq $true)
$workersStopped = ($procs.LiveCount -eq 0) -and ($closeout -and [int]$closeout.liveChildren -eq 0)
$unresolvedCount = if ($ledger.Ok) { $ledger.UnresolvedCount } else { -1 }

if (-not $gprsOk) { $issues.Add('GPRS disarm was not verified.') }
if (-not $smsOk) { $issues.Add('SMS disarm was not verified.') }
if (-not $workersStopped) { $issues.Add("Live worker processes remain (liveCount=$($procs.LiveCount)).") }
if ($unresolvedCount -ne 0) { $issues.Add("Unresolved receipts count is $unresolvedCount (expected 0).") }
if ($closeout -and $closeout.reconciliationError -eq $true) { $issues.Add('Watchdog reported a reconciliation error.') }
if (-not $cf.Ok) { $issues.Add("Cloudflare tunnel check: $($cf.Reason)") }
if (-not $stg.Ok) { $issues.Add("Staging restoration check: $($stg.Reason)") }
if ($supResult -and -not [string]::IsNullOrWhiteSpace([string]$supResult.error)) {
    $issues.Add("Supervisor recorded closeout error: $($supResult.error)")
}

Write-Host ''
Write-Host 'Shutdown Verification Summary:' -ForegroundColor Cyan
Write-Host "  Run ID                  : $RunId"
Write-Host "  GPRS disarmed           : $(if ($gprsOk) { 'YES (verified)' } else { 'NO - CHECK REQUIRED' })"
Write-Host "  SMS disarmed            : $(if ($smsOk) { 'YES (verified)' } else { 'NO - CHECK REQUIRED' })"
Write-Host "  Workers stopped         : $(if ($workersStopped) { 'YES (0 live workers)' } else { 'NO' })"
Write-Host "  Unresolved operations   : $(if ($unresolvedCount -eq 0) { '0 (clean)' } else { $unresolvedCount })"
Write-Host "  Staging restored        : $(if ($stg.Ok) { "YES (PID=$($stg.StagingPid), HTTP 403 verified)" } else { "NO ($($stg.Reason))" })"
Write-Host "  Cloudflare readiness    : $(if ($cf.Ok) { "$($cf.Url) (readyConnections=$($cf.ReadyConnections))" } else { "UNREADY ($($cf.Reason))" })"
if ($receipt) {
    Write-Host "  Session receipts        : admitted=$($receipt.admitted) confirmed=$($receipt.confirmed) done=$($receipt.done) unresolved=$($receipt.unresolved)"
}
Write-Host "  Evidence directory      : $directory"

if ($issues.Count -gt 0) {
    Write-Host ''
    Write-Host '[ACTION REQUIRED] Shutdown finished with warnings/errors:' -ForegroundColor Red
    foreach ($msg in $issues) { Write-Host "  - $msg" -ForegroundColor Red }
    exit 1
}

Write-Host ''
Write-Host '[STOPPED] LuminaGrid Node 1 shut down cleanly and staging HTTP 403 is restored.' -ForegroundColor Green
exit 0
