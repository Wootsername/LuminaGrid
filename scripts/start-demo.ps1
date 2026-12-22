[CmdletBinding()]
param(
    [int]$Port = 0,
    [switch]$NoBrowser,
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$modeFile = Join-Path $repoRoot '.luminagrid-mode.json'
$demoDir = Join-Path $repoRoot '.luminagrid-demo'
$pidFile = Join-Path $demoDir 'demo.pid'
$serverScript = Join-Path $repoRoot 'demo\demo-server.cjs'

if ($Port -le 0) {
    $Port = 8090
    if (Test-Path -LiteralPath $modeFile) {
        try {
            $cfg = Get-Content -LiteralPath $modeFile -Raw | ConvertFrom-Json
            if ($cfg.demoPort) { $Port = [int]$cfg.demoPort }
        } catch {}
    }
}

$exitCode = 0
try {
    Write-Host '========================================================================' -ForegroundColor Cyan
    Write-Host '   LuminaGrid - Isolated Demonstration Mode Launcher                    ' -ForegroundColor Cyan
    Write-Host '========================================================================' -ForegroundColor Cyan
    Write-Host '  Mode: SIMULATED DATA ONLY (Zero production Firebase or SQLite access)' -ForegroundColor Yellow

    if (-not (Test-Path -LiteralPath $serverScript)) {
        throw "Demo server script not found: $serverScript"
    }
    $nodeCmd = Get-Command 'node.exe' -ErrorAction SilentlyContinue
    if (-not $nodeCmd) { throw 'Node.js not found. Run INSTALL_LUMINAGRID.cmd first.' }

    if (-not (Test-Path -LiteralPath $demoDir)) {
        New-Item -ItemType Directory -Path $demoDir -Force | Out-Null
    }

    # Check if already running
    $already = $false
    if (Test-Path -LiteralPath $pidFile) {
        $oldPid = (Get-Content -LiteralPath $pidFile -Raw).Trim()
        if ($oldPid -match '^\d+$' -and (Get-Process -Id ([int]$oldPid) -ErrorAction SilentlyContinue)) {
            $already = $true
            Write-Host "  [INFO] Demo server already running (PID $oldPid)." -ForegroundColor Yellow
        } else {
            Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        }
    }

    if (-not $already) {
        $busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
        if ($busy) { throw "Port $Port is already in use by another process. Pass -Port 8091 or stop the conflicting process." }

        $outLog = Join-Path $demoDir 'demo.stdout.log'
        $errLog = Join-Path $demoDir 'demo.stderr.log'
        $psi = Start-Process -FilePath $nodeCmd.Source `
            -ArgumentList @("`"$serverScript`"", "--port", "$Port") `
            -WorkingDirectory $repoRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError $errLog `
            -PassThru
        Set-Content -LiteralPath $pidFile -Value "$($psi.Id)" -Encoding ASCII

        # Wait for health endpoint
        $healthy = $false
        $healthUrl = "http://127.0.0.1:$Port/api/demo/health"
        for ($i = 0; $i -lt 30; $i++) {
            Start-Sleep -Milliseconds 250
            try {
                $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
                if ($resp.ok -eq $true -and $resp.mode -eq 'SIMULATED_DEMO') {
                    $healthy = $true
                    break
                }
            } catch {}
        }
        if (-not $healthy) {
            throw "Demo server did not become healthy on $healthUrl. Check $errLog"
        }
        Write-Host "  [PASS] Isolated Demo Server running (PID $($psi.Id)) at http://127.0.0.1:$Port" -ForegroundColor Green
    }

    $dashUrl = "http://127.0.0.1:$Port/dashboard.html"
    Write-Host ''
    Write-Host "  Dashboard URL : $dashUrl" -ForegroundColor Green
    Write-Host '  Login URL     : ' -NoNewline; Write-Host "http://127.0.0.1:$Port/index.html" -ForegroundColor White
    Write-Host '  Stop command  : Double-click STOP_DEMO.cmd' -ForegroundColor White

    if (-not $NoBrowser) {
        Start-Process $dashUrl
    }
} catch {
    $exitCode = 1
    Write-Host ("[FAIL] {0}" -f $_.Exception.Message) -ForegroundColor Red
}

if (-not $NoPause) {
    Write-Host ''
    Read-Host 'Press ENTER to close this window (Demo server keeps running in background)' | Out-Null
}
exit $exitCode
