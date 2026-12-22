[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$serial = [IO.Ports.SerialPort]::new('COM10',115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)
$serial.DtrEnable = $false
$serial.RtsEnable = $false
$serial.NewLine = "`n"
function Read-Until([string]$donePattern, [int]$seconds) {
    $tail = ''
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt $seconds) {
        $chunk = $serial.ReadExisting()
        if ($chunk) {
            $tail += $chunk
            if ($tail -match $donePattern) { return $tail }
            if ($tail.Length -gt 16000) { $tail = $tail.Substring($tail.Length - 8000) }
        }
        Start-Sleep -Milliseconds 50
    }
    throw "Diagnostic response not observed within $seconds seconds"
}
try {
    $serial.Open()
    Start-Sleep -Milliseconds 250
    $null = $serial.ReadExisting()
    $serial.WriteLine('STATUS')
    $statusText = Read-Until 'PHASE22D_STATUS:node=node003,sid=3[^\r\n]*preview=OFF' 10
    $status = [regex]::Match($statusText, 'PHASE22D_STATUS:node=node003,sid=3[^\r\n]*').Value
    if (!$status) { throw 'Node 3 identity not confirmed' }
    $serial.WriteLine('RELOAD_CFG')
    $reloadedText = Read-Until 'PHASE22D_STATUS:node=node003,sid=3[^\r\n]*preview=OFF' 10
    $reloaded = [regex]::Match($reloadedText, 'PHASE22D_STATUS:node=node003,sid=3[^\r\n]*').Value
    $serial.WriteLine('MODEM_BAUD_SCAN')
    $scanText = Read-Until 'MODEM_BAUD_SCAN_DONE:matched=\d+' 30
    $scan = @([regex]::Matches($scanText, 'MODEM_BAUD_SCAN(?:_DONE)?:[^\r\n]+') | ForEach-Object Value)
    $serial.WriteLine('MODEM_CHECK')
    $healthText = Read-Until 'MODEM_CHECK:uart=[^\r\n]*apn=[^,\r\n]+' 40
    $health = [regex]::Match($healthText, 'MODEM_CHECK:uart=[^\r\n]+').Value
    $uart = [regex]::Match($healthText, 'UART2 \(GPIO16/GPIO17 @ \d+\) : [A-Z]+').Value
    [pscustomobject]@{ port='COM10'; timestamp=(Get-Date).ToString('o'); status=$status; reloaded=$reloaded;
        scan=$scan; uart=$uart; modem=$health } | ConvertTo-Json -Depth 5 -Compress
} finally {
    if ($serial.IsOpen) { $serial.Close() }
    $serial.Dispose()
}
