# Local CLI help and offline guards only.
$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$root = (Resolve-Path (Join-Path $dir '../../..')).Path
$pin = Get-Content (Join-Path $root 'backend/ingestion-phase11/runtime-pin.json') -Raw |
    ConvertFrom-Json
$tempRuntime = Join-Path $env:LOCALAPPDATA 'Temp\LuminaGrid-Phase11-Node-24.22.3'
$node = Join-Path $tempRuntime 'node.exe'
$archive = Join-Path $tempRuntime 'node-v24.22.3-linux-x64.tar.xz'
if ((Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash -ne $pin.windows_x64.sha256) {
    throw 'Local Node executable hash failed'
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $pin.linux_x64.sha256) {
    throw 'Linux Node archive hash failed'
}
$offline = & $node (Join-Path $dir 'config_preflight.cjs')
if ($LASTEXITCODE -ne 0) { throw 'Offline configuration validation failed' }

$client = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
# PowerShell converts native stderr to error records. Capture help privately.
$help = (cmd.exe /d /c ('"' + $client + '" funnel --help 2>&1')) -join [Environment]::NewLine
$cli = [ordered]@{
    raw_tcp_flag = $help -match '(?m)^\s*--tcp(?:\s|=)'
    has_separate_tls_termination_flag = $help -match '(?m)^\s*--tls-terminated-tcp(?:\s|=)'
    has_optional_proxy_protocol_flag = $help -match '(?m)^\s*--proxy-protocol(?:\s|=)'
}
if ($cli.Values -contains $false) { throw 'Installed CLI help did not advertise the expected modes' }
$result = [ordered]@{
    result = 'PASS'
    windows_node_hash_verified = $true
    linux_node_archive_hash_verified = $true
    installed_windows_cli_help = $cli
    offline_checks = ($offline -join [Environment]::NewLine) | ConvertFrom-Json
    real_windows_daemon_forwarding_tls_and_node1 = 'NOT VERIFIED'
}
$json = $result | ConvertTo-Json -Depth 6
[IO.File]::WriteAllText((Join-Path $dir 'local-checks.json'), $json + [Environment]::NewLine)
$json
