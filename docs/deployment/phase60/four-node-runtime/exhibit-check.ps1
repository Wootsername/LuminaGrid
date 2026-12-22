[CmdletBinding()]
param(
    [switch]$SkipRtdb,
    [switch]$NoPause
)

$ErrorActionPreference = 'Continue'

$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)))
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$logDir = Join-Path $base 'logs'
$inspector = Join-Path $repoRoot 'backend\scripts\inspect-exhibit-state.cjs'
$nodeExe = Join-Path $base 'tools\node-24.22.3\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = 'node' }

$manilaTz = [System.TimeZoneInfo]::FindSystemTimeZoneById('Singapore Standard Time')
$nowManila = [System.TimeZoneInfo]::ConvertTimeFromUtc((Get-Date).ToUniversalTime(), $manilaTz)

Write-Host '========================================================================' -ForegroundColor Cyan
Write-Host '   LuminaGrid Exhibit Health Snapshot (READ-ONLY)                       ' -ForegroundColor Cyan
Write-Host '========================================================================' -ForegroundColor Cyan
Write-Host ("  Asia/Manila Time : {0}" -f $nowManila.ToString('yyyy-MM-dd HH:mm:ss (+08:00)'))

# 1. Host & Power
$os = Get-CimInstance Win32_OperatingSystem
$uptime = (Get-Date) - $os.LastBootUpTime
$cpu = $null
try { $cpu = [math]::Round((Get-Counter '\Processor(_Total)\% Processor Time' -ErrorAction Stop).CounterSamples[0].CookedValue, 1) } catch {}
$ramFreeGb = [math]::Round($os.FreePhysicalMemory / 1MB, 2)
$ramTotGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 2)
$disk = Get-PSDrive C
$diskFreeGb = [math]::Round($disk.Free / 1GB, 2)
$batt = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue
$onAc = if ($batt) { $batt.BatteryStatus -in @(2,6,7,8,9) } else { $true }
$battPct = if ($batt) { "$($batt.EstimatedChargeRemaining)%" } else { 'N/A' }

Write-Host ("  Host Uptime      : {0:N2} hours | AC Power: {1} (Battery: {2})" -f $uptime.TotalHours, $(if ($onAc) { 'YES' } else { 'NO - PLUG IN AC!' }), $battPct) -ForegroundColor $(if ($onAc) { 'Green' } else { 'Red' })
Write-Host ("  CPU / RAM / Disk : CPU={0}% | RAM Free={1}/{2} GB | C: Free={3} GB" -f $(if ($null -ne $cpu) { $cpu } else { '?' }), $ramFreeGb, $ramTotGb, $diskFreeGb) -ForegroundColor $(if ($ramFreeGb -lt 2 -or $diskFreeGb -lt 10) { 'Yellow' } else { 'Gray' })

# 2. Services, Ports & Scheduled Tasks
$cfSvc = Get-Service -Name 'cloudflared' -ErrorAction SilentlyContinue
$cfState = if ($cfSvc) { [string]$cfSvc.Status } else { 'NotInstalled' }
$tApi = Get-ScheduledTask -TaskName 'LuminaGrid-ManagementAPI' -ErrorAction SilentlyContinue
$tOp = Get-ScheduledTask -TaskName 'LuminaGrid-OperationHost' -ErrorAction SilentlyContinue
$tOw = Get-ScheduledTask -TaskName 'LuminaGrid-OfflineWatcher' -ErrorAction SilentlyContinue
$p8787 = @(Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue)
$p8443 = @(Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue)

$localApi = 'DOWN'; $publicApi = 'DOWN'
try { $r = Invoke-RestMethod 'http://127.0.0.1:8787/api/v1/health' -TimeoutSec 4; if ($r.ok) { $localApi = "HTTP 200 (up $($r.uptimeSec)s)" } } catch {}
try { $r = Invoke-RestMethod 'https://api.luminagridph.com/api/v1/health' -TimeoutSec 8; if ($r.ok) { $publicApi = "HTTP 200 (up $($r.uptimeSec)s)" } } catch {}

Write-Host ''
Write-Host '--- Services & Tasks ---' -ForegroundColor Cyan
Write-Host ("  Cloudflared      : {0}" -f $cfState) -ForegroundColor $(if ($cfState -eq 'Running') { 'Green' } else { 'Red' })
Write-Host ("  Management API   : Local={0} | Public={1} | Task={2} | :8787 Listeners={3}" -f $localApi, $publicApi, $(if ($tApi) { $tApi.State } else { 'NotRegistered' }), $p8787.Count) -ForegroundColor $(if ($localApi -like 'HTTP 200*' -and $publicApi -like 'HTTP 200*' -and $p8787.Count -eq 1) { 'Green' } else { 'Red' })
Write-Host ("  OperationHost    : Task={0} | :8443 Listeners={1}" -f $(if ($tOp) { $tOp.State } else { 'NotRegistered' }), $p8443.Count)
Write-Host ("  Offline Watcher  : Task={0}" -f $(if ($tOw) { $tOw.State } else { 'NotRegistered' }))

# 3. Ledger, Operation & RTDB Snapshot (strictly read-only)
$inspectArgs = @($inspector)
if (-not $SkipRtdb) { $inspectArgs += '--rtdb' }
$rawState = (& $nodeExe @inspectArgs 2>&1 | Out-String).Trim()
$state = $null
try { $state = $rawState | ConvertFrom-Json } catch {}

Write-Host ''
Write-Host '--- Ingestion, Workers & SQLite Ledger ---' -ForegroundColor Cyan
if ($state -and $state.sqlite) {
    $op = $state.operation
    $sq = $state.sqlite
    Write-Host ("  Operation        : RunId={0} | Mode={1} | Emergency={2} | EmbeddedWorkers={3}" -f $(if ($op.activeRunId) { $op.activeRunId } else { 'NONE' }), $op.mode, $op.emergency, $op.workersRunning) -ForegroundColor $(if ($op.emergency) { 'Red' } else { 'White' })
    Write-Host ("  SQLite Ledger    : quick_check={0} | ConfirmedDone={1}/{2} | Unresolved={3} | OpenRuns={4} | Halts={5}" -f $sq.quickCheck, $sq.confirmedDone, $sq.totalReceipts, $sq.unresolved, $sq.openRunsCount, $sq.halts) -ForegroundColor $(if ($sq.quickCheck -eq 'ok' -and $sq.unresolved -eq 0 -and $sq.halts -eq 0) { 'Green' } else { 'Red' })
    if ($sq.latestReceipt) {
        Write-Host ("  Latest Receipt   : seq={0} sid={1} req={2} worker={3}" -f $sq.latestReceipt.seq, $sq.latestReceipt.sid, $sq.latestReceipt.request_id, $sq.latestReceipt.worker)
    }
    Write-Host ''
    Write-Host '--- Per-Node Status (SIDs 1-4) ---' -ForegroundColor Cyan
    foreach ($sid in @('1', '2', '3', '4')) {
        $rec = $sq.perSid.$sid
        $recText = if ($rec) { "seq=$($rec.seq) ($($rec.request_id))" } else { 'none' }
        $rtText = 'RTDB skipped'
        if ($state.rtdb) {
            if ($state.rtdb.reachable -and $state.rtdb.nodes.$sid) {
                $n = $state.rtdb.nodes.$sid
                $ageTxt = if ($null -ne $n.ageSec) { "$($n.ageSec)s" } else { 'never' }
                $rtText = "$($n.pole_number) status=$($n.status) conn=$($n.connection) age=$ageTxt last_seen=$($n.last_seen)"
            } elseif (-not $state.rtdb.reachable) {
                $rtText = "RTDB error: $($state.rtdb.error)"
            }
        }
        Write-Host ("  Node {0} : {1} | LastReceipt: {2}" -f $sid, $rtText, $recText)
    }
} else {
    Write-Host "  [WARN] Could not parse exhibit state: $rawState" -ForegroundColor Yellow
}

# 4. Recent Log Warnings
Write-Host ''
Write-Host '--- Log Warnings ---' -ForegroundColor Cyan
$errLog = Join-Path $logDir 'management-api.stderr.log'
$beErr = Join-Path $logDir 'backend-errors.jsonl'
$errBytes = if (Test-Path $errLog) { (Get-Item $errLog).Length } else { 0 }
$beErrBytes = if (Test-Path $beErr) { (Get-Item $beErr).Length } else { 0 }
Write-Host ("  management-api.stderr.log : {0} B | backend-errors.jsonl : {1} B" -f $errBytes, $beErrBytes)
Write-Host '========================================================================' -ForegroundColor Cyan

if (-not $NoPause) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window'
}
exit 0
