[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Start','Stop')][string]$Action,
    [Parameter(Mandatory)][ValidatePattern('^four-node-[a-z0-9-]{4,39}$')][string]$RunId,
    [ValidatePattern('^FOUR-NODE-OPERATE-\d{8}-[A-Z0-9-]{3,32}$')][string]$ApprovalReference
)
$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$stage = Join-Path $base 'phase60-four-node'
$permit = Get-Content -LiteralPath (Join-Path $stage "$RunId.live-approval.json") -Raw | ConvertFrom-Json
if ($permit.runId -cne $RunId -or $permit.scope -cne 'four-node-operation' -or
    ($permit.sids -join ',') -cne '3,4') { throw 'Daily commands require a SID 3/4 operations permit' }
if ($Action -eq 'Start' -and (!$ApprovalReference -or $permit.approvalReference -cne $ApprovalReference)) {
    throw 'Startup approval does not match the protected permit'
}
if ($Action -eq 'Start' -and $permit.sms -cnotin @('ARMED','DISARMED')) {
    throw 'Startup permit must specify the SMS state'
}
$profiles = @(
    @{ sid=3; calibration='vDiv=5\.2495,zeroMv=792\.14,sensMvA=39\.689,' }
    @{ sid=4; calibration='vDiv=5\.3462,zeroMv=708\.82,sensMvA=72\.136,' }
)
$start = Join-Path $PSScriptRoot 'START_LUMINAGRID.cmd'
$stop = Join-Path $PSScriptRoot 'STOP_LUMINAGRID.cmd'
$check = Join-Path $PSScriptRoot 'check-four-node.ps1'

function Read-Banner($Serial, [string]$Command, [int]$TimeoutSeconds = 240, [string]$ExpectedField = '') {
    $null = $Serial.ReadExisting()
    $Serial.WriteLine($Command)
    $buffer = ''
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $statusRetries = @(8, 20)
    $retry = 0
    while ($clock.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        $buffer += $Serial.ReadExisting()
        foreach ($m in [regex]::Matches($buffer, 'PHASE22D_STATUS:node=node00[1-4],sid=[1-4],[^\r\n]+(?=\r?\n)')) {
            if (!$ExpectedField -or $m.Value.Contains($ExpectedField)) { return $m.Value }
        }
        if ($buffer.Length -gt 32768) { $buffer = $buffer.Substring($buffer.Length - 16384) }
        if ($Command -eq 'STATUS' -and $retry -lt $statusRetries.Count -and
            $clock.Elapsed.TotalSeconds -ge $statusRetries[$retry]) {
            $Serial.WriteLine('STATUS')
            $retry++
        }
        Start-Sleep -Milliseconds 80
    }
    throw "No identity banner on $($Serial.PortName) after $Command"
}

function New-NodeSerial([string]$Port) {
    $serial = [IO.Ports.SerialPort]::new($Port,115200)
    $serial.DtrEnable = $false
    $serial.RtsEnable = $false
    $serial.NewLine = [string][char]10
    $serial.WriteTimeout = 500
    return $serial
}

function Find-NodePorts([int]$TimeoutSeconds = 90) {
    $serialNames = [IO.Ports.SerialPort]::GetPortNames()
    $candidates = @(Get-PnpDevice -PresentOnly -Class Ports | ForEach-Object {
        if ($_.Status -eq 'OK' -and $_.InstanceId -match '^USB\\VID_10C4&PID_EA60' -and
            $_.FriendlyName -match '\((COM[1-9][0-9]*)\)$' -and $Matches[1] -in $serialNames) { $Matches[1] }
    } | Sort-Object -Unique)
    $found = @{}
    foreach ($port in $candidates) {
        $serial = New-NodeSerial $port
        try {
            $serial.Open()
            Start-Sleep -Milliseconds 250
            $banner = Read-Banner $serial 'STATUS' $TimeoutSeconds
        } catch {
            Write-Warning "Could not read identity on $port"
            continue
        } finally { $serial.Dispose() }
        if ($banner -match '^PHASE22D_STATUS:node=node00([34]),sid=\1,') {
            $sid = [int]$Matches[1]
            if ($found.ContainsKey($sid)) { throw "Duplicate Node $sid identity on $($found[$sid]) and $port" }
            $found[$sid] = $port
        }
    }
    return $found
}

function Assert-Identity([string]$Banner, $Profile) {
    $sid = $Profile.sid
    if ($Banner -notmatch "^PHASE22D_STATUS:node=node00$sid,sid=$sid,") {
        throw "Unexpected identity on $($Profile.port)"
    }
}

function Get-State {
    (& $check -RunId $RunId | Out-String) | ConvertFrom-Json
}

function Confirm-Admitting {
    $s = Get-State
    if ($s.mode -ne 'admitting' -or $s.emergency -or ($s.activeSids -join ',') -cne '3,4' -or
        $s.bySid.'3'.halted -or $s.bySid.'4'.halted) { throw 'SID 3/4 admission is not ready' }
}

function Assert-ArmingConfiguration([string]$Banner, $Profile) {
    Assert-Identity $Banner $Profile
    if ($Banner -notmatch $Profile.calibration -or $Banner -notmatch
        'sms=DISARMED,smsTo=SET,gprs=DISARMED,hmacKey=SET,endpoint=VALID,benchVerified=true,zeroCal=DONE,') {
        throw "Arming configuration gate failed for SID $($Profile.sid)"
    }
}

function Wait-ForSmsIdle($Serial, [int]$Sid) {
    # The deployed firmware has no command to report SMS UART ownership.
    # Wait through the maximum retry backoff while the sample stream remains steady.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $steadySince = $null
    $lastSampleAt = $null
    $lastStatus = ''
    $buffer = ''
    while ($clock.Elapsed.TotalSeconds -lt 180) {
        $buffer += $Serial.ReadExisting()
        $lines = $buffer -split "`n"
        $buffer = $lines[-1]
        for ($i = 0; $i -lt $lines.Count - 1; $i++) {
            $line = $lines[$i].TrimEnd("`r")
            if ($line -match '^(SMS_ALERT:|STATUS CHANGED:)') {
                $steadySince = $null
            } elseif ($line -match '^LDR: [01] \| .*\| STATUS: (.+)$') {
                $now = $clock.Elapsed.TotalSeconds
                $status = $Matches[1]
                if ($null -eq $steadySince -or $status -cne $lastStatus -or ($now - $lastSampleAt) -gt 3) {
                    $steadySince = $now
                }
                $lastSampleAt = $now
                $lastStatus = $status
            }
        }
        if ($null -ne $steadySince -and ($lastSampleAt - $steadySince) -ge 12) { return }
        Start-Sleep -Milliseconds 80
    }
    throw "Could not verify a steady SMS window for SID $Sid before disarming"
}

function Set-DeviceFlags($Profile, [bool]$Enable, $Serial = $null, [string]$Before = '') {
    $sid = $Profile.sid
    $ownsSerial = $null -eq $Serial
    if ($ownsSerial) { $Serial = New-NodeSerial $Profile.port }
    try {
        if ($ownsSerial) {
            $Serial.Open()
            Start-Sleep -Milliseconds 250
        }
        if (!$Before) { $Before = Read-Banner $Serial 'STATUS' }
        Assert-Identity $before $Profile
        if ($Enable) {
            Assert-ArmingConfiguration $before $Profile
            Confirm-Admitting
        } elseif ($before.Contains(',sms=ARMED,')) {
            Wait-ForSmsIdle $Serial $sid
        }
        $gprs = if ($Enable) { 'ARMED' } else { 'DISARMED' }
        $sms = if ($Enable) { $permit.sms } else { 'DISARMED' }
        $states = if ($Enable) { [ordered]@{ GPRS=$gprs; SMS=$sms } } else { [ordered]@{ SMS=$sms; GPRS=$gprs } }
        $after = $before
        foreach ($flag in $states.Keys) {
            $field = ",$($flag.ToLowerInvariant())=$($states[$flag]),"
            if ($after.Contains($field)) { continue }
            if ($Enable -and $flag -eq 'SMS') { Confirm-Admitting }
            $value = [int]($states[$flag] -ceq 'ARMED')
            $after = Read-Banner $Serial "SET_FLAG $flag $value" -ExpectedField $field
            Assert-Identity $after $Profile
        }
        if ($after -notmatch ",sms=$sms," -or $after -notmatch ",gprs=$gprs,") {
            throw "Could not confirm requested flags for SID $sid"
        }
        if ($Enable -and ($after -notmatch $Profile.calibration -or $after -notmatch ',smsTo=SET,')) {
            throw "Saved calibration or SMS configuration changed on SID $sid"
        }
        Write-Output "SID $sid on $($Profile.port): GPRS $gprs, SMS $sms"
    } finally { if ($ownsSerial) { $Serial.Dispose() } }
}

if ($Action -eq 'Start') {
    $found = Find-NodePorts
    foreach ($profile in $profiles) {
        $profile.port = $found[$profile.sid]
        if (!$profile.port) { throw "Node $($profile.sid) was not discovered" }
        & (Join-Path $PSScriptRoot 'preflight-node34-readonly.ps1') -Sid $profile.sid -Port $profile.port -NormalOperation
    }
    $serials = @{}
    $banners = @{}
    $armedAttempts = @()
    $started = $false
    try {
        foreach ($profile in $profiles) {
            $serial = New-NodeSerial $profile.port
            $serials[$profile.sid] = $serial
            $serial.Open()
            Start-Sleep -Milliseconds 250
            $banners[$profile.sid] = Read-Banner $serial 'STATUS' 35
            Assert-ArmingConfiguration $banners[$profile.sid] $profile
        }
        & $start production $RunId $ApprovalReference
        if ($LASTEXITCODE -ne 0) { throw 'Scheduled START failed' }
        $started = $true
        Confirm-Admitting
        if ((Get-State).unresolved -ne 0) { throw 'Unresolved receipts before arming' }
        foreach ($profile in $profiles) {
            $armedAttempts += $profile
            Set-DeviceFlags $profile $true $serials[$profile.sid] $banners[$profile.sid]
        }
        Confirm-Admitting
    } catch {
        if ($started) { & $stop $RunId emergency }
        if ($armedAttempts.Count) {
            foreach ($profile in $armedAttempts) {
                try { Set-DeviceFlags $profile $false $serials[$profile.sid] }
                catch { Write-Warning "Disarm requires local verification for SID $($profile.sid)" }
            }
        }
        throw
    } finally { foreach ($serial in $serials.Values) { $serial.Dispose() } }
    return
}

& $stop $RunId
if ($LASTEXITCODE -ne 0) { throw 'Host cutoff could not be verified. Check run status and disarm devices locally.' }
$found = Find-NodePorts
$failed = @()
foreach ($profile in $profiles) {
    $profile.port = $found[$profile.sid]
    if (!$profile.port) { $failed += $profile.sid; continue }
    try { Set-DeviceFlags $profile $false } catch {
        $failed += $profile.sid
        Write-Warning $_.Exception.Message
    }
}
if ($failed.Count) { throw "Disarm unverified for SIDs $($failed -join ','). Admission remains closed in staging." }
$clock = [Diagnostics.Stopwatch]::StartNew()
do {
    $s = Get-State
    if ($s.mode -eq 'staging' -and $s.settled -and !$s.workersRunning -and !$s.telemetryRunning -and $null -ne $s.unresolved) { break }
    Start-Sleep -Milliseconds 250
} while ($clock.Elapsed.TotalSeconds -lt 35)
if ($s.mode -ne 'staging' -or !$s.settled -or $s.workersRunning -or $s.telemetryRunning -or
    $null -eq $s.unresolved -or $s.unresolved -ne 0 -or ($s.emergency -and !$s.reconcileReadOnly)) {
    throw 'Normal drain is unverified. Preserve staging and inspect the protected ledger.'
}
$node = Join-Path $base 'tools\node-24.22.3\node.exe'
if ((Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash -ne '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6') {
    throw 'Pinned Node digest failed'
}
& $node (Join-Path (Split-Path $PSScriptRoot -Parent) 'stage10-runtime\diagnostics\verify-staging-disabled.cjs')
if ($LASTEXITCODE -ne 0) { throw 'Staging HTTP 403 is unverified' }
& $stop $RunId release
if ($LASTEXITCODE -ne 0) { throw 'Release failed' }
$clock.Restart()
do {
    Start-Sleep -Milliseconds 250
    try { $s = Get-State } catch { $s = $null }
    if ($s.mode -eq 'released' -and !(Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue)) {
        Write-Output 'Host released and both devices disarmed. Zero unresolved receipts.'
        return
    }
} while ($clock.Elapsed.TotalSeconds -lt 10)
throw 'Release requested. Confirm the final owner and port state.'
