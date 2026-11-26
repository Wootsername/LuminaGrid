[CmdletBinding()]
param(
    [switch]$ExecuteAuthorizedPilot,
    [switch]$CollectDashboardEvidence,
    [ValidateRange(1, 5)][int]$MaxConsecutiveTransportFailures = 3
)

$ErrorActionPreference = 'Stop'
if (-not $ExecuteAuthorizedPilot) {
    Write-Host '[ACTION REQUIRED] Explicit authorization (-ExecuteAuthorizedPilot) is required for Phase 59 production execution.' -ForegroundColor Red
    exit 1
}

. (Join-Path $PSScriptRoot 'phase59-lib.ps1')

$paths = Get-LuminaGridPaths
$root = $paths.RepoRoot
$node = $paths.NodeExe
$runtime = $paths.RuntimeDir
$parent = $paths.Phase59Dir
$credential = $paths.WorkerCredential
$snapshot = Join-Path $root 'docs/deployment/phase56/full-firebase-snapshot.cjs'
$capture = Join-Path $root 'docs/deployment/phase58c/capture-interactive.cjs'
$evidence = Join-Path $root 'docs/deployment/phase58b/verify-pilot-evidence.cjs'
$authcheck = Join-Path $root 'backend/ingestion-phase22n/test/node1-firebase-readonly-preflight.cjs'
$policyScript = Join-Path $PSScriptRoot 'recovery-policy.cjs'
$admissionCheck = $paths.AdmissionCheck
$utf8 = [Text.UTF8Encoding]::new($false)

function Quote-Arguments([string[]]$Items) {
    return (($Items | ForEach-Object { '"' + $_ + '"' }) -join ' ')
}

function Write-Banner([string]$Step, [string]$Message) {
    $ts = [DateTimeOffset]::Now.ToString('HH:mm:ss')
    Write-Host "[$ts] $Step $Message"
}

function Save-Atomic([string]$Path, $Value) {
    $json = $Value | ConvertTo-Json -Depth 15
    $tmp = "$Path.tmp"
    try {
        [IO.File]::WriteAllText($tmp, $json, $utf8)
        [IO.File]::Copy($tmp, $Path, $true)
        [IO.File]::Delete($tmp)
    }
    catch {
        [IO.File]::WriteAllText($Path, $json, $utf8)
    }
}

function Assert-QuietEnvironment {
    foreach ($flag in 'LUMINAGRID_ALLOW_LIVE_NODE1_WRITES', 'LUMINAGRID_ALLOW_LIVE_NODE1_WORKERS',
        'LUMINAGRID_PHASE58B_APPROVED', 'LUMINAGRID_PHASE58C_APPROVED', 'LUMINAGRID_PHASE59_APPROVED',
        'LUMINAGRID_NODE1_HMAC_HEX', 'FIREBASE_DATABASE_EMULATOR_HOST', 'FIREBASE_DATABASE_URL', 'FIREBASE_SERVICE_ACCOUNT') {
        foreach ($scope in 'Process', 'User', 'Machine') {
            if ([Environment]::GetEnvironmentVariable($flag, $scope)) {
                throw "Unexpected environment override $flag at $scope scope. Clear it before starting."
            }
        }
    }
}

Write-Host '======================================================================' -ForegroundColor Cyan
Write-Host '  LuminaGrid Node 1 (P-001) - Autonomous Startup (Phase 59)' -ForegroundColor Cyan
Write-Host '======================================================================' -ForegroundColor Cyan

# Step 0: Prevent duplicate production sessions before doing anything else
[void][IO.Directory]::CreateDirectory($parent)
$activation = $null
try {
    $activation = [IO.File]::Open($paths.ActivationLock, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Write, [IO.FileShare]::None)
} catch [IO.IOException] {
    $existing = Get-ActivePhase59Session -Paths $paths
    Write-Host ''
    Write-Host '[ALREADY RUNNING] A LuminaGrid Node 1 session is already active.' -ForegroundColor Yellow
    if ($existing.RunId) {
        Write-Host "  Run ID : $($existing.RunId)"
        if ($existing.Status -and $existing.Status.state) {
            Write-Host "  State  : $($existing.Status.state)"
        }
    }
    Write-Host '  Duplicate start prevented safely. Existing session was NOT interrupted.'
    Write-Host '  Use CHECK_LUMINAGRID.cmd to inspect status or STOP_LUMINAGRID.cmd to stop.'
    exit 2
}

$serial = $null
$watchdog = $null
$policyProc = $null
$dir = $null
$runId = $null
$leaseIssued = $false
$gprsArmed = $false
$smsArmed = $false
$gprsDisarmVerified = $false
$smsDisarmVerified = $false
$oldCredential = $env:GOOGLE_APPLICATION_CREDENTIALS
$captures = [Collections.Generic.List[object]]::new()
$failure = $null
$policySnapshot = $null
$activeSessionWritten = $false

$liveStatus = [ordered]@{
    state                    = 'STARTING'
    runId                    = $null
    startedUtc               = [DateTimeOffset]::UtcNow.ToString('o')
    updatedUtc               = [DateTimeOffset]::UtcNow.ToString('o')
    cloudflaredPid           = $null
    cloudflaredPort          = $null
    cloudflaredUrl           = $null
    readyConnections         = 0
    connectorId              = $null
    maxSlots                 = 40
    maxDurationSeconds       = 1800
    maxConsecutiveFailures   = $MaxConsecutiveTransportFailures
    commits                  = 0
    consecutiveFailures      = 0
    totalRecoverableFailures = 0
    lastCommitUtc            = $null
    lastReadingId            = $null
    lastFailureReason        = $null
    smsCount                 = 0
    lastSmsUtc               = $null
    firstReceiptVerified     = $false
    error                    = $null
}

try {
    # Step 1: Verify software runtime, frozen firmware, release manifest, and credentials
    Write-Banner '[1/8]' 'Verifying persistent runtime, frozen Phase 49 firmware, and credentials...'
    Assert-QuietEnvironment
    $prereq = Test-Phase59IntegrityAndCreds -Paths $paths
    if (-not $prereq.Ok) {
        throw ($prereq.Issues -join ' ')
    }
    Write-Banner '[1/8]' "OK: Node $($prereq.NodeCheck.Version) (persistent, SHA-256 verified), Phase 49 & Phase 58B intact, credentials present."

    # Step 2: Verify internet connectivity and dynamically discover Cloudflare readiness port
    Write-Banner '[2/8]' 'Checking internet connectivity and Cloudflare tunnel readiness...'
    $net = Test-InternetConnectivity -TimeoutSec 6
    if (-not $net.Ok) { throw $net.Reason }
    $cf = Find-CloudflaredReadiness -WaitSeconds 30
    if (-not $cf.Ok) { throw $cf.Reason }
    $liveStatus.cloudflaredPid = $cf.Pid
    $liveStatus.cloudflaredPort = $cf.Port
    $liveStatus.cloudflaredUrl = $cf.Url
    $liveStatus.readyConnections = $cf.ReadyConnections
    $liveStatus.connectorId = $cf.ConnectorId
    Write-Banner '[2/8]' "OK: Internet reachable; Cloudflare ready at $($cf.Url) (PID=$($cf.Pid), readyConnections=$($cf.ReadyConnections), connector=$($cf.ConnectorId))."

    # Step 3: Verify or automatically restore standard-user hidden staging + public HTTP 403
    Write-Banner '[3/8]' 'Checking staging origin (127.0.0.1:8443) and public HTTP 403 route...'
    $staging = Ensure-StandardUserStaging -Paths $paths -AllowAutoStart
    if (-not $staging.Ok) { throw $staging.Reason }
    $stagingPid = $staging.StagingPid
    $stgNote = if ($staging.Started) { "Auto-started hidden standard-user staging (PID=$stagingPid)" } else { "Existing standard-user staging verified (PID=$stagingPid)" }
    Write-Banner '[3/8]' "OK: $stgNote; local preview firebase_written=false; public route HTTP 403 staging_telemetry_disabled."

    # Step 4: Verify COM8 USB identity and exclusive availability
    Write-Banner '[4/8]' 'Checking Node 1 hardware on COM8...'
    $com8 = Get-Com8Status -OwnedByActiveSession $false
    if (-not $com8.Present -or -not $com8.Available) { throw $com8.Reason }
    Write-Banner '[4/8]' 'OK: CP210x Node 1 detected on COM8 and exclusively available.'

    # Step 5: Create secured session directory and run read-only Firebase preflight
    Write-Banner '[5/8]' 'Initializing session directory and verifying Firebase read-only baseline...'
    $runId = 'p59-' + [Guid]::NewGuid().ToString('n')
    $dir = Join-Path $parent $runId
    [void][IO.Directory]::CreateDirectory($dir)
    $acl = Get-Acl -LiteralPath $dir
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.WindowsIdentity]::GetCurrent().User, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    Set-Acl -LiteralPath $dir -AclObject $acl

    $liveStatus.runId = $runId

    function Save([string]$Name, $Value) {
        Save-Atomic (Join-Path $dir $Name) $Value
    }
    function Update-Status {
        $liveStatus.updatedUtc = [DateTimeOffset]::UtcNow.ToString('o')
        if ($dir) { Save 'status.json' $liveStatus }
    }
    function Mark([string]$Name) {
        $path = Join-Path $dir $Name
        if ([IO.File]::Exists($path)) { [IO.File]::SetLastWriteTimeUtc($path, [DateTime]::UtcNow) }
        else { [IO.File]::WriteAllText($path, '', $utf8) }
    }
    function Log([string]$Line) {
        if (-not $Line) { return }
        $clean = $Line -replace '(\+63|\b09)\d{7,10}', '[REDACTED_PHONE]'
        if ($clean -match 'hmac|private_key|BEGIN PRIVATE|password|token=') { return }
        [IO.File]::AppendAllText((Join-Path $dir 'serial.log'), [DateTimeOffset]::UtcNow.ToString('o') + " $clean" + [Environment]::NewLine, $utf8)
    }

    Save-Atomic $paths.ActiveSessionFile @{
        runId         = $runId
        supervisorPid = $PID
        startedUtc    = $liveStatus.startedUtc
        directory     = $dir
    }
    $activeSessionWritten = $true
    Update-Status
    Log "PILOT_CLOUDFLARED_READY url=$($cf.Url) pid=$($cf.Pid) port=$($cf.Port) readyConnections=$($cf.ReadyConnections) connector=$($cf.ConnectorId) stagingAutoStarted=$($staging.Started)"

    # Start persistent Node policy engine (--stream) so live and offline tests execute identical logic
    $psi = [Diagnostics.ProcessStartInfo]::new($node, (Quote-Arguments @($policyScript, '--stream', '--max-consecutive-failures', [string]$MaxConsecutiveTransportFailures)))
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $policyProc = [Diagnostics.Process]::Start($psi)
    $null = $policyProc.Handle

    function Invoke-Policy($Payload) {
        if ($policyProc.HasExited) { throw 'Policy engine process exited unexpectedly.' }
        $json = $Payload | ConvertTo-Json -Compress -Depth 6
        $policyProc.StandardInput.WriteLine($json)
        $policyProc.StandardInput.Flush()
        $respLine = $policyProc.StandardOutput.ReadLine()
        if (-not $respLine) { throw 'Policy engine returned empty response.' }
        return ($respLine | ConvertFrom-Json)
    }

    $env:GOOGLE_APPLICATION_CREDENTIALS = $credential
    & $node $authcheck > (Join-Path $dir 'device-readonly.log')
    if ($LASTEXITCODE) { throw 'Read-only Firebase device authentication failed.' }
    & $node $snapshot (Join-Path $dir 'firebase-before.json')
    if ($LASTEXITCODE) { throw 'Read-only Firebase baseline failed.' }
    & $node $evidence 'preflight' $dir
    if ($LASTEXITCODE) { throw 'Firebase device binding, clean journals or baseline preflight failed.' }

    # Optional formal evidence-collection mode only: core monitoring does NOT depend on Chrome
    if ($CollectDashboardEvidence) {
        & $node $capture $dir
        if ($LASTEXITCODE) { throw 'Formal evidence mode requires the signed-in deployed P-001 panel open in the dedicated Chrome window.' }
        Log 'PILOT_EVIDENCE_MODE enabled=YES'
    }
    else {
        Log 'PILOT_EVIDENCE_MODE enabled=NO coreMonitoringIndependentOfChrome=YES'
    }
    Write-Banner '[5/8]' "OK: Run $runId initialized; Firebase baseline and clean SQLite ledger verified."

    # Step 6: Device STATUS, cold-start MODEM_CHECK, initial physical state, NTP sync, and 20 s quiet interval
    Write-Banner '[6/8]' 'Checking Node 1 calibration, SIM800L modem, initial state, and UTC clock sync...'
    $serial = [IO.Ports.SerialPort]::new('COM8', 115200, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)
    $serial.DtrEnable = $false
    $serial.RtsEnable = $false
    $serial.ReadBufferSize = 65536
    $serial.WriteTimeout = 1500
    $serial.NewLine = "`n"
    $serial.Open()
    Start-Sleep -Milliseconds 350
    $serial.DiscardInBuffer()

    $lines = [Collections.Generic.Queue[string]]::new()
    $buffer = [PSCustomObject]@{ fragment = '' }
    function Next-Line([int]$Milliseconds) {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ($timer.ElapsedMilliseconds -lt $Milliseconds) {
            if ($lines.Count) { return $lines.Dequeue() }
            if ($serial.BytesToRead) {
                $parts = ($buffer.fragment + $serial.ReadExisting()).Split([char]10)
                for ($i = 0; $i -lt $parts.Length - 1; $i++) { $lines.Enqueue($parts[$i].TrimEnd([char]13)) }
                $buffer.fragment = $parts[-1]
                if ($buffer.fragment.Length -gt 4096) { throw 'Unexpected serial frame length.' }
            }
            else { Start-Sleep -Milliseconds 25 }
        }
        return $null
    }
    function Assert-Status([string]$GprsState, [string]$SmsState) {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ($timer.ElapsedMilliseconds -lt 10000) {
            if ($leaseIssued) { Mark 'supervisor.health' }
            $line = Next-Line 200
            if (-not $line) { continue }
            if ($line -notmatch '^PHASE22D_STATUS:') { continue }
            Log $line
            $fields = $line.Substring('PHASE22D_STATUS:'.Length).Split(',')
            foreach ($value in 'node=node001', 'sid=1', 'benchVerified=true', 'zeroCal=DONE', 'vDiv=5.0785', 'zeroMv=1579.77',
                'sensMvA=128.215', 'hmacKey=SET', 'endpoint=VALID', 'smsTo=SET', "sms=$SmsState", "gprs=$GprsState") {
                if ($fields -cnotcontains $value) { throw "Device STATUS lacks $value." }
            }
            return $line
        }
        throw "No STATUS confirmed gprs=$GprsState,sms=$SmsState."
    }

    $syncTimer = [Diagnostics.Stopwatch]::StartNew()
    while ($syncTimer.ElapsedMilliseconds -lt 4000) {
        $l = Next-Line 250
        if ($l -and $l -match '^LDR:') { break }
    }
    $lines.Clear(); $buffer.fragment = ''; $serial.DiscardInBuffer()
    $serial.WriteLine('STATUS')
    $null = Assert-Status 'DISARMED' 'DISARMED'

    # Reliable cold startup: accept MODEM_CHECK with err=NONE or err=CLOCK_UNAVAILABLE when all other checks pass
    $serial.WriteLine('MODEM_CHECK')
    $modemLine = $null
    $mTimer = [Diagnostics.Stopwatch]::StartNew()
    while (-not $modemLine -and $mTimer.ElapsedMilliseconds -lt 20000) {
        $l = Next-Line 250
        if ($l -and $l -like 'MODEM_CHECK*') {
            Log $l
            if ($l -like 'MODEM_CHECK:*') { $modemLine = $l }
        }
    }
    $modemEval = Invoke-Policy @{ cmd = 'modem_check'; line = $modemLine }
    if (-not $modemEval.ok) {
        throw "MODEM_CHECK preflight failed ($($modemEval.reason)): $modemLine"
    }
    Log "PILOT_MODEM_PREFLIGHT ok=YES coldStartClockUnavailable=$($modemEval.coldStartClockUnavailable) csq=$($modemEval.csq) reason=$($modemEval.reason)"
    $clockNote = if ($modemEval.coldStartClockUnavailable) { 'cold-start clock unset (will sync via NTP)' } else { 'cached UTC present' }
    Write-Banner '[6/8]' "Modem ready (CSQ=$($modemEval.csq), $clockNote). Checking stable NIGHT - NORMAL load..."

    # Verify healthy initial physical state (6 consecutive NIGHT - NORMAL samples >= 0.65 A)
    $samples = 0
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($samples -lt 6 -and $timer.ElapsedMilliseconds -lt 20000) {
        $line = Next-Line 250
        if ($line -notmatch '^LDR:') { continue }
        Log $line
        if ($line -match '^LDR:\s*1\s*\|\s*Voltage:\s*([\d.]+)\s*V\s*\|\s*Current:\s*([\d.]+)\s*A\s*\|.*STATUS:\s*NIGHT - NORMAL$' -and
            [double]$Matches[1] -gt 3 -and [double]$Matches[2] -ge 0.65) { $samples++ } else { $samples = 0 }
    }
    if ($samples -lt 6) {
        throw 'Initial physical state is not stable NIGHT - NORMAL (>= 0.65 A). Ensure 12 V supply is ON, bulb is lit, and LDR is covered.'
    }

    # Mandatory bounded NTP synchronization, verified UTC, SAPBR closure, and 20-second quiet interval
    Write-Banner '[6/8]' 'Synchronizing SIM800L UTC clock via NTP (pool.ntp.org)...'
    $serial.WriteLine('NTP_TEST')
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $closed = $false
    $sync = $null
    while (-not $sync -and $timer.ElapsedMilliseconds -lt 45000) {
        $line = Next-Line 250
        if ($line -notlike 'NTP_TEST*') { continue }
        Log $line
        if ($line -ceq 'NTP_TEST_SAPBR_CLOSED:YES') { $closed = $true }
        if ($line -like 'NTP_TEST:*') { $sync = $line }
    }
    $ntpEval = Invoke-Policy @{
        cmd         = 'ntp_check'
        syncLine    = $sync
        sapbrClosed = $closed
        nowMs       = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    if (-not $ntpEval.ok) {
        throw "Verified UTC or SAPBR closure failed before activation ($($ntpEval.reason))."
    }
    Log "PILOT_NTP_VERIFIED utc=$($ntpEval.utc) skewSec=$([Math]::Round($ntpEval.skewSec, 2))"
    Write-Banner '[6/8]' "UTC synchronized ($($ntpEval.utc), SAPBR closed). Waiting mandatory 20-second modem quiet interval..."
    Start-Sleep -Seconds 20
    Log 'PILOT_NTP_QUIET_COMPLETE'

    # Step 7: Re-verify Cloudflare & staging, launch Phase 59 gateway/workers/watchdog, arm SMS & GPRS
    Write-Banner '[7/8]' 'Activating Phase 59 gateway, workers, and watchdog...'
    $cfPreArm = Find-CloudflaredReadiness -WaitSeconds 5
    if (-not $cfPreArm.Ok) { throw $cfPreArm.Reason }
    $liveStatus.cloudflaredPid = $cfPreArm.Pid
    $liveStatus.cloudflaredPort = $cfPreArm.Port
    $liveStatus.cloudflaredUrl = $cfPreArm.Url
    $liveStatus.readyConnections = $cfPreArm.ReadyConnections
    $liveStatus.connectorId = $cfPreArm.ConnectorId

    $stgPreArm = Ensure-StandardUserStaging -Paths $paths
    if (-not $stgPreArm.Ok) { throw $stgPreArm.Reason }
    $stagingPid = $stgPreArm.StagingPid
    $ledgerPath = $paths.LedgerPath

    Save 'config.json' @{
        runId            = $runId
        port             = 8443
        stagingPid       = $stagingPid
        readerCredential = $credential
        ledgerPath       = $ledgerPath
        hmacFile         = $paths.HmacFile
        firebaseAuthFile = $paths.FirebaseAuthFile
    }
    $start = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    Save 'lease.json' @{
        runId                           = $runId
        slots                           = 40
        startsAt                        = $start
        expiresAt                       = ($start + 1800000)
        mode                            = 'phase59-autonomous'
        dashboardEvidence               = [bool]$CollectDashboardEvidence
        maxConsecutiveTransportFailures = $MaxConsecutiveTransportFailures
    }
    $leaseIssued = $true
    Mark 'supervisor.health'
    Update-Status

    $evFlag = if ($CollectDashboardEvidence) { ' -CollectDashboardEvidence' } else { '' }
    Write-Output "PHASE59_RUN_ID=$runId"
    Write-Output "PHASE59_START_CMD=powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\docs\deployment\phase59\activate-phase59.ps1 -ExecuteAuthorizedPilot$evFlag"
    Write-Output "PHASE59_STOP_CMD=powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\docs\deployment\phase59\stop-phase59.ps1 -RunId $runId"

    $env:LUMINAGRID_PHASE59_APPROVED = '1'
    try {
        $watchdog = Start-Process -FilePath $node -ArgumentList (Quote-Arguments @(
                (Join-Path $PSScriptRoot 'pilot-runtime-59.cjs'), 'watchdog', (Join-Path $dir 'config.json'))) -WindowStyle Hidden -PassThru
        $null = $watchdog.Handle
    }
    finally { Remove-Item Env:LUMINAGRID_PHASE59_APPROVED -ErrorAction SilentlyContinue }

    $stop = Join-Path $dir 'lease.json.stop'
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (-not ((Test-Path (Join-Path $dir 'gateway.ready')) -and (Test-Path (Join-Path $dir 'workers.ready')))) {
        Mark 'supervisor.health'
        if ($watchdog.HasExited -or (Test-Path -LiteralPath $stop) -or $timer.ElapsedMilliseconds -gt 20000) { throw 'Independent service readiness failed.' }
        Start-Sleep -Milliseconds 100
    }
    if (Test-Path -LiteralPath $stop) { throw 'Admission closed before arming.' }

    $smsArmed = $true
    $serial.WriteLine('SET_FLAG SMS 1')
    $null = Assert-Status 'DISARMED' 'ARMED'

    $gprsArmed = $true
    $serial.WriteLine('SET_FLAG GPRS 1')
    $null = Assert-Status 'ARMED' 'ARMED'
    Log 'PILOT_PHASE59_ARMED gprs=ARMED sms=ARMED'

    # Step 8: Wait for first verified production receipt before declaring ONLINE
    Write-Host ''
    Write-Host '[STARTING] Node 1 is armed (GPRS=ARMED, SMS=ARMED).' -ForegroundColor Yellow
    Write-Host "  Run ID : $runId  |  Limits: 30 minutes / 40 telemetry commits"
    Write-Host '  Waiting for first verified production telemetry receipt before declaring ONLINE...'
    Write-Host '  Keep this window open. Double-click STOP_LUMINAGRID.cmd when finished.'
    Write-Host ''

    $pilotTimer = [Diagnostics.Stopwatch]::StartNew()
    $gprsActiveLocal = $false

    function Get-ExternalRecoveryChecks([string]$Line) {
        $reqId = ''
        $rid = ''
        if ($Line -match 'reqId=([a-f0-9]+)') { $reqId = $Matches[1] }
        if ($Line -match 'rid=(r_[\da-f_]+)') { $rid = $Matches[1] }
        $admJson = & $node $admissionCheck $ledgerPath $runId $reqId $rid
        if ($LASTEXITCODE -ne 0) {
            return @{ admitted = $true; unresolvedCount = 1; servicesHealthy = $false; authorizationValid = $false }
        }
        $adm = $admJson | ConvertFrom-Json
        $healthy = (-not $watchdog.HasExited) -and (-not (Test-Path -LiteralPath $stop)) -and
        (Test-Path -LiteralPath (Join-Path $dir 'gateway.health')) -and
        (Test-Path -LiteralPath (Join-Path $dir 'workers.health'))
        return @{
            admitted           = [bool]$adm.admitted
            unresolvedCount    = [int]$adm.unresolvedCount
            servicesHealthy    = [bool]$healthy
            authorizationValid = [bool]($pilotTimer.Elapsed.TotalSeconds -lt 1800)
        }
    }

    function Process-SerialLine([string]$Line) {
        if (-not $Line) { return }
        Log $Line
        $ext = @{}
        if ($Line -match 'TELEM_AUTO:' -and $Line -notmatch 'receipt=VERIFIED') {
            $ext = Get-ExternalRecoveryChecks $Line
        }
        $decision = Invoke-Policy @{
            cmd            = 'serial_line'
            line           = $Line
            nowSec         = $pilotTimer.Elapsed.TotalSeconds
            externalChecks = $ext
        }
        switch ($decision.action) {
            'ATTEMPT_STARTED' {
                $script:gprsActiveLocal = $true
                if ($decision.cadence) {
                    Log ("PILOT_CADENCE startToStartSeconds={0:F3} postModemQuietSeconds={1:F3}" -f $decision.cadence.startToStartSeconds, $decision.cadence.postModemQuietSeconds)
                }
            }
            'CLEANUP_OK' {
                $script:gprsActiveLocal = $false
            }
            'SMS_EVENT' {
                $e = $decision.smsEvent
                Log "PILOT_SMS_COEXISTENCE ok=$($e.ok) mr=$($e.mr) daily=$($e.daily) err=$($e.err) overlap=$($e.overlap)"
                if ($e.ok -eq 'YES') {
                    $liveStatus.smsCount = [int]$liveStatus.smsCount + 1
                    $liveStatus.lastSmsUtc = [DateTimeOffset]::UtcNow.ToString('o')
                    Update-Status
                    Write-Host ("[SMS] Automatic alert delivered (mr={0}, daily={1})." -f $e.mr, $e.daily) -ForegroundColor Magenta
                }
            }
            'RECOVERABLE_TRANSPORT_FAILURE' {
                Log "PILOT_BOUNDED_RECOVERY_CONTINUE count=$($decision.consecutiveFailures)/$($decision.maxConsecutiveFailures) reason=$($decision.reason) expectedFirmwareBackoffSec=$($decision.expectedFirmwareBackoffSec)"
                $liveStatus.state = 'RECOVERING'
                $liveStatus.consecutiveFailures = [int]$decision.consecutiveFailures
                $liveStatus.totalRecoverableFailures = [int]$liveStatus.totalRecoverableFailures + 1
                $liveStatus.lastFailureReason = [string]$decision.reason
                Update-Status
                Write-Host ("[RECOVERING] Pre-HTTP transport failure {0}/{1} ({2}). Zero admission verified; automatic retry in ~{3}s." -f $decision.consecutiveFailures, $decision.maxConsecutiveFailures, $decision.reason, $decision.expectedFirmwareBackoffSec) -ForegroundColor Yellow
            }
            'COMMITTED' {
                $r = $decision.reading
                $liveStatus.commits = [int]$liveStatus.commits + 1
                $liveStatus.consecutiveFailures = 0
                $liveStatus.lastCommitUtc = [string]$r.timestamp
                $liveStatus.lastReadingId = [string]$r.readingId
                $liveStatus.lastFailureReason = $null
                $wasFirst = -not $liveStatus.firstReceiptVerified
                $liveStatus.firstReceiptVerified = $true
                $liveStatus.state = 'ONLINE'
                Update-Status

                if ($wasFirst) {
                    Write-Host '======================================================================' -ForegroundColor Green
                    Write-Host ("[ONLINE] First production telemetry receipt verified! (Commit 1/40)") -ForegroundColor Green
                    Write-Host ("  Reading : {0}  |  UTC: {1}" -f $r.readingId, $r.timestamp) -ForegroundColor Green
                    Write-Host ("  Metrics : V={0} V  |  I={1} A  |  P={2} W  |  Light={3}" -f $r.voltage, $r.current, $r.power, $r.light) -ForegroundColor Green
                    Write-Host '  Live dashboard: https://luminagrid-cf8c4--preview-phase24-k3e41pu3.web.app/dashboard.html' -ForegroundColor Green
                    Write-Host '======================================================================' -ForegroundColor Green
                } else {
                    if ($decision.resetFromFailures -gt 0) {
                        Log "PILOT_RECOVERY_RESET priorConsecutiveFailures=$($decision.resetFromFailures) committedRid=$($r.readingId)"
                        Write-Host ("[ONLINE] Recovered automatically! Consecutive transport failure counter reset to 0.") -ForegroundColor Green
                    }
                    Write-Host ("[ONLINE] Commit {0}/40 verified | {1} | V={2}V I={3}A P={4}W light={5}" -f $liveStatus.commits, $r.timestamp, $r.voltage, $r.current, $r.power, $r.light) -ForegroundColor Green
                }

                if ($CollectDashboardEvidence) {
                    $job = Start-Process -FilePath $node -ArgumentList (Quote-Arguments @(
                            $capture, $dir, [string]$r.readingId, [string]$r.timestamp,
                            [string]$r.voltage, [string]$r.current, [string]$r.power, [string]$r.ldr, [string]$r.light)) -WindowStyle Hidden -PassThru
                    $null = $job.Handle
                    $captures.Add([PSCustomObject]@{ Process = $job; ReadingId = $r.readingId })
                }
            }
            'FAIL_CLOSED' {
                throw "Fail-closed policy triggered: $($decision.reason)"
            }
        }
    }

    while (-not (Test-Path -LiteralPath $stop)) {
        Mark 'supervisor.health'
        if ($watchdog.HasExited) { throw 'Independent watchdog exited.' }
        if ($pilotTimer.Elapsed.TotalSeconds -ge 1800) { throw 'Supervisor 30-minute runtime limit reached.' }
        if ($CollectDashboardEvidence) {
            foreach ($entry in $captures) {
                if ($entry.Process.HasExited) {
                    try { $entry.Process.WaitForExit() } catch {}
                    if ($entry.Process.ExitCode -ne 0) {
                        throw "Formal dashboard evidence verification failed for $($entry.ReadingId) (exit=$($entry.Process.ExitCode))."
                    }
                }
            }
        }
        Process-SerialLine (Next-Line 200)
    }

    $reason = (Get-Content -LiteralPath $stop -Raw | ConvertFrom-Json).reason
    Write-Banner '[STOPPING]' "Shutdown requested (reason=$reason)..."
    if ($reason -ceq 'slot_limit') {
        $drain = [Diagnostics.Stopwatch]::StartNew()
        while ($drain.ElapsedMilliseconds -lt 6500 -and $gprsActiveLocal) {
            Mark 'supervisor.health'
            Process-SerialLine (Next-Line 200)
        }
    }
}
catch {
    $failure = $_.Exception.Message
}
finally {
    if ($policyProc -and -not $policyProc.HasExited) {
        try { $policySnapshot = Invoke-Policy @{ cmd = 'snapshot' } } catch {}
    }
    if ($leaseIssued) {
        $liveStatus.state = 'STOPPING'
        try { Update-Status } catch {}
        Write-Banner '[SHUTDOWN]' 'Closing admission, settling active modem, disarming GPRS & SMS, and restoring staging...'
        try { & (Join-Path $PSScriptRoot 'stop-phase59.ps1') -RunId $runId -NoWait | Out-Null } catch {}

        if ($null -ne $serial -and $serial.IsOpen -and ($gprsArmed -or $smsArmed)) {
            if ($gprsActiveLocal) {
                Log 'PILOT_SHUTDOWN_SETTLING_ACTIVE_MODEM'
                $settle = [Diagnostics.Stopwatch]::StartNew()
                while ($gprsActiveLocal -and $settle.ElapsedMilliseconds -lt 30000) {
                    Mark 'supervisor.health'
                    $l = Next-Line 200
                    if ($l) {
                        Log $l
                        if ($l -match 'TELEM_STAGE:stage=CLEANUP' -or $l -match 'TELEM_AUTO:') {
                            $gprsActiveLocal = $false
                        }
                    }
                }
            }
            try {
                if ($gprsArmed) { $serial.WriteLine('SET_FLAG GPRS 0'); Start-Sleep -Milliseconds 400 }
                if ($smsArmed) { $serial.WriteLine('SET_FLAG SMS 0'); Start-Sleep -Milliseconds 400 }
                $lines.Clear(); $buffer.fragment = ''; $serial.DiscardInBuffer()
                $serial.WriteLine('STATUS')
                $status = Assert-Status 'DISARMED' 'DISARMED'
                $gprsDisarmVerified = $true
                $smsDisarmVerified = $true
                Save 'device-disarmed.json' @{
                    verified = $true; gprsDisarmed = $true; smsDisarmed = $true; status = $status
                }
            }
            catch {
                $failure = "Device GPRS/SMS disarm could not be verified ($($_.Exception.Message)). $failure"
            }
        }
        else {
            $gprsDisarmVerified = -not $gprsArmed
            $smsDisarmVerified = -not $smsArmed
        }

        try {
            if (-not $watchdog -or -not $watchdog.WaitForExit(40000) -or
                -not (Test-Path -LiteralPath (Join-Path $dir 'closeout.json'))) {
                throw 'Watchdog closeout missing.'
            }
            $cfAfter = Find-CloudflaredReadiness -WaitSeconds 10
            if (-not $cfAfter.Ok) { throw "Post-closeout Cloudflare readiness failed: $($cfAfter.Reason)" }
            $stgAfter = Ensure-StandardUserStaging -Paths $paths
            if (-not $stgAfter.Ok) { throw "Post-closeout staging verification failed: $($stgAfter.Reason)" }
            & $node $snapshot (Join-Path $dir 'firebase-after.json') (Join-Path $dir 'firebase-before.json')
            if ($LASTEXITCODE) { throw 'Independent Firebase after-snapshot failed.' }
            & $node $evidence 'closeout' $dir
            if ($LASTEXITCODE) { throw 'Final receipt, scope or authoritative reconciliation check requires review.' }
            if ($CollectDashboardEvidence) {
                foreach ($entry in $captures) {
                    if (-not $entry.Process.WaitForExit(18000)) { throw "Dashboard capture timed out for $($entry.ReadingId)." }
                    try { $entry.Process.WaitForExit() } catch {}
                    if ($entry.Process.ExitCode -ne 0) { throw "Dashboard evidence incomplete for $($entry.ReadingId)." }
                }
            }
        }
        catch {
            $failure = "$failure $($_.Exception.Message)"
        }
    }
    if ($dir) {
        $liveStatus.state = 'STOPPED'
        $liveStatus.error = if ($failure) { $failure.Trim() } else { $null }
        try { Update-Status } catch {}
        Save 'supervisor-result.json' @{
            runId                 = $runId
            dashboardEvidenceMode = [bool]$CollectDashboardEvidence
            gprsDisarmVerified    = $gprsDisarmVerified
            smsDisarmVerified     = $smsDisarmVerified
            policy                = $policySnapshot
            error                 = if ($failure) { $failure.Trim() } else { $null }
        }
    }
    if ($activeSessionWritten -and (Test-Path -LiteralPath $paths.ActiveSessionFile)) {
        try {
            $cur = Get-Content -LiteralPath $paths.ActiveSessionFile -Raw | ConvertFrom-Json
            if ($cur.runId -ceq $runId) {
                Remove-Item -LiteralPath $paths.ActiveSessionFile -Force -ErrorAction SilentlyContinue
            }
        } catch {}
    }
    if ($policyProc) {
        try { $policyProc.StandardInput.Close() } catch {}
        try { if (-not $policyProc.HasExited) { $policyProc.Kill() } } catch {}
        $policyProc.Dispose()
    }
    if ($serial) { $serial.Dispose() }
    if ($activation) { $activation.Dispose() }
    if ($null -eq $oldCredential) { Remove-Item Env:GOOGLE_APPLICATION_CREDENTIALS -ErrorAction SilentlyContinue }
    else { $env:GOOGLE_APPLICATION_CREDENTIALS = $oldCredential }
}

if ($failure) {
    Write-Host ''
    Write-Host '[ACTION REQUIRED] LuminaGrid startup/session stopped with an error:' -ForegroundColor Red
    Write-Host "  $($failure.Trim())" -ForegroundColor Red
    if ($dir) {
        Write-Host "  Evidence directory: $dir"
    }
    exit 1
}

Write-Host ''
Write-Host '======================================================================' -ForegroundColor Green
Write-Host '[STOPPED] LuminaGrid Node 1 shut down cleanly.' -ForegroundColor Green
Write-Host "  Run ID       : $runId"
Write-Host "  Commits      : $($liveStatus.commits)"
Write-Host "  GPRS / SMS   : DISARMED (verified)"
Write-Host "  Staging Mode : RESTORED (public HTTP 403 verified)"
Write-Host '======================================================================' -ForegroundColor Green
exit 0
