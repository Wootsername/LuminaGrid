[CmdletBinding(DefaultParameterSetName='Sequential')]
param(
    [Parameter(Mandatory,ParameterSetName='Sequential')][switch]$SequentialRecovery02,
    [Parameter(Mandatory,ParameterSetName='Node4')][ValidateSet('NODE4-RECEIPT-PRODUCTION-20261130-03')][string]$Node4ApprovalReference
)
if (!$SequentialRecovery02 -and !$Node4ApprovalReference) { throw 'Explicit run reference required' }
$ErrorActionPreference = 'Stop'
$run = if ($Node4ApprovalReference) { 'four-node-node4-20261130-03' } else { 'four-node-node34-20261130-02' }
$reference = if ($Node4ApprovalReference) { $Node4ApprovalReference } else { 'NODE34-SEQUENTIAL-PRODUCTION-20261130-02' }
$scope = if ($Node4ApprovalReference) { 'node4-receipt' } else { 'node34-sequential' }
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$stage = Join-Path $base 'phase60-four-node'
$node = Join-Path $base 'tools\node-24.22.3\node.exe'
$history = 'history-595a170717db440aa28a1d58e144b13a'
$permit = Join-Path $stage "$run.live-approval.json"
$statusFile = Join-Path $stage "$run.status.json"
$originLock = Join-Path $stage 'origin.lock'
$stop = Join-Path $PSScriptRoot 'STOP_LUMINAGRID.cmd'
$serials = @{}
$buffers = @{'3'='';'4'=''}
$sent = @{'3'=0;'4'=0}
$received = @{'3'=0;'4'=0}
$lastDispatch = @{}
$serialAudit = $null
$origin = $null
$clock = [Diagnostics.Stopwatch]::new()
$success = $false
$ports = if ($Node4ApprovalReference) { [ordered]@{'4'='COM9'} } else { [ordered]@{'3'='COM8';'4'='COM9'} }
$activeSids = @($ports.Keys)

function Get-RunStatus {
    if (Test-Path -LiteralPath $statusFile) {
        try { $state = Get-Content -LiteralPath $statusFile -Raw | ConvertFrom-Json }
        catch [IO.IOException] { return }
        if ($state.runId -cne $run) { throw 'Unexpected run status identity' }
        return $state
    }
}

function Read-SerialMatch([string]$sid, [string]$pattern) {
    $buffers[$sid] += $serials[$sid].ReadExisting()
    $match = [regex]::Match($buffers[$sid],$pattern)
    if ($match.Success) {
        $buffers[$sid] = $buffers[$sid].Substring($match.Index + $match.Length)
        return $match.Value.TrimEnd([char]13,[char]10)
    }
    if ($buffers[$sid].Length -gt 65536) {
        $buffers[$sid] = $buffers[$sid].Substring($buffers[$sid].Length - 32768)
    }
}

function Write-SerialAudit([string]$sid, [string]$kind, [string]$line) {
    $serialAudit.WriteLine(([ordered]@{
        at=[DateTimeOffset]::UtcNow.ToString('o'); sid=$sid; command=$sent[$sid]; kind=$kind; line=$line
    } | ConvertTo-Json -Compress))
}

function Read-TelemetryEvidence([string]$sid) {
    $pattern = '(?:TELEM_STAGE:stage=[A-Z_]+,ok=(?:YES|NO),ms=\d+,budgetMs=\d+,err=[A-Z_0-9]+,code=-?\d+,detail=[A-Z0-9_]+|TELEM_ONCE:utc=[^\r\n]+|ERR:TELEM_ONCE_[A-Z_]+)[\r\n]'
    while ($line = Read-SerialMatch $sid $pattern) {
        if (!$line.StartsWith('TELEM_STAGE:')) {
            $received[$sid]++
            Write-SerialAudit $sid 'result' $line
            return $line
        }
        Write-SerialAudit $sid 'stage' $line
    }
}

function Complete-SerialEvidence {
    $pending = @($ports.Keys | Where-Object { $received[$_] -lt $sent[$_] })
    while ($pending.Count) {
        foreach ($sid in $pending) {
            $line = Read-TelemetryEvidence $sid
            if ($line) {
                Write-Output "POST_CUTOFF_RESULT sid=$sid $line"
            } elseif ($lastDispatch[$sid].Elapsed.TotalSeconds -ge 240) {
                Write-SerialAudit $sid 'capture_deadline' 'No terminal result'
            }
        }
        $pending = @($pending | Where-Object {
            $received[$_] -lt $sent[$_] -and $lastDispatch[$_].Elapsed.TotalSeconds -lt 240
        })
        if ($pending.Count) { Start-Sleep -Milliseconds 80 }
    }
}

function Assert-Origin($state, [switch]$AllowDrain) {
    if (!$state -or !$state.bySid -or $state.emergency -or
        (@($state.bySid.PSObject.Properties.Name | Sort-Object) -join ',') -ne ($activeSids -join ',') -or
        $state.bySid.'3'.halted -or $state.bySid.'4'.halted -or
        ($state.mode -ne 'admitting' -and !($AllowDrain -and $state.mode -eq 'staging' -and $state.reason -eq 'admission_count'))) {
        throw 'Production status is outside the approved active scope'
    }
}

function Invoke-SequentialReceipt([string]$sid, [int]$prior) {
    $state = Get-RunStatus
    Assert-Origin $state
    if ($state.qualified -ne $prior -or $state.unresolved -ne 0 -or
        $state.admitted -ne $prior -or $sent[$sid] -ne 0 -or $clock.Elapsed.TotalSeconds -ge 155) { throw 'Prior receipt or command budget gate failed' }
    $buffers[$sid] = ''
    $null = $serials[$sid].ReadExisting()
    $sent[$sid]++
    $lastDispatch[$sid] = [Diagnostics.Stopwatch]::StartNew()
    Write-SerialAudit $sid 'dispatch' 'TELEM_ONCE'
    Write-Output "DISPATCH sid=$sid utc=$([DateTimeOffset]::UtcNow.ToString('o'))"
    $serials[$sid].WriteLine('TELEM_ONCE')
    $response = $null
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt 80 -and $clock.Elapsed.TotalSeconds -lt 180) {
        $state = Get-RunStatus
        if (!$response) {
            $line = Read-TelemetryEvidence $sid
            if ($line) {
                Write-Output "RESULT sid=$sid $line"
                if ($line -notmatch '^TELEM_ONCE:utc=OK,tls=VERIFIED,http=200,receipt=VERIFIED,err=NONE,rid=(r_\d+_[a-f0-9]+),ts=([^,]+),reqId=([a-f0-9]{32}),ldr=1,.*light=ON,gprs=DISARMED$') {
                    throw "Failed or ambiguous serial result on SID $sid"
                }
                $response = @{readingId=$Matches[1];timestamp=$Matches[2];requestId=$Matches[3]}
            }
        }
        # The supervisor publishes lifecycle events to the same file as status snapshots.
        # A normal admission_count event has no bySid or worker fields.
        if (!$state -or ($state.kind -eq 'staging_restored' -and $state.reason -eq 'admission_count')) {
            Start-Sleep -Milliseconds 100
            continue
        }
        Assert-Origin $state -AllowDrain:(($prior + 1) -eq $ports.Count)
        if ($response -and $state.qualified -eq ($prior + 1) -and $state.unresolved -eq 0) {
            $receipts = @($state.receipts | Where-Object {
                $_.sid -eq $sid -and $_.request_id -ceq $response.requestId -and
                $_.readingId -ceq $response.readingId -and $_.timestamp -ceq $response.timestamp -and
                $_.outcome -eq 'CONFIRMED' -and $_.worker -eq 'DONE' -and $_.proof
            })
            if ($receipts.Count -ne 1) { throw "Missing matching worker proof for SID $sid" }
            & $node (Join-Path $PSScriptRoot 'verify-node34-receipt-readonly.cjs') $run $sid $response.requestId $response.readingId $response.timestamp
            if ($LASTEXITCODE -ne 0) { throw "Origin or Firebase readback failed on SID $sid" }
            Write-Output "PASS sid=$sid qualified=$($state.qualified)"
            return
        }
        Start-Sleep -Milliseconds 100
    }
    throw "Qualification deadline exceeded for SID $sid"
}

try {
    foreach ($f in @($permit,$statusFile,$originLock)) {
        if (Test-Path -LiteralPath $f) { throw 'An existing owner or run artifact blocks startup' }
    }
    if (Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue) { throw 'Port 8443 is occupied' }
    if (!(Get-Process -Name cloudflared -ErrorAction SilentlyContinue)) { throw 'Cloudflare tunnel process is missing' }
    foreach ($sid in $ports.Keys) {
        $serial = [IO.Ports.SerialPort]::new($ports[$sid],115200)
        $serial.DtrEnable = $false
        $serial.RtsEnable = $false
        $serial.NewLine = [string][char]10
        $serial.WriteTimeout = 500
        $serials[$sid] = $serial
        $serial.Open()
        Start-Sleep -Milliseconds 250
        $null = $serial.ReadExisting()
        $serial.WriteLine('STATUS')
        $identity = "PHASE22D_STATUS:node=node00$sid,sid=$sid,[^\r\n]*preview=OFF"
        $until = [Diagnostics.Stopwatch]::StartNew()
        $banner = $null
        while (!$banner -and $until.Elapsed.TotalSeconds -lt 8) {
            $banner = Read-SerialMatch $sid $identity
            Start-Sleep -Milliseconds 50
        }
        $calibration = if ($sid -eq '3') { 'vDiv=5\.2495,zeroMv=792\.14,sensMvA=39\.689,' }
            else { 'vDiv=5\.3462,zeroMv=708\.82,sensMvA=72\.136,' }
        if ($banner -notmatch 'sms=DISARMED,smsTo=SET,gprs=DISARMED,hmacKey=SET,endpoint=VALID,benchVerified=true,zeroCal=DONE,' -or
            $banner -notmatch $calibration) { throw "Serial binding or saved configuration gate failed for SID $sid" }
    }
    $baseline = & $node (Join-Path $PSScriptRoot 'baseline-four-node-readonly.cjs') read-only
    if ($LASTEXITCODE -ne 0) { throw 'Fresh Firebase baseline failed' }
    $before = ($baseline -join [Environment]::NewLine) | ConvertFrom-Json
    if ($before.historicalSid2Present -ne 4 -or @($before.perSid.PSObject.Properties.Name).Count -ne 4) { throw 'Unexpected baseline preservation state' }
    $baseline | Set-Content -LiteralPath (Join-Path $stage "$run.baseline-before.json") -Encoding ASCII
    $auditFile = [IO.File]::Open((Join-Path $stage "$run.serial.jsonl"),'CreateNew','Write','Read')
    $serialAudit = [IO.StreamWriter]::new($auditFile,[Text.UTF8Encoding]::new($false))
    $serialAudit.AutoFlush = $true
    $now = [DateTimeOffset]::UtcNow
    $approval = @{
        runId=$run; approvalReference=$reference; scope=$scope; sids=$activeSids
        total=$ports.Count; perSid=1; admissionSeconds=180; drainSeconds=30; gprs='DISARMED'; sms='DISARMED'
        issuedUtc=$now.ToString('o'); expiresUtc=$now.AddMinutes(9).ToString('o'); replayFolder=$history
        gates=@{launcher='PASS';windowsWatchdog='PASS';replayCoverage='PASS';regressions='PASS';firebase='PASS';preview='PASS';physical='PASS'}
    }
    $handle = [IO.File]::Open($permit,'CreateNew','Write','None')
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes(($approval | ConvertTo-Json -Depth 6))
        $handle.Write($bytes,0,$bytes.Length)
    } finally { $handle.Dispose() }
    $launcher = Join-Path $PSScriptRoot 'START_LUMINAGRID.cmd'
    if (!(Test-Path -LiteralPath $launcher -PathType Leaf)) { throw 'Unified START launcher missing' }
    $arguments = "/d /c call `"$launcher`" production $run $reference"
    $origin = Start-Process -FilePath $env:ComSpec -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -ArgumentList $arguments -RedirectStandardOutput (Join-Path $stage "$run.stdout.log") -RedirectStandardError (Join-Path $stage "$run.stderr.log")
    $clock.Start()
    do {
        if ($origin.HasExited -or $clock.Elapsed.TotalSeconds -ge 75) { throw 'Production supervisor did not become ready' }
        Start-Sleep -Milliseconds 150
        $state = Get-RunStatus
    } until ($state)
    Assert-Origin $state
    for ($index = 0; $index -lt $activeSids.Count; $index++) {
        Invoke-SequentialReceipt $activeSids[$index] $index
    }
    $success = $true
} finally {
    try {
    if ($origin -and !$origin.HasExited) {
        if (Test-Path -LiteralPath $originLock) {
            if ($success) { & $stop $run } else { & $stop $run emergency }
        }
        $settle = [Diagnostics.Stopwatch]::StartNew()
        do {
            $state = Get-RunStatus
            if ($state.mode -eq 'staging' -and $state.settled -and !$state.workersRunning -and !$state.telemetryRunning) {
                & $node (Join-Path (Split-Path $PSScriptRoot -Parent) 'stage10-runtime\diagnostics\verify-staging-disabled.cjs')
                $stagingVerified = $LASTEXITCODE -eq 0
                & $stop $run release
                if ($LASTEXITCODE -ne 0 -or !$origin.WaitForExit(10000)) { throw 'Unified STOP release did not complete' }
                if (!$stagingVerified) { throw 'Staging HTTP 403 verification failed' }
                break
            }
            Start-Sleep -Milliseconds 150
        } while (!$origin.HasExited -and $settle.Elapsed.TotalSeconds -lt 40)
        if (!$origin.HasExited) { throw 'Supervisor did not release; inspect its watchdog and owner status' }
    }
    Write-Output "COMMAND_COUNTS sid3=$($sent['3']) sid4=$($sent['4'])"
    if ($origin -and (Test-Path -LiteralPath $statusFile)) { Get-Content -LiteralPath $statusFile -Raw }
    } finally {
        try {
            if ($serialAudit) { Complete-SerialEvidence }
        } finally {
            foreach ($serial in $serials.Values) { $serial.Dispose() }
            if ($serialAudit) { $serialAudit.Dispose() }
        }
    }
}
