[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet(3,4)][int]$Sid,
    [Parameter(Mandatory)][ValidatePattern('^COM[1-9][0-9]*$')][string]$Port,
    [switch]$PhysicalOnly,
    [switch]$NormalOperation
)
$ErrorActionPreference = 'Stop'
$expected = if ($Sid -eq 3) {
    @{ node='node003'; vDiv='5.2495'; zeroMv='792.14'; sensMvA='39.689' }
} else {
    @{ node='node004'; vDiv='5.3462'; zeroMv='708.82'; sensMvA='72.136' }
}
$serial = [IO.Ports.SerialPort]::new($Port,115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)
$serial.DtrEnable = $false
$serial.RtsEnable = $false
$serial.NewLine = "`n"
$buffer = ''
$lines = [Collections.Generic.List[string]]::new()
$preflightError = $null
$file = $null

function Pump([int]$Seconds, [string]$Pattern) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt $Seconds) {
        $chunk = $serial.ReadExisting()
        if ($chunk) {
            $script:buffer += $chunk
            if ($script:buffer.Length -gt 65536) { $script:buffer = $script:buffer.Substring($script:buffer.Length - 32768) }
        }
        if ($Pattern) {
            $match = [regex]::Match($script:buffer,$Pattern)
            if ($match.Success) {
                $line = $match.Value
                $script:buffer = $script:buffer.Substring($match.Index + $match.Length)
                $lines.Add($line)
                return $line
            }
        }
        Start-Sleep -Milliseconds 80
    }
    return $null
}
function Send([string]$Command, [int]$Seconds, [string]$Pattern) {
    $serial.WriteLine($Command)
    return Pump $Seconds $Pattern
}
function Assert-Status([string]$Status) {
    if (!$Status -or $Status -notmatch "node=$($expected.node),sid=$Sid" -or
        $Status -notmatch 'relayMode=HARDWARE_LDR_CONTROL,gpio26=UNUSED' -or
        $Status -notmatch 'sms=DISARMED,smsTo=SET,gprs=DISARMED,hmacKey=SET,endpoint=VALID' -or
        $Status -notmatch 'benchVerified=true,zeroCal=DONE' -or
        $Status -notmatch "vDiv=$([regex]::Escape($expected.vDiv)),zeroMv=$([regex]::Escape($expected.zeroMv)),sensMvA=$([regex]::Escape($expected.sensMvA))") {
        throw 'Identity, saved calibration, HMAC/endpoint, or disarm gate failed'
    }
}

try {
    $serial.Open()
    $null = Pump 3 ''
    $buffer = ''
    $status = Send 'STATUS' 10 'PHASE22D_STATUS:[^\r\n]*preview=OFF'
    Assert-Status $status
    $pattern = 'LDR: [01][^\r\n]*\| STATUS: [^\r\n]+(?=\r?\n)'
    $samples = @()
    for ($index=0; $index -lt 3; $index++) {
        $sample = Pump 6 $pattern
        if ($sample -notmatch '^LDR: 1 \| .*\| STATUS: NIGHT - NORMAL$' -and
            !($NormalOperation -and $sample -match '^LDR: 0 \| .*\| STATUS: DAYLIGHT$')) {
            throw "Expected a settled healthy sample, received: $sample"
        }
        $samples += $sample
    }
    foreach ($sample in $samples) {
        if ($sample -notmatch 'Voltage: ([0-9.]+) V \| Current: ([0-9.]+) A \| Power: ([0-9.]+) W') { throw 'Diagnostic measurement format invalid' }
        $voltage = [double]$Matches[1]
        $current = [double]$Matches[2]
        $power = [double]$Matches[3]
        if ($sample.StartsWith('LDR: 0')) {
            if ($voltage -ge 5 -or $current -ge 0.5) { throw 'Daylight sample does not show the lamp off' }
        } elseif ($voltage -lt 5 -or $current -le 0.5 -or $power -le 0) {
            throw 'Nighttime voltage, current or power does not clear the existing fault threshold'
        }
    }
    if (!$NormalOperation) {
        $status = Send 'RELOAD_CFG' 10 'PHASE22D_STATUS:[^\r\n]*preview=OFF'
        Assert-Status $status
    }
    if ($status -notmatch 'diag=OFF') { throw 'Final diagnostic display is not off' }
    $modemResult = 'PRIOR_QUALIFICATION'
    if (!$PhysicalOnly -and !$NormalOperation) {
        $serial.WriteLine('MODEM_CHECK')
        $uart = Pump 40 'UART2 \(GPIO16/GPIO17 @ [0-9]+\) : [A-Z]+'
        $modem = Pump 10 'MODEM_CHECK:uart=[^\r\n]*apn=[^,\r\n]+(?=\r?\n)'
        if ($Sid -eq 3 -and $uart -ne 'UART2 (GPIO16/GPIO17 @ 115200) : OK') {
            throw "Node 3 did not report its expected UART setting: $uart"
        }
        if (!$modem -or $modem -notmatch 'uart=OK,at=OK,sim=READY,creg=REGISTERED' -or
            $modem -notmatch 'cgreg=REGISTERED,cgatt=ATTACHED,apn=([^,\s]+)' -or $Matches[1] -eq 'UNSET') {
            throw 'Modem registration or packet attachment gate failed'
        }
        $modemResult = 'REGISTERED_ATTACHED'
    }
    $evidence = Join-Path $PSScriptRoot 'evidence'
    $null = [IO.Directory]::CreateDirectory($evidence)
    $file = Join-Path $evidence ("prelive-node$Sid-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
    [pscustomobject]@{ sid=$Sid; port=$Port; node=$expected.node; identity='PASS'; calibration='PASS';
        hmacEndpoint='PASS'; disarmed='PASS'; nightNormalSamples=@($samples | Where-Object { $_.StartsWith('LDR: 1') }).Count;
        daylightSamples=@($samples | Where-Object { $_.StartsWith('LDR: 0') }).Count; modem=$modemResult;
        evidence=$file } | ConvertTo-Json -Compress
} catch {
    $preflightError = $_.Exception.Message
    throw
} finally {
    if ($serial.IsOpen) { $serial.Close() }
    $serial.Dispose()
    if (!$file) {
        $evidence = Join-Path $PSScriptRoot 'evidence'
        $null = [IO.Directory]::CreateDirectory($evidence)
        $file = Join-Path $evidence ("prelive-node$Sid-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
    }
    [IO.File]::WriteAllLines($file,$lines,[Text.UTF8Encoding]::new($false))
    if ($preflightError) {
        [pscustomobject]@{ sid=$Sid; port=$Port; failure=$preflightError; evidence=$file;
            status=@($lines | Where-Object { $_ -like 'PHASE22D_STATUS:*' } | Select-Object -Last 1);
            diagnostics=@($lines | Where-Object { $_ -like 'LDR:*' } | Select-Object -Last 4) } | ConvertTo-Json -Depth 4 -Compress | Write-Output
    }
}
