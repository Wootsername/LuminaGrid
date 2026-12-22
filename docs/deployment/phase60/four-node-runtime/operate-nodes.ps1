[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Start','Stop')][string]$Action,
    [Parameter(Mandatory)][ValidatePattern('^four-node-[a-z0-9-]{4,39}$')][string]$RunId,
    [ValidatePattern('^FOUR-NODE-OPERATE-\d{8}-[A-Z0-9-]{3,32}$')][string]$ApprovalReference,
    [switch]$SkipCalibrationValueCheck
)
$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$stage = Join-Path $base 'phase60-four-node'
$permitPath = Join-Path $stage "$RunId.live-approval.json"
if (-not (Test-Path -LiteralPath $permitPath)) { throw "Protected permit not found: $permitPath" }
$permit = Get-Content -LiteralPath $permitPath -Raw | ConvertFrom-Json

$requestedSids = @($permit.sids | ForEach-Object { [string]$_ })
if ($permit.runId -cne $RunId -or $permit.scope -cne 'four-node-operation' -or
    ($requestedSids -join ',') -cnotmatch '^[1-4](,[1-4]){0,3}$' -or
    ($requestedSids -join ',') -cne (($requestedSids | Sort-Object -Unique) -join ',')) {
    throw 'Operate mode requires a valid four-node-operation permit with an ordered physical SID subset (1..4).'
}
if ($Action -eq 'Start' -and (!$ApprovalReference -or $permit.approvalReference -cne $ApprovalReference)) {
    throw 'Startup approval reference does not match the protected permit.'
}
if ($Action -eq 'Start' -and $permit.sms -cnotin @('ARMED','DISARMED')) {
    throw 'Startup permit must explicitly specify sms=ARMED or sms=DISARMED.'
}

# Load dynamic HMAC-verified per-node calibration registry (no hardcoded source coefficients!)
$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)))
$calCli = Join-Path $repoRoot 'backend\calibration\calibration-cli.cjs'
$nodeExe = Join-Path $base 'tools\node-24.22.3\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = 'node' }
$profiles = @()
foreach ($sid in $requestedSids) {
    $profiles += @{ sid = [int]$sid; sidStr = $sid }
}

$start = Join-Path $PSScriptRoot 'START_LUMINAGRID.cmd'
$stop = Join-Path $PSScriptRoot 'STOP_LUMINAGRID.cmd'
$check = Join-Path $PSScriptRoot 'check-four-node.ps1'

function Read-Banner($Serial, [string]$Command, [int]$TimeoutSeconds = 120, [string]$ExpectedField = '') {
    $null = $Serial.ReadExisting()
    $Serial.WriteLine($Command)
    $buffer = ''
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $statusRetries = @(6, 15, 30)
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
    $serial = [IO.Ports.SerialPort]::new($Port, 115200)
    $serial.DtrEnable = $false
    $serial.RtsEnable = $false
    $serial.NewLine = [string][char]10
    $serial.WriteTimeout = 500
    return $serial
}

function Find-RequestedNodePorts([string[]]$Sids, [int]$TimeoutSeconds = 60) {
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
        if ($banner -match '^PHASE22D_STATUS:node=node00([1-4]),sid=\1,') {
            $sidStr = $Matches[1]
            if ($sidStr -in $Sids) {
                if ($found.ContainsKey($sidStr)) { throw "Duplicate Node $sidStr identity on $($found[$sidStr]) and $port" }
                $found[$sidStr] = @{ port = $port; banner = $banner }
            }
        }
    }
    # STRICT REQUIREMENT: Never silently exclude a requested node!
    $missing = @($Sids | Where-Object { -not $found.ContainsKey($_) })
    if ($missing.Count -gt 0) {
        throw ("Requested node(s) missing or unreachable on USB serial: SID " + ($missing -join ', ') + ". Refusing partial startup.")
    }
    return $found
}

function Get-State { (& $check -RunId $RunId | Out-String) | ConvertFrom-Json }

function Confirm-Admitting([string[]]$Sids) {
    $s = Get-State
    if ($s.mode -ne 'admitting' -or $s.emergency -or ($s.activeSids -join ',') -cne ($Sids -join ',')) {
        throw "Host admission is not ready for requested SIDs ($($Sids -join ','))"
    }
    foreach ($sid in $Sids) {
        if ($s.bySid.$sid.halted) { throw "Requested Node $sid is halted: $($s.bySid.$sid.halted)" }
    }
}

function Assert-ArmingConfiguration([string]$Banner, $Profile, $Serial = $null) {
    $sid = $Profile.sid
    if ($Banner -notmatch "^PHASE22D_STATUS:node=node00$sid,sid=$sid,") {
        throw "Unexpected identity banner for SID $sid"
    }
    if ($Banner -notmatch 'sms=DISARMED,smsTo=SET,gprs=DISARMED,hmacKey=SET,endpoint=VALID,benchVerified=true,zeroCal=DONE,') {
        throw "Arming safety gate failed for SID $sid (requires sms=DISARMED, gprs=DISARMED, hmacKey=SET, endpoint=VALID, benchVerified=true, zeroCal=DONE)"
    }
    if (-not $SkipCalibrationValueCheck) {
        $afterReload = $null
        if ($null -ne $Serial) {
            $afterReload = Read-Banner $Serial 'RELOAD_CFG' 30
        }
        $payload = (@{
            sid = [string]$sid
            bannerBefore = $Banner
            bannerAfterReload = $afterReload
            requireDisarmed = $true
        } | ConvertTo-Json -Compress)
        $verOut = ($payload | & $nodeExe $calCli 'verify-device' 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) {
            throw "Dynamic calibration registry gate failed for SID ${sid}: $verOut"
        }
    }
}

function Set-DeviceFlags($Profile, [string]$Port, [bool]$Enable) {
    $serial = New-NodeSerial $Port
    try {
        $serial.Open()
        Start-Sleep -Milliseconds 250
        $before = Read-Banner $serial 'STATUS' 60
        if ($Enable) {
            Assert-ArmingConfiguration $before $Profile $serial
            Confirm-Admitting $requestedSids
        }
        $gprs = if ($Enable) { 'ARMED' } else { 'DISARMED' }
        $sms = if ($Enable) { $permit.sms } else { 'DISARMED' }
        $states = if ($Enable) { [ordered]@{ GPRS=$gprs; SMS=$sms } } else { [ordered]@{ SMS=$sms; GPRS=$gprs } }
        $after = $before
        foreach ($flag in $states.Keys) {
            $field = ",$($flag.ToLowerInvariant())=$($states[$flag]),"
            if ($after.Contains($field)) { continue }
            $val = [int]($states[$flag] -ceq 'ARMED')
            $after = Read-Banner $serial "SET_FLAG $flag $val" 60 $field
        }
        if ($after -notmatch ",sms=$sms," -or $after -notmatch ",gprs=$gprs,") {
            throw "Could not confirm gprs=$gprs and sms=$sms on SID $($Profile.sid)"
        }
        return @{ sid = $Profile.sid; port = $Port; gprs = $gprs; sms = $sms; banner = $after }
    } finally { $serial.Dispose() }
}

if ($Action -eq 'Start') {
    # 1. Verify ALL requested physical nodes BEFORE opening production host admission
    $found = Find-RequestedNodePorts -Sids $requestedSids
    foreach ($p in $profiles) {
        Assert-ArmingConfiguration $found[$p.sidStr].banner $p
    }
    # 2. Launch production host for the exact requested subset
    & $start 'production' $RunId $ApprovalReference
    if ($LASTEXITCODE -ne 0) { throw "Failed to start LuminaGrid production host (exit $LASTEXITCODE)" }

    $armed = @()
    try {
        Confirm-Admitting $requestedSids
        foreach ($p in $profiles) {
            $armed += Set-DeviceFlags -Profile $p -Port $found[$p.sidStr].port -Enable $true
        }
    } catch {
        # Safe rollback: disarm any already-armed node and stop host
        foreach ($a in $armed) {
            try { Set-DeviceFlags -Profile @{ sid = $a.sid } -Port $a.port -Enable $false | Out-Null } catch {}
        }
        try { & $stop $RunId | Out-Null } catch {}
        throw
    }
    @{ action = 'Start'; runId = $RunId; sids = $requestedSids; sms = $permit.sms; nodes = $armed } | ConvertTo-Json -Depth 4
} else {
    $found = Find-RequestedNodePorts -Sids $requestedSids
    $disarmed = @()
    foreach ($p in $profiles) {
        $disarmed += Set-DeviceFlags -Profile $p -Port $found[$p.sidStr].port -Enable $false
    }
    & $stop $RunId
    if ($LASTEXITCODE -ne 0) { throw "Failed to stop LuminaGrid host cleanly (exit $LASTEXITCODE)" }
    @{ action = 'Stop'; runId = $RunId; sids = $requestedSids; nodes = $disarmed } | ConvertTo-Json -Depth 4
}
