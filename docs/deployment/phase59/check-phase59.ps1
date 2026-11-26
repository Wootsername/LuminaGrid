[CmdletBinding()]
param(
    [switch]$Json
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'phase59-lib.ps1')
$paths = Get-LuminaGridPaths

function Test-HealthFileFresh([string]$Path, [int]$MaxAgeSec = 10) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    try {
        $age = ([DateTime]::UtcNow - [IO.File]::GetLastWriteTimeUtc($Path)).TotalSeconds
        return ($age -ge -2 -and $age -le $MaxAgeSec)
    } catch { return $false }
}

$actions = [Collections.Generic.List[string]]::new()

# 1. Runtime, firmware, manifest, and credentials (read-only)
$prereq = Test-Phase59IntegrityAndCreds -Paths $paths
if (-not $prereq.Ok) {
    foreach ($iss in $prereq.Issues) { $actions.Add($iss) }
}

# 2. Internet connectivity (read-only DNS + HEAD to Firebase Hosting over TLS 1.2)
$net = Test-InternetConnectivity -TimeoutSec 5
if (-not $net.Ok) { $actions.Add($net.Reason) }

# 3. Dynamic PID-verified Cloudflare readiness discovery (read-only)
$cf = Find-CloudflaredReadiness -WaitSeconds 0
if (-not $cf.Ok) { $actions.Add($cf.Reason) }

# 4. Active session and process discovery (read-only)
$active = Get-ActivePhase59Session -Paths $paths
$procs = Get-RunningLuminaGridProcesses

# 5. COM8 status (never opens COM8 while owned by active supervisor)
$com8 = Get-Com8Status -OwnedByActiveSession ([bool]$active.Active)
if (-not $com8.Present) {
    $actions.Add($com8.Reason)
} elseif (-not $active.Active -and -not $com8.Available) {
    $actions.Add($com8.Reason)
}

# 6. Staging / Production mode verification (strictly read-only, never starts/stops processes)
$mode = 'UNKNOWN'
$stagingLocalOk = $false
$stagingPublicOk = $null
$stagingDetail = ''

if ($active.Active -or $procs.Port8443IsGateway) {
    $mode = 'PRODUCTION LIVE'
    $stagingDetail = "Live production gateway active on 127.0.0.1:8443 (PID=$($procs.Port8443Pid))"
    if (-not $active.Active) {
        $actions.Add("Live production gateway/workers detected (PID=$($procs.Port8443Pid)) without an active Phase 59 supervisor session.")
    }
} elseif ($procs.LiveCount -gt 0) {
    $mode = 'CONFLICT'
    $stagingDetail = "Unexpected live worker process count=$($procs.LiveCount) without an active session."
    $actions.Add($stagingDetail)
} elseif ($procs.ListenerCount -eq 1 -and $procs.Port8443IsStaging) {
    $mode = 'STAGING'
    if (-not $procs.CanControl8443) {
        $stagingDetail = "Staging PID $($procs.Port8443Pid) is running elevated (Administrator)."
        $actions.Add("Staging PID $($procs.Port8443Pid) is running as Administrator. Stop PID $($procs.Port8443Pid) in Administrator PowerShell so standard-user START_LUMINAGRID.cmd can manage it.")
    } else {
        try {
            $pv = Invoke-RestMethod 'http://127.0.0.1:8443/v1/preview/node001' -TimeoutSec 3 -ErrorAction Stop
            $stagingLocalOk = ($pv.firebase_written -eq $false)
        } catch { $stagingLocalOk = $false }
        if (-not $stagingLocalOk) {
            $stagingDetail = "Staging PID $($procs.Port8443Pid) failed local preview check."
            $actions.Add('Local staging origin on 127.0.0.1:8443 did not report firebase_written=false.')
        } elseif ($net.Ok -and $cf.Ok) {
            $pub = Test-StagingPublicRoute -TimeoutSec 6
            $stagingPublicOk = $pub.Ok
            if ($pub.Ok) {
                $stagingDetail = "Staging active (PID=$($procs.Port8443Pid)); local preview OK; public HTTP 403 staging_telemetry_disabled verified."
            } else {
                $stagingDetail = "Staging local OK (PID=$($procs.Port8443Pid)), but public route failed: $($pub.Reason)"
                $actions.Add($pub.Reason)
            }
        } else {
            $stagingDetail = "Staging local OK (PID=$($procs.Port8443Pid)); public check skipped because internet/Cloudflare is unready."
        }
        if ($procs.Port8443UsesTemp) {
            $stagingDetail += ' [Note: staging process uses legacy Temp node.exe; will migrate on next start]'
        }
    }
} elseif ($procs.ListenerCount -eq 0) {
    $mode = 'STAGING STOPPED'
    $stagingDetail = 'No listener on 127.0.0.1:8443 (normal after reboot; START_LUMINAGRID.cmd will auto-start hidden staging).'
} else {
    $mode = 'CONFLICT'
    $stagingDetail = "Port 127.0.0.1:8443 occupied by non-LuminaGrid listener (PID=$($procs.Port8443Pid), count=$($procs.ListenerCount))."
    $actions.Add($stagingDetail)
}

# 7. Read-only SQLite ledger summary (unresolved receipts & latest committed telemetry)
$ledger = Get-LedgerReadOnlySummary -Paths $paths
if (-not $ledger.Ok) {
    $actions.Add("Unable to inspect SQLite ledger: $($ledger.Reason)")
} elseif ($ledger.UnresolvedCount -gt 0 -and -not $active.Active) {
    $actions.Add("SQLite ledger has $($ledger.UnresolvedCount) unresolved delivery/receipt record(s) while no session is active.")
}

# 8. Worker health & session metrics
$workerHealth = 'Stopped (0 live workers)'
$sessionState = 'NONE'
$commits = 0
$consecutiveFailures = 0
$maxConsecutiveFailures = 3
$totalRecoverableFailures = 0
$lastCommitUtc = if ($ledger.Ok) { $ledger.LatestTimestampUtc } else { $null }
$lastReadingId = if ($ledger.Ok) { $ledger.LatestReadingId } else { $null }
$elapsedSec = $null

if ($active.Active) {
    $st = $active.Status
    $sessionState = if ($st -and $st.state) { [string]$st.state } else { 'STARTING' }
    if ($st) {
        if ($null -ne $st.commits) { $commits = [int]$st.commits }
        if ($null -ne $st.consecutiveFailures) { $consecutiveFailures = [int]$st.consecutiveFailures }
        if ($null -ne $st.maxConsecutiveFailures) { $maxConsecutiveFailures = [int]$st.maxConsecutiveFailures }
        if ($null -ne $st.totalRecoverableFailures) { $totalRecoverableFailures = [int]$st.totalRecoverableFailures }
        if ($st.lastCommitUtc) { $lastCommitUtc = [string]$st.lastCommitUtc }
        if ($st.lastReadingId) { $lastReadingId = [string]$st.lastReadingId }
        if ($st.startedUtc) {
            try { $elapsedSec = [Math]::Round(([DateTimeOffset]::UtcNow - [DateTimeOffset]::Parse($st.startedUtc)).TotalSeconds, 0) } catch {}
        }
    }
    $dir = $active.Directory
    $supFresh = Test-HealthFileFresh (Join-Path $dir 'supervisor.health') 18
    $wdFresh = Test-HealthFileFresh (Join-Path $dir 'watchdog.health') 10
    $gwFresh = Test-HealthFileFresh (Join-Path $dir 'gateway.health') 10
    $wkFresh = Test-HealthFileFresh (Join-Path $dir 'workers.health') 10
    if ($sessionState -eq 'STARTING' -and -not (Test-Path -LiteralPath (Join-Path $dir 'lease.json'))) {
        $workerHealth = 'Preflight in progress (workers launch after NTP sync & 20s quiet interval)'
    } elseif ($sessionState -eq 'STOPPING') {
        $workerHealth = 'Draining and shutting down...'
    } else {
        $parts = @(
            "supervisor=$(if ($supFresh) {'OK'} else {'STALE'})",
            "watchdog=$(if ($wdFresh) {'OK'} else {'STALE'})",
            "gateway=$(if ($gwFresh) {'OK'} else {'STALE'})",
            "workers=$(if ($wkFresh) {'OK'} else {'STALE'})"
        )
        $workerHealth = $parts -join ', '
        if (-not ($supFresh -and $wdFresh -and $gwFresh -and $wkFresh)) {
            $actions.Add("Active session health check degraded: $workerHealth")
        }
    }
} elseif ($active.Stale) {
    $actions.Add("Previous session $($active.RunId) exited without closeout.json. Run STOP_LUMINAGRID.cmd or inspect $($active.Directory).")
}

# 9. Compute overall state: ONLINE | RECOVERING | STARTING | READY | STOPPED | ACTION REQUIRED
$overall = 'ACTION REQUIRED'
if ($actions.Count -gt 0) {
    $overall = 'ACTION REQUIRED'
} elseif ($active.Active) {
    switch ($sessionState) {
        'ONLINE'     { $overall = 'ONLINE' }
        'RECOVERING' { $overall = 'RECOVERING' }
        'STOPPING'   { $overall = 'STOPPED' }
        default      { $overall = 'STARTING' }
    }
} else {
    if ($mode -eq 'STAGING' -and $stagingLocalOk -and $stagingPublicOk -eq $true) {
        $overall = 'READY'
    } else {
        $overall = 'STOPPED'
    }
}

$report = [ordered]@{
    overallState             = $overall
    checkedUtc               = [DateTimeOffset]::UtcNow.ToString('o')
    internet                 = @{ ok = $net.Ok; httpCode = $net.HttpCode; reason = $net.Reason }
    cloudflare               = @{
        ok               = $cf.Ok
        serviceState     = $cf.ServiceState
        pid              = $cf.Pid
        port             = $cf.Port
        url              = $cf.Url
        readyConnections = $cf.ReadyConnections
        connectorId      = $cf.ConnectorId
        reason           = $cf.Reason
    }
    mode                     = $mode
    staging                  = @{
        localOk  = $stagingLocalOk
        publicOk = $stagingPublicOk
        pid      = $procs.Port8443Pid
        detail   = $stagingDetail
    }
    activeSession            = @{
        active       = $active.Active
        runId        = $active.RunId
        state        = $sessionState
        elapsedSec   = $elapsedSec
        commits      = $commits
    }
    com8                     = @{
        state             = $com8.State
        present           = $com8.Present
        available         = $com8.Available
        ownedBySupervisor = $com8.OwnedBySupervisor
        reason            = $com8.Reason
    }
    telemetry                = @{
        latestTimestampUtc       = $lastCommitUtc
        latestReadingId          = $lastReadingId
        sessionCommits           = $commits
        consecutiveFailures      = $consecutiveFailures
        maxConsecutiveFailures   = $maxConsecutiveFailures
        totalRecoverableFailures = $totalRecoverableFailures
    }
    outstandingDeliveries    = @{
        ledgerOk        = $ledger.Ok
        unresolvedCount = $ledger.UnresolvedCount
    }
    workerHealth             = $workerHealth
    runtimeAndCredentials    = @{
        ok          = $prereq.Ok
        nodePath    = $paths.NodeExe
        nodeVersion = $prereq.NodeCheck.Version
        issues      = $prereq.Issues
    }
    actionsRequired          = @($actions)
}

if ($Json) {
    Write-Output ($report | ConvertTo-Json -Depth 10)
    exit $(if ($overall -eq 'ACTION REQUIRED') { 1 } else { 0 })
}

$color = switch ($overall) {
    'ONLINE'          { 'Green' }
    'READY'           { 'Green' }
    'STARTING'        { 'Yellow' }
    'RECOVERING'      { 'Yellow' }
    'STOPPED'         { 'Cyan' }
    default           { 'Red' }
}

Write-Host '======================================================================' -ForegroundColor Cyan
Write-Host '  LuminaGrid Node 1 (P-001) - Read-Only System Status Check' -ForegroundColor Cyan
Write-Host '======================================================================' -ForegroundColor Cyan
Write-Host ("  OVERALL STATUS          : {0}" -f $overall) -ForegroundColor $color
Write-Host '----------------------------------------------------------------------'
Write-Host ("  Internet connectivity   : {0}" -f $(if ($net.Ok) { "CONNECTED (TLS 1.2 HTTP $($net.HttpCode))" } else { "OFFLINE ($($net.Reason))" }))
Write-Host ("  Cloudflare tunnel       : {0}" -f $(if ($cf.Ok) { "READY at $($cf.Url) (PID=$($cf.Pid), readyConnections=$($cf.ReadyConnections))" } else { "UNREADY ($($cf.Reason))" }))
Write-Host ("  Current mode            : {0}" -f $mode)
Write-Host ("  Staging / origin detail : {0}" -f $stagingDetail)
if ($active.Active) {
    $elStr = if ($null -ne $elapsedSec) { "${elapsedSec}s / 1800s" } else { 'n/a' }
    Write-Host ("  Active session          : {0} (state={1}, elapsed={2})" -f $active.RunId, $sessionState, $elStr)
} else {
    Write-Host '  Active session          : None'
}
Write-Host ("  COM8 hardware           : {0} ({1})" -f $com8.State, $com8.Reason)
Write-Host ("  Latest telemetry (UTC)  : {0}" -f $(if ($lastCommitUtc) { "$lastCommitUtc (rid=$lastReadingId)" } else { 'None recorded' }))
Write-Host ("  Session commits         : {0} / 40" -f $commits)
Write-Host ("  Consecutive failures    : {0} / {1} (total recoverable this session: {2})" -f $consecutiveFailures, $maxConsecutiveFailures, $totalRecoverableFailures)
Write-Host ("  Outstanding deliveries  : {0}" -f $(if ($ledger.Ok) { "$($ledger.UnresolvedCount) unresolved" } else { "UNKNOWN ($($ledger.Reason))" }))
Write-Host ("  Worker health           : {0}" -f $workerHealth)
Write-Host ("  Runtime & credentials   : {0}" -f $(if ($prereq.Ok) { "OK (Node $($prereq.NodeCheck.Version) persistent, Phase 49 & creds verified)" } else { 'FAILED (see actions below)' }))

if ($actions.Count -gt 0) {
    Write-Host ''
    Write-Host 'ACTION REQUIRED:' -ForegroundColor Red
    foreach ($a in $actions) { Write-Host "  - $a" -ForegroundColor Red }
    exit 1
}

Write-Host ''
switch ($overall) {
    'READY'      { Write-Host 'System is READY. Double-click START_LUMINAGRID.cmd to begin autonomous monitoring.' -ForegroundColor Green }
    'STOPPED'    { Write-Host 'System is cleanly STOPPED. Double-click START_LUMINAGRID.cmd to auto-start staging and begin monitoring.' -ForegroundColor Cyan }
    'STARTING'   { Write-Host 'Startup is in progress. Keep the START_LUMINAGRID window open until ONLINE is confirmed.' -ForegroundColor Yellow }
    'ONLINE'     { Write-Host 'Node 1 is ONLINE and delivering verified production telemetry. Use STOP_LUMINAGRID.cmd when done.' -ForegroundColor Green }
    'RECOVERING' { Write-Host 'Node 1 is RECOVERING from a pre-HTTP transport timeout automatically. No action needed yet.' -ForegroundColor Yellow }
}
exit 0
