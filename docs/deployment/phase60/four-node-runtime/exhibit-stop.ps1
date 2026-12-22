[CmdletBinding()]
param(
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)))
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$stageDir = Join-Path $base 'phase60-four-node'
$activeMarkerPath = Join-Path $stageDir 'active-exhibit-run.json'
$ownerFile = Join-Path $stageDir 'owner.json'
$inspector = Join-Path $repoRoot 'backend\scripts\inspect-exhibit-state.cjs'
$stopGridCmd = Join-Path $repoRoot 'STOP_LUMINAGRID.cmd'
$nodeExe = Join-Path $base 'tools\node-24.22.3\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = 'node' }

function Write-Step([string]$Msg) { Write-Host "`n[STOP_EXHIBIT] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg) { Write-Host "  [PASS] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "  [WARN] $Msg" -ForegroundColor Yellow }

function Read-NodeBanner([string]$Port, [int]$TimeoutSec = 10) {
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
        $sp.WriteLine('STATUS')
        $buf = ''
        $sw = [Diagnostics.Stopwatch]::StartNew()
        while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
            $chunk = $sp.ReadExisting()
            if ($chunk) { $buf += $chunk }
            foreach ($m in [regex]::Matches($buf, 'PHASE22D_STATUS:node=node00[1-4],sid=[1-4],[^\r\n]+(?=\r?\n)')) {
                return $m.Value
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
    Write-Host '   LuminaGrid Exhibit Clean Shutdown & Four-Node Disarm                 ' -ForegroundColor Cyan
    Write-Host '========================================================================' -ForegroundColor Cyan

    Write-Step 'Step 1/4: Identifying active exhibit run...'
    $runId = $null
    $expectedSids = @('1', '2', '3', '4')
    if (Test-Path -LiteralPath $activeMarkerPath) {
        $marker = Get-Content -LiteralPath $activeMarkerPath -Raw | ConvertFrom-Json
        if ($marker.runId) { $runId = [string]$marker.runId }
        if ($marker.sids) { $expectedSids = @($marker.sids | ForEach-Object { [string]$_ }) }
    }
    if (-not $runId -and (Test-Path -LiteralPath $ownerFile)) {
        $owner = Get-Content -LiteralPath $ownerFile -Raw | ConvertFrom-Json
        if ($owner.runId) { $runId = [string]$owner.runId }
    }

    if ($runId) {
        Write-Ok "Active run identified: $runId (SIDs: $($expectedSids -join ','))"
        Push-Location $repoRoot
        try {
            Write-Step "Step 2/4: Finishing operation and disarming nodes ($runId finish)..."
            & $stopGridCmd $runId 'finish'
            if ($LASTEXITCODE -ne 0) { throw "STOP_LUMINAGRID.cmd $runId finish failed (exit $LASTEXITCODE)." }
            Start-Sleep -Seconds 3

            Write-Step "Step 3/4: Releasing OperationHost and clearing lock ($runId release)..."
            & $stopGridCmd $runId 'release'
            if ($LASTEXITCODE -ne 0) { throw "STOP_LUMINAGRID.cmd $runId release failed (exit $LASTEXITCODE)." }
            Start-Sleep -Seconds 2
        } finally { Pop-Location }

        if (Test-Path -LiteralPath $activeMarkerPath) {
            Remove-Item -LiteralPath $activeMarkerPath -Force -ErrorAction SilentlyContinue
        }
        Write-Ok "Run $runId finished and released cleanly."
    } else {
        Write-Warn 'No active exhibit run marker or owner lock found. Verifying disarmed nodes and ledger...'
    }

    # Stop scoped Offline Watcher safely if registered/running so it never stays active during transport/shutdown
    $owMgr = Join-Path $repoRoot 'backend\scripts\manage-offline-watcher-task.ps1'
    if (Test-Path -LiteralPath $owMgr) {
        $owTask = Get-ScheduledTask -TaskName 'LuminaGrid-OfflineWatcher' -ErrorAction SilentlyContinue
        if ($owTask) {
            Write-Step 'Stopping and disabling LuminaGrid-OfflineWatcher...'
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $owMgr -Action stop | Out-Null
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $owMgr -Action disable | Out-Null
            Start-Sleep -Seconds 1
            $owAfter = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $owMgr -Action status | Out-String) | ConvertFrom-Json
            if ($owAfter.SupervisorAlive -or $owAfter.ChildAlive) {
                throw 'LuminaGrid-OfflineWatcher did not stop cleanly.'
            }
            Write-Ok 'LuminaGrid-OfflineWatcher stopped and disabled cleanly.'
        }
    }

    Write-Step 'Step 4/4: Verifying disarmed nodes, port 8443 free, and clean SQLite ledger...'
    $serialNames = [IO.Ports.SerialPort]::GetPortNames()
    $candidatePorts = @(Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Status -eq 'OK' -and $_.InstanceId -match '^USB\\VID_(10C4|1A86|0403|303A)' -and
            $_.FriendlyName -match '\((COM[1-9][0-9]*)\)$' -and $Matches[1] -in $serialNames) { $Matches[1] }
    } | Sort-Object -Unique)

    $disarmedCheck = @{}
    foreach ($port in $candidatePorts) {
        try {
            $b = Read-NodeBanner -Port $port -TimeoutSec 8
            if ($b -and $b -match '^PHASE22D_STATUS:node=node00([1-4]),sid=\1,') {
                $sid = $Matches[1]
                if ($b -notmatch ',gprs=DISARMED,' -or $b -notmatch ',sms=DISARMED,') {
                    throw "Node $sid on $port is NOT fully disarmed! Banner: $b"
                }
                $disarmedCheck[$sid] = $port
                Write-Ok "Node $sid (P-00$sid) on $port confirmed gprs=DISARMED, sms=DISARMED."
            }
        } catch {
            Write-Warn "Port $port check warning: $($_.Exception.Message)"
        }
    }

    $p8443 = Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue
    if ($p8443) { throw 'Port 8443 is still listening after release! Wait 5s and re-run STOP_EXHIBIT.cmd.' }
    Write-Ok 'Port 8443 is closed and OperationHost released.'

    $inspectArgs = @($inspector)
    if ($runId) { $inspectArgs += "--run-id=$runId" }
    $state = (& $nodeExe @inspectArgs | Out-String) | ConvertFrom-Json
    if ($state.sqlite.quickCheck -ne 'ok' -or $state.sqlite.unresolved -ne 0 -or $state.sqlite.halts -ne 0 -or $state.sqlite.openRunsCount -ne 0) {
        throw "Ledger check FAILED: quickCheck=$($state.sqlite.quickCheck), unresolved=$($state.sqlite.unresolved), halts=$($state.sqlite.halts), openRuns=$($state.sqlite.openRunsCount)."
    }
    Write-Ok "SQLite ledger verified: quick_check=ok, 0 unresolved, 0 halts, 0 open runs (run receipts: $($state.sqlite.runReceipts))."

    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Green
    Write-Host '   LUMINAGRID EXHIBIT STOPPED CLEANLY                                   ' -ForegroundColor Green
    Write-Host '========================================================================' -ForegroundColor Green
    if ($runId) { Write-Host "  Closed Run ID   : $runId ($($state.sqlite.runReceipts) receipts)" }
    Write-Host ("  Disarmed Nodes  : {0}/{1} detected on USB" -f $disarmedCheck.Count, $expectedSids.Count)
    Write-Host '  Note            : Management API (:8787) & cloudflared remain active.'
    Write-Host '========================================================================' -ForegroundColor Green
} catch {
    $exitCode = 1
    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Red
    Write-Host '   [ERROR] STOP_EXHIBIT ENCOUNTERED AN ISSUE                            ' -ForegroundColor Red
    Write-Host '========================================================================' -ForegroundColor Red
    Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
    Write-Host '========================================================================' -ForegroundColor Red
}

if (-not $NoPause) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window'
}
exit $exitCode
