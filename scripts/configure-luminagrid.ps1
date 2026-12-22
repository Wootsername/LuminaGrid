[CmdletBinding()]
param(
    [ValidateSet('Prompt', 'Demo', 'Full')]
    [string]$Mode = 'Prompt',
    [string]$DatabaseUrl = '',
    [string]$ServiceAccountPath = '',
    [int]$DemoPort = 8090,
    [int]$ApiPort = 8787,
    [switch]$NonInteractive,
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$envExample = Join-Path $repoRoot '.env.example'
$envFile = Join-Path $repoRoot '.env'
$modeFile = Join-Path $repoRoot '.luminagrid-mode.json'

function Write-Ok($msg)   { Write-Host "  [PASS] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "  [WARN] $msg" -ForegroundColor Yellow }

function Set-EnvKey([string]$path, [string]$key, [string]$value) {
    $lines = if (Test-Path -LiteralPath $path) { @(Get-Content -LiteralPath $path) } else { @() }
    $found = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match ("^\s*{0}=" -f [regex]::Escape($key))) {
            $lines[$i] = "$key=$value"
            $found = $true
            break
        }
    }
    if (-not $found) { $lines += "$key=$value" }
    $lines | Set-Content -LiteralPath $path -Encoding UTF8
}

$exitCode = 0
try {
    Write-Host '========================================================================' -ForegroundColor Cyan
    Write-Host '   LuminaGrid - Guided Configuration Utility                            ' -ForegroundColor Cyan
    Write-Host '========================================================================' -ForegroundColor Cyan

    $targetMode = $Mode
    if ($targetMode -eq 'Prompt') {
        if ($NonInteractive) {
            $targetMode = 'Demo'
        } else {
            Write-Host ''
            Write-Host '  [1] Configure Demonstration Mode (Isolated synthetic data, zero hardware)'
            Write-Host '  [2] Configure Full Deployment Mode (Firebase RTDB + Backend API)'
            Write-Host '  [3] View current configuration (secrets masked)'
            $c = Read-Host 'Select an option (1-3) [default: 1]'
            if ($c -eq '3') {
                Write-Host ''
                if (Test-Path -LiteralPath $modeFile) {
                    Write-Host '--- .luminagrid-mode.json ---' -ForegroundColor Cyan
                    Get-Content -LiteralPath $modeFile
                } else {
                    Write-Warn '.luminagrid-mode.json not created yet.'
                }
                if (Test-Path -LiteralPath $envFile) {
                    Write-Host '--- .env (sensitive paths/values redacted) ---' -ForegroundColor Cyan
                    Get-Content -LiteralPath $envFile | ForEach-Object {
                        if ($_ -match '^(.*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS).*?)=(.+)$') {
                            "$($Matches[1])=<CONFIGURED_REDACTED>"
                        } else { $_ }
                    }
                } else {
                    Write-Warn '.env not created yet (not required for Demonstration Mode).'
                }
                if (-not $NoPause) { Write-Host ''; Read-Host 'Press ENTER to close' | Out-Null }
                exit 0
            }
            $targetMode = if ($c -eq '2') { 'Full' } else { 'Demo' }
        }
    }

    if ($targetMode -eq 'Demo') {
        if ($DemoPort -lt 1024 -or $DemoPort -gt 65535) { throw "Invalid demo port: $DemoPort" }
        $payload = [ordered]@{
            mode = 'demo'
            updatedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
            demoPort = $DemoPort
            apiPort = $ApiPort
        }
        ($payload | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath $modeFile -Encoding UTF8
        Write-Ok "Configured Demonstration Mode on http://127.0.0.1:$DemoPort (zero production Firebase or SQLite access)."
        Write-Ok 'Run CHECK_LUMINAGRID.cmd then START_DEMO.cmd to open the live demo dashboard.'
    } else {
        if (-not (Test-Path -LiteralPath $envFile)) {
            if (Test-Path -LiteralPath $envExample) {
                Copy-Item -LiteralPath $envExample -Destination $envFile
                Write-Ok 'Created .env from .env.example (gitignored).'
            } else {
                New-Item -ItemType File -Path $envFile -Force | Out-Null
                Write-Ok 'Created new .env file (gitignored).'
            }
        } else {
            Write-Ok 'Updating existing .env file safely (preserving unspecified keys).'
        }

        $dbUrl = $DatabaseUrl
        $saPath = $ServiceAccountPath
        if (-not $NonInteractive) {
            if (-not $dbUrl) {
                $dbUrl = Read-Host 'Firebase Realtime Database URL (leave blank to keep current)'
            }
            if (-not $saPath) {
                $saPath = Read-Host 'Path to Firebase serviceAccountKey.json (leave blank to keep current)'
            }
        }

        Set-EnvKey $envFile 'LUMINAGRID_MODE' 'full'
        Set-EnvKey $envFile 'LUMINAGRID_API_PORT' "$ApiPort"
        if ($dbUrl) {
            if ($dbUrl -notmatch '^https://.+\.firebaseio\.com$|^https://.+\.firebasedatabase\.app$') {
                throw 'Firebase Database URL must start with https:// and end with .firebasedatabase.app or .firebaseio.com'
            }
            Set-EnvKey $envFile 'FIREBASE_DATABASE_URL' $dbUrl
            Write-Ok "Saved FIREBASE_DATABASE_URL=$dbUrl"
        }
        if ($saPath) {
            if (-not (Test-Path -LiteralPath $saPath -PathType Leaf)) {
                throw "Service account file does not exist: $saPath"
            }
            $parsed = Get-Content -LiteralPath $saPath -Raw | ConvertFrom-Json
            if ($parsed.type -ne 'service_account' -or -not $parsed.project_id -or -not $parsed.client_email) {
                throw 'Selected file is not a valid Firebase service account JSON.'
            }
            Set-EnvKey $envFile 'GOOGLE_APPLICATION_CREDENTIALS' $saPath
            Write-Ok "Validated service account JSON for project '$($parsed.project_id)' (private key never echoed)."
        }

        $payload = [ordered]@{
            mode = 'full'
            updatedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
            demoPort = $DemoPort
            apiPort = $ApiPort
        }
        ($payload | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath $modeFile -Encoding UTF8
        Write-Ok 'Saved Full Deployment Mode configuration.'
        Write-Host '  Next: Run CHECK_LUMINAGRID.cmd to verify dependencies and readiness.' -ForegroundColor White
    }
} catch {
    $exitCode = 1
    Write-Host ''
    Write-Host ("[FAIL] Configuration error: {0}" -f $_.Exception.Message) -ForegroundColor Red
}

if (-not $NoPause -and -not $NonInteractive) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window' | Out-Null
}
exit $exitCode
