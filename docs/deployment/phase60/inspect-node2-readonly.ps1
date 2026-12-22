[CmdletBinding()]
param(
    [string]$Port = '',
    [ValidateRange(9600, 921600)][int]$Baud = 115200,
    [ValidateRange(3, 30)][int]$ListenSeconds = 8,
    [switch]$QueryPhase22Status
)

# LuminaGrid Phase 60 - Strictly Read-Only Physical Node 2 Serial Inspection.
# Never flashes firmware, never modifies NVS/calibration, never resets ESP32 (DTR=false, RTS=false).
# Redacts phone numbers and blocks secret patterns from saved output.

$ErrorActionPreference = 'Stop'

Write-Host '======================================================================' -ForegroundColor Cyan
Write-Host '  LuminaGrid Phase 60 - Read-Only Physical Hardware Inspection' -ForegroundColor Cyan
Write-Host '======================================================================' -ForegroundColor Cyan

$ports = @(Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue |
    Select-Object FriendlyName, InstanceId, Status)

Write-Host 'Detected serial ports:'
foreach ($p in $ports) {
    $note = ''
    if ($p.InstanceId -ceq 'USB\VID_10C4&PID_EA60\0001') {
        $note = '  [CP210x default serial 0001 - shared by Node 1 & Node 2; verify board by firmware output]'
    }
    Write-Host ("  - {0} | {1} | {2}{3}" -f $p.FriendlyName, $p.InstanceId, $p.Status, $note)
}

if ([string]::IsNullOrWhiteSpace($Port)) {
    $cp = @($ports | Where-Object { $_.FriendlyName -match 'CP210|CH340|CH9102|FTDI|USB.*UART' -and $_.FriendlyName -match '\((COM\d+)\)' })
    if ($cp.Count -eq 1 -and $cp[0].FriendlyName -match '\((COM\d+)\)') {
        $Port = $Matches[1]
        Write-Host "Auto-selected USB-UART port: $Port" -ForegroundColor Yellow
    } else {
        Write-Host '[ACTION REQUIRED] Specify -Port COMx explicitly (found ' + $cp.Count + ' USB-UART adapters).' -ForegroundColor Red
        exit 1
    }
}

$sp = [IO.Ports.SerialPort]::new($Port, $Baud, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)
$sp.DtrEnable = $false
$sp.RtsEnable = $false
$sp.ReadTimeout = 500
$sp.NewLine = "`n"

$lines = [Collections.Generic.List[string]]::new()
$firmwareClass = 'UNKNOWN'
$statusLine = $null

try {
    $sp.Open()
    Start-Sleep -Milliseconds 300
    $sp.DiscardInBuffer()

    Write-Host "Passively listening on $Port at $Baud baud for ${ListenSeconds}s (DTR=false, RTS=false, read-only)..."
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $buf = ''
    while ($sw.Elapsed.TotalSeconds -lt $ListenSeconds) {
        if ($sp.BytesToRead -gt 0) {
            $buf += $sp.ReadExisting()
            $parts = $buf -split "`n"
            for ($i = 0; $i -lt $parts.Length - 1; $i++) {
                $clean = ($parts[$i].TrimEnd("`r")) -replace '(\+63|\b09)\d{7,10}', '[REDACTED_PHONE]'
                if ($clean -and $clean -notmatch 'hmac|private_key|BEGIN PRIVATE|password|token=') {
                    $lines.Add($clean)
                }
            }
            $buf = $parts[-1]
        } else {
            Start-Sleep -Milliseconds 80
        }
    }

    if ($lines | Where-Object { $_ -match 'Firebase sensor upload|Firebase heartbeat' }) {
        $firmwareClass = 'LEGACY_DIRECT_FIREBASE'
    } elseif ($lines | Where-Object { $_ -match '^PHASE22D_|^TELEM_STAGE:|^TELEM_AUTO:' }) {
        $firmwareClass = 'PHASE22_OR_49_SECURE'
    } elseif ($lines | Where-Object { $_ -match '^LDR:' }) {
        $firmwareClass = 'SENSOR_LOOP_ACTIVE'
    }

    if ($QueryPhase22Status -and $firmwareClass -ne 'LEGACY_DIRECT_FIREBASE') {
        Write-Host 'Sending read-only STATUS query...'
        $sp.DiscardInBuffer()
        $sp.WriteLine('STATUS')
        $qSw = [Diagnostics.Stopwatch]::StartNew()
        $qBuf = ''
        while ($qSw.ElapsedMilliseconds -lt 4000 -and -not $statusLine) {
            if ($sp.BytesToRead -gt 0) {
                $qBuf += $sp.ReadExisting()
                foreach ($l in ($qBuf -split "`n")) {
                    $t = $l.Trim()
                    if ($t -match '^PHASE22D_STATUS:') { $statusLine = $t; break }
                }
            } else { Start-Sleep -Milliseconds 60 }
        }
        if ($statusLine) { $firmwareClass = 'PHASE22_OR_49_SECURE' }
    }
} finally {
    $sp.Dispose()
}

$outDir = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60'
[void][IO.Directory]::CreateDirectory($outDir)
$stamp = [DateTimeOffset]::UtcNow.ToString('yyyyMMdd-HHmmss')
$reportPath = Join-Path $outDir "inspection-$Port-$stamp.json"

$report = [ordered]@{
    inspectedUtc  = [DateTimeOffset]::UtcNow.ToString('o')
    readOnly      = $true
    port          = $Port
    baud          = $Baud
    firmwareClass = $firmwareClass
    statusLine    = $statusLine
    portsDetected = $ports
    sampleLines   = @($lines | Select-Object -First 25)
}
[IO.File]::WriteAllText($reportPath, ($report | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))

Write-Host ''
Write-Host "Classification : $firmwareClass" -ForegroundColor Green
if ($statusLine) { Write-Host "STATUS         : $statusLine" -ForegroundColor Green }
Write-Host "Captured lines : $($lines.Count)"
Write-Host "Saved report   : $reportPath"
