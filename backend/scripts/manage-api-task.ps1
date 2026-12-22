[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Install', 'Start', 'Stop', 'Status', 'Uninstall')]
    [string]$Action
)

$ErrorActionPreference = 'Stop'

$taskName = 'LuminaGrid-ManagementAPI'
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$localRoot = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$logDir = Join-Path $localRoot 'logs'
$tasksBackupDir = Join-Path $localRoot 'tasks'
$nodeExe = Join-Path $localRoot 'tools\node-24.22.3\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe)) {
    $nodeCmd = Get-Command node -ErrorAction Stop
    $nodeExe = $nodeCmd.Source
}
$supervisorScript = Join-Path $repoRoot 'backend\scripts\management-api-supervisor.cjs'
$credentialsFile = Join-Path $localRoot 'credentials\luminagrid-workers-sa.json'
$lockFile = Join-Path $logDir 'management-api.supervisor.lock'
$stopMarker = Join-Path $logDir 'management-api.stop'
$localHealthUrl = 'http://127.0.0.1:8787/api/v1/health'

function Test-LocalHealth {
    try {
        $r = Invoke-RestMethod -Uri $localHealthUrl -TimeoutSec 3 -ErrorAction Stop
        return ($r.ok -eq $true -and $r.service -eq 'luminagrid-backend-api')
    } catch {
        return $false
    }
}

function Get-ApiPortListeners {
    return @(Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue)
}

function Export-TaskDefinition([string]$TargetPath) {
    New-Item -ItemType Directory -Path (Split-Path -Parent $TargetPath) -Force | Out-Null
    $xml = Export-ScheduledTask -TaskName $taskName
    [IO.File]::WriteAllText($TargetPath, $xml, (New-Object Text.UTF8Encoding($false)))
}

if ($Action -eq 'Install') {
    if (-not (Test-Path -LiteralPath $supervisorScript)) { throw "Missing supervisor script: $supervisorScript" }
    if (-not (Test-Path -LiteralPath $credentialsFile)) { throw "Missing worker service account file: $credentialsFile" }
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    New-Item -ItemType Directory -Path $tasksBackupDir -Force | Out-Null

    # Hidden PowerShell wrapper launches node.exe without flashing a visible console window and stays alive while node runs
    # so Task Scheduler's MultipleInstances=IgnoreNew natively prevents duplicate instances.
    $psLauncher = Join-Path $repoRoot 'backend\scripts\launch-management-api-hidden.ps1'
    $launcherContent = @"
`$ErrorActionPreference = 'Stop'
& '$nodeExe' '$supervisorScript'
exit `$LASTEXITCODE
"@
    [IO.File]::WriteAllText($psLauncher, $launcherContent, (New-Object Text.UTF8Encoding($false)))

    $currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $taskAction = New-ScheduledTaskAction `
        -Execute 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' `
        -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$psLauncher`"" `
        -WorkingDirectory $repoRoot

    # Trigger 1: Automatic start on interactive user logon
    $logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
    # Trigger 2: 1-minute watchdog (indefinite duration) to recover if supervisor crashes unexpectedly
    $watchdogTrigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 1)

    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew

    $principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited

    Register-ScheduledTask `
        -TaskName $taskName `
        -Action $taskAction `
        -Trigger @($logonTrigger, $watchdogTrigger) `
        -Settings $settings `
        -Principal $principal `
        -Description 'LuminaGrid supervised standalone Management API (127.0.0.1:8787). Runs backend/api-server.js only; least-privilege Interactive user logon + 1-minute watchdog.' `
        -Force | Out-Null

    $exportPath = Join-Path $tasksBackupDir "$taskName.xml"
    Export-TaskDefinition -TargetPath $exportPath

    @{
        action = 'Install'
        taskName = $taskName
        principal = $currentUser
        logonType = 'Interactive'
        runLevel = 'Limited'
        nodeExe = $nodeExe
        workingDirectory = $repoRoot
        supervisorScript = $supervisorScript
        exportedXml = $exportPath
    } | ConvertTo-Json -Depth 4
    exit 0
}

if ($Action -eq 'Start') {
    if (-not (Test-Path -LiteralPath $credentialsFile)) {
        throw "Missing worker service account file: $credentialsFile"
    }
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null

    # Clear intentional stop marker before starting
    if (Test-Path -LiteralPath $stopMarker) {
        Remove-Item -LiteralPath $stopMarker -Force
    }

    if (Test-LocalHealth) {
        $listeners = Get-ApiPortListeners
        Write-Host "[START_BACKEND_API] Management API is already healthy on http://127.0.0.1:8787 (PID=$($listeners.OwningProcess -join ',')). No duplicate started." -ForegroundColor Green
        exit 0
    }

    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $task) {
        throw "Scheduled task '$taskName' is not installed. Run manage-api-task.ps1 -Action Install first."
    }
    if ($task.State -eq 'Disabled') {
        Enable-ScheduledTask -TaskName $taskName | Out-Null
    }

    Start-ScheduledTask -TaskName $taskName

    $deadline = (Get-Date).AddSeconds(20)
    $healthy = $false
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        if (Test-LocalHealth) {
            $healthy = $true
            break
        }
    }
    if (-not $healthy) {
        throw "Management API did not become healthy at $localHealthUrl within 20 seconds. Inspect logs in $logDir."
    }

    $listeners = Get-ApiPortListeners
    Write-Host "[START_BACKEND_API] Management API is LIVE under scheduled-task supervision ($taskName) on http://127.0.0.1:8787 (PID=$($listeners.OwningProcess -join ','))." -ForegroundColor Green
    exit 0
}

if ($Action -eq 'Stop') {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null

    # 1. Write intentional stop marker FIRST so PT1M watchdog will NOT relaunch
    $markerPayload = @{
        stoppedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        reason = 'intentional_operator_shutdown'
    } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($stopMarker, $markerPayload, (New-Object Text.UTF8Encoding($false)))

    # 2. Wait up to 8s for supervisor to detect .stop marker and gracefully terminate child api-server.js
    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline) {
        $listeners = Get-ApiPortListeners
        $lockAlive = $false
        if (Test-Path -LiteralPath $lockFile) {
            try {
                $lk = Get-Content -LiteralPath $lockFile -Raw | ConvertFrom-Json
                if ($lk.pid -and (Get-Process -Id $lk.pid -ErrorAction SilentlyContinue)) { $lockAlive = $true }
            } catch {}
        }
        if ($listeners.Count -eq 0 -and -not $lockAlive) { break }
        Start-Sleep -Milliseconds 400
    }

    # 3. Clean fallback stop if any Management API process still remains
    $remaining = @(Get-CimInstance Win32_Process | Where-Object {
        $_.CommandLine -match 'management-api-supervisor\.cjs|backend\\api-server\.js|launch-management-api-hidden\.ps1'
    })
    foreach ($p in $remaining) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 500

    $stillListening = Get-ApiPortListeners
    if ($stillListening.Count -gt 0) {
        throw "Port 8787 is still listening (PID=$($stillListening.OwningProcess -join ','))."
    }

    Write-Host "[STOP_BACKEND_API] Management API stopped intentionally. Watchdog relaunch is suppressed by $stopMarker until START_BACKEND_API.cmd is run." -ForegroundColor Yellow
    exit 0
}

if ($Action -eq 'Status') {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    $taskInfo = if ($task) { Get-ScheduledTaskInfo -TaskName $taskName } else { $null }
    $listeners = Get-ApiPortListeners
    $lockData = $null
    if (Test-Path -LiteralPath $lockFile) {
        try { $lockData = Get-Content -LiteralPath $lockFile -Raw | ConvertFrom-Json } catch {}
    }
    @{
        taskInstalled = [bool]$task
        taskState = if ($task) { [string]$task.State } else { 'NOT_INSTALLED' }
        lastRunTime = if ($taskInfo) { $taskInfo.LastRunTime.ToString('o') } else { $null }
        lastTaskResult = if ($taskInfo) { $taskInfo.LastTaskResult } else { $null }
        nextRunTime = if ($taskInfo) { $taskInfo.NextRunTime.ToString('o') } else { $null }
        stopMarkerPresent = (Test-Path -LiteralPath $stopMarker)
        localHealthOk = (Test-LocalHealth)
        port8787Listeners = @($listeners | ForEach-Object { @{ address = $_.LocalAddress; port = $_.LocalPort; pid = $_.OwningProcess } })
        supervisorLock = $lockData
    } | ConvertTo-Json -Depth 5
    exit 0
}

if ($Action -eq 'Uninstall') {
    & $PSCommandPath -Action Stop
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    Write-Host "[UNINSTALL] Removed scheduled task $taskName." -ForegroundColor Yellow
    exit 0
}
