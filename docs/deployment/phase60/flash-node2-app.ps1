[CmdletBinding()]
param(
    [string]$Port = 'COM8',
    [switch]$AllowAutoReset
)

# LuminaGrid Phase 60B - App-Only Node 2 Flash at 0x10000 (Preserves NVS & Partitions).
# Requires verified backup-manifest.json with appOnlyCompatible=true and exact candidate SHA-256.

$ErrorActionPreference = 'Stop'

$esptool = Join-Path $env:LOCALAPPDATA 'Arduino15\packages\esp32\tools\esptool_py\5.3.1\esptool.exe'
$candidate = Join-Path $PSScriptRoot 'node2-phase60a-app.bin'
$expectedSha = 'ca35f98fff6f9b7dcf24a8085518cdd4176934f366b7d9c727fdb56fc3cacacc'
$expectedBytes = 500448
$backupManifest = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60\node2-legacy-backup\backup-manifest.json'

if (-not (Test-Path -LiteralPath $backupManifest -PathType Leaf)) {
    throw "Refusing to flash without verified legacy backup manifest at $backupManifest"
}
$bm = Get-Content -LiteralPath $backupManifest -Raw | ConvertFrom-Json
if ($bm.appOnlyCompatible -ne $true) {
    throw 'Backup manifest reports appOnlyCompatible=false. Refusing to flash.'
}
if (-not (Test-Path -LiteralPath $bm.backups.app0.file -PathType Leaf)) {
    throw 'Legacy app0 backup file missing.'
}
$bakSha = (Get-FileHash -LiteralPath $bm.backups.app0.file -Algorithm SHA256).Hash.ToLowerInvariant()
if ($bakSha -cne $bm.backups.app0.sha256) {
    throw 'Legacy app0 backup hash verification failed.'
}

$candLen = (Get-Item -LiteralPath $candidate).Length
$candSha = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
if ($candLen -ne $expectedBytes -or $candSha -cne $expectedSha) {
    throw "Candidate binary mismatch: bytes=$candLen sha256=$candSha"
}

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

Write-Host '[1/1] Flashing Node 2 app-only binary at 0x10000 with on-chip MD5 verify and hard-reset (NVS preserved)...' -ForegroundColor Cyan
$wRes = Invoke-Esptool @('--chip', 'esp32', '--port', $Port, '--baud', '115200', '--before', $beforeMode, '--after', 'hard-reset', 'write-flash', '--no-progress', '-z', '--flash-mode', 'dio', '--flash-freq', '80m', '--flash-size', 'detect', '0x10000', $candidate)
Write-Host $wRes.Output
if ($wRes.ExitCode -ne 0) { throw "write-flash failed (exit $($wRes.ExitCode))" }
if ($bm.macAddress) {
    if ($wRes.Output -notmatch 'MAC:\s*([0-9a-fA-F:]{17})') {
        throw "Could not verify physical MAC address during write-flash."
    }
    $flashMac = $Matches[1].ToLowerInvariant()
    if ($flashMac -cne $bm.macAddress.ToLowerInvariant()) {
        throw "Flashed MAC ($flashMac) does not match backed-up Node 2 MAC ($($bm.macAddress))"
    }
}
if ($wRes.Output -notmatch 'Hash of data verified') {
    throw 'write-flash did not report on-chip MD5 verification (Hash of data verified).'
}

Write-Host 'FLASH_NODE2_APP_ONLY=VERIFIED_PASS' -ForegroundColor Green
exit 0
