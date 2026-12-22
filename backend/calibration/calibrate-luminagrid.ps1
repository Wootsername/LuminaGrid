[CmdletBinding()]
param(
    [ValidateSet('Menu','VerifyAll','VerifyNode','CalibrateNode','History','Rollback','LoadOnly')][string]$Mode = 'Menu',
    [ValidateRange(1,4)][int]$NodeSid = 1
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$cliScript = Join-Path $PSScriptRoot 'calibration-cli.cjs'
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$nodeExe = Join-Path $base 'tools\node-24.22.3\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = 'node' }

function Invoke-CalCli([string]$Command, [string]$Arg = '', $JsonBody = $null) {
    $cliArgs = @($cliScript, $Command)
    if ($Arg) { $cliArgs += $Arg }
    if ($null -ne $JsonBody) {
        $payload = ($JsonBody | ConvertTo-Json -Depth 10 -Compress)
        $out = $payload | & $nodeExe @cliArgs 2>&1
    } else {
        $out = & $nodeExe @cliArgs 2>&1
    }
    $code = $LASTEXITCODE
    $text = ($out | Out-String).Trim()
    $parsed = $null
    try { $parsed = $text | ConvertFrom-Json } catch {}
    return @{ exitCode = $code; raw = $text; json = $parsed }
}

function Assert-NoActiveProductionSession {
    foreach ($rel in @('phase59\active-session.json','phase60-stage8\origin.lock','phase60-stage10\origin.lock','phase60-four-node\origin.lock')) {
        if (Test-Path -LiteralPath (Join-Path $base $rel)) {
            throw "Active production/staging lock detected ($rel). Stop LuminaGrid first (STOP_LUMINAGRID.cmd or STOP_LUMINAGRID_NODE1.cmd)."
        }
    }
    if (Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue) {
        throw "Local ingestion origin on port 8443 is currently active. Stop production before calibration."
    }
}

function New-NodeSerial([string]$Port) {
    $sp = [IO.Ports.SerialPort]::new($Port, 115200, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)
    $sp.DtrEnable = $false
    $sp.RtsEnable = $false
    $sp.NewLine = [string][char]10
    $sp.ReadBufferSize = 65536
    $sp.WriteTimeout = 1000
    return $sp
}

function Parse-StatusBanner([string]$Line) {
    $prefix = 'PHASE22D_STATUS:'
    if (-not $Line -or -not $Line.StartsWith($prefix, [StringComparison]::Ordinal)) { return $null }
    $fields = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach ($part in $Line.Substring($prefix.Length).Split(',')) {
        $eq = $part.IndexOf('=')
        if ($eq -le 0) { return $null }
        $k = $part.Substring(0, $eq).Trim()
        $v = $part.Substring($eq + 1).Trim()
        if (-not $k -or -not $v -or $fields.ContainsKey($k)) { return $null }
        $fields.Add($k, $v)
    }
    if (-not $fields.ContainsKey('node') -or -not $fields.ContainsKey('sid')) { return $null }
    return $fields
}

function Send-SerialExpect($Serial, [string]$Command, [string]$Regex, [int]$TimeoutSec = 15, [switch]$NoSend, [string]$InitialBuffer = '') {
    if (-not $NoSend -and $Command) {
        $Serial.DiscardInBuffer()
        Start-Sleep -Milliseconds 60
        $null = $Serial.ReadExisting()
        $Serial.WriteLine($Command)
    }
    $buf = $InitialBuffer
    $captured = New-Object System.Text.StringBuilder
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $retried = $false
    while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
        $chunk = $Serial.ReadExisting()
        if ($chunk) {
            $buf += $chunk
            [void]$captured.Append($chunk)
        }
        while (($nl = $buf.IndexOf([char]10)) -ge 0) {
            $line = $buf.Substring(0, $nl).TrimEnd([char]13)
            $buf = $buf.Substring($nl + 1)
            $m = [regex]::Match($line, $Regex)
            if ($m.Success) {
                return @{ matched = $true; value = $m.Value; line = $line; remainder = $buf; raw = $captured.ToString() }
            }
            if ($line -cmatch '^ERR:[^\r\n]+$') {
                return @{ matched = $false; error = $line; remainder = $buf; raw = $captured.ToString() }
            }
        }
        if ($buf.Length -gt 16384) { $buf = $buf.Substring($buf.Length - 8192) }
        if (-not $NoSend -and $Command -ceq 'STATUS' -and -not $retried -and $sw.Elapsed.TotalSeconds -ge 4) {
            $Serial.WriteLine('STATUS')
            $retried = $true
        }
        Start-Sleep -Milliseconds 60
    }
    return @{ matched = $false; error = "TIMEOUT after $Command"; remainder = $buf; raw = $captured.ToString() }
}

function Read-StatusBanner($Serial, [string]$Command = 'STATUS', [int]$TimeoutSec = 12) {
    $res = Send-SerialExpect $Serial $Command '^PHASE22D_STATUS:node=node00[1-4],sid=[1-4],[^\r\n]+$' $TimeoutSec
    if (-not $res.matched) { return $null }
    return $res.value
}

function Ensure-NodeDisarmedForMaintenance($Serial, [string]$ExpectedSid) {
    # Drain any stale RX bytes from port open, then acquire a fresh complete STATUS banner.
    Start-Sleep -Milliseconds 250
    $Serial.DiscardInBuffer()
    Start-Sleep -Milliseconds 80
    $null = $Serial.ReadExisting()

    $banner = Read-StatusBanner $Serial 'STATUS' 12
    if (-not $banner) {
        throw "Could not read a fresh STATUS banner from Node $ExpectedSid on $($Serial.PortName)."
    }
    $fields = Parse-StatusBanner $banner
    if (-not $fields -or $fields['node'] -cne "node00$ExpectedSid" -or $fields['sid'] -cne $ExpectedSid) {
        throw "Device identity mismatch on $($Serial.PortName): expected node00$ExpectedSid/sid=$ExpectedSid, got: $banner"
    }

    # Universal firmware disarm protocol: SET_FLAG SMS 0 / SET_FLAG GPRS 0 works on BOTH
    # currently installed legacy firmware AND phase22n-cal-lock-v2 firmware. Only write flags if armed.
    $changed = $false
    if ($fields['sms'] -cne 'DISARMED') {
        $smsRes = Send-SerialExpect $Serial 'SET_FLAG SMS 0' '^PHASE22D_STATUS:node=node00[1-4],sid=[1-4],[^\r\n]+$' 12
        if (-not $smsRes.matched) {
            throw "Failed to disarm SMS via SET_FLAG SMS 0 on Node ${ExpectedSid}: $($smsRes.error)"
        }
        $banner = $smsRes.value
        $fields = Parse-StatusBanner $banner
        $changed = $true
    }
    if ($fields['gprs'] -cne 'DISARMED') {
        $gprsRes = Send-SerialExpect $Serial 'SET_FLAG GPRS 0' '^PHASE22D_STATUS:node=node00[1-4],sid=[1-4],[^\r\n]+$' 12
        if (-not $gprsRes.matched) {
            throw "Failed to disarm GPRS via SET_FLAG GPRS 0 on Node ${ExpectedSid}: $($gprsRes.error)"
        }
        $banner = $gprsRes.value
        $fields = Parse-StatusBanner $banner
        $changed = $true
    }

    # Always confirm with a fresh post-check STATUS banner before allowing maintenance entry.
    if ($changed) {
        $banner = Read-StatusBanner $Serial 'STATUS' 12
        $fields = Parse-StatusBanner $banner
    }
    if (-not $fields -or $fields['node'] -cne "node00$ExpectedSid" -or $fields['sid'] -cne $ExpectedSid) {
        throw "Fresh post-disarm STATUS identity verification failed on Node $ExpectedSid."
    }
    if ($fields['gprs'] -cne 'DISARMED' -or $fields['sms'] -cne 'DISARMED') {
        throw "Could not confirm gprs=DISARMED and sms=DISARMED on Node $ExpectedSid (observed gprs=$($fields['gprs']), sms=$($fields['sms']))."
    }
    return @{ banner = $banner; fields = $fields }
}

function Discover-ConnectedNodes {
    $serialNames = [IO.Ports.SerialPort]::GetPortNames()
    $candidates = @(Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Status -eq 'OK' -and $_.InstanceId -match '^USB\\VID_10C4&PID_EA60' -and
            $_.FriendlyName -match '\((COM[1-9][0-9]*)\)$' -and $Matches[1] -in $serialNames) { $Matches[1] }
    } | Sort-Object -Unique)

    $discovered = @{}
    foreach ($port in $candidates) {
        $sp = New-NodeSerial $port
        try {
            $sp.Open()
            Start-Sleep -Milliseconds 250
            $banner = Read-StatusBanner $sp 'STATUS' 10
            if ($banner -and $banner -match '^PHASE22D_STATUS:node=node00([1-4]),sid=\1,') {
                $sid = $Matches[1]
                if ($discovered.ContainsKey($sid)) {
                    Write-Warning "Duplicate Node $sid found on $($discovered[$sid].port) and $port!"
                    continue
                }
                $discovered[$sid] = @{ sid = $sid; port = $port; banner = $banner }
            }
        } catch {
            Write-Warning "Skipping ${port}: $($_.Exception.Message)"
        } finally {
            try { $sp.Dispose() } catch {}
        }
    }
    return $discovered
}

function Read-DiagRawSnapshot($Serial, [int]$TimeoutSec = 5) {
    $onRes = Send-SerialExpect $Serial 'DIAG RAW ON' '^OK:DIAG_RAW=ON' 4
    $snap = $null
    try {
        $buf = if ($onRes -and $onRes.remainder) { $onRes.remainder } else { '' }
        $sw = [Diagnostics.Stopwatch]::StartNew()
        while ($null -eq $snap -and $sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
            $buf += $Serial.ReadExisting()
            while (($nl = $buf.IndexOf([char]10)) -ge 0) {
                $line = $buf.Substring(0, $nl).Trim()
                $buf = $buf.Substring($nl + 1)
                if ($line -match '^DIAG_RAW:ldr=([01])\([^)]+\),settling=([01]),vRaw=([0-9]+),vMv=([0-9.]+),.*?,iRaw=([0-9]+),iMv=([0-9.]+)') {
                    $snap = @{
                        ldr      = [int]$Matches[1]
                        settling = [int]$Matches[2]
                        vRaw     = [int]$Matches[3]
                        vMv      = [double]::Parse($Matches[4], [Globalization.CultureInfo]::InvariantCulture)
                        iRaw     = [int]$Matches[5]
                        iMv      = [double]::Parse($Matches[6], [Globalization.CultureInfo]::InvariantCulture)
                        rawLine  = $line
                    }
                    break
                }
            }
            Start-Sleep -Milliseconds 80
        }
    } finally {
        try { $null = Send-SerialExpect $Serial 'DIAG RAW OFF' '^OK:DIAG_RAW=OFF' 3 } catch {}
    }
    return $snap
}

function Assert-CurrentAdcReadyForZeroCal($Serial, [string]$Sid) {
    $snap = Read-DiagRawSnapshot $Serial 5
    if (-not $snap) { return $null }
    if ($snap.ldr -ne 0 -or $snap.settling -ne 0) {
        throw ("Pre-CAL_ZERO check failed on Node ${Sid}: device is not settled in DAYLIGHT/bulb-OFF state (ldr=$($snap.ldr), settling=$($snap.settling)). Expose LDR so bulb turns OFF and wait 3-5 seconds.")
    }
    if ($snap.iMv -lt 200.0 -or $snap.iMv -gt 3100.0) {
        $expectedHint = if ($Sid -in @('3','4')) { '~600-900 mV (20k/10k divider)' } else { '~1400-1850 mV (10k/20k divider)' }
        throw ("Pre-CAL_ZERO check failed on Node ${Sid}: GPIO35 current ADC reads iRaw=$($snap.iRaw), iMv=$($snap.iMv) mV with bulb OFF, which is outside firmware computeBootZeroMv valid range [200, 3100] mV. Firmware silently rejects out-of-range zero-cal samples instead of printing DONE. Check ACS712 5V VCC power, GND, and OUT -> divider -> GPIO35 wiring (expected $expectedHint).")
    }
    return $snap
}

function Sample-DiagReadings($Serial, [int]$Count = 5, [int]$TimeoutSec = 18) {
    $samples = @()
    $null = Send-SerialExpect $Serial 'DIAG ON' 'OK:DIAG=ON' 5
    try {
        $buf = ''
        $sw = [Diagnostics.Stopwatch]::StartNew()
        while ($samples.Count -lt $Count -and $sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
            $buf += $Serial.ReadExisting()
            $lines = $buf -split "`n"
            $buf = $lines[-1]
            for ($i = 0; $i -lt $lines.Count - 1; $i++) {
                $line = $lines[$i].Trim()
                if ($line -match 'DIAG:vRaw=[^,]+,iRaw=[^,]+,iMv=[^,]+,V=([0-9.]+),I=([0-9.]+),W=([0-9.]+),LDR=([01]),settling=([01]),status=([^\r\n]+)') {
                    if ($Matches[5] -eq '0') {
                        $samples += @{
                            voltage = [double]$Matches[1]
                            current = [double]$Matches[2]
                            watts   = [double]$Matches[3]
                            ldr     = [int]$Matches[4]
                            status  = $Matches[6]
                        }
                    }
                }
            }
            Start-Sleep -Milliseconds 100
        }
    } finally {
        try { $null = Send-SerialExpect $Serial 'DIAG OFF' 'OK:DIAG=OFF' 4 } catch {}
    }
    return $samples
}

function Show-VerifyAll {
    Assert-NoActiveProductionSession
    $null = Invoke-CalCli 'bootstrap'
    Write-Host "`nScanning connected CP210x USB serial ports..." -ForegroundColor Cyan
    $nodes = Discover-ConnectedNodes
    if ($nodes.Count -eq 0) {
        Write-Host "No LuminaGrid physical nodes detected on USB serial." -ForegroundColor Yellow
        return
    }
    foreach ($sid in @('1','2','3','4')) {
        if (-not $nodes.ContainsKey($sid)) {
            Write-Host ("  Node {0} (P-00{0}): NOT CONNECTED" -f $sid) -ForegroundColor DarkGray
            continue
        }
        $entry = $nodes[$sid]
        $sp = New-NodeSerial $entry.port
        $after = $null
        try {
            $sp.Open()
            Start-Sleep -Milliseconds 250
            $after = Read-StatusBanner $sp 'RELOAD_CFG' 10
        } finally { try { $sp.Dispose() } catch {} }

        $ver = Invoke-CalCli 'verify-device' '' @{
            sid = $sid
            bannerBefore = $entry.banner
            bannerAfterReload = $after
            requireDisarmed = $true
        }
        if ($ver.exitCode -eq 0) {
            Write-Host ("  [PASS] Node {0} (P-00{0}) on {1}: {2}" -f $sid, $entry.port, $ver.json.message) -ForegroundColor Green
        } else {
            Write-Host ("  [FAIL] Node {0} (P-00{0}) on {1}: {2}" -f $sid, $entry.port, $(if ($ver.json) { $ver.json.message } else { $ver.raw })) -ForegroundColor Red
        }
    }
}

function Invoke-VerifySingleNode([string]$Sid) {
    Assert-NoActiveProductionSession
    $null = Invoke-CalCli 'bootstrap'
    $nodes = Discover-ConnectedNodes
    if (-not $nodes.ContainsKey($Sid)) {
        Write-Host "Node $Sid (P-00$Sid) is not currently connected via USB." -ForegroundColor Red
        return
    }
    $entry = $nodes[$Sid]
    Write-Host "`nFound Node $Sid (P-00$Sid) on $($entry.port)" -ForegroundColor Cyan
    $sp = New-NodeSerial $entry.port
    try {
        $sp.Open()
        Start-Sleep -Milliseconds 250
        $after = Read-StatusBanner $sp 'RELOAD_CFG' 10
        $ver = Invoke-CalCli 'verify-device' '' @{
            sid = $Sid
            bannerBefore = $entry.banner
            bannerAfterReload = $after
            requireDisarmed = $true
        }
        Write-Host ("Registry Check: " + $(if ($ver.json) { $ver.json.message } else { $ver.raw })) -ForegroundColor $(if ($ver.exitCode -eq 0) { 'Green' } else { 'Yellow' })

        $doMeter = Read-Host "Perform optional live multimeter accuracy check against +-5% tolerance? (Y/N)"
        if ($doMeter -match '^[Yy]') {
            Write-Host "`n--- LIVE ACCURACY CHECK INSTRUCTIONS (Node $Sid / P-00$Sid) ---" -ForegroundColor Cyan
            Write-Host "1. Cover the LDR so the lamp turns ON (NIGHT - NORMAL) and wait 3 seconds to stabilize."
            Write-Host "2. Measure DC VOLTAGE across the lamp load terminals (multimeter in PARALLEL, DC Volts V mode)."
            Write-Host "3. Measure DC CURRENT in SERIES with the lamp wire (NEVER connect ammeter across the 12V supply!)."
            $refV = Read-Host "Enter actual multimeter DC Voltage (V) across load"
            $refA = Read-Host "Enter actual multimeter DC Current (A) in series"
            Write-Host "Sampling 5 stabilized sensor readings from Node $Sid..."
            $samples = Sample-DiagReadings $sp 5 18
            $chk = Invoke-CalCli 'check-verification' '' @{
                calibrationSampleId = 'existing-persisted'
                verificationSampleId = ('verify-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
                measuredVoltageV = [double]$refV
                measuredCurrentA = [double]$refA
                zeroCurrentOffA = 0
                samples = $samples
            }
            if ($chk.exitCode -eq 0) {
                $v = $chk.json.verification
                Write-Host ("[PASS] Within approved +-5% tolerance! V_err=$($v.voltageErrorPct)%, I_err=$($v.currentErrorPct)%. No recalibration required." ) -ForegroundColor Green
            } else {
                Write-Host ("[FAIL] Outside tolerance or unstable: " + $chk.raw) -ForegroundColor Red
                Write-Host "Recommendation: Select Option $Sid from the main menu to run guided calibration." -ForegroundColor Yellow
            }
        }
    } finally {
        try { $sp.Dispose() } catch {}
    }
}

function Get-ProfileVariantLabel($Profile) {
    if ($Profile -and $Profile.PSObject.Properties.Match('sensorVariant').Count -gt 0 -and $Profile.sensorVariant) {
        return [string]$Profile.sensorVariant
    }
    return 'ACS712_5A'
}

function Select-Acs712SensorVariant([string]$Sid, [string]$CurrentVariant) {
    $varInfo = Invoke-CalCli 'variants' $Sid
    $b5  = if ($varInfo.json -and $varInfo.json.variants.ACS712_5A.bounds)  { $varInfo.json.variants.ACS712_5A.bounds.sensMvA }  else { @{ min = 20; max = 120 } }
    $b20 = if ($varInfo.json -and $varInfo.json.variants.ACS712_20A.bounds) { $varInfo.json.variants.ACS712_20A.bounds.sensMvA } else { @{ min = 15; max = 65 } }
    $divLabel = if ($varInfo.json -and $varInfo.json.variants.ACS712_5A.dividerTopology) { $varInfo.json.variants.ACS712_5A.dividerTopology.label } else { 'divider' }

    Write-Host "`n--- SELECT ACS712 CURRENT SENSOR VARIANT (Node $Sid / $divLabel) ---" -ForegroundColor Cyan
    Write-Host ("  Currently registered variant: {0}" -f $CurrentVariant)
    Write-Host ("  1. ACS712 5A  (185 mV/A nominal -> Node {0} expected sensMvA bounds [{1}, {2}] mV/A)" -f $Sid, $b5.min, $b5.max)
    Write-Host ("  2. ACS712 20A (100 mV/A nominal -> Node {0} expected sensMvA bounds [{1}, {2}] mV/A)" -f $Sid, $b20.min, $b20.max)
    $defaultOpt = if ($CurrentVariant -ceq 'ACS712_20A') { '2' } else { '1' }
    $pick = Read-Host "Select sensor variant [1=ACS712 5A, 2=ACS712 20A, ENTER=keep $CurrentVariant, Q=cancel]"
    if ($null -eq $pick) { return $null }
    $pick = $pick.Trim()
    if ($pick -match '^[Qq]') { return $null }
    if ($pick -eq '') { $pick = $defaultOpt }
    if ($pick -eq '1' -or $pick -match '^(?i)5A|ACS712[_-]?0?5A$') { return 'ACS712_5A' }
    if ($pick -eq '2' -or $pick -match '^(?i)20A|ACS712[_-]?20A$') { return 'ACS712_20A' }
    throw "Invalid ACS712 sensor variant selection: '$pick'. Choose 1 (ACS712 5A) or 2 (ACS712 20A)."
}

function Parse-CandidateCoefficients([string]$ZeroResp, [string]$VoltResp, [string]$CurrResp) {
    $mZ = [regex]::Match([string]$ZeroResp, '^OK:ZERO_CAL_(?:DRAFT_)?DONE_MV=([0-9.]+)')
    $mV = [regex]::Match([string]$VoltResp, '^OK:CAL_VOLT_(?:DRAFT_)?RATIO=([0-9.]+)')
    $mI = [regex]::Match([string]$CurrResp, '^OK:CAL_CURR_(?:DRAFT_)?SENS_MVA=([0-9.]+)')
    if (-not $mZ.Success -or -not $mV.Success -or -not $mI.Success) {
        throw "Could not parse candidate coefficients from firmware responses: zero='$ZeroResp', volt='$VoltResp', curr='$CurrResp'"
    }
    return @{
        vDiv    = [double]::Parse($mV.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture)
        zeroMv  = [double]::Parse($mZ.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture)
        sensMvA = [double]::Parse($mI.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture)
    }
}

function Get-DiagnosticWiringHints([string]$Sid, $Candidate, [string]$SensorVariant = 'ACS712_5A') {
    $hints = @()
    if ($Candidate.vDiv -gt 7.5 -or $Candidate.vDiv -lt 3.5) {
        $hints += "vDiv=$($Candidate.vDiv) out of [3.5, 7.5]: Check GPIO34 5:1 voltage sensor wiring, resistor values/breadboard contact resistance, common GND between 12V load and ESP32, and verify DC voltage reading across load terminals."
    }
    if ($Candidate.zeroMv -lt 500.0 -or $Candidate.zeroMv -gt 2200.0) {
        $hints += "zeroMv=$($Candidate.zeroMv) mV out of [500, 2200]: Measure ACS712 VCC-to-GND at the sensor pins (should be ~5.0 V, not sagging), inspect the GPIO35 resistor divider (20k/10k on Nodes 3-4, 10k/20k on Nodes 1-2), and check shared GND."
    }
    if ($SensorVariant -ceq 'ACS712_20A') {
        $sensHigh = if ($Sid -in @('3','4')) { 65.0 } else { 110.0 }
        $sensLow  = if ($Sid -in @('3','4')) { 15.0 } else { 30.0 }
    } else {
        $sensHigh = if ($Sid -in @('3','4')) { 120.0 } else { 195.0 }
        $sensLow  = if ($Sid -in @('3','4')) { 20.0 } else { 60.0 }
    }
    if ($Candidate.sensMvA -gt $sensHigh -or $Candidate.sensMvA -lt $sensLow) {
        $hints += "sensMvA=$($Candidate.sensMvA) mV/A out of Node $Sid ($SensorVariant) bounds [$sensLow, $sensHigh]: Confirm the selected ACS712 variant matches the physical chip (5A=185 mV/A, 20A=100 mV/A), check GPIO35 divider resistors, and verify no 5V rail sag or ground lift under lamp load."
    }
    return $hints
}

function Invoke-PreSaveCoefficientGate($Serial, [string]$Sid, $Candidate, $ActiveProfile, $PreSessionCoeffs, [bool]$UnlockedCalLock, [string]$SensorVariant = 'ACS712_5A') {
    $valRes = Invoke-CalCli 'validate-coeffs' '' @{
        sid = $Sid
        sensorVariant = $SensorVariant
        coefficients = $Candidate
    }
    $reuseError = $null
    $prevVariant = Get-ProfileVariantLabel $ActiveProfile
    if ($ActiveProfile -and $prevVariant -cne $SensorVariant -and $ActiveProfile.coefficients) {
        $sameZero = [math]::Abs([double]$Candidate.zeroMv - [double]$ActiveProfile.coefficients.zeroMv) -le 0.015
        $sameSens = [math]::Abs([double]$Candidate.sensMvA - [double]$ActiveProfile.coefficients.sensMvA) -le 0.0015
        if ($sameZero -and $sameSens) {
            $reuseError = "Variant changed ($prevVariant -> $SensorVariant) but zeroMv and sensMvA match the previous sensor profile; fresh calibration of the new sensor is required."
        }
    }

    if (-not $reuseError -and $valRes.exitCode -eq 0 -and $valRes.json -and $valRes.json.ok) {
        return @{ ok = $true; normalized = $valRes.json.normalized; bounds = $valRes.json.bounds; sensorVariant = $SensorVariant }
    }

    $errText = if ($reuseError) { $reuseError } elseif ($valRes.json -and $valRes.json.errors) { ($valRes.json.errors -join '; ') } else { $valRes.raw }
    $hints = Get-DiagnosticWiringHints $Sid $Candidate $SensorVariant

    # Discard draft RAM coefficients and restore untouched pre-session persisted NVS BEFORE any SAVE_CAL!
    $reloaded = $null
    try {
        if ($UnlockedCalLock) { $null = Send-SerialExpect $Serial 'CAL_LOCK' 'OK:CAL_LOCK=LOCKED' 4 }
        $reloaded = Read-StatusBanner $Serial 'RELOAD_CFG' 8
    } catch {}

    try {
        $null = Invoke-CalCli 'record-audit' '' @{
            eventType = 'PRE_SAVE_VALIDATION_REJECTED'
            sid = $Sid
            sensorVariant = $SensorVariant
            previousSensorVariant = $prevVariant
            nvsCommitted = $false
            requiresOperatorRecovery = $false
            authorizedRegistryProfileId = if ($ActiveProfile) { $ActiveProfile.profileId } else { $null }
            authorizedRegistryCoefficients = if ($ActiveProfile) { $ActiveProfile.coefficients } else { $null }
            preSessionNvsCoefficients = $PreSessionCoeffs
            candidateCoefficients = $Candidate
            postReloadBanner = $reloaded
            reason = $errText
            wiringHints = $hints
        }
    } catch {}

    return @{
        ok = $false
        error = $errText
        hints = $hints
        sensorVariant = $SensorVariant
        postReloadBanner = $reloaded
    }
}

function Invoke-PostSaveFailureRecovery($Serial, [string]$Sid, $ActiveProfile, $PreSessionCoeffs, $AttemptedCoeffs, [string]$FailureReason, [bool]$UnlockedCalLock) {
    $currentPersistedBanner = $null
    $currentPersistedCoeffs = $null
    try {
        if ($Serial -and $Serial.IsOpen) {
            if ($UnlockedCalLock) { $null = Send-SerialExpect $Serial 'CAL_LOCK' 'OK:CAL_LOCK=LOCKED' 4 }
            $currentPersistedBanner = Read-StatusBanner $Serial 'RELOAD_CFG' 8
            if ($currentPersistedBanner) {
                $cf = Parse-StatusBanner $currentPersistedBanner
                if ($cf -and $cf.ContainsKey('vDiv') -and $cf.ContainsKey('zeroMv') -and $cf.ContainsKey('sensMvA')) {
                    $currentPersistedCoeffs = @{
                        vDiv    = [double]$cf['vDiv']
                        zeroMv  = [double]$cf['zeroMv']
                        sensMvA = [double]$cf['sensMvA']
                    }
                }
            }
        }
    } catch {}

    $auditRes = $null
    try {
        $auditRes = Invoke-CalCli 'record-audit' '' @{
            eventType = 'POST_SAVE_VERIFICATION_FAILED'
            sid = $Sid
            nvsCommitted = $true
            requiresOperatorRecovery = $true
            authorizedRegistryProfileId = if ($ActiveProfile) { $ActiveProfile.profileId } else { $null }
            authorizedRegistryCoefficients = if ($ActiveProfile) { $ActiveProfile.coefficients } else { $null }
            preSessionNvsCoefficients = $PreSessionCoeffs
            attemptedCoefficients = $AttemptedCoeffs
            currentPersistedNvsCoefficients = $currentPersistedCoeffs
            currentPersistedBanner = $currentPersistedBanner
            reason = $FailureReason
        }
    } catch {}

    return @{
        nvsCommitted = $true
        currentPersistedBanner = $currentPersistedBanner
        currentPersistedCoeffs = $currentPersistedCoeffs
        auditLogFile = if ($auditRes -and $auditRes.json) { $auditRes.json.auditLogFile } else { $null }
    }
}

function Invoke-GuidedCalibration([string]$Sid) {
    Assert-NoActiveProductionSession
    $null = Invoke-CalCli 'bootstrap'
    Write-Host "`nDiscovering physical Node $Sid (P-00$Sid)..." -ForegroundColor Cyan
    $nodes = Discover-ConnectedNodes
    if (-not $nodes.ContainsKey($Sid)) {
        Write-Host "[ERROR] Node $Sid (P-00$Sid) was not detected on any CP210x COM port. Check USB cable & power." -ForegroundColor Red
        return
    }
    $entry = $nodes[$Sid]
    $port = $entry.port
    $activeReg = (Invoke-CalCli 'active' $Sid).json.profile
    $currentVariant = Get-ProfileVariantLabel $activeReg

    Write-Host "=================================================================" -ForegroundColor Cyan
    Write-Host "  GUIDED MULTIMETER CALIBRATION: Node $Sid (P-00$Sid) on $port" -ForegroundColor Cyan
    Write-Host "=================================================================" -ForegroundColor Cyan
    Write-Host ("Authorized Registry Profile : {0} (v{1}, {2}) -> vDiv={3}, zeroMv={4}, sensMvA={5}" -f $activeReg.profileId, $activeReg.version, $currentVariant, $activeReg.coefficients.vDiv, $activeReg.coefficients.zeroMv, $activeReg.coefficients.sensMvA)
    Write-Host ("Current Device Banner       : " + $entry.banner)

    $selectedVariant = Select-Acs712SensorVariant $Sid $currentVariant
    if (-not $selectedVariant) { Write-Host "Cancelled safely. No changes made." -ForegroundColor Yellow; return }
    if ($selectedVariant -cne $currentVariant) {
        Write-Host ("`n[VARIANT CHANGE] Switching Node {0} from {1} to {2}." -f $Sid, $currentVariant, $selectedVariant) -ForegroundColor Yellow
        Write-Host "  Fresh bulb-OFF zero-current (CAL_ZERO CONFIRM_OFF), voltage (CAL_VOLT), and load-current (CAL_CURR)" -ForegroundColor Yellow
        Write-Host "  calibration is REQUIRED. Previous sensor offset/sensitivity values will NOT be reused." -ForegroundColor Yellow
    } else {
        Write-Host ("  [OK] Selected sensor variant: {0}" -f $selectedVariant) -ForegroundColor Green
    }

    $proceed = Read-Host "`nType CALIBRATE to enter maintenance mode on Node $Sid ($selectedVariant) (anything else cancels)"
    if ($null -eq $proceed -or $proceed.Trim() -cne 'CALIBRATE') { Write-Host "Cancelled safely. No changes made." -ForegroundColor Yellow; return }

    $sp = New-NodeSerial $port
    $unlockedCalLock = $false
    $nvsCommitted = $false
    $preSessionCoeffs = $null
    $candidateCoeffs = $null
    try {
        $sp.Open()
        # Require a fresh, complete, identity-verified STATUS confirming both GPRS & SMS are DISARMED
        $disarmedState = Ensure-NodeDisarmedForMaintenance $sp $Sid
        $statusDisarmed = $disarmedState.banner
        $statusFields = $disarmedState.fields
        Write-Host ("[OK] Verified Node {0} on {1}: gprs={2}, sms={3}" -f $Sid, $port, $statusFields['gprs'], $statusFields['sms']) -ForegroundColor Green

        # Snapshot pre-session persisted NVS explicitly (distinct from authorized registry profile)
        $preSessionBanner = Read-StatusBanner $sp 'RELOAD_CFG' 10
        $preSessionFields = Parse-StatusBanner $preSessionBanner
        if ($preSessionFields -and $preSessionFields.ContainsKey('vDiv') -and $preSessionFields.ContainsKey('zeroMv') -and $preSessionFields.ContainsKey('sensMvA')) {
            $preSessionCoeffs = @{
                vDiv    = [double]$preSessionFields['vDiv']
                zeroMv  = [double]$preSessionFields['zeroMv']
                sensMvA = [double]$preSessionFields['sensMvA']
            }
            Write-Host ("Pre-Session Persisted NVS   : vDiv={0}, zeroMv={1}, sensMvA={2}" -f $preSessionCoeffs.vDiv, $preSessionCoeffs.zeroMv, $preSessionCoeffs.sensMvA) -ForegroundColor Cyan
        }

        # Unlock firmware calibration lock if running lock-capable firmware (phase22n-cal-lock-v2)
        if ($statusFields.ContainsKey('calLock')) {
            $uRes = Send-SerialExpect $sp 'CAL_UNLOCK CONFIRM_MAINTENANCE' '^OK:CAL_LOCK=UNLOCKED' 6
            if (-not $uRes.matched) { throw "Firmware rejected CAL_UNLOCK: $($uRes.error)" }
            $unlockedCalLock = $true
            Write-Host "[OK] Firmware calibration maintenance lock unlocked." -ForegroundColor Green
        }

        # STEP 1: ZERO-CURRENT CALIBRATION (BULB OFF)
        Write-Host "`n--- STEP 1 OF 4: ZERO-CURRENT CALIBRATION (BULB OFF) ---" -ForegroundColor Yellow
        Write-Host "  1. EXPOSE the LDR sensor to daylight/bright light so the hardware relay turns the bulb OFF."
        Write-Host "  2. Visually confirm the bulb is completely OFF (0.00 A on series multimeter)."
        Write-Host "  3. Wait at least 3 seconds after the relay clicks OFF."
        $c1 = Read-Host "Confirm bulb is physically OFF and press ENTER (or type Q to cancel)"
        if ($null -eq $c1 -or $c1.Trim() -match '^[Qq]') { throw "Operator cancelled at Step 1." }
        $preZeroSnap = Assert-CurrentAdcReadyForZeroCal $sp $Sid
        if ($preZeroSnap) {
            Write-Host ("  [OK] Pre-CAL_ZERO raw ADC check: ldr={0}, iRaw={1}, iMv={2} mV (within [200, 3100] mV)" -f $preZeroSnap.ldr, $preZeroSnap.iRaw, $preZeroSnap.iMv) -ForegroundColor Green
        }
        $zStart = Send-SerialExpect $sp 'CAL_ZERO CONFIRM_OFF' '^OK:CAL_ZERO_' 10
        if (-not $zStart.matched) { throw "CAL_ZERO rejected: $($zStart.error)" }
        Write-Host "Collecting 1000 zero-current ADC samples..."
        $zDone = Send-SerialExpect $sp '' '^OK:ZERO_CAL_(DRAFT_)?DONE_MV=([0-9.]+)' 25 -NoSend -InitialBuffer $zStart.remainder
        if (-not $zDone.matched) {
            $diagNote = ''
            try {
                $tSnap = Read-DiagRawSnapshot $sp 4
                if ($tSnap) { $diagNote = " (live DIAG_RAW: ldr=$($tSnap.ldr), settling=$($tSnap.settling), iRaw=$($tSnap.iRaw), iMv=$($tSnap.iMv) mV)" }
            } catch {}
            throw "Zero-current calibration did not complete: $($zDone.error)$diagNote"
        }
        Write-Host ("  [OK] " + $zDone.value) -ForegroundColor Green

        # STEP 2: VOLTAGE CALIBRATION (BULB ON, PARALLEL VOLTMETER)
        Write-Host "`n--- STEP 2 OF 4: VOLTAGE CALIBRATION (PARALLEL DC VOLTS) ---" -ForegroundColor Yellow
        Write-Host "  1. COVER the LDR sensor so the bulb turns ON (NIGHT - NORMAL)."
        Write-Host "  2. Set multimeter to DC VOLTAGE (V DC) and measure IN PARALLEL across the lamp load terminals."
        Write-Host "  3. Wait 3 seconds for the load voltage to stabilize. Use the ACTUAL meter reading (do not assume 12.00 V)."
        $mmVStr = Read-Host "Enter actual multimeter DC Voltage (V, e.g. 12.14) or Q to cancel"
        if ($null -eq $mmVStr -or $mmVStr.Trim() -match '^[Qq]') { throw "Operator cancelled at Step 2." }
        $mmV = [double]$mmVStr.Trim()
        if ($unlockedCalLock) { $null = Send-SerialExpect $sp 'CAL_EXTEND' '^OK:CAL_LOCK=EXTENDED' 3 }
        $vRes = Send-SerialExpect $sp ("CAL_VOLT " + $mmV.ToString('F2',[Globalization.CultureInfo]::InvariantCulture)) '^OK:CAL_VOLT_(DRAFT_)?RATIO=([0-9.]+)' 10
        if (-not $vRes.matched) { throw "CAL_VOLT failed: $($vRes.error)" }
        Write-Host ("  [OK] " + $vRes.value) -ForegroundColor Green

        # STEP 3: CURRENT CALIBRATION (BULB ON, SERIES AMMETER)
        Write-Host "`n--- STEP 3 OF 4: CURRENT CALIBRATION (SERIES DC AMPS) ---" -ForegroundColor Yellow
        Write-Host "  SAFETY WARNING: NEVER connect a multimeter in AMPS mode directly across the power supply!" -ForegroundColor Red
        Write-Host "  1. Keep the LDR COVERED (bulb ON) and multimeter wired IN SERIES with the lamp wire (10A DC mode)."
        Write-Host "  2. Wait 3 seconds for bulb current to stabilize."
        $mmAStr = Read-Host "Enter actual multimeter DC Current (A, e.g. 1.42) or Q to cancel"
        if ($null -eq $mmAStr -or $mmAStr.Trim() -match '^[Qq]') { throw "Operator cancelled at Step 3." }
        $mmA = [double]$mmAStr.Trim()

        $refCheck = Invoke-CalCli 'validate-ref' '' @{ voltageV = $mmV; currentA = $mmA; zeroAmps = 0 }
        if ($refCheck.exitCode -ne 0) { throw "Reference measurement rejected: $($refCheck.raw)" }

        $iRes = Send-SerialExpect $sp ("CAL_CURR " + $mmA.ToString('F3',[Globalization.CultureInfo]::InvariantCulture)) '^OK:CAL_CURR_(DRAFT_)?SENS_MVA=([0-9.]+)' 10
        if (-not $iRes.matched) { throw "CAL_CURR failed: $($iRes.error)" }
        Write-Host ("  [OK] " + $iRes.value) -ForegroundColor Green

        # MANDATORY PRE-SAVE HARDWARE COEFFICIENT VALIDATION GATE (BLOCKS SAVE_CAL ON INVALID CANDIDATES!)
        $candidateCoeffs = Parse-CandidateCoefficients $zDone.value $vRes.value $iRes.value
        $gate = Invoke-PreSaveCoefficientGate $sp $Sid $candidateCoeffs $activeReg $preSessionCoeffs $unlockedCalLock $selectedVariant
        if (-not $gate.ok) {
            $unlockedCalLock = $false
            Write-Host "`n[REJECTED BEFORE SAVE_CAL] Candidate coefficients failed Node $Sid ($selectedVariant) hardware bounds!" -ForegroundColor Red
            Write-Host ("  Candidate : vDiv={0}, zeroMv={1}, sensMvA={2}" -f $candidateCoeffs.vDiv, $candidateCoeffs.zeroMv, $candidateCoeffs.sensMvA) -ForegroundColor Red
            Write-Host ("  Reason    : " + $gate.error) -ForegroundColor Red
            if ($gate.hints -and $gate.hints.Count -gt 0) {
                Write-Host "`n  Hardware / Wiring Checks Required:" -ForegroundColor Yellow
                foreach ($h in $gate.hints) { Write-Host ("    - " + $h) -ForegroundColor Yellow }
            }
            throw "Pre-SAVE hardware bounds check failed ($($gate.error)). SAVE_CAL was NOT sent; pre-session NVS remains untouched."
        }

        # EXPLICIT CONFIRMATION BEFORE NVS PERSISTENCE (only reached if pre-SAVE bounds check PASSED)
        Write-Host "`n--- CONFIRM NVS SAVE (PRE-SAVE BOUNDS CHECK PASSED) ---" -ForegroundColor Cyan
        Write-Host ("  Authorized Registry : {0} [{1}] -> vDiv={2}, zeroMv={3}, sensMvA={4}" -f $activeReg.profileId, $currentVariant, $activeReg.coefficients.vDiv, $activeReg.coefficients.zeroMv, $activeReg.coefficients.sensMvA)
        if ($preSessionCoeffs) {
            Write-Host ("  Pre-Session NVS     : vDiv={0}, zeroMv={1}, sensMvA={2}" -f $preSessionCoeffs.vDiv, $preSessionCoeffs.zeroMv, $preSessionCoeffs.sensMvA)
        }
        Write-Host ("  Validated Candidate : [{0}] vDiv={1}, zeroMv={2}, sensMvA={3} [BOUNDS OK]" -f $selectedVariant, $gate.normalized.vDiv, $gate.normalized.zeroMv, $gate.normalized.sensMvA) -ForegroundColor Green
        $saveConfirm = Read-Host "Type SAVE to persist this validated $selectedVariant calibration to Node $Sid NVS (anything else aborts & reloads pre-session NVS)"
        if ($null -eq $saveConfirm -or $saveConfirm.Trim() -cne 'SAVE') {
            $null = Read-StatusBanner $sp 'RELOAD_CFG' 10
            throw "Operator aborted before SAVE_CAL; pre-session persisted NVS restored."
        }

        $sRes = Send-SerialExpect $sp 'SAVE_CAL' '^OK:CALIBRATION_SAVED_BENCH_VERIFIED=true' 10
        if (-not $sRes.matched) { throw "SAVE_CAL failed: $($sRes.error)" }
        $nvsCommitted = $true
        $unlockedCalLock = $false
        $reloadedBanner = Read-StatusBanner $sp 'RELOAD_CFG' 10
        Write-Host ("  [OK] Persisted & Reloaded: " + $reloadedBanner) -ForegroundColor Green

        if ($reloadedBanner -notmatch 'vDiv=([0-9.]+),zeroMv=([0-9.]+),sensMvA=([0-9.]+)') {
            throw "Could not parse persisted coefficients from post-RELOAD_CFG banner."
        }
        $newVDiv = [double]$Matches[1]; $newZeroMv = [double]$Matches[2]; $newSensMvA = [double]$Matches[3]
        $postSaveBounds = Invoke-CalCli 'validate-coeffs' '' @{
            sid = $Sid
            sensorVariant = $selectedVariant
            coefficients = @{ vDiv = $newVDiv; zeroMv = $newZeroMv; sensMvA = $newSensMvA }
        }
        if ($postSaveBounds.exitCode -ne 0) {
            throw "Persisted NVS coefficients failed $selectedVariant hardware bounds check after reload: $($postSaveBounds.raw)"
        }

        # STEP 4: INDEPENDENT POST-SAVE VERIFICATION MEASUREMENT
        Write-Host "`n--- STEP 4 OF 4: INDEPENDENT POST-SAVE VERIFICATION ---" -ForegroundColor Yellow
        Write-Host "  Keep the LDR COVERED (bulb ON), take a FRESH independent multimeter reading (not the calibration sample)."
        $verV = [double](Read-Host "Enter independent multimeter DC Voltage (V)")
        $verA = [double](Read-Host "Enter independent multimeter DC Current (A)")
        Write-Host "Collecting 5 fresh post-save sensor readings from Node $Sid..."
        $samples = Sample-DiagReadings $sp 5 18
        $chk = Invoke-CalCli 'check-verification' '' @{
            calibrationSampleId  = 'step2-3-cal'
            verificationSampleId = ('post-save-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
            measuredVoltageV     = $verV
            measuredCurrentA     = $verA
            zeroCurrentOffA      = 0
            samples              = $samples
        }
        if ($chk.exitCode -ne 0) {
            throw "Independent post-save verification FAILED! Registry NOT updated. Details: $($chk.raw)"
        }

        $opName = $env:USERNAME
        $authRes = Invoke-CalCli 'authorize' '' @{
            sid = $Sid
            sensorVariant = $selectedVariant
            freshZeroCal = $true
            freshCurrentCal = $true
            coefficients = @{ vDiv = $newVDiv; zeroMv = $newZeroMv; sensMvA = $newSensMvA }
            referenceMeasurements = @{ voltageV = $mmV; currentA = $mmA; zeroAmps = 0 }
            independentVerification = $chk.json.verification
            stabilityReport = $chk.json.stability
            operatorName = $opName
            confirmationText = "OPERATOR_VERIFIED_SAVE_NODE_${Sid}_${selectedVariant}"
        }
        if ($authRes.exitCode -ne 0) { throw "Registry update failed: $($authRes.raw)" }
        $saved = $authRes.json.profile
        Write-Host "`n[SUCCESS] Authorized profile $($saved.profileId) (v$($saved.version), $selectedVariant) registered for Node $Sid (P-00$Sid)!" -ForegroundColor Green
        Write-Host ("  V_err=$($chk.json.verification.voltageErrorPct)%, I_err=$($chk.json.verification.currentErrorPct)%, digest=$($saved.integrityDigest.Substring(0,16))...") -ForegroundColor Green
    } catch {
        $failMsg = $_.Exception.Message
        Write-Host "`n[ABORTED] $failMsg" -ForegroundColor Red
        if ($nvsCommitted) {
            $rec = Invoke-PostSaveFailureRecovery $sp $Sid $activeReg $preSessionCoeffs $candidateCoeffs $failMsg $unlockedCalLock
            $unlockedCalLock = $false
            Write-Host "`n=================================================================" -ForegroundColor Red
            Write-Host "  [ACTION REQUIRED: NVS COMMITTED BUT NOT AUTHORIZED IN REGISTRY]" -ForegroundColor Red
            Write-Host "=================================================================" -ForegroundColor Red
            Write-Host "  SAVE_CAL already committed to Node $Sid NVS before verification/registration failed." -ForegroundColor Yellow
            Write-Host "  RELOAD_CFG cannot undo a committed SAVE_CAL; NVS and Registry are now OUT OF SYNC." -ForegroundColor Yellow
            Write-Host ("  1. Authorized Registry Profile (UNCHANGED): {0} -> vDiv={1}, zeroMv={2}, sensMvA={3}" -f $activeReg.profileId, $activeReg.coefficients.vDiv, $activeReg.coefficients.zeroMv, $activeReg.coefficients.sensMvA)
            if ($preSessionCoeffs) {
                Write-Host ("  2. Pre-Session Persisted NVS (OVERWRITTEN): vDiv={0}, zeroMv={1}, sensMvA={2}" -f $preSessionCoeffs.vDiv, $preSessionCoeffs.zeroMv, $preSessionCoeffs.sensMvA)
            }
            if ($rec.currentPersistedCoeffs) {
                Write-Host ("  3. Current Device NVS (UNVERIFIED/BLOCKED): vDiv={0}, zeroMv={1}, sensMvA={2}" -f $rec.currentPersistedCoeffs.vDiv, $rec.currentPersistedCoeffs.zeroMv, $rec.currentPersistedCoeffs.sensMvA) -ForegroundColor Red
            }
            if ($rec.auditLogFile) {
                Write-Host ("  Audit log updated: " + $rec.auditLogFile) -ForegroundColor Cyan
            }
            Write-Host "  SAFE RECOVERY: Production startup will BLOCK Node $Sid until you resolve the wiring/measurement issue and complete a passing calibration (Option $Sid)." -ForegroundColor Yellow
        } else {
            try {
                if ($sp.IsOpen) {
                    if ($unlockedCalLock) { $null = Send-SerialExpect $sp 'CAL_LOCK' 'OK:CAL_LOCK=LOCKED' 4 }
                    $null = Read-StatusBanner $sp 'RELOAD_CFG' 8
                }
            } catch {}
            Write-Host "  [SAFE] No NVS write occurred; pre-session persisted NVS remains untouched." -ForegroundColor Green
        }
    } finally {
        try {
            if ($sp.IsOpen) {
                $null = Send-SerialExpect $sp 'DIAG OFF' 'OK:DIAG=OFF' 3
                if ($unlockedCalLock) { $null = Send-SerialExpect $sp 'CAL_LOCK' 'OK:CAL_LOCK=LOCKED' 3 }
            }
        } catch {}
        try { $sp.Dispose() } catch {}
    }
}

function Show-History {
    $null = Invoke-CalCli 'bootstrap'
    $res = Invoke-CalCli 'history'
    if ($res.exitCode -ne 0) { Write-Host $res.raw -ForegroundColor Red; return }
    foreach ($sid in @('1','2','3','4')) {
        Write-Host "`n=== Node $sid (P-00$sid) Calibration History ===" -ForegroundColor Cyan
        foreach ($h in $res.json.history.$sid) {
            $sig = if ($h.signatureValid) { 'MAC_OK' } else { 'TAMPERED!' }
            $var = Get-ProfileVariantLabel $h
            Write-Host ("  v{0} | {1} | {2} | vDiv={3} zeroMv={4} sensMvA={5} | {6} | by={7} | {8}" -f $h.version, $h.profileId, $var, $h.coefficients.vDiv, $h.coefficients.zeroMv, $h.coefficients.sensMvA, $h.calibratedAtUtc, $h.operatorAuthorization.authorizedBy, $sig)
        }
    }
}

function Invoke-Rollback {
    Assert-NoActiveProductionSession
    Show-History
    $sid = Read-Host "`nEnter Node SID to restore (1-4, or Q to cancel)"
    if ($sid -notmatch '^[1-4]$') { return }
    $ver = Read-Host "Enter historical version number to restore (e.g. 1)"
    if ($ver -notmatch '^\d+$') { return }
    $confirm = Read-Host "Type RESTORE to authorize rolling back Node $sid registry to v$ver"
    if ($confirm -cne 'RESTORE') { Write-Host "Cancelled." -ForegroundColor Yellow; return }
    $res = Invoke-CalCli 'rollback' '' @{
        sid = $sid
        targetVersion = [int]$ver
        operatorName = $env:USERNAME
        confirmationText = "OPERATOR_ROLLBACK_NODE_${sid}_TO_V${ver}"
    }
    if ($res.exitCode -eq 0) {
        Write-Host "[OK] Registry rolled back to $($res.json.profile.profileId) (v$($res.json.profile.version)). Note: If device NVS also changed, verify or re-run calibration on the board." -ForegroundColor Green
    } else {
        Write-Host "[ERROR] $($res.raw)" -ForegroundColor Red
    }
}

if ($Mode -eq 'LoadOnly') { return }
if ($Mode -eq 'VerifyAll') { Show-VerifyAll; exit 0 }
if ($Mode -eq 'VerifyNode') { Invoke-VerifySingleNode ([string]$NodeSid); exit 0 }
if ($Mode -eq 'CalibrateNode') { Invoke-GuidedCalibration ([string]$NodeSid); exit 0 }
if ($Mode -eq 'History') { Show-History; exit 0 }
if ($Mode -eq 'Rollback') { Invoke-Rollback; exit 0 }

while ($true) {
    Write-Host ""
    Write-Host "==============================================================" -ForegroundColor Cyan
    Write-Host "     LuminaGrid - Dynamic Calibration Management Utility      " -ForegroundColor Cyan
    Write-Host "==============================================================" -ForegroundColor Cyan
    Write-Host "  1. Calibrate Node 1 (P-001)"
    Write-Host "  2. Calibrate Node 2 (P-002)"
    Write-Host "  3. Calibrate Node 3 (P-003)"
    Write-Host "  4. Calibrate Node 4 (P-004)"
    Write-Host "  5. Verify existing calibration for an individual node"
    Write-Host "  6. Verify calibration readiness for all connected nodes"
    Write-Host "  7. View calibration history"
    Write-Host "  8. Restore an independently verified previous calibration"
    Write-Host "  9. Exit safely"
    Write-Host "==============================================================" -ForegroundColor Cyan
    $choice = Read-Host "Select option [1-9]"
    if ($null -eq $choice) { Write-Host "Input closed; exiting safely." -ForegroundColor Yellow; exit 0 }
    $choice = $choice.Trim()
    switch ($choice) {
        '1' { Invoke-GuidedCalibration '1' }
        '2' { Invoke-GuidedCalibration '2' }
        '3' { Invoke-GuidedCalibration '3' }
        '4' { Invoke-GuidedCalibration '4' }
        '5' {
            $sid = Read-Host "Which node do you want to verify? (1-4)"
            if ($sid -match '^[1-4]$') { Invoke-VerifySingleNode $sid }
        }
        '6' { Show-VerifyAll }
        '7' { Show-History }
        '8' { Invoke-Rollback }
        '9' { Write-Host "Exiting calibration utility safely." -ForegroundColor Green; exit 0 }
        default { Write-Host "Invalid option. Choose 1-9." -ForegroundColor Yellow }
    }
}
