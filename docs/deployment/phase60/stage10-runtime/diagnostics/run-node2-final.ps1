[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^COM[0-9]+$')][string]$Node2Port,
    [Parameter(Mandatory)][switch]$PhysicalReady
)
$ErrorActionPreference='Stop'
if (-not $PhysicalReady) { throw 'Operator readiness confirmation required' }
$base=Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$node=Join-Path $base 'tools\node-24.22.3\node.exe'
if ((Get-FileHash -LiteralPath $node).Hash -ne '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6') { throw 'Pinned runtime mismatch' }
$deployment=Split-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) -Parent
if((Get-FileHash -LiteralPath (Join-Path $deployment 'phase60f\builds\node2-phase60f-app.bin')).Hash -ne '64e5a26adce6d5f02e52cf2f7d651280b70e617840a515c924bd61af3109d590') {throw 'Frozen Node 2 image mismatch'}
foreach($name in @('NODE_OPTIONS','NODE_EXTRA_CA_CERTS','NODE_TLS_REJECT_UNAUTHORIZED','FIREBASE_DATABASE_EMULATOR_HOST','FIREBASE_AUTH_EMULATOR_HOST','GOOGLE_APPLICATION_CREDENTIALS')) {
    if ([Environment]::GetEnvironmentVariable($name)) { throw 'Environment override prevents staging' }
}
foreach($owner in @('phase59\active-session.json','phase60-stage8\origin.lock','phase60-stage10\origin.lock')) {
    if (Test-Path -LiteralPath (Join-Path $base $owner)) { throw 'Existing runtime owner' }
}
if (Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue) { throw 'Port 8443 already owned' }
$run='stage10-node2-final-'+(Get-Date -Format 'yyyyMMdd-HHmmss')
$directory=Join-Path (Join-Path $base 'phase60-stage10') $run
if (Test-Path -LiteralPath $directory) { throw 'Existing session cannot be retried' }
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
foreach($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
}
$null=[IO.Directory]::CreateDirectory($directory,$acl)
$trusted=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')
foreach($entry in (Get-Acl -LiteralPath (Join-Path $base 'phase22n\runtime\node2-hmac.hex')).Access) {
    if ($entry.AccessControlType -eq 'Allow' -and $entry.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'Key ACL too broad' }
}
$stream=[IO.File]::Open((Join-Path $directory 'serial.jsonl'),'CreateNew','Write','Read')
$writer=[IO.StreamWriter]::new($stream,[Text.UTF8Encoding]::new($false))
$writer.AutoFlush=$true
$buffer=''
$issued=0
$passed=0
$failure=$null
$serial=$null
$origin=$null
$lease=$null

function Log([string]$Kind,[string]$Text) {
    $safe=$Text -replace '(?i)(hmac\w*|signature|nonce|password|token|secret|smsTo|recipient|phone)=[^,\s]+','$1=REDACTED'
    $safe=$safe -replace '(?i)\b[a-f0-9]{64}\b','REDACTED_HEX64'
    $safe=$safe -replace 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+','REDACTED_TOKEN'
    $safe=$safe -replace '\+\d{10,15}\b','REDACTED_PHONE'
    $writer.WriteLine((@{at=[DateTimeOffset]::UtcNow.ToString('o');kind=$Kind;line=$safe}|ConvertTo-Json -Compress))
    $stream.Flush($true)
}
function Capture {
    $chunk=$serial.ReadExisting()
    if ($chunk) {$script:buffer+=$chunk}
    if ($script:buffer.Length -gt 65536) {throw 'Serial buffer overflow'}
    $omitted=0
    while($script:buffer.Contains("`n")) {
        $i=$script:buffer.IndexOf("`n")
        $line=$script:buffer.Substring(0,$i).Trim()
        $script:buffer=$script:buffer.Substring($i+1)
        if($line -match '^(PHASE22D_STATUS:|STAGING_|NTP_TEST|MODEM_CHECK|LDR:|DIAG|FW Build)') {Log 'serial' $line; Write-Output $line}
        elseif($line) {$omitted++}
    }
    if($omitted){Log 'serial_omitted' ("Unrecognized complete lines omitted="+$omitted)}
}
function Command([string]$Text,[int]$Seconds,[string]$Done) {
    if($Text -notin @('STATUS','MODEM_CHECK','NTP_TEST CLOUDFLARE','STAGING_PROBE')) {throw 'Command outside staging scope'}
    if($Text -eq 'STAGING_PROBE') {
        if($script:issued -ge 3) {throw 'Three-command limit'}
        $script:issued++
        [IO.File]::WriteAllText((Join-Path $directory ("probe-"+$script:issued+".issued")),[DateTimeOffset]::UtcNow.ToString('o'))
    }
    Log 'command_issued' $Text
    $serial.WriteLine($Text)
    $lines=[Collections.Generic.List[string]]::new()
    $clock=[Diagnostics.Stopwatch]::StartNew()
    $complete=$false
    while($clock.Elapsed.TotalSeconds -lt $Seconds) {
        foreach($line in @(Capture)) {$lines.Add($line);if($line -match $Done){$complete=$true}}
        if($complete){return ($lines -join "`n")}
        if($origin -and $origin.HasExited){throw 'Origin exited during operation'}
        Start-Sleep -Milliseconds 100
    }
    throw 'Command deadline expired. No retry'
}
function Assert-Status([string]$Text) {
    if($Text -notmatch 'PHASE22D_STATUS:node=node002,sid=2,' -or $Text -notmatch 'sms=DISARMED' -or $Text -notmatch 'gprs=DISARMED' -or $Text -notmatch 'benchVerified=true' -or $Text -notmatch 'vDiv=5\.1135,zeroMv=1649\.22,sensMvA=90\.986') {throw 'Identity, disarm or calibration gate failed'}
}
function Quiet([int]$Seconds) {
    $clock=[Diagnostics.Stopwatch]::StartNew()
    while($clock.Elapsed.TotalSeconds -lt $Seconds) {$null=Capture;if($origin.HasExited){throw 'Origin exited during quiet interval'};Start-Sleep -Milliseconds 150}
}
function Digests {
    $result=@{}
    foreach($relative in @('phase22n\runtime\node1-ledger.sqlite','phase60-stage8\node2-qualification.sqlite','phase60-stage10\stage10.sqlite')) {
        foreach($suffix in @('','-wal','-shm')) {$file=Join-Path $base ($relative+$suffix);if(Test-Path -LiteralPath $file){$result[$relative+$suffix]=(Get-FileHash -LiteralPath $file).Hash}}
    }
    return $result
}
$before=Digests
try {
    $lease=[IO.File]::Open((Join-Path $base 'phase59\activation.lock'),'Open','Read','None')
    $serial=[IO.Ports.SerialPort]::new($Node2Port,115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)
    $serial.DtrEnable=$false;$serial.RtsEnable=$false;$serial.NewLine="`n";$serial.Open()
    $settle=[Diagnostics.Stopwatch]::StartNew()
    while($settle.Elapsed.TotalSeconds -lt 2){$null=Capture;Start-Sleep -Milliseconds 100}
    if($script:buffer){Log 'serial_fragment_omitted' ("Pre-command fragment bytes="+$script:buffer.Length);$script:buffer=''}
    Assert-Status (Command 'STATUS' 6 '^PHASE22D_STATUS:')
    $night=0;$clock=[Diagnostics.Stopwatch]::StartNew()
    while($night -lt 5 -and $clock.Elapsed.TotalSeconds -lt 25) {
        foreach($line in @(Capture)) {if($line -match '^LDR:'){if($line -notmatch '^LDR:\s*1\s*\|.*STATUS:\s*NIGHT - NORMAL$'){throw 'Nighttime normal gate failed'};$night++}}
        Start-Sleep -Milliseconds 100
    }
    if($night -lt 5){throw 'Five passive nighttime normal samples were not observed'}
    $stageArgs=@(('"' + (Join-Path $PSScriptRoot 'node2-staging.cjs') + '"'),('"' + $directory + '"'),$run)
    $origin=Start-Process -FilePath $node -ArgumentList $stageArgs -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $directory 'origin.stdout.log') -RedirectStandardError (Join-Path $directory 'origin.stderr.log')
    $clock=[Diagnostics.Stopwatch]::StartNew()
    while(-not(Test-Path -LiteralPath (Join-Path $directory 'staging-status.json')) -and $clock.Elapsed.TotalSeconds -lt 15){if($origin.HasExited){throw 'Origin startup failed'};Start-Sleep -Milliseconds 100}
    if(-not(Test-Path -LiteralPath (Join-Path $directory 'staging-status.json'))){throw 'Origin startup deadline expired'}
    & $node (Join-Path $PSScriptRoot 'verify-staging-disabled.cjs')
    if($LASTEXITCODE){throw 'Telemetry 403 gate failed'}
    $mc=Command 'MODEM_CHECK' 35 '^MODEM_CHECK:uart='
    if($mc -notmatch 'MODEM_CHECK:.*uart=OK.*at=OK.*sim=READY.*creg=REGISTERED' -or $mc -notmatch 'cgatt=ATTACHED'){throw 'Modem readiness failed'}
    $ntp=Command 'NTP_TEST CLOUDFLARE' 60 '^NTP_TEST:uart='
    if($ntp -notmatch 'utcSynced=YES' -or $ntp -notmatch 'NTP_TEST_SAPBR_CLOSED:YES'){throw 'NTP/bearer closure failed'}
    Quiet 22
    for($i=1;$i -le 3;$i++){
        $raw=Command 'STAGING_PROBE' 110 '^STAGING_PROBE:utc='
        if($raw -notmatch 'STAGING_PROBE:utc=OK,tls=VERIFIED,http=200,receipt=VERIFIED,err=NONE' -or $raw -notmatch 'STAGING_STAGE:stage=CLEANUP.*detail=CIPSHUT_OK'){throw 'Probe failed. No further probe or retry'}
        $events=Get-Content -LiteralPath (Join-Path $directory 'ingress.jsonl')|ForEach-Object{$_|ConvertFrom-Json}
        $complete=@($events|Where-Object{$_.kind -eq 'request_completed' -and $_.http -eq 200 -and $_.deviceId -eq 'lg22-node002'})
        $finished=@($events|Where-Object{$_.kind -eq 'response_finished' -and $_.http -eq 200})
        if($complete.Count -ne $i -or $finished.Count -ne $i){throw 'Missing persistent ingress success correlation'}
        $passed++;Log 'probe_verified' ("probe="+$i)
        if($i -lt 3){Quiet 25}
    }
    Assert-Status (Command 'STATUS' 6 '^PHASE22D_STATUS:')
} catch {$failure=$_.Exception.Message;Log 'session_failure' $failure}
finally {
    if($origin -and -not $origin.HasExited){[IO.File]::WriteAllText((Join-Path $directory 'stop'),'operator_stop');if(-not $origin.WaitForExit(10000)){Stop-Process -Id $origin.Id -Force}}
    if($serial){$serial.Dispose()};if($lease){$lease.Dispose()}
    $after=Digests
    $preserved=($before.Count -eq $after.Count)
    foreach($name in $before.Keys){if($before[$name] -ne $after[$name]){$preserved=$false}}
    Log 'session_terminated' ("issued=$issued,passed=$passed,preserved=$preserved")
    $writer.Dispose()
    $result=@{runId=$run;approval='NODE2-FINAL-TRANSPORT-TROUBLESHOOT-20261129';issued=$issued;passed=$passed;failure=$failure;originalsPreserved=$preserved;firebaseWritten=$false;directory=$directory}
    $result|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $directory 'result.json') -Encoding ASCII
    $result|ConvertTo-Json
}
if($failure -or -not $preserved){exit 1}
