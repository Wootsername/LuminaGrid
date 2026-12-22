[CmdletBinding()]
param(
    [ValidateSet('Prompt', 'Demo', 'Full')]
    [string]$Mode = 'Prompt',
    [switch]$IncludeIngestionDeps,
    [switch]$NonInteractive,
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

function Write-Header($title) {
    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Cyan
    Write-Host ("   {0}" -f $title) -ForegroundColor Cyan
    Write-Host '========================================================================' -ForegroundColor Cyan
}
function Write-Step($msg) { Write-Host "`n[INSTALL] $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "  [PASS] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "  [WARN] $msg" -ForegroundColor Yellow }
function Write-Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red }

function Find-NodeExe {
    $cmd = Get-Command 'node.exe' -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    $localTools = Join-Path $env:LOCALAPPDATA 'LuminaGrid\tools'
    if (Test-Path -LiteralPath $localTools) {
        $cand = Get-ChildItem -LiteralPath $localTools -Filter 'node.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cand) { return $cand.FullName }
    }
    return $null
}

function Parse-SemVer([string]$raw) {
    if ($raw -match 'v?(\d+)\.(\d+)\.(\d+)') {
        return [PSCustomObject]@{ Major = [int]$Matches[1]; Minor = [int]$Matches[2]; Patch = [int]$Matches[3]; Raw = $raw.Trim() }
    }
    return $null
}

$exitCode = 0
try {
    Write-Header 'LuminaGrid - Guided Windows Installer (Safe & Re-runnable)'
    Write-Host "  Project folder : $repoRoot"
    Write-Host '  Privileges     : Standard user (Administrator NOT required)'
    Write-Host '  Safety policy  : Never overwrites existing .env, SQLite ledgers, or calibration registries.'

    # 1. Select installation mode
    $selectedMode = $Mode
    if ($selectedMode -eq 'Prompt') {
        if ($NonInteractive) {
            $selectedMode = 'Demo'
        } else {
            Write-Host ''
            Write-Host 'Choose installation mode:' -ForegroundColor White
            Write-Host '  [1] Demonstration Mode (Recommended for panelists / quick testing)' -ForegroundColor Green
            Write-Host '      - Zero ESP32/SIM800L hardware or Firebase credentials required.'
            Write-Host '      - Isolated synthetic telemetry & fault scenarios on localhost.'
            Write-Host '  [2] Full Deployment Mode (Production / LGU / Hardware Commissioning)' -ForegroundColor Yellow
            Write-Host '      - Installs backend & ingestion dependencies from verified lockfiles.'
            Write-Host '      - Prepares Firebase, Cloudflare Tunnel, and ESP32 commissioning.'
            $choice = Read-Host 'Enter 1 or 2 [default: 1]'
            if ($choice -eq '2') { $selectedMode = 'Full' } else { $selectedMode = 'Demo' }
        }
    }
    Write-Ok "Selected mode: $selectedMode"

    # 2. Check prerequisites
    Write-Step 'Step 1/5: Checking system prerequisites...'
    $nodeExe = Find-NodeExe
    if (-not $nodeExe) {
        Write-Fail 'Node.js was not found on this computer.'
        Write-Host '  Recovery: Download and install Node.js 24 LTS (Windows x64 .msi) from https://nodejs.org/' -ForegroundColor Yellow
        Write-Host '  Then close this window and double-click INSTALL_LUMINAGRID.cmd again.' -ForegroundColor Yellow
        throw 'Missing prerequisite: Node.js >= 24.14.0'
    }
    $nodeVerRaw = (& $nodeExe -v 2>&1 | Out-String).Trim()
    $nodeVer = Parse-SemVer $nodeVerRaw
    if (-not $nodeVer -or ($nodeVer.Major -lt 24) -or ($nodeVer.Major -eq 24 -and $nodeVer.Minor -lt 14)) {
        Write-Fail "Unsupported Node.js version detected: $nodeVerRaw (required: >= v24.14.0, < v25)."
        Write-Host '  Recovery: Upgrade to Node.js 24.14+ from https://nodejs.org/ and rerun INSTALL_LUMINAGRID.cmd.' -ForegroundColor Yellow
        throw "Unsupported Node.js version: $nodeVerRaw"
    }
    Write-Ok "Node.js $nodeVerRaw ($nodeExe)"

    $npmCmd = Get-Command 'npm.cmd' -ErrorAction SilentlyContinue
    if (-not $npmCmd) {
        $npmNear = Join-Path (Split-Path $nodeExe -Parent) 'npm.cmd'
        if (Test-Path -LiteralPath $npmNear) { $npmCmd = [PSCustomObject]@{ Source = $npmNear } }
    }
    if (-not $npmCmd) {
        throw 'npm.cmd was not found alongside Node.js. Reinstall Node.js 24 LTS from https://nodejs.org/.'
    }
    $npmVer = (& $npmCmd.Source -v 2>&1 | Out-String).Trim()
    Write-Ok "npm v$npmVer ($($npmCmd.Source))"

    $gitCmd = Get-Command 'git.exe' -ErrorAction SilentlyContinue
    if ($gitCmd) {
        Write-Ok "Git installed ($((& $gitCmd.Source --version 2>&1 | Out-String).Trim()))"
    } else {
        Write-Warn 'Git not found (optional - NOT required for ZIP or GitHub Release installs).'
    }

    $cfCmd = Get-Command 'cloudflared.exe' -ErrorAction SilentlyContinue
    if ($cfCmd) {
        Write-Ok "Cloudflared installed ($($cfCmd.Source))"
    } elseif ($selectedMode -eq 'Full') {
        Write-Warn 'Cloudflared not found. Needed only when exposing HTTPS ingestion/API via Cloudflare Tunnel.'
    }

    # 3. Verify existing data preservation (read-only check)
    Write-Step 'Step 2/5: Verifying existing local data & calibration protection...'
    $prodLedger = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60-four-node\four-node.sqlite'
    $prodCal = Join-Path $env:LOCALAPPDATA 'LuminaGrid\calibration\registry.json'
    if (Test-Path -LiteralPath $prodLedger) {
        Write-Ok "Existing production SQLite ledger detected and preserved untouched."
    } else {
        Write-Ok 'No existing SQLite ledger found (clean machine).'
    }
    if (Test-Path -LiteralPath $prodCal) {
        Write-Ok 'Existing signed calibration registry detected and preserved untouched.'
    } else {
        Write-Ok 'No existing calibration registry found (clean machine).'
    }

    # 4. Install dependencies using verified lockfiles
    Write-Step 'Step 3/5: Installing Node.js dependencies from verified lockfiles...'
    Write-Host '  Note: Installing npm packages requires internet access unless node_modules is already cached.' -ForegroundColor Gray

    $backendDir = Join-Path $repoRoot 'backend'
    $backendLock = Join-Path $backendDir 'package-lock.json'
    if (-not (Test-Path -LiteralPath $backendLock)) {
        throw "Verified lockfile missing: $backendLock"
    }
    & $npmCmd.Source ci --prefix $backendDir --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) {
        Write-Fail 'backend npm ci failed. Check internet connectivity or proxy settings and rerun INSTALL_LUMINAGRID.cmd.'
        throw "npm ci --prefix backend failed with exit code $LASTEXITCODE"
    }
    Write-Ok 'Backend dependencies installed cleanly from backend/package-lock.json.'

    if ($selectedMode -eq 'Full' -or $IncludeIngestionDeps) {
        $ingDir = Join-Path $repoRoot 'backend\ingestion-phase7'
        $ingLock = Join-Path $ingDir 'package-lock.json'
        if (Test-Path -LiteralPath $ingLock) {
            Write-Host '  Installing ingestion/emulator toolkit dependencies (backend/ingestion-phase7)...' -ForegroundColor Gray
            & $npmCmd.Source ci --prefix $ingDir --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) {
                Write-Warn "Optional ingestion toolkit npm ci exited with code $LASTEXITCODE. You can retry with INSTALL_LUMINAGRID.cmd -Mode Full."
            } else {
                Write-Ok 'Ingestion/emulator dependencies installed cleanly from backend/ingestion-phase7/package-lock.json.'
            }
        }
    }

    # 5. Prepare isolated local state (NEVER overwrites existing .env or production config)
    Write-Step 'Step 4/5: Initializing safe local workspace state...'
    $demoStateDir = Join-Path $repoRoot '.luminagrid-demo'
    if (-not (Test-Path -LiteralPath $demoStateDir)) {
        New-Item -ItemType Directory -Path $demoStateDir -Force | Out-Null
    }
    $modeFile = Join-Path $repoRoot '.luminagrid-mode.json'
    if (-not (Test-Path -LiteralPath $modeFile) -or $Mode -ne 'Prompt') {
        $modePayload = [ordered]@{
            mode = $selectedMode.ToLowerInvariant()
            updatedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
            demoPort = 8090
            apiPort = 8787
        }
        ($modePayload | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath $modeFile -Encoding UTF8
        Write-Ok "Saved local mode preference: $($selectedMode.ToLowerInvariant()) (.luminagrid-mode.json)"
    } else {
        Write-Ok 'Preserved existing .luminagrid-mode.json.'
    }

    $installRecord = [ordered]@{
        schemaVersion = 1
        installedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        mode = $selectedMode.ToLowerInvariant()
        nodeVersion = $nodeVerRaw
        npmVersion = $npmVer
        repoRoot = $repoRoot
        servicesModified = $false
        scheduledTasksModified = $false
    }
    ($installRecord | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath (Join-Path $repoRoot '.luminagrid-install.json') -Encoding UTF8
    Write-Ok 'Recorded local installation manifest (.luminagrid-install.json).'

    # 6. Explicit approval gate for Windows Services / Scheduled Tasks (never automatic)
    Write-Step 'Step 5/5: Windows background services & scheduled tasks check...'
    if ($selectedMode -eq 'Full' -and -not $NonInteractive) {
        Write-Host '  LuminaGrid does NOT modify Windows Services or Scheduled Tasks without your approval.' -ForegroundColor Yellow
        $ans = Read-Host '  Do you want to view instructions for optional Management API Scheduled Task setup? (y/N)'
        if ($ans -match '^[Yy]') {
            Write-Host '  To register optional background supervision AFTER configuring Firebase credentials, run:' -ForegroundColor White
            Write-Host '    powershell -File backend\scripts\manage-api-task.ps1 -Action install' -ForegroundColor Gray
        }
    } else {
        Write-Ok 'No Windows Services or Scheduled Tasks were created or modified.'
    }

    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Green
    Write-Host '   LUMINAGRID INSTALLATION COMPLETED SUCCESSFULLY                       ' -ForegroundColor Green
    Write-Host '========================================================================' -ForegroundColor Green
    if ($selectedMode -eq 'Demo') {
        Write-Host '  Next steps (Demonstration Mode - zero hardware required):' -ForegroundColor White
        Write-Host '    1. Double-click CHECK_LUMINAGRID.cmd  (verify installation)'
        Write-Host '    2. Double-click START_DEMO.cmd        (launch isolated demo dashboard)'
        Write-Host '    3. Double-click STOP_DEMO.cmd         (stop demo server cleanly)'
    } else {
        Write-Host '  Next steps (Full Deployment Mode):' -ForegroundColor White
        Write-Host '    1. Double-click CONFIGURE_LUMINAGRID.cmd  (set Firebase & API config)'
        Write-Host '    2. Double-click CHECK_LUMINAGRID.cmd      (verify readiness)'
        Write-Host '    3. Commission hardware via CALIBRATE_LUMINAGRID.cmd before START_EXHIBIT.cmd'
    }
    Write-Host '========================================================================' -ForegroundColor Green
} catch {
    $exitCode = 1
    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Red
    Write-Host '   [ERROR] INSTALLATION FAILED - NO EXISTING DATA WAS MODIFIED          ' -ForegroundColor Red
    Write-Host '========================================================================' -ForegroundColor Red
    Write-Host ("  Reason: {0}" -f $_.Exception.Message) -ForegroundColor Red
    Write-Host '  Fix the issue above and double-click INSTALL_LUMINAGRID.cmd again.' -ForegroundColor Yellow
    Write-Host '========================================================================' -ForegroundColor Red
}

if (-not $NoPause -and -not $NonInteractive) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window' | Out-Null
}
exit $exitCode
