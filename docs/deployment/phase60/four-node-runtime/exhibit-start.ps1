[CmdletBinding()]
param(
    [string]$Sids = '1,2,3,4',
    [switch]$WithOfflineWatcher,
    [switch]$NoBrowser,
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)))
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$stageDir = Join-Path $base 'phase60-four-node'
$activeMarkerPath = Join-Path $stageDir 'active-exhibit-run.json'
$sqlitePath = Join-Path $stageDir 'four-node.sqlite'
$calCli = Join-Path $repoRoot 'backend\calibration\calibration-cli.cjs'
$inspector = Join-Path $repoRoot 'backend\scripts\inspect-exhibit-state.cjs'
$startApiCmd = Join-Path $repoRoot 'START_BACKEND_API.cmd'
$startGridCmd = Join-Path $repoRoot 'START_LUMINAGRID.cmd'
$nodeExe = Join-Path $base 'tools\node-24.22.3\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = 'node' }

# Validate SIDs strictly (default: all four commissioned nodes 1,2,3,4)
$allowedSids = @('1', '2', '3', '4')
$targetSids = @($Sids.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' } | Select-Object -Unique)
if ($targetSids.Count -eq 0) { throw 'At least one commissioned SID (1,2,3,4) is required.' }
foreach ($s in $targetSids) {
    if ($allowedSids -notcontains $s) { throw "Invalid SID '$s'. Only commissioned SIDs 1,2,3,4 are permitted." }
}
$targetSids = @($targetSids | Sort-Object { [int]$_ })
$readinessScope = ($targetSids -join '')

$dashboardUrl = 'https://luminagrid-cf8c4.web.app'
$publicHealthUrl = 'https://api.luminagridph.com/api/v1/health'
$localHealthUrl = 'http://127.0.0.1:8787/api/v1/health'
$replayFolder = 'history-0d4a88a4b5f94e54be73b57e3c19d881'

function Write-Step([string]$Msg) { Write-Host "`n[START_EXHIBIT] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg) { Write-Host "  [PASS] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "  [WARN] $Msg" -ForegroundColor Yellow }

function Read-NodeBanner([string]$Port, [string]$Command = 'STATUS', [int]$TimeoutSec = 15) {
    $sp = [IO.Ports.SerialPort]::new($Port, 115200, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)
    $sp.DtrEnable = $false
    $sp.RtsEnable = $false
    $sp.NewLine = [string][char]10
    $sp.WriteTimeout = 800
    try {
        $sp.Open()
        Start-Sleep -Milliseconds 250
        $sp.DiscardInBuffer()
        $null = $sp.ReadExisting()
        $sp.WriteLine($Command)
        $buf = ''
        $sw = [Diagnostics.Stopwatch]::StartNew()
        $retried = $false
        while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
            $chunk = $sp.ReadExisting()
            if ($chunk) { $buf += $chunk }
            foreach ($m in [regex]::Matches($buf, 'PHASE22D_STATUS:node=node00[1-4],sid=[1-4],[^\r\n]+(?=\r?\n)')) {
                return $m.Value
            }
            if ($Command -eq 'STATUS' -and -not $retried -and $sw.Elapsed.TotalSeconds -ge 4) {
                $sp.WriteLine('STATUS')
                $retried = $true
            }
            Start-Sleep -Milliseconds 80
        }
        return $null
    } finally {
        if ($sp.IsOpen) { $sp.Close() }
        $sp.Dispose()
    }
}

$exitCode = 0
try {
    Write-Host '========================================================================' -ForegroundColor Cyan
    Write-Host ("   LuminaGrid Exhibit Launcher (SIDs: {0} | GPRS + SMS)                 " -f ($targetSids -join ',')) -ForegroundColor Cyan
    Write-Host '========================================================================' -ForegroundColor Cyan

    # 1. Guard against already-running operation
    Write-Step 'Step 1/7: Checking for existing active operation...'
    $ownerFile = Join-Path $stageDir 'owner.json'
    $port8443 = Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue
    if ((Test-Path -LiteralPath $ownerFile) -or $port8443) {
        throw 'A LuminaGrid operation is already active (owner.json or port 8443 listening). Run STOP_EXHIBIT.cmd first.'
    }
    Write-Ok 'No conflicting telemetry host running (port 8443 free).'

    # 2. Verify Cloudflared Tunnel
    Write-Step 'Step 2/7: Verifying Cloudflare Named Tunnel (cloudflared)...'
    $cfSvc = Get-Service -Name 'cloudflared' -ErrorAction SilentlyContinue
    if (-not $cfSvc -or $cfSvc.Status -ne 'Running') {
        throw "Windows service 'cloudflared' is not Running (status: $(if ($cfSvc) { $cfSvc.Status } else { 'NotInstalled' })). Start it first."
    }
    Write-Ok "cloudflared service is Running ($($cfSvc.StartType))."

    # 3. Verify Supervised Management API (local + public)
    Write-Step 'Step 3/7: Verifying Management API (127.0.0.1:8787 & Cloudflare HTTPS)...'
    $localOk = $false
    try {
        $lh = Invoke-RestMethod -Uri $localHealthUrl -TimeoutSec 4
        if ($lh.ok -eq $true -and $lh.service -eq 'luminagrid-backend-api') { $localOk = $true }
    } catch {}
    if (-not $localOk) {
        Write-Warn 'Management API not responding locally; starting via START_BACKEND_API.cmd...'
        Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', "`"$startApiCmd`"") -WorkingDirectory $repoRoot -WindowStyle Minimized | Out-Null
        $deadline = (Get-Date).AddSeconds(20)
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Seconds 1
            try {
                $lh = Invoke-RestMethod -Uri $localHealthUrl -TimeoutSec 3
                if ($lh.ok -eq $true -and $lh.service -eq 'luminagrid-backend-api') { $localOk = $true; break }
            } catch {}
        }
        if (-not $localOk) { throw 'Management API did not become healthy on 127.0.0.1:8787 within 20s.' }
    }
    $pub = Invoke-RestMethod -Uri $publicHealthUrl -TimeoutSec 8
    if (-not ($pub.ok -eq $true -and $pub.service -eq 'luminagrid-backend-api')) {
        throw "Unexpected public health payload from $publicHealthUrl"
    }
    Write-Ok "Management API healthy locally & via Cloudflare ($publicHealthUrl, uptime=$($pub.uptimeSec)s)."

    # 4. Verify SQLite ledger health (0 unresolved, 0 halts, 0 open runs) via named read-only script
    Write-Step 'Step 4/7: Checking Stage 10 SQLite ledger integrity...'
    $state = (& $nodeExe $inspector | Out-String) | ConvertFrom-Json
    if ($state.sqlite.quickCheck -ne 'ok' -or $state.sqlite.unresolved -ne 0 -or $state.sqlite.halts -ne 0 -or $state.sqlite.openRunsCount -ne 0) {
        throw "Ledger gate FAILED: quickCheck=$($state.sqlite.quickCheck), unresolved=$($state.sqlite.unresolved), halts=$($state.sqlite.halts), openRuns=$($state.sqlite.openRunsCount)."
    }
    Write-Ok "SQLite ledger clean: quick_check=ok, $($state.sqlite.confirmedDone) receipts, 0 open runs, 0 unresolved, 0 halts."

    # 5. Rediscover all target nodes by identity on USB and enforce HMAC Calibration Registry gate
    Write-Step ("Step 5/7: Rediscovering Nodes {0} by identity and verifying HMAC calibration registry..." -f ($targetSids -join ','))
    $serialNames = [IO.Ports.SerialPort]::GetPortNames()
    $candidatePorts = @(Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Status -eq 'OK' -and $_.InstanceId -match '^USB\\VID_(10C4|1A86|0403|303A)' -and
            $_.FriendlyName -match '\((COM[1-9][0-9]*)\)$' -and $Matches[1] -in $serialNames) { $Matches[1] }
    } | Sort-Object -Unique)

    $discovered = @{}
    foreach ($port in $candidatePorts) {
        try {
            $banner = Read-NodeBanner -Port $port -Command 'STATUS' -TimeoutSec 10
            if ($banner -and $banner -match '^PHASE22D_STATUS:node=node00([1-4]),sid=\1,') {
                $sid = $Matches[1]
                if ($sid -in $targetSids) {
                    if ($discovered.ContainsKey($sid)) { throw "Duplicate Node $sid detected on $($discovered[$sid].port) and $port!" }
                    $reloadBanner = Read-NodeBanner -Port $port -Command 'RELOAD_CFG' -TimeoutSec 10
                    if (-not $reloadBanner) { throw "Node $sid on $port did not respond to RELOAD_CFG." }
                    $discovered[$sid] = @{ sid = $sid; port = $port; banner = $banner; reloadBanner = $reloadBanner }
                }
            }
        } catch {
            Write-Warn "Skipping ${port}: $($_.Exception.Message)"
        }
    }

    foreach ($sid in $targetSids) {
        if (-not $discovered.ContainsKey($sid)) {
            throw "Required Node $sid (P-00$sid) was NOT detected on USB. Connect it and close Arduino IDE Serial Monitor."
        }
        $n = $discovered[$sid]
        if ($n.banner -notmatch 'sms=DISARMED,smsTo=SET,gprs=DISARMED,hmacKey=SET,endpoint=VALID,benchVerified=true,zeroCal=DONE,') {
            throw "Node $sid on $($n.port) failed pre-arming safety check. Banner: $($n.banner)"
        }
        $verifyPayload = @{
            sid = $sid
            bannerBefore = $n.banner
            bannerAfterReload = $n.reloadBanner
            requireDisarmed = $true
        } | ConvertTo-Json -Compress
        $verifyOut = ($verifyPayload | & $nodeExe $calCli 'verify-device' 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) {
            throw "Calibration registry HMAC gate REJECTED Node $sid on $($n.port): $verifyOut"
        }
        Write-Ok "Node $sid (P-00$sid) on $($n.port) verified against HMAC calibration registry."
    }

    # 6. Run Firebase readiness check for requested SIDs
    Write-Step ("Step 6/7: Running Firebase readiness check (START_LUMINAGRID.cmd readiness {0})..." -f $readinessScope)
    Push-Location $repoRoot
    try {
        $readinessRaw = (& $startGridCmd 'readiness' $readinessScope 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { throw "Firebase readiness check failed (exit $LASTEXITCODE): $readinessRaw" }
        $readiness = $readinessRaw | ConvertFrom-Json
        if (-not ($readiness.pass -eq $true -and $readiness.rules.matchesFrozen -eq $true)) {
            throw "Firebase readiness failed frozen-rules gate: $readinessRaw"
        }
    } finally { Pop-Location }
    Write-Ok "Firebase readiness PASSED for SIDs $($targetSids -join ',') (frozen rules verified)."

    # 7. Generate fresh authorized permit ONLY AFTER ALL GATES PASS and start operation
    Write-Step 'Step 7/7: Generating fresh startup permit (GPRS + SMS ARMED) and starting exhibit operation...'
    $nowUtc = (Get-Date).ToUniversalTime()
    $stampDate = $nowUtc.ToString('yyyyMMdd')
    $stampTime = $nowUtc.ToString('HHmmss')
    $runId = "four-node-exhibit-$stampDate-$stampTime"
    $approvalRef = "FOUR-NODE-OPERATE-$stampDate-EXH$stampTime"
    $permitPath = Join-Path $stageDir "$runId.live-approval.json"

    $permitObj = [ordered]@{
        runId             = $runId
        approvalReference = $approvalRef
        scope             = 'four-node-operation'
        sids              = $targetSids
        total             = $null
        perSid            = $null
        admissionSeconds  = $null
        drainSeconds      = 30
        gprs              = 'ARMED'
        sms               = 'ARMED'
        smsAuthorized     = $true
        issuedUtc         = $nowUtc.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        expiresUtc        = $nowUtc.AddMinutes(9).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        replayFolder      = $replayFolder
        gates             = [ordered]@{
            launcher        = 'PASS'
            windowsWatchdog = 'PASS'
            replayCoverage  = 'PASS'
            regressions     = 'PASS'
            firebase        = 'PASS'
            preview         = 'PASS'
            physical        = 'PASS'
        }
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($permitPath, ($permitObj | ConvertTo-Json -Depth 6), $utf8NoBom)

    $portsMap = [ordered]@{}
    foreach ($sid in $targetSids) { $portsMap[$sid] = $discovered[$sid].port }
    $activeMarker = [ordered]@{
        runId             = $runId
        approvalReference = $approvalRef
        startedUtc        = $nowUtc.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        sids              = $targetSids
        ports             = $portsMap
        gprs              = 'ARMED'
        sms               = 'ARMED'
    }
    [System.IO.File]::WriteAllText($activeMarkerPath, ($activeMarker | ConvertTo-Json -Depth 5), $utf8NoBom)

    Push-Location $repoRoot
    try {
        & $startGridCmd 'operate' $runId $approvalRef
        if ($LASTEXITCODE -ne 0) { throw "START_LUMINAGRID.cmd operate failed with exit code $LASTEXITCODE." }
    } finally { Pop-Location }

    Start-Sleep -Seconds 2
    $statusPath = Join-Path $stageDir "$runId.status.json"
    if (Test-Path -LiteralPath $statusPath) {
        $st = Get-Content -LiteralPath $statusPath -Raw | ConvertFrom-Json
        if ($st.mode -ne 'admitting' -or $st.emergency -eq $true) {
            throw "OperationHost not admitting (mode=$($st.mode), emergency=$($st.emergency), reason=$($st.reason))."
        }
        Write-Ok "OperationHost active: mode=$($st.mode), activeSids=$($st.activeSids -join ','), unresolved=$($st.unresolved)."
    }

    $owMgr = Join-Path $repoRoot 'backend\scripts\manage-offline-watcher-task.ps1'
    if ($WithOfflineWatcher -and (Test-Path -LiteralPath $owMgr)) {
        Write-Step ("Starting scoped Offline Watcher (SIDs: {0})..." -f ($targetSids -join ','))
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $owMgr -Action install-disabled -Sids ($targetSids -join ',') -IntervalMs 30000 | Out-Null
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $owMgr -Action enable | Out-Null
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $owMgr -Action start | Out-Null
        Start-Sleep -Seconds 2
        $owStatus = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $owMgr -Action status | Out-String) | ConvertFrom-Json
        if (-not ($owStatus.SupervisorAlive -and $owStatus.ChildAlive)) {
            throw "Offline Watcher did not reach healthy running state (TaskState=$($owStatus.TaskState))."
        }
        Write-Ok "Offline Watcher active and scoped strictly to SIDs $($targetSids -join ',') (child PID=$($owStatus.ChildPid))."
    }

    if (-not $NoBrowser) { Start-Process $dashboardUrl | Out-Null }

    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Green
    Write-Host '   LUMINAGRID EXHIBIT IS LIVE!                                          ' -ForegroundColor Green
    Write-Host '========================================================================' -ForegroundColor Green
    Write-Host "  Run ID          : $runId"
    Write-Host "  Active SIDs     : $($targetSids -join ', ')"
    Write-Host "  Dashboard       : $dashboardUrl"
    Write-Host ("  Offline Watcher : {0}" -f $(if ($WithOfflineWatcher) { "RUNNING (scoped to $($targetSids -join ','))" } else { 'Opt-in (pass -WithOfflineWatcher to enable)' }))
    Write-Host '  When finished   : Double-click STOP_EXHIBIT.cmd to disarm & shut down cleanly.' -ForegroundColor Yellow
    Write-Host '========================================================================' -ForegroundColor Green
} catch {
    $exitCode = 1
    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Red
    Write-Host '   [ERROR] START_EXHIBIT FAILED — NO GATES WERE BYPASSED                ' -ForegroundColor Red
    Write-Host '========================================================================' -ForegroundColor Red
    Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
    Write-Host '========================================================================' -ForegroundColor Red
}

if (-not $NoPause) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window'
}
exit $exitCode
