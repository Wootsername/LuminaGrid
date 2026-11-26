# LuminaGrid Phase 59/59B - Shared Standalone Lifecycle Library (PowerShell 5.1, ASCII-only).
# Provides persistent Node runtime verification, PID-verified Cloudflare loopback
# readiness discovery, internet/COM8 checks, standard-user staging restoration,
# and active-session discovery without any %TEMP% runtime dependency or hardcoded port.

$script:PINNED_NODE_VERSION = 'v24.22.3'
$script:PINNED_NODE_SHA256 = '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'
$script:PHASE49_FIRMWARE_SHA256 = 'a4faf7a8414078f5323020ce6f2a678401c31a6b9d8c77f771cbf97a5218abef'

function Get-LuminaGridPaths {
    param([string]$RepoRoot)
    if (-not $RepoRoot) {
        $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
    }
    $site = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
    return [PSCustomObject]@{
        RepoRoot          = $RepoRoot
        SiteDir           = $site
        NodeExe           = Join-Path $site 'tools\node-24.22.3\node.exe'
        RuntimeDir        = Join-Path $site 'phase22n\runtime'
        LedgerPath        = Join-Path $site 'phase22n\runtime\node1-ledger.sqlite'
        HmacFile          = Join-Path $site 'phase22n\runtime\node1-hmac.hex'
        FirebaseAuthFile  = Join-Path $site 'phase22n\runtime\node1-firebase-auth.json'
        WorkerCredential  = Join-Path $site 'credentials\luminagrid-workers-sa.json'
        Phase59Dir        = Join-Path $site 'phase59'
        ActiveSessionFile = Join-Path $site 'phase59\active-session.json'
        ActivationLock    = Join-Path $site 'phase59\activation.lock'
        IngressRunner     = Join-Path $RepoRoot 'backend\ingestion-phase22n\src\run-phase22n-ingress.cjs'
        Phase49App        = Join-Path $RepoRoot 'docs\deployment\phase49\node1-phase49-ntp-fallback-app.bin'
        Phase58bManifest  = Join-Path $RepoRoot 'docs\deployment\phase58b\release-manifest.json'
        AdmissionCheck    = Join-Path $PSScriptRoot 'check-prehttp-admission.cjs'
    }
}

function Test-PinnedNodeRuntime {
    param([Parameter(Mandatory)][string]$NodeExe)
    if (-not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) {
        return [PSCustomObject]@{
            Ok = $false; Path = $NodeExe; Version = $null; Sha256 = $null
            Reason = "Pinned Node.js runtime missing at $NodeExe. Restore persistent tools\node-24.22.3\node.exe before starting."
        }
    }
    $hash = (Get-FileHash -LiteralPath $NodeExe -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($hash -cne $script:PINNED_NODE_SHA256) {
        return [PSCustomObject]@{
            Ok = $false; Path = $NodeExe; Version = $null; Sha256 = $hash
            Reason = "Pinned Node.js runtime SHA-256 mismatch (got $hash)."
        }
    }
    $ver = (& $NodeExe --version 2>&1) -join ''
    if ($LASTEXITCODE -ne 0 -or $ver.Trim() -cne $script:PINNED_NODE_VERSION) {
        return [PSCustomObject]@{
            Ok = $false; Path = $NodeExe; Version = $ver.Trim(); Sha256 = $hash
            Reason = "Pinned Node.js version mismatch (expected $($script:PINNED_NODE_VERSION), got $($ver.Trim()))."
        }
    }
    return [PSCustomObject]@{ Ok = $true; Path = $NodeExe; Version = $ver.Trim(); Sha256 = $hash; Reason = 'ok' }
}

function Test-Phase59IntegrityAndCreds {
    param([Parameter(Mandatory)]$Paths)
    $issues = [Collections.Generic.List[string]]::new()
    $nodeCheck = Test-PinnedNodeRuntime -NodeExe $Paths.NodeExe
    if (-not $nodeCheck.Ok) { $issues.Add($nodeCheck.Reason) }

    if (-not (Test-Path -LiteralPath $Paths.Phase49App -PathType Leaf)) {
        $issues.Add("Frozen Phase 49 firmware image missing at $($Paths.Phase49App).")
    } else {
        $fwHash = (Get-FileHash -LiteralPath $Paths.Phase49App -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($fwHash -cne $script:PHASE49_FIRMWARE_SHA256) {
            $issues.Add("Frozen Phase 49 firmware hash mismatch ($fwHash).")
        }
    }

    if (-not (Test-Path -LiteralPath $Paths.Phase58bManifest -PathType Leaf)) {
        $issues.Add("Phase 58B release manifest missing at $($Paths.Phase58bManifest).")
    } else {
        try {
            $manifest = Get-Content -LiteralPath $Paths.Phase58bManifest -Raw | ConvertFrom-Json
            if ($manifest.approvedForSeparatePilot -ne $true) {
                $issues.Add('Phase 58B release gate approval flag missing.')
            } else {
                foreach ($item in $manifest.files) {
                    $full = Join-Path $Paths.RepoRoot $item.path
                    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
                        $issues.Add("Pinned Phase 58B file missing: $($item.path)")
                        break
                    }
                    $h = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash.ToLowerInvariant()
                    if ($h -cne $item.sha256) {
                        $issues.Add("Pinned Phase 58B file hash mismatch: $($item.path)")
                        break
                    }
                }
            }
        } catch {
            $issues.Add("Unable to read Phase 58B release manifest: $($_.Exception.Message)")
        }
    }

    foreach ($req in @(
        @{ Label = 'Firebase worker credential'; Path = $Paths.WorkerCredential },
        @{ Label = 'Node 1 HMAC key file';       Path = $Paths.HmacFile },
        @{ Label = 'Node 1 Firebase auth file';  Path = $Paths.FirebaseAuthFile },
        @{ Label = 'Node 1 SQLite ledger';       Path = $Paths.LedgerPath },
        @{ Label = 'Staging ingress runner';     Path = $Paths.IngressRunner }
    )) {
        if (-not (Test-Path -LiteralPath $req.Path -PathType Leaf)) {
            $issues.Add("$($req.Label) is missing at $($req.Path).")
        }
    }

    return [PSCustomObject]@{
        Ok        = ($issues.Count -eq 0)
        NodeCheck = $nodeCheck
        Issues    = @($issues)
    }
}

function Test-InternetConnectivity {
    param(
        [int]$TimeoutSec = 5,
        [string]$ProbeHost = 'luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app',
        [string]$ApiHost = 'api.luminagridph.com'
    )
    # Read-only DNS + HTTPS/TLS 1.2 reachability check against LuminaGrid cloud hosts
    # (never submits telemetry or touches the local 127.0.0.1:8443 gateway).
    $apiDnsOk = $false
    $rtdbDnsOk = $false
    try {
        $addrs = [Net.Dns]::GetHostAddresses($ApiHost)
        $apiDnsOk = ($addrs -and $addrs.Count -gt 0)
    } catch { $apiDnsOk = $false }
    try {
        $addrs2 = [Net.Dns]::GetHostAddresses($ProbeHost)
        $rtdbDnsOk = ($addrs2 -and $addrs2.Count -gt 0)
    } catch { $rtdbDnsOk = $false }
    if (-not $apiDnsOk -or -not $rtdbDnsOk) {
        return [PSCustomObject]@{
            Ok = $false; DnsOk = $false; HttpCode = 0
            Reason = 'DNS resolution failed for LuminaGrid cloud hosts (check Wi-Fi/internet connection).'
        }
    }
    $probeUrl = "https://$ProbeHost/"
    $out = (& curl.exe -q -sS --head --tlsv1.2 --tls-max 1.2 --max-time $TimeoutSec -o NUL -w '%{http_code}' $probeUrl 2>&1) -join ''
    $code = 0
    if ($LASTEXITCODE -eq 0 -and $out.Trim() -match '^(\d{3})$') {
        $code = [int]$Matches[1]
    }
    if ($code -lt 200 -or $code -ge 500) {
        return [PSCustomObject]@{
            Ok = $false; DnsOk = $true; HttpCode = $code
            Reason = "Cannot reach $probeUrl over TLS 1.2 (code=$code; check internet connection)."
        }
    }
    return [PSCustomObject]@{ Ok = $true; DnsOk = $true; HttpCode = $code; Reason = 'ok' }
}

function Find-CloudflaredReadiness {
    param([int]$WaitSeconds = 0)
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds([Math]::Max(0, $WaitSeconds))
    $lastResult = $null
    while ($true) {
        $svc = Get-CimInstance Win32_Service -Filter "Name='cloudflared'" -ErrorAction SilentlyContinue
        if (-not $svc) {
            $lastResult = [PSCustomObject]@{
                Ok = $false; ServiceState = 'Missing'; Pid = 0; Address = $null; Port = $null; Url = $null
                ReadyConnections = 0; ConnectorId = $null
                Reason = 'Cloudflared Windows service is not installed.'
            }
        } elseif ($svc.State -cne 'Running' -or [int]$svc.ProcessId -le 0) {
            $lastResult = [PSCustomObject]@{
                Ok = $false; ServiceState = [string]$svc.State; Pid = [int]$svc.ProcessId; Address = $null; Port = $null; Url = $null
                ReadyConnections = 0; ConnectorId = $null
                Reason = "Cloudflared service is $($svc.State) (expected Running). Wait a moment after boot or start the Cloudflared service."
            }
        } else {
            $cfPid = [int]$svc.ProcessId
            $conns = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
                Where-Object { $_.OwningProcess -eq $cfPid -and ($_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '::1') } |
                Sort-Object LocalPort, LocalAddress |
                Select-Object -First 8)
            if ($conns.Count -eq 0) {
                $lastResult = [PSCustomObject]@{
                    Ok = $false; ServiceState = 'Running'; Pid = $cfPid; Address = $null; Port = $null; Url = $null
                    ReadyConnections = 0; ConnectorId = $null
                    Reason = "Cloudflared (PID $cfPid) has no loopback readiness listener yet."
                }
            } else {
                $foundReady = $null
                $lastUnready = $null
                $seenUrls = [Collections.Generic.HashSet[string]]::new()
                foreach ($c in $conns) {
                    $addr = [string]$c.LocalAddress
                    $port = [int]$c.LocalPort
                    $url = if ($addr -eq '::1') { "http://[::1]:$port/ready" } else { "http://127.0.0.1:$port/ready" }
                    if (-not $seenUrls.Add($url)) { continue }
                    try {
                        $resp = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 2 -ErrorAction Stop
                        if ($resp.StatusCode -eq 200) {
                            $json = $resp.Content | ConvertFrom-Json
                            $rc = [int]$json.readyConnections
                            $cid = [string]$json.connectorId
                            if ([int]$json.status -eq 200 -and $rc -ge 1 -and -not [string]::IsNullOrWhiteSpace($cid)) {
                                $foundReady = [PSCustomObject]@{
                                    Ok = $true; ServiceState = 'Running'; Pid = $cfPid; Address = $addr; Port = $port; Url = $url
                                    ReadyConnections = $rc; ConnectorId = $cid.Trim(); Reason = 'ready'
                                }
                                break
                            }
                            $lastUnready = [PSCustomObject]@{ Address = $addr; Port = $port; Url = $url; ReadyConnections = $rc; ConnectorId = $cid }
                        }
                    } catch {}
                }
                if ($foundReady) { return $foundReady }
                $lastResult = [PSCustomObject]@{
                    Ok = $false; ServiceState = 'Running'; Pid = $cfPid
                    Address = if ($lastUnready) { $lastUnready.Address } else { $null }
                    Port = if ($lastUnready) { $lastUnready.Port } else { $null }
                    Url = if ($lastUnready) { $lastUnready.Url } else { $null }
                    ReadyConnections = if ($lastUnready) { $lastUnready.ReadyConnections } else { 0 }
                    ConnectorId = if ($lastUnready) { $lastUnready.ConnectorId } else { $null }
                    Reason = "Cloudflared (PID $cfPid) reported 0 ready tunnel connections (check internet access)."
                }
            }
        }
        if ([DateTimeOffset]::UtcNow -ge $deadline) { return $lastResult }
        Start-Sleep -Seconds 2
    }
}

function Get-RunningLuminaGridProcesses {
    $nodes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue)
    $live = @($nodes | Where-Object {
        $_.CommandLine -match 'pilot-runtime(?:-(?:58c|59))?\.cjs.*\s"?(gateway|workers|watchdog)"?\s|run-phase22n-ingress\.cjs.*--mode\s+live|(?:fault|energy)-worker\.js|run-(guarded|bounded)-node1-workers\.cjs|run-fault-pass\.cjs'
    })
    $listeners = @(Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue)
    $port8443Pid = if ($listeners.Count -eq 1) { [int]$listeners[0].OwningProcess } else { 0 }
    $port8443Proc = if ($port8443Pid -gt 0) { $nodes | Where-Object { [int]$_.ProcessId -eq $port8443Pid } | Select-Object -First 1 } else { $null }
    $canControl8443 = $false
    if ($port8443Pid -gt 0) {
        try { $h = (Get-Process -Id $port8443Pid -ErrorAction Stop).Handle; $canControl8443 = ($null -ne $h) } catch { $canControl8443 = $false }
    }
    $isStaging = $false
    $isLiveGateway = $false
    $usesTempNode = $false
    if ($port8443Proc) {
        if ($port8443Proc.ExecutablePath -and $port8443Proc.ExecutablePath -match '\\Temp\\') { $usesTempNode = $true }
        if ($port8443Proc.CommandLine -match 'run-phase22n-ingress\.cjs.*--mode\s+staging') { $isStaging = $true }
        elseif ($port8443Proc.CommandLine -match 'pilot-runtime(?:-(?:58c|59))?\.cjs.*gateway') { $isLiveGateway = $true }
        elseif ([string]::IsNullOrEmpty($port8443Proc.CommandLine)) {
            # Elevated process: probe local preview read-only to identify staging
            try {
                $pv = Invoke-RestMethod 'http://127.0.0.1:8443/v1/preview/node001' -TimeoutSec 2 -ErrorAction Stop
                if ($pv.firebase_written -eq $false) { $isStaging = $true }
            } catch {}
        }
    }
    return [PSCustomObject]@{
        LiveCount         = $live.Count
        LiveProcesses     = $live
        ListenerCount     = $listeners.Count
        Port8443Pid       = $port8443Pid
        Port8443IsNode    = ($null -ne $port8443Proc)
        Port8443IsStaging = $isStaging
        Port8443IsGateway = $isLiveGateway
        Port8443UsesTemp  = $usesTempNode
        CanControl8443    = $canControl8443
    }
}

function Get-ActivePhase59Session {
    param([Parameter(Mandatory)]$Paths)
    $activeFile = $Paths.ActiveSessionFile
    $candidateRunId = $null
    $candidateDir = $null
    $meta = $null
    if (Test-Path -LiteralPath $activeFile -PathType Leaf) {
        try {
            $meta = Get-Content -LiteralPath $activeFile -Raw | ConvertFrom-Json
            if ($meta.runId -and (Test-Path -LiteralPath (Join-Path $Paths.Phase59Dir $meta.runId) -PathType Container)) {
                $candidateRunId = [string]$meta.runId
                $candidateDir = Join-Path $Paths.Phase59Dir $candidateRunId
            }
        } catch {}
    }
    if (-not $candidateDir -and (Test-Path -LiteralPath $Paths.Phase59Dir -PathType Container)) {
        $dirs = @(Get-ChildItem -LiteralPath $Paths.Phase59Dir -Directory -Filter 'p59-*' | Sort-Object LastWriteTime -Descending)
        foreach ($d in $dirs) {
            $lease = Join-Path $d.FullName 'lease.json'
            $close = Join-Path $d.FullName 'closeout.json'
            if ((Test-Path -LiteralPath $lease) -and -not (Test-Path -LiteralPath $close)) {
                $candidateRunId = $d.Name
                $candidateDir = $d.FullName
                break
            }
        }
    }
    if (-not $candidateDir) {
        return [PSCustomObject]@{
            Active = $false; Stale = $false; RunId = $null; Directory = $null
            SupervisorPid = 0; SupervisorAlive = $false; WatchdogAlive = $false; Status = $null
        }
    }
    $closeoutExists = Test-Path -LiteralPath (Join-Path $candidateDir 'closeout.json')
    $supervisorPid = if ($meta -and $meta.supervisorPid) { [int]$meta.supervisorPid } else { 0 }
    $supervisorAlive = $false
    $watchdogAlive = $false
    if ($supervisorPid -gt 0) {
        try { $null = Get-Process -Id $supervisorPid -ErrorAction Stop; $supervisorAlive = $true } catch {}
    }
    $wdClaim = Join-Path $candidateDir 'watchdog.claimed'
    if (Test-Path -LiteralPath $wdClaim) {
        try {
            $wdPid = [int](Get-Content -LiteralPath $wdClaim -Raw).Trim()
            if ($wdPid -gt 0) { $null = Get-Process -Id $wdPid -ErrorAction Stop; $watchdogAlive = $true }
        } catch {}
    }
    $statusObj = $null
    $statusFile = Join-Path $candidateDir 'status.json'
    if (Test-Path -LiteralPath $statusFile) {
        try { $statusObj = Get-Content -LiteralPath $statusFile -Raw | ConvertFrom-Json } catch {}
    }
    $isActive = (-not $closeoutExists) -and ($supervisorAlive -or $watchdogAlive)
    return [PSCustomObject]@{
        Active          = $isActive
        Stale           = (-not $isActive) -and (-not $closeoutExists)
        RunId           = $candidateRunId
        Directory       = $candidateDir
        SupervisorPid   = $supervisorPid
        SupervisorAlive = $supervisorAlive
        WatchdogAlive   = $watchdogAlive
        Status          = $statusObj
    }
}

function Test-StagingPublicRoute {
    param([int]$TimeoutSec = 8)
    $pub = (& curl.exe -q -sS --tlsv1.2 --tls-max 1.2 --max-time $TimeoutSec -X POST -H 'Content-Type: application/json' --data-binary '{}' -w '%{http_code}' 'https://api.luminagridph.com/v1/device/telemetry' 2>&1) -join ''
    $ok = ($LASTEXITCODE -eq 0 -and $pub -ceq '{"code":"staging_telemetry_disabled"}403')
    return [PSCustomObject]@{
        Ok       = $ok
        Response = $pub
        Reason   = if ($ok) { 'HTTP 403 staging_telemetry_disabled' } else { "Public staging check did not return HTTP 403 staging_telemetry_disabled (got: $pub)." }
    }
}

function Ensure-StandardUserStaging {
    param(
        [Parameter(Mandatory)]$Paths,
        [switch]$AllowAutoStart,
        [switch]$SkipPublicCheck
    )
    $procs = Get-RunningLuminaGridProcesses
    if ($procs.LiveCount -gt 0 -or $procs.Port8443IsGateway) {
        return [PSCustomObject]@{ Ok = $false; StagingPid = 0; Started = $false; PublicOk = $false; Reason = 'A live production session or worker is already running.' }
    }
    if ($procs.ListenerCount -gt 1) {
        return [PSCustomObject]@{ Ok = $false; StagingPid = 0; Started = $false; PublicOk = $false; Reason = 'Multiple listeners detected on 127.0.0.1:8443.' }
    }
    $started = $false
    $stagePid = $procs.Port8443Pid
    if ($procs.ListenerCount -eq 1) {
        if (-not $procs.Port8443IsStaging) {
            return [PSCustomObject]@{ Ok = $false; StagingPid = $stagePid; Started = $false; PublicOk = $false; Reason = "Port 127.0.0.1:8443 is occupied by an unrelated process (PID $stagePid)." }
        }
        if (-not $procs.CanControl8443) {
            return [PSCustomObject]@{ Ok = $false; StagingPid = $stagePid; Started = $false; PublicOk = $false; Reason = "Staging PID $stagePid is running elevated (Administrator). Stop PID $stagePid in Administrator PowerShell and retry." }
        }
    } else {
        if (-not $AllowAutoStart) {
            return [PSCustomObject]@{ Ok = $false; StagingPid = 0; Started = $false; PublicOk = $false; Reason = 'Staging origin is not running on 127.0.0.1:8443.' }
        }
        $nodeCheck = Test-PinnedNodeRuntime -NodeExe $Paths.NodeExe
        if (-not $nodeCheck.Ok) {
            return [PSCustomObject]@{ Ok = $false; StagingPid = 0; Started = $false; PublicOk = $false; Reason = $nodeCheck.Reason }
        }
        $cmdLine = "`"$($Paths.NodeExe)`" `"$($Paths.IngressRunner)`" --mode staging --port 8443"
        $si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
        $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine               = $cmdLine
            CurrentDirectory          = $Paths.RepoRoot
            ProcessStartupInformation = $si
        }
        if ($res.ReturnValue -ne 0 -or -not $res.ProcessId) {
            return [PSCustomObject]@{ Ok = $false; StagingPid = 0; Started = $false; PublicOk = $false; Reason = "Failed to start standard-user staging origin (WMI code $($res.ReturnValue))." }
        }
        $stagePid = [int]$res.ProcessId
        $started = $true
        $until = [DateTimeOffset]::UtcNow.AddSeconds(10)
        $readyLocal = $false
        while ([DateTimeOffset]::UtcNow -lt $until) {
            try {
                $pv = Invoke-RestMethod 'http://127.0.0.1:8443/v1/preview/node001' -TimeoutSec 2 -ErrorAction Stop
                if ($pv.firebase_written -eq $false) { $readyLocal = $true; break }
            } catch {}
            Start-Sleep -Milliseconds 150
        }
        if (-not $readyLocal) {
            return [PSCustomObject]@{ Ok = $false; StagingPid = $stagePid; Started = $true; PublicOk = $false; Reason = "Staging PID $stagePid did not become ready on 127.0.0.1:8443." }
        }
    }

    try {
        $preview = Invoke-RestMethod 'http://127.0.0.1:8443/v1/preview/node001' -TimeoutSec 4 -ErrorAction Stop
        if ($preview.firebase_written -ne $false) {
            return [PSCustomObject]@{ Ok = $false; StagingPid = $stagePid; Started = $started; PublicOk = $false; Reason = 'Local staging preview does not report firebase_written=false.' }
        }
    } catch {
        return [PSCustomObject]@{ Ok = $false; StagingPid = $stagePid; Started = $started; PublicOk = $false; Reason = 'Local staging preview on 127.0.0.1:8443 failed to respond.' }
    }

    if ($SkipPublicCheck) {
        return [PSCustomObject]@{ Ok = $true; StagingPid = $stagePid; Started = $started; PublicOk = $null; Reason = 'local_ok' }
    }
    $pub = Test-StagingPublicRoute
    if (-not $pub.Ok) {
        return [PSCustomObject]@{ Ok = $false; StagingPid = $stagePid; Started = $started; PublicOk = $false; Reason = $pub.Reason }
    }
    return [PSCustomObject]@{ Ok = $true; StagingPid = $stagePid; Started = $started; PublicOk = $true; Reason = 'ok' }
}

function Get-Com8Status {
    param([bool]$OwnedByActiveSession = $false)
    $pnp = @(Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue | Where-Object {
        $_.FriendlyName -match '\(COM8\)$' -and $_.InstanceId -ceq 'USB\VID_10C4&PID_EA60\0001' -and $_.Status -eq 'OK'
    })
    if ($pnp.Count -ne 1) {
        return [PSCustomObject]@{
            Present = $false; Available = $false; OwnedBySupervisor = $false; State = 'DISCONNECTED'
            Reason = 'Node 1 USB interface (CP210x on COM8) is not connected. Plug in the ESP32 USB cable.'
        }
    }
    if ($OwnedByActiveSession) {
        return [PSCustomObject]@{
            Present = $true; Available = $false; OwnedBySupervisor = $true; State = 'OWNED_BY_SUPERVISOR'
            Reason = 'COM8 is exclusively owned by the active Phase 59 supervisor.'
        }
    }
    $port = $null
    try {
        $port = [IO.Ports.SerialPort]::new('COM8', 115200, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)
        $port.DtrEnable = $false
        $port.RtsEnable = $false
        $port.Open()
        return [PSCustomObject]@{
            Present = $true; Available = $true; OwnedBySupervisor = $false; State = 'AVAILABLE'
            Reason = 'COM8 is connected and exclusively available.'
        }
    } catch {
        return [PSCustomObject]@{
            Present = $true; Available = $false; OwnedBySupervisor = $false; State = 'OCCUPIED'
            Reason = 'COM8 is currently busy (close Arduino IDE / Serial Monitor or any terminal using COM8).'
        }
    } finally {
        if ($port) { try { $port.Dispose() } catch {} }
    }
}

function Get-LedgerReadOnlySummary {
    param([Parameter(Mandatory)]$Paths)
    if (-not (Test-Path -LiteralPath $Paths.NodeExe -PathType Leaf)) {
        return [PSCustomObject]@{ Ok = $false; UnresolvedCount = -1; LatestReadingId = $null; LatestTimestampUtc = $null; Reason = 'Node runtime unavailable' }
    }
    if (-not (Test-Path -LiteralPath $Paths.LedgerPath -PathType Leaf)) {
        return [PSCustomObject]@{ Ok = $false; UnresolvedCount = -1; LatestReadingId = $null; LatestTimestampUtc = $null; Reason = 'SQLite ledger missing' }
    }
    try {
        $raw = & $Paths.NodeExe $Paths.AdmissionCheck '--summary' $Paths.LedgerPath 2>&1
        if ($LASTEXITCODE -ne 0) {
            return [PSCustomObject]@{ Ok = $false; UnresolvedCount = -1; LatestReadingId = $null; LatestTimestampUtc = $null; Reason = ($raw -join ' ') }
        }
        $obj = ($raw -join '') | ConvertFrom-Json
        return [PSCustomObject]@{
            Ok                     = [bool]$obj.ok
            UnresolvedCount        = [int]$obj.unresolvedCount
            TotalCompletedRequests = [int]$obj.totalCompletedRequests
            LatestReadingId        = $obj.latestReadingId
            LatestTimestampUtc     = $obj.latestTimestampUtc
            LatestRunId            = $obj.latestRunId
            Reason                 = 'ok'
        }
    } catch {
        return [PSCustomObject]@{ Ok = $false; UnresolvedCount = -1; LatestReadingId = $null; LatestTimestampUtc = $null; Reason = $_.Exception.Message }
    }
}
