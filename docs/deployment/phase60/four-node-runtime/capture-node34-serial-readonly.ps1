[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('COM10','COM8')][string]$Port)
$ErrorActionPreference = 'Stop'
$serial = [IO.Ports.SerialPort]::new($Port,115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)
$serial.DtrEnable = $false
$serial.RtsEnable = $false
$serial.NewLine = "`n"
$received = [Text.StringBuilder]::new()
try {
    $serial.Open()
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt 3) {
        $chunk = $serial.ReadExisting()
        if ($chunk) { [void]$received.Append($chunk) }
        Start-Sleep -Milliseconds 80
    }
    $passiveBytes = $received.Length
    $serial.WriteLine('STATUS')
    $timer.Restart()
    while ($timer.Elapsed.TotalSeconds -lt 10) {
        $chunk = $serial.ReadExisting()
        if ($chunk) { [void]$received.Append($chunk) }
        if ($received.ToString() -match 'PHASE22D_STATUS:') { break }
        Start-Sleep -Milliseconds 80
    }
    $text = $received.ToString()
    $safe = @($text -split "`r?`n" | Where-Object { $_ -match '^(PHASE22D_STATUS:|DIAG:|Node Identity|FW Build|SMS Status|GPRS Status|LDR:)' } | Select-Object -Last 12)
    [pscustomobject]@{ port=$Port; passiveChars=$passiveBytes; totalChars=$received.Length;
        statusSeen=($text -match 'PHASE22D_STATUS:'); safeLines=$safe } | ConvertTo-Json -Depth 4 -Compress
} finally {
    if ($serial.IsOpen) { $serial.Close() }
    $serial.Dispose()
}
