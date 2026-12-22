# Read volume metadata and DACLs. No volume contents or device identifiers are recorded.
$ErrorActionPreference = 'Stop'
$usb = @(Get-Disk | Where-Object { $_.BusType -eq 'USB' -and $_.Size -gt 0 -and -not $_.IsBoot })
$broadSids = @('S-1-1-0','S-1-5-11','S-1-5-32-545','S-1-5-4')
# Explicit content/metadata/ownership writes and generic write/all.
[long]$writeMask = 0x500D0156
$observations = @(foreach ($disk in $usb) {
    foreach ($partition in @(Get-Partition -DiskNumber $disk.Number)) {
        $volume = Get-Volume -Partition $partition -ErrorAction SilentlyContinue
        if ($volume.FileSystem -ne 'NTFS') { continue }
        $letter = [string]$volume.DriveLetter
        $mountedOnWindows = $letter -match '^[A-Z]$'
        $facts = [ordered]@{
            windows_filesystem = 'NTFS'
            windows_root_available = $mountedOnWindows
            root_dacl_available = $false
            root_dacl_protected_from_inheritance = $null
            root_ace_count = $null
            broad_allow_ace_count = $null
            broad_write_or_modify_ace_count = $null
            broad_write_applies_to_root_ace_count = $null
            broad_write_inherit_only_ace_count = $null
            wsl_mount = $null
        }
        if ($mountedOnWindows) {
            $root = '{0}:\' -f $letter
            $acl = Get-Acl -LiteralPath $root -ErrorAction SilentlyContinue
            if ($acl) {
                $rules = @($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))
                $broad = @($rules | Where-Object {
                    $_.IdentityReference.Value -in $broadSids -and $_.AccessControlType -eq 'Allow'
                })
                $broadWritable = @($broad | Where-Object { ([long]$_.FileSystemRights -band $writeMask) -ne 0 })
                $inheritOnly = @($broadWritable | Where-Object {
                    $_.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly
                })
                $facts.root_dacl_available = $true
                $facts.root_dacl_protected_from_inheritance = $acl.AreAccessRulesProtected
                $facts.root_ace_count = $rules.Count
                $facts.broad_allow_ace_count = $broad.Count
                $facts.broad_write_or_modify_ace_count = $broadWritable.Count
                $facts.broad_write_applies_to_root_ace_count = $broadWritable.Count - $inheritOnly.Count
                $facts.broad_write_inherit_only_ace_count = $inheritOnly.Count
            }
            $wslRoot = '/mnt/' + $letter.ToLowerInvariant()
            $raw = & wsl.exe -d Ubuntu --exec findmnt -n -o FSTYPE,OPTIONS -M $wslRoot 2>$null
            if ($LASTEXITCODE -eq 0 -and $raw -match '^(\S+)\s+(.+)$') {
                $facts.wsl_mount = [ordered]@{
                    filesystem = $Matches[1]
                    read_write = $Matches[2] -match '(^|,)rw(,|$)'
                    metadata_option_present = $Matches[2] -match '(^|[,;])metadata([=,;]|$)'
                }
            }
        }
        $facts
    }
})

$client = Get-Item -LiteralPath (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe') -ErrorAction SilentlyContinue
$service = Get-Service -Name Tailscale -ErrorAction SilentlyContinue
$funnel = [ordered]@{
    client_installed = [bool]$client
    version = if ($client) { $client.VersionInfo.ProductVersion.Split('-')[0] } else { $null }
    daemon_running = $service -and $service.Status -eq 'Running'
    active_local_funnel_allowances = $null
    eligible_free_account = 'OWNER VERIFICATION REQUIRED'
}
if ($client -and $funnel.daemon_running) {
    $raw = & $client.FullName funnel status --json 2>$null
    if ($LASTEXITCODE -eq 0) {
        $parsed = ($raw -join [Environment]::NewLine) | ConvertFrom-Json
        if ($null -ne $parsed) {
            $funnel.active_local_funnel_allowances =
                @($parsed.AllowFunnel.PSObject.Properties | Where-Object { $_.Value -eq $true }).Count
        }
    }
}
$ext4 = & wsl.exe -d Ubuntu --exec findmnt -nr -t ext4 -o MAJ:MIN
if ($LASTEXITCODE -ne 0) { throw 'WSL ext4 inspection failed' }
$ext4Count = @($ext4 | Sort-Object -Unique | Where-Object { $_ }).Count
$snapshot = & wsl.exe -d Ubuntu --exec findmnt -n -o FSTYPE -M /srv/luminagrid-receipt
$authority = & wsl.exe -d Ubuntu --exec findmnt -n -o FSTYPE -M /srv/luminagrid-receipt-authority
$origin = & wsl.exe -d Ubuntu --exec ss -H -ltn 'sport = :8443'
if ($LASTEXITCODE -ne 0) { throw 'WSL localhost port inspection failed' }
$result = [ordered]@{
    scope = 'Windows metadata and NTFS root DACL only, WSL mount metadata, existing Tailscale local status'
    online_nonboot_usb_with_media_count = $usb.Count
    ntfs_volume_observations = $observations
    wsl_distinct_mounted_ext4_devices = $ext4Count
    phase12_snapshot_exact_mount = if ($snapshot) { [string]$snapshot } else { $null }
    phase12_authority_exact_mount = if ($authority) { [string]$authority } else { $null }
    wsl_8443_listener_count = @($origin | Where-Object { $_ }).Count
    windows_tailscale = $funnel
    independent_custody_and_effective_dedicated_folder_acl = 'NOT VERIFIED'
    physical_removal_restore_and_media_health = 'NOT VERIFIED'
}
$json = $result | ConvertTo-Json -Depth 7
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'storage-inspection.json'), $json + [Environment]::NewLine)
$json
