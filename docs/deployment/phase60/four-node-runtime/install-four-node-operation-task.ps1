[CmdletBinding()]
param([switch]$Probe)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60-four-node'
$proof = Join-Path $base 'operation-host.offline-verified.json'
$task = 'LuminaGrid-OperationHost'
$hostFile = Join-Path $PSScriptRoot 'windows-four-node.cjs'
$exe = Join-Path $PSHOME 'powershell.exe'
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$trigger.Repetition.StopAtDurationEnd = $false
if (!$Probe) {
    $verified = Get-Content -LiteralPath $proof -Raw | ConvertFrom-Json
    if ($verified.userSid -ne $identity.User.Value -or !$verified.noRestartAfterStop -or $verified.sessionId -le 0 -or
        $verified.logonType -cne 'InteractiveToken' -or !$verified.periodicRecovery) {
        throw 'The offline InteractiveToken task probe must pass for this Windows user first'
    }
    $existingTask = Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue
    if ($existingTask -and $existingTask.State -ne 'Ready') { throw 'The operation task must be idle before updating it' }
    $requestFile = Join-Path $base 'operation-host.request.json'
    if (Test-Path -LiteralPath $requestFile) {
        $previous = (Get-Content -LiteralPath $requestFile -Raw | ConvertFrom-Json).runId
        if ($previous -cnotmatch '^four-node-[a-z0-9-]{4,39}$' -or
            !(Test-Path -LiteralPath (Join-Path $base "$previous.release") -PathType Leaf)) {
            throw 'Resolve the existing operation request before installing the scheduled task'
        }
    }
}
function Register-HostTask($Name, $Action) {
    Register-ScheduledTask -TaskName $Name -TaskPath '\' -Action $Action -Settings $settings -Principal $principal -Trigger $trigger | Out-Null
}

if (!$Probe) {
    $node = Join-Path (Join-Path $env:LOCALAPPDATA 'LuminaGrid') 'tools\node-24.22.3\node.exe'
    $wrapper = Join-Path $base 'LuminaGridTaskHost.exe'
    $source = Join-Path $PSScriptRoot 'LuminaGridTaskHost.cs'
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $compiled = Join-Path $base "LuminaGridTaskHost.$PID.tmp.exe"
    & $compiler /nologo /target:winexe "/out:$compiled" $source
    if ($LASTEXITCODE -ne 0) { throw 'Hidden host compilation failed' }
    if ([IO.File]::Exists($wrapper)) { [IO.File]::Replace($compiled, $wrapper, "$wrapper.previous") }
    else { [IO.File]::Move($compiled, $wrapper) }
    $arguments = '"' + $node + '" "' + $hostFile + '" scheduled-request'
    $action = New-ScheduledTaskAction -Execute $wrapper -Argument $arguments -WorkingDirectory $PSScriptRoot
    if ($existingTask) { Set-ScheduledTask -TaskName $task -TaskPath '\' -Action $action -Settings $settings -Trigger $trigger | Out-Null }
    else { Register-HostTask $task $action }
    Write-Output 'LuminaGrid-OperationHost provisioned. Production was not started.'
    return
}

$task = 'LuminaGrid-Offline-Host-' + [Guid]::NewGuid().ToString('N')
$first = Join-Path $base "$task.first"
$second = Join-Path $base "$task.second"
$done = Join-Path $base "$task.done"
$stop = Join-Path $base "$task.stop"
$payload = @'
$ErrorActionPreference = 'Stop'
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
if ($session -le 0) { exit 2 }
if (Test-Path -LiteralPath '__DONE__') { exit 0 }
if (!(Test-Path -LiteralPath '__FIRST__')) {
    [IO.File]::WriteAllText('__FIRST__', "$PID")
    [Environment]::Exit(-1073741510)
}
[IO.File]::WriteAllText('__SECOND__', "$PID")
$deadline = [DateTime]::UtcNow.AddSeconds(45)
while (!(Test-Path -LiteralPath '__STOP__')) {
    if ([DateTime]::UtcNow -ge $deadline) { exit 4 }
    Start-Sleep -Milliseconds 250
}
[IO.File]::WriteAllText('__DONE__', "$session")
exit 0
'@
$payload = $payload.Replace('__FIRST__',$first.Replace("'","''")).Replace('__SECOND__',$second.Replace("'","''")).
    Replace('__STOP__',$stop.Replace("'","''")).Replace('__DONE__',$done.Replace("'","''"))
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($payload))
$action = New-ScheduledTaskAction -Execute $exe -Argument "-NoProfile -NonInteractive -EncodedCommand $encoded"
function Wait-ProbeMarker($File, [int]$Seconds) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath $File -PathType Leaf)) {
        if ($clock.Elapsed.TotalSeconds -ge $Seconds) { throw "Offline host probe timed out waiting for $(Split-Path -Leaf $File)" }
        Start-Sleep -Milliseconds 250
    }
}
try {
    Register-HostTask $task $action
    # This short-lived process starts the test task and exits before the crash/recovery check completes.
    & $exe -NoProfile -NonInteractive -Command "Start-ScheduledTask -TaskName '$task'"
    if ($LASTEXITCODE -ne 0) { throw 'Offline task did not start' }
    Wait-ProbeMarker $first 15
    Wait-ProbeMarker $second 80
    $replacement = Get-Content -LiteralPath $second -Raw
    if ((Get-Content -LiteralPath $first -Raw) -eq $replacement) { throw 'Expected a replacement process' }
    if ((Get-ScheduledTask -TaskName $task).State -ne 'Running') { throw 'Replacement task is not running' }
    [IO.File]::WriteAllText($stop, '')
    Wait-ProbeMarker $done 15
    Start-Sleep -Seconds 65
    $info = Get-ScheduledTaskInfo -TaskName $task
    if ($info.LastTaskResult -ne 0 -or (Get-ScheduledTask -TaskName $task).State -ne 'Ready' -or
        (Get-Content -LiteralPath $second -Raw) -ne $replacement) { throw 'Task did not stay idle after release' }
    $document = @{ userSid=$identity.User.Value; sessionId=[int](Get-Content -LiteralPath $done -Raw);
        logonType='InteractiveToken'; periodicRecovery=$true; noRestartAfterStop=$true; checkedUtc=[DateTimeOffset]::UtcNow.ToString('o') }
    [IO.File]::WriteAllText($proof, ($document | ConvertTo-Json -Compress))
    Write-Output 'Offline InteractiveToken launch, restart after 0xC000013A and clean STOP passed.'
} finally {
    if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $task -Confirm:$false
    }
    foreach ($file in $first,$second,$stop,$done) {
        if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file }
    }
}
