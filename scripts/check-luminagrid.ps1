[CmdletBinding()]
param(
    [ValidateSet('Auto', 'Demo', 'Full')]
    [string]$Mode = 'Auto',
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$modeFile = Join-Path $repoRoot '.luminagrid-mode.json'
$installFile = Join-Path $repoRoot '.luminagrid-install.json'
$envFile = Join-Path $repoRoot '.env'

$failures = 0
$warnings = 0

function Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green }
function Warn($msg) { $script:warnings++; Write-Host "  [WARN] $msg" -ForegroundColor Yellow }
function Fail($msg) { $script:failures++; Write-Host "  [FAIL] $msg" -ForegroundColor Red }

Write-Host '========================================================================' -ForegroundColor Cyan
Write-Host '   LuminaGrid - Installation & Readiness Check (READ-ONLY)              ' -ForegroundColor Cyan
Write-Host '========================================================================' -ForegroundColor Cyan

# Determine mode
$activeMode = $Mode
$demoPort = 8090
$apiPort = 8787
if (Test-Path -LiteralPath $modeFile) {
    try {
        $cfg = Get-Content -LiteralPath $modeFile -Raw | ConvertFrom-Json
        if ($activeMode -eq 'Auto' -and $cfg.mode) { $activeMode = $cfg.mode }
        if ($cfg.demoPort) { $demoPort = [int]$cfg.demoPort }
        if ($cfg.apiPort)  { $apiPort  = [int]$cfg.apiPort }
    } catch {
        Warn '.luminagrid-mode.json could not be parsed; defaulting to Demo check.'
    }
}
if ($activeMode -eq 'Auto') { $activeMode = 'demo' }
Write-Host ("  Mode           : {0}" -f $activeMode.ToUpperInvariant())
Write-Host ("  Workspace      : {0}" -f $repoRoot)

# 1. Node.js check
$nodeCmd = Get-Command 'node.exe' -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Fail 'Node.js not found in PATH. Install Node.js 24.14+ from https://nodejs.org/'
} else {
    $v = (& $nodeCmd.Source -v 2>&1 | Out-String).Trim()
    if ($v -match '^v24\.(\d+)\.' -and [int]$Matches[1] -ge 14) {
        Pass "Node.js $v"
    } else {
        Fail "Node.js version $v is outside verified range (>=24.14.0 <25)."
    }
}

# 2. Backend dependencies check
$fbAdminPkg = Join-Path $repoRoot 'backend\node_modules\firebase-admin\package.json'
if (Test-Path -LiteralPath $fbAdminPkg) {
    $pkg = Get-Content -LiteralPath $fbAdminPkg -Raw | ConvertFrom-Json
    Pass "Backend dependencies installed (firebase-admin v$($pkg.version))"
} else {
    Fail 'Backend dependencies missing. Run INSTALL_LUMINAGRID.cmd first.'
}

# 3. Core application files check
$requiredFiles = @(
    'index.html', 'dashboard.html', 'energy-analytics.html', 'energy_data.html',
    'fault-records.html', 'maintenance.html', 'notifications.html',
    'node-management.html', 'user-management.html', 'system-logs.html',
    'super-admin.html', 'database.rules.json', 'backend\api-server.js',
    'demo\demo-server.cjs', 'demo\demo-bootstrap.js'
)
$missingFiles = @($requiredFiles | Where-Object { -not (Test-Path -LiteralPath (Join-Path $repoRoot $_)) })
if ($missingFiles.Count -eq 0) {
    Pass "All $($requiredFiles.Count) core frontend, backend, and demo files present."
} else {
    Fail ("Missing core files: {0}" -f ($missingFiles -join ', '))
}

# 4. Install manifest check
if (Test-Path -LiteralPath $installFile) {
    Pass 'Installation manifest present (.luminagrid-install.json).'
} else {
    Warn 'Installation manifest missing. Run INSTALL_LUMINAGRID.cmd to record clean setup.'
}

# 5. Mode-specific checks
if ($activeMode -ieq 'demo') {
    $demoListen = Get-NetTCPConnection -LocalPort $demoPort -State Listen -ErrorAction SilentlyContinue
    if ($demoListen) {
        Pass "Demo server is currently listening on http://127.0.0.1:$demoPort"
    } else {
        Pass "Demo port $demoPort is free and ready (run START_DEMO.cmd to launch)."
    }
    Pass 'Isolated Demonstration Mode requires zero Firebase credentials and zero ESP32 hardware.'
} else {
    if (Test-Path -LiteralPath $envFile) {
        Pass '.env configuration file found.'
        $envLines = Get-Content -LiteralPath $envFile
        $credLine = $envLines | Where-Object { $_ -match '^GOOGLE_APPLICATION_CREDENTIALS=(.+)$' } | Select-Object -First 1
        if ($credLine -and $credLine -match '^GOOGLE_APPLICATION_CREDENTIALS=(.+)$') {
            $credPath = $Matches[1].Trim()
            if (Test-Path -LiteralPath $credPath -PathType Leaf) {
                Pass 'Configured Firebase service account JSON file exists (contents not printed).'
            } else {
                Fail 'Configured GOOGLE_APPLICATION_CREDENTIALS file path does not exist.'
            }
        } else {
            Warn 'GOOGLE_APPLICATION_CREDENTIALS not set in .env (run CONFIGURE_LUMINAGRID.cmd).'
        }
    } else {
        Warn '.env not found. Run CONFIGURE_LUMINAGRID.cmd to configure Full Deployment Mode.'
    }

    $cf = Get-Service -Name 'cloudflared' -ErrorAction SilentlyContinue
    if ($cf -and $cf.Status -eq 'Running') {
        Pass 'Cloudflared Windows service is Running.'
    } else {
        Warn 'Cloudflared Windows service not running (required for public HTTPS ingress/API).'
    }

    $apiListen = Get-NetTCPConnection -LocalPort $apiPort -State Listen -ErrorAction SilentlyContinue
    if ($apiListen) {
        Pass "Management API listening on 127.0.0.1:$apiPort"
    } else {
        Warn "Management API not listening on port $apiPort (start via START_BACKEND_API.cmd)."
    }
}

Write-Host ''
Write-Host '========================================================================' -ForegroundColor Cyan
if ($failures -eq 0) {
    Write-Host ("   READINESS RESULT: PASS (Warnings: {0})" -f $warnings) -ForegroundColor Green
} else {
    Write-Host ("   READINESS RESULT: FAIL (Failures: {0}, Warnings: {1})" -f $failures, $warnings) -ForegroundColor Red
}
Write-Host '========================================================================' -ForegroundColor Cyan

if (-not $NoPause) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window' | Out-Null
}
if ($failures -gt 0) { exit 1 } else { exit 0 }
