[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('COM10','COM8')][string]$Port)
$ErrorActionPreference = 'Stop'
$serial = [IO.Ports.SerialPort]::new($Port,115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)
$serial.DtrEnable = $false
$serial.RtsEnable = $false
$serial.NewLine = "`n"
try {
    $serial.Open()
    Start-Sleep -Milliseconds 250
    $null = $serial.ReadExisting()
    $serial.WriteLine('MODEM_CHECK')
    $tail = ''
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $line = $null
    while ($timer.Elapsed.TotalSeconds -lt 40) {
        $chunk = $serial.ReadExisting()
        if ($chunk) {
            $tail += $chunk
            $match = [regex]::Match($tail,'MODEM_CHECK:[^\r\n]+')
            if ($match.Success -and ($tail.Substring($match.Index + $match.Length) -match '[\r\n]')) {
                $line = $match.Value
                break
            }
            if ($tail.Length -gt 12000) { $tail = $tail.Substring($tail.Length - 1500) }
        }
        Start-Sleep -Milliseconds 80
    }
    if (!$line) { throw 'MODEM_CHECK response not observed within 40 seconds' }
    [pscustomobject]@{ port=$Port; line=$line;
        registered=($line -match 'uart=OK,at=OK,sim=READY,creg=REGISTERED' -and
            $line -match 'cgreg=REGISTERED,cgatt=ATTACHED' -and $line -notmatch 'apn=UNSET') } | ConvertTo-Json -Compress
} finally {
    if ($serial.IsOpen) { $serial.Close() }
    $serial.Dispose()
}
