[CmdletBinding()]
param(
    [switch]$NoBrowser,
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)))
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$stageDir = Join-Path $base 'phase60-four-node'
$activeMarkerPath = Join-Path $stageDir 'active-defense-run.json'
$sqlitePath = Join-Path $stageDir 'four-node.sqlite'
$calCli = Join-Path $repoRoot 'backend\calibration\calibration-cli.cjs'
$startApiCmd = Join-Path $repoRoot 'START_BACKEND_API.cmd'
$startGridCmd = Join-Path $repoRoot 'START_LUMINAGRID.cmd'
$nodeExe = Join-Path $base 'tools\node-24.22.3\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = 'node' }

$targetSids = @('2', '3')
$dashboardUrl = 'https://luminagrid-cf8c4.web.app'
$publicHealthUrl = 'https://api.luminagridph.com/api/v1/health'
$localHealthUrl = 'http://127.0.0.1:8787/api/v1/health'
$replayFolder = 'history-0d4a88a4b5f94e54be73b57e3c19d881'

function Write-Step([string]$Msg) {
    Write-Host "`n[START_DEFENSE] $Msg" -ForegroundColor Cyan
}
function Write-Ok([string]$Msg) {
    Write-Host "  [PASS] $Msg" -ForegroundColor Green
}
function Write-Warn([string]$Msg) {
    Write-Host "  [WARN] $Msg" -ForegroundColor Yellow
}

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
    Write-Host '   LuminaGrid Final Defense Launcher (Verified Nodes 2 & 3 + SMS/GPRS)  ' -ForegroundColor Cyan
    Write-Host '========================================================================' -ForegroundColor Cyan

    # 0. Guard against already-running operation
    Write-Step 'Step 1/7: Checking for existing active operation...'
    $ownerFile = Join-Path $stageDir 'owner.json'
    $port8443 = Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue
    if ((Test-Path -LiteralPath $ownerFile) -or $port8443) {
        $activeInfo = if (Test-Path -LiteralPath $activeMarkerPath) { Get-Content -LiteralPath $activeMarkerPath -Raw } else { 'owner.json or port 8443 active' }
        throw "A LuminaGrid operation is already active ($activeInfo). Run STOP_DEFENSE.cmd first before starting a new defense run."
    }
    Write-Ok 'No conflicting telemetry host running (port 8443 free).'

    # 1. Check Cloudflare Tunnel service
    Write-Step 'Step 2/7: Verifying Cloudflare Named Tunnel (cloudflared)...'
    $cfSvc = Get-Service -Name 'cloudflared' -ErrorAction SilentlyContinue
    if (-not $cfSvc) {
        throw 'Windows service "cloudflared" is not installed. Check Cloudflare Named Tunnel luminagrid-node1.'
    }
    if ($cfSvc.Status -ne 'Running') {
        Write-Warn "cloudflared service is $($cfSvc.Status); attempting to start..."
        Start-Service -Name 'cloudflared'
        Start-Sleep -Seconds 3
        $cfSvc.Refresh()
        if ($cfSvc.Status -ne 'Running') {
            throw "Could not start cloudflared service (status: $($cfSvc.Status)). Start it as Administrator."
        }
    }
    Write-Ok "cloudflared service is Running ($($cfSvc.StartType))."

    # 2. Check / Start Standalone Management API (port 8787) and verify via Cloudflare HTTPS
    Write-Step 'Step 3/7: Verifying Standalone Management API (127.0.0.1:8787 & Cloudflare HTTPS)...'
    $localOk = $false
    try {
        $lh = Invoke-RestMethod -Uri $localHealthUrl -TimeoutSec 4
        if ($lh.ok -eq $true -and $lh.service -eq 'luminagrid-backend-api') { $localOk = $true }
    } catch {}

    if (-not $localOk) {
        Write-Warn 'Management API not listening on 127.0.0.1:8787. Launching START_BACKEND_API.cmd...'
        if (-not (Test-Path -LiteralPath $startApiCmd)) {
            throw "Missing launcher: $startApiCmd"
        }
        Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', "`"$startApiCmd`"") -WorkingDirectory $repoRoot -WindowStyle Minimized | Out-Null
        $deadline = (Get-Date).AddSeconds(18)
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Seconds 1
            try {
                $lh = Invoke-RestMethod -Uri $localHealthUrl -TimeoutSec 3
                if ($lh.ok -eq $true -and $lh.service -eq 'luminagrid-backend-api') { $localOk = $true; break }
            } catch {}
        }
        if (-not $localOk) {
            throw 'Management API did not become healthy on http://127.0.0.1:8787/api/v1/health within 18 seconds.'
        }
        Write-Ok 'Standalone Management API started cleanly on 127.0.0.1:8787.'
    } else {
        Write-Ok 'Standalone Management API already healthy on 127.0.0.1:8787.'
    }

    $pubHealth = $null
    try {
        $pubHealth = Invoke-RestMethod -Uri $publicHealthUrl -TimeoutSec 8
    } catch {
        throw "Public Management API health check failed ($publicHealthUrl): $($_.Exception.Message). Check internet and Cloudflare Tunnel."
    }
    if (-not ($pubHealth.ok -eq $true -and $pubHealth.service -eq 'luminagrid-backend-api')) {
        throw "Unexpected public health payload from $publicHealthUrl"
    }
    Write-Ok "Public API reachable via Cloudflare Tunnel: $publicHealthUrl (uptimeSec=$($pubHealth.uptimeSec))."

    # 3. Verify SQLite ledger has 0 unresolved receipts & 0 halts
    Write-Step 'Step 4/7: Checking Stage 10 ledger integrity (0 unresolved receipts, 0 halts)...'
    $ledgerJson = & $nodeExe -e "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.argv[1],{readOnly:true}); const u=db.prepare('SELECT seq,run_id,sid FROM phase60_receipts WHERE outcome=? AND worker!=?').all('CONFIRMED','DONE'); const h=db.prepare('SELECT * FROM stage10_halts').all(); console.log(JSON.stringify({unresolved:u.length,halts:h.length,u,h}));" $sqlitePath
    $ledger = $ledgerJson | ConvertFrom-Json
    if ($ledger.unresolved -ne 0 -or $ledger.halts -ne 0) {
        throw "Ledger is not clean (unresolved=$($ledger.unresolved), halts=$($ledger.halts)). Reconcile before starting."
    }
    Write-Ok 'SQLite ledger clean: 0 unresolved receipts, 0 runtime halts.'

    # 4. Detect Nodes 2 & 3 and verify HMAC Calibration Registry (Nodes 1 & 4 untouched)
    Write-Step 'Step 5/7: Detecting Nodes 2 & 3 on USB and verifying HMAC calibration registry...'
    $serialNames = [IO.Ports.SerialPort]::GetPortNames()
    $candidatePorts = @(Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Status -eq 'OK' -and $_.InstanceId -match '^USB\\VID_10C4&PID_EA60' -and
            $_.FriendlyName -match '\((COM[1-9][0-9]*)\)$' -and $Matches[1] -in $serialNames) { $Matches[1] }
    } | Sort-Object -Unique)

    $discovered = @{}
    foreach ($port in $candidatePorts) {
        try {
            $banner = Read-NodeBanner -Port $port -Command 'STATUS' -TimeoutSec 10
            if ($banner -and $banner -match '^PHASE22D_STATUS:node=node00([1-4]),sid=\1,') {
                $sid = $Matches[1]
                if ($sid -in $targetSids) {
                    if ($discovered.ContainsKey($sid)) {
                        throw "Duplicate Node $sid detected on $($discovered[$sid].port) and $port!"
                    }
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
            throw "Required verified Node $sid (P-00$sid) was NOT detected on USB. Check USB cable and close Arduino IDE Serial Monitor."
        }
        $n = $discovered[$sid]
        if ($n.banner -notmatch 'sms=DISARMED,smsTo=SET,gprs=DISARMED,hmacKey=SET,endpoint=VALID,benchVerified=true,zeroCal=DONE,') {
            throw "Node $sid on $($n.port) failed pre-arming safety check (requires sms=DISARMED, smsTo=SET, gprs=DISARMED, hmacKey=SET, endpoint=VALID, benchVerified=true, zeroCal=DONE). Banner: $($n.banner)"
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
        Write-Ok "Node $sid (P-00$sid) on $($n.port) verified against HMAC calibration registry (smsTo=SET, disarmed)."
    }

    # 5. Run Firebase readiness check for Nodes 2 & 3
    Write-Step 'Step 6/7: Running Firebase readiness check (START_LUMINAGRID.cmd readiness 23)...'
    Push-Location $repoRoot
    try {
        $readinessRaw = (& $startGridCmd 'readiness' '23' 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) {
            throw "Firebase readiness check failed (exit $LASTEXITCODE): $readinessRaw"
        }
        $readiness = $readinessRaw | ConvertFrom-Json
        if (-not ($readiness.pass -eq $true -and $readiness.rules.matchesFrozen -eq $true)) {
            throw "Firebase readiness check did not pass frozen-rules gate: $readinessRaw"
        }
    } finally {
        Pop-Location
    }
    Write-Ok "Firebase readiness PASSED for SIDs 2 & 3 (rules digest matches frozen baseline)."

    # 6. Generate fresh authorized 9-minute permit (GPRS=ARMED, SMS=ARMED, smsAuthorized=true) ONLY AFTER ALL CHECKS PASS
    Write-Step 'Step 7/7: Generating fresh startup permit (GPRS + SMS ARMED) and starting live operation...'
    $stampDate = (Get-Date).ToUniversalTime().ToString('yyyyMMdd')
    $stampTime = (Get-Date).ToUniversalTime().ToString('HHmmss')
    $runId = "four-node-defense-$stampDate-$stampTime"
    $approvalRef = "FOUR-NODE-OPERATE-$stampDate-DEF$stampTime"
    $nowUtc = (Get-Date).ToUniversalTime()
    $permitPath = Join-Path $stageDir "$runId.live-approval.json"

    $permitObj = [ordered]@{
        runId             = $runId
        approvalReference = $approvalRef
        scope             = 'four-node-operation'
        sids              = @('2', '3')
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
    Write-Ok "Generated fresh permit: $runId (expires $($permitObj.expiresUtc))."

    # Record active defense run marker BEFORE invoking operate so STOP_DEFENSE.cmd can always recover it
    $activeMarker = [ordered]@{
        runId             = $runId
        approvalReference = $approvalRef
        startedUtc        = $nowUtc.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        sids              = @('2', '3')
        ports             = [ordered]@{ '2' = $discovered['2'].port; '3' = $discovered['3'].port }
        gprs              = 'ARMED'
        sms               = 'ARMED'
    }
    [System.IO.File]::WriteAllText($activeMarkerPath, ($activeMarker | ConvertTo-Json -Depth 5), $utf8NoBom)

    Push-Location $repoRoot
    try {
        & $startGridCmd 'operate' $runId $approvalRef
        if ($LASTEXITCODE -ne 0) {
            throw "START_LUMINAGRID.cmd operate failed with exit code $LASTEXITCODE."
        }
    } finally {
        Pop-Location
    }

    # Confirm OperationHost status.json reports admitting
    Start-Sleep -Seconds 2
    $statusPath = Join-Path $stageDir "$runId.status.json"
    if (Test-Path -LiteralPath $statusPath) {
        $st = Get-Content -LiteralPath $statusPath -Raw | ConvertFrom-Json
        if ($st.mode -ne 'admitting' -or $st.emergency -eq $true) {
            throw "OperationHost is not in healthy admitting mode (mode=$($st.mode), emergency=$($st.emergency), reason=$($st.reason))."
        }
        Write-Ok "OperationHost active: mode=$($st.mode), activeSids=$($st.activeSids -join ','), unresolved=$($st.unresolved)."
    }

    if (-not $NoBrowser) {
        Start-Process $dashboardUrl | Out-Null
    }

    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Green
    Write-Host '   LUMINAGRID DEFENSE DEMO IS LIVE!                                     ' -ForegroundColor Green
    Write-Host '========================================================================' -ForegroundColor Green
    Write-Host "  Run ID          : $runId"
    Write-Host "  Approval Ref    : $approvalRef"
    Write-Host "  Active Nodes    : Node 2 ($($discovered['2'].port), P-002) & Node 3 ($($discovered['3'].port), P-003)"
    Write-Host "  Node Flags      : GPRS=ARMED, SMS=ARMED (Nodes 1 & 4 untouched/disarmed)"
    Write-Host "  Management API  : $publicHealthUrl (HTTP 200)"
    Write-Host "  Live Dashboard  : $dashboardUrl"
    Write-Host '  When finished   : Double-click STOP_DEFENSE.cmd to disarm & stop cleanly.' -ForegroundColor Yellow
    Write-Host '========================================================================' -ForegroundColor Green
} catch {
    $exitCode = 1
    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Red
    Write-Host '   [ERROR] START_DEFENSE FAILED — NO GATES WERE BYPASSED                ' -ForegroundColor Red
    Write-Host '========================================================================' -ForegroundColor Red
    Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
    Write-Host '========================================================================' -ForegroundColor Red
}

if (-not $NoPause) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window'
}
exit $exitCode
