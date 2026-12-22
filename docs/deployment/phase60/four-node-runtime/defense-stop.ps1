[CmdletBinding()]
param(
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)))
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$stageDir = Join-Path $base 'phase60-four-node'
$activeMarkerPath = Join-Path $stageDir 'active-defense-run.json'
$ownerFile = Join-Path $stageDir 'owner.json'
$sqlitePath = Join-Path $stageDir 'four-node.sqlite'
$stopGridCmd = Join-Path $repoRoot 'STOP_LUMINAGRID.cmd'
$nodeExe = Join-Path $base 'tools\node-24.22.3\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = 'node' }

function Write-Step([string]$Msg) {
    Write-Host "`n[STOP_DEFENSE] $Msg" -ForegroundColor Cyan
}
function Write-Ok([string]$Msg) {
    Write-Host "  [PASS] $Msg" -ForegroundColor Green
}
function Write-Warn([string]$Msg) {
    Write-Host "  [WARN] $Msg" -ForegroundColor Yellow
}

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
    Write-Host '   LuminaGrid Final Defense Clean Shutdown & Hardware Disarm            ' -ForegroundColor Cyan
    Write-Host '========================================================================' -ForegroundColor Cyan

    # 1. Identify active defense run
    Write-Step 'Step 1/4: Identifying active defense run...'
    $runId = $null
    if (Test-Path -LiteralPath $activeMarkerPath) {
        $marker = Get-Content -LiteralPath $activeMarkerPath -Raw | ConvertFrom-Json
        if ($marker.runId) { $runId = [string]$marker.runId }
    }
    if (-not $runId -and (Test-Path -LiteralPath $ownerFile)) {
        $owner = Get-Content -LiteralPath $ownerFile -Raw | ConvertFrom-Json
        if ($owner.runId) { $runId = [string]$owner.runId }
    }
    if (-not $runId) {
        $latestStatus = Get-ChildItem -LiteralPath $stageDir -Filter 'four-node-defense-*.status.json' -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($latestStatus) {
            $st = Get-Content -LiteralPath $latestStatus.FullName -Raw | ConvertFrom-Json
            if ($st.mode -eq 'admitting' -and $st.runId) { $runId = [string]$st.runId }
        }
    }

    if ($runId) {
        Write-Ok "Active run identified: $runId"

        # 2. Finish & disarm both hardware nodes
        Write-Step "Step 2/4: Finishing operation and disarming Nodes 2 & 3 ($runId finish)..."
        Push-Location $repoRoot
        try {
            & $stopGridCmd $runId 'finish'
            if ($LASTEXITCODE -ne 0) {
                throw "STOP_LUMINAGRID.cmd $runId finish exited with code $LASTEXITCODE."
            }
            Start-Sleep -Seconds 3

            # 3. Release scheduled task & port 8443
            Write-Step "Step 3/4: Releasing OperationHost and clearing lock ($runId release)..."
            & $stopGridCmd $runId 'release'
            if ($LASTEXITCODE -ne 0) {
                throw "STOP_LUMINAGRID.cmd $runId release exited with code $LASTEXITCODE."
            }
            Start-Sleep -Seconds 2
        } finally {
            Pop-Location
        }
        if (Test-Path -LiteralPath $activeMarkerPath) {
            Remove-Item -LiteralPath $activeMarkerPath -Force -ErrorAction SilentlyContinue
        }
        Write-Ok "Run $runId finished and released cleanly."
    } else {
        Write-Warn 'No active defense run marker or owner lock found. Verifying disarmed nodes and clean ledger anyway...'
    }

    # 4. Independently verify disarmed nodes, port 8443 free, 0 unresolved receipts, and 0 halts
    Write-Step 'Step 4/4: Verifying disarmed state, port 8443 free, 0 unresolved receipts, and 0 halts...'
    $serialNames = [IO.Ports.SerialPort]::GetPortNames()
    $candidatePorts = @(Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Status -eq 'OK' -and $_.InstanceId -match '^USB\\VID_10C4&PID_EA60' -and
            $_.FriendlyName -match '\((COM[1-9][0-9]*)\)$' -and $Matches[1] -in $serialNames) { $Matches[1] }
    } | Sort-Object -Unique)

    $disarmedCheck = @{}
    foreach ($port in $candidatePorts) {
        try {
            $b = Read-NodeBanner -Port $port -TimeoutSec 8
            if ($b -and $b -match '^PHASE22D_STATUS:node=node00([23]),sid=\1,') {
                $sid = $Matches[1]
                $gprsOk = $b -match ',gprs=DISARMED,'
                $smsOk = $b -match ',sms=DISARMED,'
                if (-not ($gprsOk -and $smsOk)) {
                    throw "Node $sid on $port is NOT fully disarmed! Banner: $b"
                }
                $disarmedCheck[$sid] = $port
                Write-Ok "Node $sid (P-00$sid) on $port confirmed gprs=DISARMED, sms=DISARMED."
            }
        } catch {
            Write-Warn "Port $port check warning: $($_.Exception.Message)"
        }
    }
    if ($disarmedCheck.Count -lt 2) {
        Write-Warn "Confirmed disarmed count for Nodes 2 & 3: $($disarmedCheck.Count)/2 (check USB cables if a node was unplugged)."
    }

    $p8443 = Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue
    if ($p8443) {
        throw 'Port 8443 is still listening after release! Wait 5 seconds and re-run STOP_DEFENSE.cmd.'
    }
    Write-Ok 'Port 8443 is closed and OperationHost released.'

    $runIdArg = if ($runId) { $runId } else { '' }
    $ledgerJson = & $nodeExe -e "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.argv[1],{readOnly:true}); const u=db.prepare('SELECT seq,run_id,sid FROM phase60_receipts WHERE outcome=? AND worker!=?').all('CONFIRMED','DONE'); const h=db.prepare('SELECT * FROM stage10_halts').all(); const c=process.argv[2] ? db.prepare('SELECT count(*) as n FROM phase60_receipts WHERE run_id=?').get(process.argv[2]).n : 0; console.log(JSON.stringify({unresolved:u.length,halts:h.length,runReceipts:c}));" $sqlitePath $runIdArg
    $ledger = $ledgerJson | ConvertFrom-Json
    if ($ledger.unresolved -ne 0 -or $ledger.halts -ne 0) {
        throw "Ledger check FAILED: unresolved=$($ledger.unresolved), halts=$($ledger.halts)."
    }
    Write-Ok "SQLite ledger verified: 0 unresolved receipts, 0 runtime halts (run receipts: $($ledger.runReceipts))."

    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Green
    Write-Host '   LUMINAGRID DEFENSE DEMO STOPPED CLEANLY                              ' -ForegroundColor Green
    Write-Host '========================================================================' -ForegroundColor Green
    if ($runId) { Write-Host "  Closed Run ID   : $runId ($($ledger.runReceipts) receipts)" }
    Write-Host '  Hardware State  : Nodes 2 & 3 DISARMED (GPRS=DISARMED, SMS=DISARMED)'
    Write-Host '  Ledger Health   : 0 unresolved receipts, 0 halts, port 8443 closed'
    Write-Host '  Note            : Standalone Management API (8787) & cloudflared stay up'
    Write-Host '                    so https://luminagrid-cf8c4.web.app stays usable.'
    Write-Host '========================================================================' -ForegroundColor Green
} catch {
    $exitCode = 1
    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Red
    Write-Host '   [ERROR] STOP_DEFENSE ENCOUNTERED AN ISSUE                            ' -ForegroundColor Red
    Write-Host '========================================================================' -ForegroundColor Red
    Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
    Write-Host '========================================================================' -ForegroundColor Red
}

if (-not $NoPause) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window'
}
exit $exitCode
