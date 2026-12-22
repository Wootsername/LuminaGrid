# Offline only. These tool invocations never open a serial device.
$ErrorActionPreference = 'Stop'
$bin = Join-Path $env:LOCALAPPDATA 'Arduino15/packages/esp32/tools/esptool_py/5.3.1'
$esp = Join-Path $bin 'esptool.exe'
$fuse = Join-Path $bin 'espefuse.exe'
$version = & $esp version
if ($LASTEXITCODE -ne 0 -or ($version -join ' ') -notmatch 'v5\.3\.1') { throw 'Expected esptool 5.3.1' }
$flashHelp = & $esp --chip esp32 read-flash --help
if ($LASTEXITCODE -ne 0 -or ($flashHelp -join ' ') -notmatch 'ADDRESS SIZE OUTPUT') { throw 'Missing read-flash help' }
$fuseHelp = & $fuse --chip esp32 summary --help
if ($LASTEXITCODE -ne 0 -or ($fuseHelp -join ' ') -notmatch 'EFUSES_TO_SHOW|--format') { throw 'Missing summary help' }

$sketch = 'C:/Users/ASUS/OneDrive/Documents/Arduino/LuminaGrid_Firebase_Test/LuminaGrid_Firebase_Test.ino'
$sourceHash = (Get-FileHash -LiteralPath $sketch -Algorithm SHA256).Hash.ToLowerInvariant()
$previous = Get-Content (Join-Path $PSScriptRoot '../../ingestion-phase19/validation/restore-inventory.json') -Raw | ConvertFrom-Json
if ($sourceHash -ne $previous.source_sha256) { throw 'Original sketch hash changed' }

$phase19 = '\\wsl.localhost\Ubuntu\var\tmp\luminagrid-phase19-sdk\phase19-project\build\luminagrid_phase19.bin'
$summary = [ordered]@{ present = (Test-Path -LiteralPath $phase19); relation_to_node1 = 'Lab artifact only' }
if ($summary.present) {
    $image = & $esp --chip esp32 image-info $phase19
    if ($LASTEXITCODE -ne 0) { throw 'Offline Phase 19 image decode failed' }
    $lines = $image -join [Environment]::NewLine
    $summary.chip_header_is_esp32 = $lines -match 'Chip ID:\s+0 \(ESP32\)'
    $summary.flash_header_2mb_dio_40mhz = ($lines -match 'Flash size:\s+2MB') -and
        ($lines -match 'Flash mode:\s+DIO') -and ($lines -match 'Flash freq:\s+40m')
    $summary.checksum_and_embedded_hash_valid = ($lines -match 'Checksum:[^\r\n]*\(valid\)') -and
        ($lines -match 'Validation hash:[^\r\n]*\(valid\)')
    $expected = Get-Content (Join-Path $PSScriptRoot '../../ingestion-phase19/validation/sdk-evidence.json') -Raw | ConvertFrom-Json
    $summary.artifact_sha_matches_phase19 = (Get-FileHash -LiteralPath $phase19 -Algorithm SHA256).Hash -eq $expected.app_sha256
    if (-not ($summary.chip_header_is_esp32 -and $summary.flash_header_2mb_dio_40mhz -and
        $summary.checksum_and_embedded_hash_valid -and $summary.artifact_sha_matches_phase19)) {
        throw 'Phase 19 reference evidence mismatch'
    }
}
$key = 'HKLM:\HARDWARE\DEVICEMAP\SERIALCOMM'
$ports = if (Test-Path -LiteralPath $key) { (Get-Item -LiteralPath $key).ValueCount } else { 0 }
$report = [ordered]@{
    approved_physical_access = $false
    serial_port_opened = $false
    windows_serial_registry_entry_count = $ports
    owner_confirmed_board_port = 'NOT VERIFIED'
    windows_esptool_and_espefuse = '5.3.1'
    original_source_sha256 = $sourceHash
    original_matches_phase19 = $true
    phase19_offline_image = $summary
    actual_flash_partition_security_and_backup = 'NOT VERIFIED'
    hardware_upload = 'BLOCKED'
}
$json = $report | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'offline-inventory.json'), $json + [Environment]::NewLine)
$json
