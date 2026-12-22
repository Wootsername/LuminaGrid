[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^stage10-[a-z0-9-]{4,39}$')][string]$RunId,
    [string]$Node1Port = 'COM8',
    [string]$Node2Port = 'COM9',
    [int]$RequiredNightSamples = 5
)

$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$node = Join-Path $base 'tools\node-24.22.3\node.exe'

function Show-TunnelMetrics([string]$Tag) {
    [Console]::WriteLine("=== CLOUDFLARED METRICS ($Tag) ===")
    (Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:20241/metrics' -TimeoutSec 5).Content -split "`n" |
        Where-Object { $_ -match '^cloudflared_tunnel_(total_requests|request_errors|response_by_code|ha_connections)' } |
        ForEach-Object { [Console]::WriteLine($_) }
}

function Drain-Serial([IO.Ports.SerialPort]$Sp) {
    Start-Sleep -Milliseconds 300
    for ($i = 0; $i -lt 6; $i++) {
        if (-not $Sp.ReadExisting()) { break }
        Start-Sleep -Milliseconds 100
    }
}

function Invoke-SerialCmd([IO.Ports.SerialPort]$Sp, [string]$Cmd, [int]$MaxSec, [string]$DoneRegex) {
    [Console]::WriteLine(("[{0}] >>> {1}" -f (Get-Date -Format 'HH:mm:ss.fff'), $Cmd))
    $Sp.WriteLine($Cmd)
    $buf = New-Object System.Text.StringBuilder
    $dl = (Get-Date).AddSeconds($MaxSec)
    $matchedAt = $null
    while ((Get-Date) -lt $dl) {
        $chunk = $Sp.ReadExisting()
        if ($chunk) {
            $null = $buf.Append($chunk)
            if ($DoneRegex -and (-not $matchedAt) -and ($buf.ToString() -match $DoneRegex)) {
                $matchedAt = (Get-Date).AddSeconds(2.0)
            }
        }
        if ($matchedAt -and ((Get-Date) -ge $matchedAt)) { break }
        Start-Sleep -Milliseconds 150
    }
    return $buf.ToString()
}

function Assert-NodePhysicalReady {
    param(
        [string]$Port,
        [string]$ExpectedNode,
        [string]$ExpectedSid,
        [string]$ExpectedCalRegex
    )
    [Console]::WriteLine(("=== GATE A: PHYSICAL & IDENTITY CHECK ON {0} (EXPECT {1} / sid={2}) ===" -f $Port, $ExpectedNode, $ExpectedSid))
    $sp = [IO.Ports.SerialPort]::new($Port, 115200, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)
    $sp.DtrEnable = $false; $sp.RtsEnable = $false; $sp.NewLine = "`n"; $sp.ReadTimeout = 500
    $sp.Open()
    try {
        Drain-Serial $sp
        $statusRaw = Invoke-SerialCmd $sp 'STATUS' 5 'PHASE22D_STATUS:'
        $statusLine = ($statusRaw -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^PHASE22D_STATUS:' } | Select-Object -Last 1)
        if (-not $statusLine) { throw "ABORT: No PHASE22D_STATUS received on $Port" }
        [Console]::WriteLine($statusLine)
        if ($statusLine -notmatch ("node=" + [regex]::Escape($ExpectedNode) + ",sid=" + [regex]::Escape($ExpectedSid) + ",")) {
            throw "ABORT: Identity mismatch on $Port (expected $ExpectedNode / sid=$ExpectedSid)"
        }
        if ($statusLine -notmatch $ExpectedCalRegex) {
            throw "ABORT: Frozen calibration mismatch on $Port ($ExpectedNode)"
        }
        if ($statusLine -notmatch 'sms=DISARMED' -or $statusLine -notmatch 'gprs=DISARMED' -or $statusLine -notmatch 'benchVerified=true') {
            throw "ABORT: Disarmed/benchVerified gate failed on $Port ($ExpectedNode)"
        }

        [Console]::WriteLine(("Collecting {0} consecutive settled NIGHT - NORMAL samples on {1}..." -f $RequiredNightSamples, $Port))
        $samples = New-Object System.Collections.Generic.List[string]
        $lineBuf = ''
        $deadline = (Get-Date).AddSeconds(20)
        while ($samples.Count -lt $RequiredNightSamples -and (Get-Date) -lt $deadline) {
            $chunk = $sp.ReadExisting()
            if ($chunk) {
                $lineBuf += $chunk
                while ($lineBuf -match "`n") {
                    $idx = $lineBuf.IndexOf("`n")
                    $ln = $lineBuf.Substring(0, $idx).Trim()
                    $lineBuf = $lineBuf.Substring($idx + 1)
                    if ($ln -match '^LDR:\s*[01]\s*\|.*STATUS:\s*(.+)$') {
                        [Console]::WriteLine(("  [{0}/{1}] {2}" -f ($samples.Count + 1), $RequiredNightSamples, $ln))
                        if ($ln -notmatch '^LDR:\s*1\s*\|.*STATUS:\s*NIGHT - NORMAL$') {
                            throw "ABORT: Non-NIGHT-NORMAL reading on $Port ($ExpectedNode): $ln"
                        }
                        $samples.Add($ln)
                    }
                }
            }
            Start-Sleep -Milliseconds 100
        }
        if ($samples.Count -lt $RequiredNightSamples) {
            throw "ABORT: Only $($samples.Count)/$RequiredNightSamples NIGHT - NORMAL samples observed on $Port within 20s"
        }
        [Console]::WriteLine(("GATE A PASS on {0} ({1}): {2}/{2} consecutive NIGHT - NORMAL samples verified." -f $Port, $ExpectedNode, $RequiredNightSamples))
    } finally {
        $sp.Close(); $sp.Dispose()
    }
}

function Invoke-SingleStagingProbe {
    param([string]$Port, [string]$Label)
    [Console]::WriteLine("")
    [Console]::WriteLine(("================ GATE B: SINGLE STAGING PROBE - {0} ON {1} ================" -f $Label, $Port))
    $sp = [IO.Ports.SerialPort]::new($Port, 115200, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)
    $sp.DtrEnable = $false; $sp.RtsEnable = $false; $sp.NewLine = "`n"; $sp.ReadTimeout = 500
    $sp.Open()
    try {
        Drain-Serial $sp
        $mc = Invoke-SerialCmd $sp 'MODEM_CHECK' 35 'MODEM_CHECK:uart='
        ($mc -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -and ($_ -notmatch '^LDR: 1 \|') }) | ForEach-Object { [Console]::WriteLine($_) }
        if ($mc -notmatch 'MODEM_CHECK:.*sim=READY.*creg=REGISTERED.*cgatt=ATTACHED') {
            throw "ABORT: MODEM_CHECK failed on $Label ($Port)"
        }
        Start-Sleep -Seconds 2
        $ntp = Invoke-SerialCmd $sp 'NTP_TEST CLOUDFLARE' 60 'NTP_TEST:uart='
        ($ntp -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -and ($_ -notmatch '^LDR: 1 \|') }) | ForEach-Object { [Console]::WriteLine($_) }
        if ($ntp -notmatch 'NTP_TEST:.*utcSynced=YES' -or $ntp -notmatch 'NTP_TEST_SAPBR_CLOSED:YES') {
            throw "ABORT: NTP_TEST CLOUDFLARE failed on $Label ($Port)"
        }
        [Console]::WriteLine(("[{0}] Waiting 20s settle after NTP/bearer closure..." -f (Get-Date -Format 'HH:mm:ss.fff')))
        $sEnd = (Get-Date).AddSeconds(20)
        while ((Get-Date) -lt $sEnd) { $null = $sp.ReadExisting(); Start-Sleep -Milliseconds 250 }

        # Generous host read deadline (100s) so host NEVER terminates before firmware's 60s TLS + 20s HTTP + 6s CIPSHUT budgets.
        $probe = Invoke-SerialCmd $sp 'STAGING_PROBE' 100 'STAGING_PROBE:utc='
        ($probe -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -and ($_ -notmatch '^LDR: 1 \|') }) | ForEach-Object { [Console]::WriteLine($_) }
        if ($probe -notmatch 'STAGING_PROBE:utc=OK,tls=VERIFIED,http=200,receipt=VERIFIED,err=NONE' -or $probe -notmatch 'detail=CIPSHUT_OK') {
            throw "ABORT: Single STAGING_PROBE failed on $Label ($Port) - stopping immediately with zero retries."
        }
        Start-Sleep -Seconds 2
        $post = Invoke-SerialCmd $sp 'STATUS' 5 'PHASE22D_STATUS:'
        $postStatus = ($post -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^PHASE22D_STATUS:' } | Select-Object -Last 1)
        [Console]::WriteLine($postStatus)
        if ($postStatus -notmatch 'sms=DISARMED' -or $postStatus -notmatch 'gprs=DISARMED') {
            throw "ABORT: Post-probe disarmed flag check failed on $Label ($Port)"
        }
    } finally {
        $sp.Close(); $sp.Dispose()
    }
    Show-TunnelMetrics ("AFTER " + $Label)
}

# STEP 1: Gate A on BOTH nodes BEFORE touching modems or issuing any staging probe.
Assert-NodePhysicalReady -Port $Node1Port -ExpectedNode 'node001' -ExpectedSid '1' -ExpectedCalRegex 'vDiv=5\.0785,zeroMv=1579\.77,sensMvA=128\.215'
Assert-NodePhysicalReady -Port $Node2Port -ExpectedNode 'node002' -ExpectedSid '2' -ExpectedCalRegex 'vDiv=5\.1135,zeroMv=1649\.22,sensMvA=90\.986'

# STEP 2: Verify Stage 10 staging runtime & HTTP 403 block on /v1/device/telemetry.
[Console]::WriteLine("=== VERIFY STAGE 10 STAGING RUNTIME & HTTP 403 ===")
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'check-stage10.ps1') -RunId $RunId | ForEach-Object { [Console]::WriteLine($_) }
& $node -e "const http=require('http');async function chk(dev){return new Promise((res,rej)=>{const b=Buffer.from('{}');const r=http.request({hostname:'127.0.0.1',port:8443,path:'/v1/device/telemetry',method:'POST',headers:{'content-type':'application/json','content-length':b.length,'x-forwarded-proto':'https','x-lg-device-id':dev}},s=>{const c=[];s.on('data',d=>c.push(d));s.on('end',()=>res({dev,http:s.statusCode,body:Buffer.concat(c).toString()}));});r.on('error',rej);r.end(b);});}(async()=>{for(const d of ['lg22-node001','lg22-node002']){const x=await chk(d);console.log(JSON.stringify(x));if(x.http!==403)process.exit(1);}})().catch(e=>{console.error(e);process.exit(1);});"

# STEP 3: Gate B — exactly ONE controlled staging probe per node (fail-fast, zero retries).
Show-TunnelMetrics 'BEFORE PROBES'
Invoke-SingleStagingProbe -Port $Node1Port -Label 'NODE 1 (node001, sid=1)'
Invoke-SingleStagingProbe -Port $Node2Port -Label 'NODE 2 (node002, sid=2)'
[Console]::WriteLine("=== ALL DUAL-NODE PHYSICAL STAGING GATES PASSED ===")
