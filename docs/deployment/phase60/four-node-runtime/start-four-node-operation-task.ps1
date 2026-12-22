[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^four-node-[a-z0-9-]{4,39}$')][string]$RunId,
    [Parameter(Mandatory)][ValidatePattern('^FOUR-NODE-OPERATE-\d{8}-[A-Z0-9-]{3,32}$')][string]$ApprovalReference
)
$ErrorActionPreference = 'Stop'
$taskName = 'LuminaGrid-OperationHost'
$stage = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60-four-node'
$permit = Get-Content -LiteralPath (Join-Path $stage "$RunId.live-approval.json") -Raw | ConvertFrom-Json
if ($permit.runId -cne $RunId -or $permit.approvalReference -cne $ApprovalReference -or $permit.scope -cne 'four-node-operation' -or
    [DateTimeOffset]::Parse($permit.expiresUtc) -le [DateTimeOffset]::UtcNow) {
    throw 'A current scheduled operation permit is required'
}
$statusPath = Join-Path $stage "$RunId.status.json"
$node = Join-Path (Join-Path $env:LOCALAPPDATA 'LuminaGrid') 'tools\node-24.22.3\node.exe'
$hostFile = Join-Path $PSScriptRoot 'windows-four-node.cjs'
$wrapper = Join-Path $stage 'LuminaGridTaskHost.exe'
$arguments = '"' + $node + '" "' + $hostFile + '" scheduled-request'
$request = Join-Path $stage 'operation-host.request.json'
$startup = [IO.File]::Open((Join-Path $stage 'operation-host.start.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    if ((Test-Path -LiteralPath $statusPath) -or (Test-Path -LiteralPath (Join-Path $stage "$RunId.host.log"))) {
        throw 'Operation run ID was already used'
    }
    $task = Get-ScheduledTask -TaskName $taskName -TaskPath '\'
    $who = [Security.Principal.WindowsIdentity]::GetCurrent()
    $user = if ($task.Principal.UserId -match '^S-1-') { $task.Principal.UserId } else {
        ([Security.Principal.NTAccount]::new($task.Principal.UserId)).Translate([Security.Principal.SecurityIdentifier]).Value
    }
    if ($task.State -ne 'Ready' -or $user -ne $who.User.Value -or $task.Principal.LogonType -ne 'Interactive' -or
        $task.Principal.RunLevel -ne 'Limited' -or @($task.Actions).Count -ne 1 -or @($task.Triggers).Count -ne 1 -or
        !(Test-Path -LiteralPath $wrapper -PathType Leaf) -or $task.Actions.Execute -ne $wrapper -or $task.Actions.Arguments -cne $arguments -or
        !$task.Triggers.Enabled -or $task.Triggers.Repetition.Interval -ne 'PT1M' -or $task.Triggers.Repetition.Duration -or
        $task.Triggers.Repetition.StopAtDurationEnd -or
        $task.Settings.ExecutionTimeLimit -ne 'PT0S' -or $task.Settings.MultipleInstances -ne 'IgnoreNew') {
        throw 'Provisioned InteractiveToken operation task is unavailable or its configuration differs'
    }
    if (Test-Path -LiteralPath $request) {
        $previous = (Get-Content -LiteralPath $request -Raw | ConvertFrom-Json).runId
        if ($previous -cnotmatch '^four-node-[a-z0-9-]{4,39}$' -or
            !(Test-Path -LiteralPath (Join-Path $stage "$previous.release") -PathType Leaf)) {
            throw 'The previous scheduled request still requires release'
        }
    }
    $temporary = "$request.$PID.tmp"
    $data = @{ runId=$RunId; approvalReference=$ApprovalReference } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($temporary, $data)
    if ([IO.File]::Exists($request)) { [IO.File]::Replace($temporary, $request, "$request.previous") }
    else { [IO.File]::Move($temporary, $request) }
    Start-ScheduledTask -TaskName $taskName -TaskPath '\'

    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt 80) {
        if (Test-Path -LiteralPath $statusPath) {
            $status = Get-Content -LiteralPath $statusPath -Raw | ConvertFrom-Json
            if ($status.runId -cne $RunId -or $status.mode -ne 'admitting' -or $status.emergency -or
                ($status.activeSids -join ',') -cne ($permit.sids -join ',')) {
                throw "Operation did not reach admission. Inspect $taskName and the protected host log."
            }
            Write-Output "Admitting $($permit.sids -join ',') under scheduled task $taskName."
            exit 0
        }
        Start-Sleep -Milliseconds 250
    }
    throw "START timed out waiting for $taskName. Inspect the task and protected host log."
} finally { $startup.Dispose() }
