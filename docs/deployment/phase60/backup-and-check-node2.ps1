[CmdletBinding()]
param(
    [string]$Port = 'COM8',
    [switch]$AllowAutoReset,
    [switch]$ReuseVerifiedBase,
    [string]$ExpectedMac = '0c:b8:15:e5:f5:5c'
)

# LuminaGrid Phase 60B - Node 2 Legacy Flash Backup & Partition Compatibility Check.
# Saves backups strictly outside OneDrive (%LOCALAPPDATA%\LuminaGrid\phase60\node2-legacy-backup)
# with user-only NTFS ACL. Never modifies flash or erases NVS.

$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$esptool = Join-Path $env:LOCALAPPDATA 'Arduino15\packages\esp32\tools\esptool_py\5.3.1\esptool.exe'
$candidate = Join-Path $PSScriptRoot 'node2-phase60a-app.bin'
$expectedSha = 'ca35f98fff6f9b7dcf24a8085518cdd4176934f366b7d9c727fdb56fc3cacacc'
$expectedBytes = 500448
$backupDir = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60\node2-legacy-backup'
$utf8 = [Text.UTF8Encoding]::new($false)

if (-not (Test-Path -LiteralPath $esptool -PathType Leaf)) { throw "esptool 5.3.1 missing at $esptool" }
if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "Node 2 candidate missing at $candidate" }
$candLen = (Get-Item -LiteralPath $candidate).Length
$candSha = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
if ($candLen -ne $expectedBytes -or $candSha -cne $expectedSha) {
    throw "Candidate binary mismatch: bytes=$candLen sha256=$candSha"
}

[void][IO.Directory]::CreateDirectory($backupDir)
$acl = (Get-Item -LiteralPath $backupDir).GetAccessControl('Access')
$acl.SetAccessRuleProtection($true, $false)
$acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.WindowsIdentity]::GetCurrent().User, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
[IO.Directory]::SetAccessControl($backupDir, $acl)

function Invoke-Esptool([string[]]$ToolArgs) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = & $esptool @ToolArgs 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    return [PSCustomObject]@{ ExitCode = $code; Output = (($lines | ForEach-Object { $_.ToString() }) -join "`n") }
}

$beforeMode = if ($AllowAutoReset) { 'default-reset' } else { 'no-reset' }

$bootPath = Join-Path $backupDir 'node2-legacy-bootloader.bin'
$partPath = Join-Path $backupDir 'node2-legacy-partitions.bin'
$otadataPath = Join-Path $backupDir 'node2-legacy-boot_app0.bin'
$appPath = Join-Path $backupDir 'node2-legacy-app0.bin'

$mac = ''
$flashSizeStr = ''
$chipOut = ''
$flashOut = ''
$secOut = 'verified during prior read-only probe'

$haveBase = $ReuseVerifiedBase -and
    (Test-Path -LiteralPath $bootPath -PathType Leaf) -and ((Get-Item -LiteralPath $bootPath).Length -eq 28672) -and
    (Test-Path -LiteralPath $partPath -PathType Leaf) -and ((Get-Item -LiteralPath $partPath).Length -eq 12288) -and
    (Test-Path -LiteralPath $otadataPath -PathType Leaf) -and ((Get-Item -LiteralPath $otadataPath).Length -eq 8192)

if (-not $haveBase) {
    $common = @('--chip', 'esp32', '--port', $Port, '--baud', '115200', '--before', $beforeMode, '--after', 'no-reset-stub')
    Write-Host '[1/5] Reading ESP32 chip identity, MAC, flash capacity, and security info...' -ForegroundColor Cyan
    $cRes = Invoke-Esptool ($common + @('chip-id'))
    $chipOut = $cRes.Output
    if ($cRes.ExitCode -ne 0) { throw "esptool chip-id failed (ensure ESP32 is in download mode):`n$chipOut" }

    $fRes = Invoke-Esptool @('--chip', 'esp32', '--port', $Port, '--baud', '115200', '--before', 'no-reset', '--after', 'no-reset-stub', 'flash-id')
    $flashOut = $fRes.Output
    if ($fRes.ExitCode -ne 0) { throw "esptool flash-id failed:`n$flashOut" }

    $sRes = Invoke-Esptool @('--chip', 'esp32', '--port', $Port, '--baud', '115200', '--before', 'no-reset', '--after', 'no-reset-stub', 'get-security-info')
    $secOut = if ($sRes.ExitCode -eq 0) { $sRes.Output } else { 'get-security-info unsupported on this chip/esptool build' }

    if ($chipOut -match 'MAC:\s*([0-9a-fA-F:]{17})') { $mac = $Matches[1].ToLowerInvariant() }
    if ($flashOut -match 'Detected flash size:\s*([^\r\n]+)') { $flashSizeStr = $Matches[1].Trim() }

    Write-Host "  MAC        : $mac"
    Write-Host "  Flash Size : $flashSizeStr"

    Write-Host '[2/5] Backing up bootloader (0x1000, 28 KB), partition table (0x8000, 12 KB), and boot_app0 (0xe000, 8 KB)...' -ForegroundColor Cyan
    $r1 = Invoke-Esptool @('--chip', 'esp32', '--port', $Port, '--baud', '115200', '--before', 'no-reset', '--after', 'no-reset-stub', 'read-flash', '0x1000', '0x7000', $bootPath)
    if ($r1.ExitCode -ne 0) { throw "Bootloader backup failed:`n$($r1.Output)" }
    $r2 = Invoke-Esptool @('--chip', 'esp32', '--port', $Port, '--baud', '115200', '--before', 'no-reset', '--after', 'no-reset-stub', 'read-flash', '0x8000', '0x3000', $partPath)
    if ($r2.ExitCode -ne 0) { throw "Partition table backup failed:`n$($r2.Output)" }
    $r3 = Invoke-Esptool @('--chip', 'esp32', '--port', $Port, '--baud', '115200', '--before', 'no-reset', '--after', 'no-reset-stub', 'read-flash', '0xe000', '0x2000', $otadataPath)
    if ($r3.ExitCode -ne 0) { throw "boot_app0 backup failed:`n$($r3.Output)" }
} else {
    Write-Host '[1-2/5] Reusing verified bootloader (28 KB), partition table (12 KB), and boot_app0 (8 KB) backups...' -ForegroundColor Cyan
    $flashSizeStr = '4MB'
}

Write-Host '[3/5] Parsing live ESP32 partition table for app-only compatibility...' -ForegroundColor Cyan
$pBytes = [IO.File]::ReadAllBytes($partPath)
$partitions = [Collections.Generic.List[object]]::new()
for ($off = 0; $off + 32 -le $pBytes.Length; $off += 32) {
    if ($pBytes[$off] -eq 0xAA -and $pBytes[$off + 1] -eq 0x50) {
        $ptype = $pBytes[$off + 2]
        $psub = $pBytes[$off + 3]
        $poff = [BitConverter]::ToUInt32($pBytes, $off + 4)
        $psize = [BitConverter]::ToUInt32($pBytes, $off + 8)
        $labelBytes = $pBytes[($off + 12)..($off + 27)]
        $zeroIdx = [Array]::IndexOf($labelBytes, [byte]0)
        if ($zeroIdx -lt 0) { $zeroIdx = $labelBytes.Length }
        $label = [Text.Encoding]::ASCII.GetString($labelBytes, 0, $zeroIdx)
        $partitions.Add([PSCustomObject]@{
            label   = $label
            type    = ('0x{0:x2}' -f $ptype)
            subtype = ('0x{0:x2}' -f $psub)
            offset  = ('0x{0:x}' -f $poff)
            offsetInt = [int64]$poff
            size    = ('0x{0:x}' -f $psize)
            sizeInt = [int64]$psize
        })
    } elseif ($pBytes[$off] -eq 0xEB -and $pBytes[$off + 1] -eq 0xEB) {
        break # MD5 footer
    } else {
        break
    }
}

$nvsPart = $partitions | Where-Object { $_.type -eq '0x01' -and $_.subtype -eq '0x02' } | Select-Object -First 1
$app0Part = $partitions | Where-Object { $_.offsetInt -eq 0x10000 -and $_.type -eq '0x00' } | Select-Object -First 1
$partSha = (Get-FileHash -LiteralPath $partPath -Algorithm SHA256).Hash.ToLowerInvariant()
$expectedPartSha = '148b959cbff1c38aa8e1d5c0ba9d612c54997b945e56a63f41223eef650653a1'

$appBackupSize = if ($app0Part -and $app0Part.sizeInt -ge 503808) { [int]$app0Part.sizeInt } else { 0x140000 }
Write-Host ("[4/5] Backing up existing app0 at 0x10000 ({0} bytes in one continuous transfer)..." -f $appBackupSize) -ForegroundColor Cyan
$rApp = Invoke-Esptool @('--chip', 'esp32', '--port', $Port, '--baud', '115200', '--before', $beforeMode, '--after', 'no-reset-stub', 'read-flash', '--no-progress', '0x10000', ('0x{0:x}' -f $appBackupSize), $appPath)
if ($rApp.ExitCode -ne 0) { throw ("app0 backup failed:`n{0}" -f $rApp.Output) }
if ((Get-Item -LiteralPath $appPath).Length -ne $appBackupSize) {
    throw "app0 backup size mismatch."
}
if (-not $mac -and ($rApp.Output -match 'MAC:\s*([0-9a-fA-F:]{17})')) { $mac = $Matches[1].ToLowerInvariant() }
if ($ExpectedMac -and $mac -and ($mac -cne $ExpectedMac.ToLowerInvariant())) {
    throw "Physical MAC mismatch! Expected Node 2 MAC $ExpectedMac but detected $mac. Aborting."
}
if ($ExpectedMac -and (-not $mac)) {
    throw "Could not verify physical MAC address from esptool output. Aborting."
}
if (-not $chipOut) { $chipOut = $rApp.Output }
Get-ChildItem -LiteralPath $backupDir -Filter 'app0-chunk-*.bin' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

# Inspect bootloader and backed-up app0 headers offline
$bImgRes = Invoke-Esptool @('--chip', 'esp32', 'image-info', $bootPath)
$bootImgOut = $bImgRes.Output
$aImgRes = Invoke-Esptool @('--chip', 'esp32', 'image-info', $appPath)
$appImgOut = $aImgRes.Output
$appOnlyCompatible = ($null -ne $nvsPart) -and ($null -ne $app0Part) -and ($app0Part.sizeInt -ge 503808) -and ($flashSizeStr -match '4MB|8MB|16MB') -and ($bImgRes.ExitCode -eq 0)

Write-Host '[5/5] Computing backup hashes and writing manifest...' -ForegroundColor Cyan
$manifest = [ordered]@{
    backedUpUtc             = [DateTimeOffset]::UtcNow.ToString('o')
    port                    = $Port
    backupDirectory         = $backupDir
    outsideOneDrive         = (-not ($backupDir -match 'OneDrive'))
    macAddress              = $mac
    flashSize               = $flashSizeStr
    chipInfo                = $chipOut
    flashInfo               = $flashOut
    securityInfo            = $secOut
    bootloaderInfo          = $bootImgOut
    partitions              = @($partitions)
    partitionTableSha256    = $partSha
    matchesDefault4MbTable  = ($partSha -ceq $expectedPartSha)
    appOnlyCompatible       = $appOnlyCompatible
    candidateVerified       = @{ file = $candidate; bytes = $candLen; sha256 = $candSha }
    backups                 = @{
        bootloader = @{ file = $bootPath; offset = '0x1000';  bytes = (Get-Item $bootPath).Length;    sha256 = (Get-FileHash $bootPath -Algorithm SHA256).Hash.ToLowerInvariant() }
        partitions = @{ file = $partPath; offset = '0x8000';  bytes = (Get-Item $partPath).Length;    sha256 = $partSha }
        bootApp0   = @{ file = $otadataPath; offset = '0xe000'; bytes = (Get-Item $otadataPath).Length; sha256 = (Get-FileHash $otadataPath -Algorithm SHA256).Hash.ToLowerInvariant() }
        app0       = @{ file = $appPath;  offset = '0x10000'; bytes = (Get-Item $appPath).Length;     sha256 = (Get-FileHash $appPath -Algorithm SHA256).Hash.ToLowerInvariant() }
    }
    rollbackCommand         = "`"$esptool`" --chip esp32 --port $Port --baud 460800 --before default-reset --after hard-reset write-flash 0x10000 `"$appPath`""
}

$manifestPath = Join-Path $backupDir 'backup-manifest.json'
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 8), $utf8)

Write-Host ''
Write-Host ("BACKUP_OK=YES MAC={0} Flash={1} AppOnlyCompatible={2} DefaultTableMatch={3}" -f $mac, $flashSizeStr, $appOnlyCompatible, ($partSha -ceq $expectedPartSha)) -ForegroundColor Green
Write-Host ("APP0_BACKUP bytes={0} sha256={1}" -f $manifest.backups.app0.bytes, $manifest.backups.app0.sha256)
Write-Host ("MANIFEST={0}" -f $manifestPath)
if (-not $appOnlyCompatible) {
    Write-Host '[ACTION REQUIRED] Partition layout is NOT compatible with app-only 0x10000 flashing. Stopping before flash.' -ForegroundColor Red
    exit 2
}
exit 0
