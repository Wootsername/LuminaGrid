# Only local status and metadata. Discard all private client and disk fields.
$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$wslScript = (& wsl.exe -d Ubuntu --exec wslpath -a (Join-Path $dir 'inspect_wsl.py')).Trim()
if ($LASTEXITCODE -ne 0) { throw 'WSL path lookup failed' }
$wslRaw = & wsl.exe -d Ubuntu --exec python3 -B $wslScript
if ($LASTEXITCODE -ne 0) { throw 'WSL metadata inspection failed' }
$wsl = ($wslRaw -join [Environment]::NewLine) | ConvertFrom-Json

$disks = @(Get-Disk | ForEach-Object {
    $disk = $_
    $parts = @(Get-Partition -DiskNumber $disk.Number -ErrorAction SilentlyContinue)
    $filesystems = @($parts | ForEach-Object {
        $volume = Get-Volume -Partition $_ -ErrorAction SilentlyContinue
        if ($volume.FileSystem) { $volume.FileSystem }
    } | Sort-Object -Unique)
    [ordered]@{
        bus = [string]$disk.BusType
        partition_style = [string]$disk.PartitionStyle
        status = @($disk.OperationalStatus | ForEach-Object { [string]$_ })
        capacity_reported = $disk.Size -gt 0
        boot = [bool]$disk.IsBoot
        partitions = $parts.Count
        windows_detected_filesystems = $filesystems
    }
})

$cmd = Get-Command tailscale.exe -CommandType Application -ErrorAction SilentlyContinue |
    Select-Object -First 1
$clientPath = if ($cmd) { $cmd.Path } else { Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }
$client = Get-Item -LiteralPath $clientPath -ErrorAction SilentlyContinue
$service = Get-Service -Name Tailscale -ErrorAction SilentlyContinue
$clientFacts = [ordered]@{
    installed = [bool]$client
    version = if ($client) { $client.VersionInfo.ProductVersion.Split('-')[0] } else { $null }
    windows_service_status = if ($service) { [string]$service.Status } else { $null }
    backend_state = $null
    tailnet_present = $null
    assigned_ts_net_host_present = $null
    active_funnel_rule_count = $null
    account_and_payment = 'OWNER VERIFICATION REQUIRED'
}
# Local read-only status, only if the service is running already. Never log raw status.
if ($client -and $service -and $service.Status -eq 'Running') {
    $statusText = & $client.FullName status --json 2>$null
    if ($LASTEXITCODE -eq 0) {
        $status = ($statusText -join [Environment]::NewLine) | ConvertFrom-Json
        $clientFacts.backend_state = $status.BackendState
        $clientFacts.tailnet_present = [bool]$status.CurrentTailnet
        $clientFacts.assigned_ts_net_host_present = $status.Self.DNSName -match '\.ts\.net\.?$'
    }
    $rawRules = & $client.FullName funnel status --json 2>$null
    if ($LASTEXITCODE -eq 0) {
        $rules = ($rawRules -join [Environment]::NewLine) | ConvertFrom-Json
        if ($null -ne $rules) {
            $clientFacts.active_funnel_rule_count =
                @($rules.AllowFunnel.PSObject.Properties | Where-Object { $_.Value -eq $true }).Count
        }
    }
}

$report = [ordered]@{
    scope = 'Read-only Windows disk metadata, WSL mount and path metadata, and Tailscale LocalAPI status'
    windows_disks = $disks
    windows_tailscale = $clientFacts
    ubuntu_wsl = $wsl
}
$json = $report | ConvertTo-Json -Depth 8
[IO.File]::WriteAllText((Join-Path $dir 'host-inspection.json'), $json + [Environment]::NewLine)
$json
