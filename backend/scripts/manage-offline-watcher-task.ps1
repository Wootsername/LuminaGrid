param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('install-disabled', 'status', 'enable', 'disable', 'start', 'stop', 'uninstall')]
  [string]$Action,
  [string]$Sids = '1,2,3,4',
  [int]$IntervalMs = 30000
)

$ErrorActionPreference = 'Stop'

$taskName = 'LuminaGrid-OfflineWatcher'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$launcherPs1 = Join-Path $repoRoot 'backend\scripts\launch-offline-watcher-hidden.ps1'
$logDir = Join-Path $env:LOCALAPPDATA 'LuminaGrid\logs'
$taskBackupDir = Join-Path $env:LOCALAPPDATA 'LuminaGrid\tasks'
$stopMarker = Join-Path $logDir 'offline-watcher.stop'
$lockFile = Join-Path $logDir 'offline-watcher.supervisor.lock'

function Assert-ValidSids([string]$raw) {
  $allowed = @('1', '2', '3', '4')
  $parts = $raw.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' }
  if (-not $parts -or $parts.Count -eq 0) { throw 'At least one commissioned SID (1,2,3,4) is required.' }
  foreach ($p in $parts) {
    if ($allowed -notcontains $p) { throw "Invalid or uncommissioned SID rejected: $p" }
  }
  return ($parts | Select-Object -Unique) -join ','
}

function Get-WatcherStatus {
  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  $taskInfo = if ($task) { Get-ScheduledTaskInfo -TaskName $taskName -ErrorAction SilentlyContinue } else { $null }
  $lock = $null
  if (Test-Path $lockFile) {
    try { $lock = Get-Content $lockFile -Raw | ConvertFrom-Json } catch { $lock = $null }
  }
  $supAlive = $false
  $childAlive = $false
  if ($lock -and $lock.pid) {
    $supAlive = [bool](Get-Process -Id ([int]$lock.pid) -ErrorAction SilentlyContinue)
  }
  if ($lock -and $lock.childPid) {
    $childAlive = [bool](Get-Process -Id ([int]$lock.childPid) -ErrorAction SilentlyContinue)
  }
  return [PSCustomObject]@{
    TaskRegistered    = [bool]$task
    TaskName          = $taskName
    TaskState         = if ($task) { [string]$task.State } else { 'NotRegistered' }
    LastRunTime       = if ($taskInfo) { [string]$taskInfo.LastRunTime } else { $null }
    LastTaskResult    = if ($taskInfo) { $taskInfo.LastTaskResult } else { $null }
    StopMarkerPresent = Test-Path $stopMarker
    SupervisorAlive   = $supAlive
    SupervisorPid     = if ($supAlive) { [int]$lock.pid } else { $null }
    ChildAlive        = $childAlive
    ChildPid          = if ($childAlive) { [int]$lock.childPid } else { $null }
    ScopedSids        = if ($lock -and $lock.sids) { ($lock.sids -join ',') } else { $null }
  }
}

switch ($Action) {
  'status' {
    Get-WatcherStatus | ConvertTo-Json -Depth 4
  }

  'install-disabled' {
    $cleanSids = Assert-ValidSids $Sids
    if ($IntervalMs -lt 5000) { throw 'IntervalMs must be at least 5000 ms.' }
    if (-not (Test-Path $launcherPs1)) { throw "Launcher missing: $launcherPs1" }
    New-Item -ItemType Directory -Force -Path $logDir, $taskBackupDir | Out-Null

    # Create intentional stop marker so even accidental manual start fails safe until explicitly started
    if (-not (Test-Path $stopMarker)) {
      Set-Content -Path $stopMarker -Value ("disabled_by_install utc=" + (Get-Date).ToUniversalTime().ToString('o')) -Encoding UTF8
    }

    $pwsh = (Get-Command powershell.exe -ErrorAction Stop).Source
    $argLine = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcherPs1`" -Sids `"$cleanSids`" -IntervalMs $IntervalMs"
    $taskAction = New-ScheduledTaskAction -Execute $pwsh -Argument $argLine -WorkingDirectory $repoRoot
    $userId = "$env:USERDOMAIN\$env:USERNAME"
    $logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
    $watchdogTrigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
    $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet `
      -AllowStartIfOnBatteries `
      -DontStopIfGoingOnBatteries `
      -StartWhenAvailable `
      -MultipleInstances IgnoreNew `
      -ExecutionTimeLimit ([TimeSpan]::Zero) `
      -RestartCount 3 `
      -RestartInterval (New-TimeSpan -Minutes 1)

    Register-ScheduledTask -TaskName $taskName -Action $taskAction -Trigger @($logonTrigger, $watchdogTrigger) -Principal $principal -Settings $settings -Description "LuminaGrid Opt-In Offline Heartbeat Watcher (SIDs=$cleanSids, disabled by default)" -Force | Out-Null
    Disable-ScheduledTask -TaskName $taskName | Out-Null

    $xmlOut = Join-Path $taskBackupDir "$taskName.xml"
    Export-ScheduledTask -TaskName $taskName | Set-Content -Path $xmlOut -Encoding UTF8
    Write-Output "Installed $taskName in DISABLED state (SIDs=$cleanSids, IntervalMs=$IntervalMs). Exported XML to $xmlOut."
    Get-WatcherStatus | ConvertTo-Json -Depth 4
  }

  'enable' {
    Enable-ScheduledTask -TaskName $taskName | Out-Null
    Get-WatcherStatus | ConvertTo-Json -Depth 4
  }

  'disable' {
    Disable-ScheduledTask -TaskName $taskName | Out-Null
    Get-WatcherStatus | ConvertTo-Json -Depth 4
  }

  'start' {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $task) { throw "Task $taskName is not registered. Run -Action install-disabled first." }
    if ($task.State -eq 'Disabled') {
      throw "Task $taskName is Disabled. Explicitly run -Action enable after authorization before starting."
    }
    if (Test-Path $stopMarker) { Remove-Item -LiteralPath $stopMarker -Force }
    Start-ScheduledTask -TaskName $taskName
    Start-Sleep -Seconds 3
    Get-WatcherStatus | ConvertTo-Json -Depth 4
  }

  'stop' {
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    Set-Content -Path $stopMarker -Value ("operator_stop utc=" + (Get-Date).ToUniversalTime().ToString('o')) -Encoding UTF8
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline) {
      $st = Get-WatcherStatus
      if (-not $st.SupervisorAlive -and -not $st.ChildAlive) { break }
      Start-Sleep -Milliseconds 300
    }
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task -and $task.State -eq 'Running') {
      try { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue } catch {}
    }
    Get-WatcherStatus | ConvertTo-Json -Depth 4
  }

  'uninstall' {
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    Set-Content -Path $stopMarker -Value ("operator_uninstall utc=" + (Get-Date).ToUniversalTime().ToString('o')) -Encoding UTF8
    Start-Sleep -Seconds 2
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
      try { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue } catch {}
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    Write-Output "Uninstalled $taskName cleanly."
    Get-WatcherStatus | ConvertTo-Json -Depth 4
  }
}
