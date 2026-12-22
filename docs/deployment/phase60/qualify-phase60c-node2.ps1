[CmdletBinding()]
param(
    [string]$Port = 'COM8',
    [int]$StabilityDurationSec = 180,
    [int]$SampleIntervalSec = 30,
    [int]$QuietIntervalSec = 22
)

# LuminaGrid Phase 60C - Node 2 Communication Qualification (Read-Only Stability + Isolated NTP_TEST + ISRG Root X2 NVS Update).
# Normal boot mode ONLY (DTR=false, RTS=false).
# NEVER calls PROV_CLEAR, NEVER modifies HMAC/SMS/Firebase/Node 1, NEVER arms GPRS/SMS, NEVER flashes firmware.

$ErrorActionPreference = 'Stop'

$runtimeDir = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase22n\runtime'
$isrgPemPath = Join-Path $runtimeDir 'node2-isrg-root-x2.pem'
$expectedIsrgSha = '69729b8e15a86efc177a57afb7171dfc64add28c2fca8cf1507e34453ccb1470'
$outDir = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60'
$reportPath = Join-Path $outDir 'node2-phase60c-qualification.json'
$utf8 = [Text.UTF8Encoding]::new($false)

if (-not (Test-Path -LiteralPath $isrgPemPath -PathType Leaf)) {
    throw "ISRG Root X2 PEM missing at $isrgPemPath"
}
$cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($isrgPemPath)
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $actualSha = ([BitConverter]::ToString($sha.ComputeHash($cert.RawData)) -replace '-', '').ToLowerInvariant()
} finally {
    $sha.Dispose()
    $cert.Dispose()
}
if ($actualSha -cne $expectedIsrgSha) {
    throw "ISRG Root X2 DER SHA-256 mismatch: expected=$expectedIsrgSha actual=$actualSha"
}
$isrgPemLines = @((Get-Content -LiteralPath $isrgPemPath) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })

function Redact([string]$Text) {
    if (-not $Text) { return '' }
    $clean = $Text -replace '(\+63|\b09)\d{7,10}', '[REDACTED_PHONE]'
    if ($clean -match 'hmac_key_hex|PROV_HMAC|PROV_SMS|private_key|BEGIN PRIVATE|password|token=') {
        return '[REDACTED_SECRET_LINE]'
    }
    return $clean
}

function Open-Node2Serial([string]$ComPort) {
    $sp = [IO.Ports.SerialPort]::new($ComPort, 115200, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)
    $sp.DtrEnable = $false
    $sp.RtsEnable = $false
    $sp.ReadBufferSize = 65536
    $sp.ReadTimeout = 250
    $sp.WriteTimeout = 2000
    $sp.NewLine = "`n"
    $sp.Open()
    Start-Sleep -Milliseconds 350
    $sp.DiscardInBuffer()
    return $sp
}

function Read-LinesUntil([IO.Ports.SerialPort]$Sp, [string]$Pattern, [int]$TimeoutMs = 10000) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $captured = [Collections.Generic.List[string]]::new()
    $matched = $null
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        try {
            $raw = $Sp.ReadLine()
            $line = $raw.TrimEnd("`r")
            if ($line) {
                $safe = Redact $line
                $captured.Add($safe)
                if ($Pattern -and $line -match $Pattern) {
                    $matched = $safe
                    return [PSCustomObject]@{ Matched = $matched; Lines = @($captured) }
                }
            }
        } catch [TimeoutException] {
        }
    }
    return [PSCustomObject]@{ Matched = $matched; Lines = @($captured) }
}

function Invoke-ModemCheck([IO.Ports.SerialPort]$Sp) {
    $utcNow = [DateTimeOffset]::UtcNow.ToString('o')
    $Sp.DiscardInBuffer()
    $Sp.WriteLine('MODEM_CHECK')
    $res = Read-LinesUntil $Sp '^MODEM_CHECK:' 20000
    if (-not $res.Matched) { throw 'MODEM_CHECK timed out without summary line.' }
    $rawCclk = ($res.Lines | Where-Object { $_ -like 'MODEM_CHECK_RAW_CCLK:*' } | Select-Object -Last 1)
    $clts = ($res.Lines | Where-Object { $_ -like 'MODEM_CHECK_CLTS:*' } | Select-Object -Last 1)
    $cntp = ($res.Lines | Where-Object { $_ -like 'MODEM_CHECK_CNTP:*' } | Select-Object -Last 1)
    $cntpCaps = ($res.Lines | Where-Object { $_ -like 'MODEM_CHECK_CNTP_CAPS:*' } | Select-Object -Last 1)
    $fw = ($res.Lines | Where-Object { $_ -like 'MODEM_CHECK_FW:*' } | Select-Object -Last 1)

    $kv = @{}
    foreach ($tok in $res.Matched.Substring('MODEM_CHECK:'.Length).Split(',')) {
        $eq = $tok.IndexOf('=')
        if ($eq -gt 0) { $kv[$tok.Substring(0, $eq)] = $tok.Substring($eq + 1) }
    }
    return [ordered]@{
        utc      = $utcNow
        summary  = $res.Matched
        uart     = $kv['uart']
        at       = $kv['at']
        sim      = $kv['sim']
        creg     = $kv['creg']
        csq      = if ($kv['csq'] -match '^-?\d+$') { [int]$kv['csq'] } else { -1 }
        cops     = $kv['cops']
        cgreg    = $kv['cgreg']
        cgatt    = $kv['cgatt']
        apn      = $kv['apn']
        cclk     = $kv['cclk']
        utcClock = $kv['utc']
        err      = $kv['err']
        rawCclk  = if ($rawCclk) { $rawCclk.Substring('MODEM_CHECK_RAW_CCLK:'.Length) } else { '' }
        clts     = if ($clts) { $clts.Substring('MODEM_CHECK_CLTS:'.Length) } else { '' }
        cntp     = if ($cntp) { $cntp.Substring('MODEM_CHECK_CNTP:'.Length) } else { '' }
        cntpCaps = if ($cntpCaps) { $cntpCaps.Substring('MODEM_CHECK_CNTP_CAPS:'.Length) } else { '' }
        fw       = if ($fw) { $fw.Substring('MODEM_CHECK_FW:'.Length) } else { '' }
    }
}

$sp = $null
try {
    $sp = Open-Node2Serial $Port

    Write-Host '[1/5] Checking initial Node 2 STATUS (confirming disarmed & credentials intact)...' -ForegroundColor Cyan
    $sp.DiscardInBuffer()
    $sp.WriteLine('STATUS')
    $stBefore = Read-LinesUntil $sp '^PHASE22D_STATUS:' 8000
    if (-not $stBefore.Matched) { throw 'No initial PHASE22D_STATUS received.' }
    Write-Host ("  BEFORE: " + $stBefore.Matched)
    if ($stBefore.Matched -notmatch 'gprs=DISARMED' -or $stBefore.Matched -notmatch 'sms=DISARMED') {
        throw 'SAFETY_ABORT: GPRS or SMS is not DISARMED before Phase 60C!'
    }

    Write-Host ("[2/5] Running {0}-second modem stability test (every {1}s)..." -f $StabilityDurationSec, $SampleIntervalSec) -ForegroundColor Cyan
    $samples = [Collections.Generic.List[object]]::new()
    $stabSw = [Diagnostics.Stopwatch]::StartNew()
    $sampleCount = [int]([Math]::Floor($StabilityDurationSec / $SampleIntervalSec)) + 1
    for ($i = 0; $i -lt $sampleCount; $i++) {
        $targetMs = $i * $SampleIntervalSec * 1000
        while ($stabSw.ElapsedMilliseconds -lt $targetMs) {
            Start-Sleep -Milliseconds 250
        }
        $elapsedSec = [Math]::Round($stabSw.Elapsed.TotalSeconds, 1)
        $m = Invoke-ModemCheck $sp
        $m['sampleIndex'] = $i + 1
        $m['elapsedSec'] = $elapsedSec
        $samples.Add($m)
        Write-Host ("  [{0}/{1} t={2}s] at={3} sim={4} creg={5} csq={6} cops={7} cgreg={8} cgatt={9} cclk={10} fw={11}" -f `
            ($i + 1), $sampleCount, $elapsedSec, $m.at, $m.sim, $m.creg, $m.csq, $m.cops, $m.cgreg, $m.cgatt, $m.rawCclk, $m.fw)
    }

    Write-Host ("[3/5] Waiting {0}s quiet window before isolated NTP_TEST..." -f $QuietIntervalSec) -ForegroundColor Cyan
    Start-Sleep -Seconds $QuietIntervalSec

    Write-Host '[3b/5] Executing isolated NTP_TEST (Smart internet APN; zero TLS/HTTP/SMS/Firebase)...' -ForegroundColor Cyan
    $ntpStart = [DateTimeOffset]::UtcNow
    $ntpSw = [Diagnostics.Stopwatch]::StartNew()
    $sp.DiscardInBuffer()
    $sp.WriteLine('NTP_TEST')
    $ntpRes = Read-LinesUntil $sp '^NTP_TEST:' 65000
    $ntpSw.Stop()
    $ntpEnd = [DateTimeOffset]::UtcNow
    if (-not $ntpRes.Matched) { throw 'NTP_TEST timed out without summary line.' }
    $ntpLines = @($ntpRes.Lines | Where-Object { $_ -match '^NTP_TEST|^--- NTP TEST|^APN|^Policy TZ|^Raw CCLK|^CNTP Result|^Parsed UTC|^Result' })
    foreach ($nl in $ntpLines) { Write-Host ("  " + $nl) }

    $sapbrLine = ($ntpRes.Lines | Where-Object { $_ -like 'NTP_TEST_SAPBR_CLOSED:*' } | Select-Object -Last 1)
    $cntpResLine = ($ntpRes.Lines | Where-Object { $_ -like 'NTP_TEST_CNTP_RESULT:*' } | Select-Object -Last 1)
    $cclkBeforeLine = ($ntpRes.Lines | Where-Object { $_ -like 'NTP_TEST_RAW_CCLK_BEFORE:*' } | Select-Object -Last 1)
    $cclkAfterLine = ($ntpRes.Lines | Where-Object { $_ -like 'NTP_TEST_RAW_CCLK_AFTER:*' } | Select-Object -Last 1)
    $ntpServerLine = ($ntpRes.Lines | Where-Object { $_ -like 'NTP_TEST_SERVER:*' } | Select-Object -Last 1)

    Write-Host ("[3c/5] Enforcing mandatory >=20s modem quiet interval ({0}s) after NTP_TEST..." -f $QuietIntervalSec) -ForegroundColor Cyan
    $quietSw = [Diagnostics.Stopwatch]::StartNew()
    Start-Sleep -Seconds $QuietIntervalSec
    $quietSw.Stop()
    $postQuietCheck = Invoke-ModemCheck $sp
    Write-Host ("  POST_QUIET ({0}ms quiet): at={1} sim={2} creg={3} csq={4} cgatt={5} cclk={6} utc={7}" -f `
        $quietSw.ElapsedMilliseconds, $postQuietCheck.at, $postQuietCheck.sim, $postQuietCheck.creg, $postQuietCheck.csq, $postQuietCheck.cgatt, $postQuietCheck.rawCclk, $postQuietCheck.utcClock)

    Write-Host '[4/5] Updating Node 2 TLS trust anchor in NVS to verified ISRG Root X2 (preserving HMAC & SMS)...' -ForegroundColor Cyan
    $sp.DiscardInBuffer()
    $sp.WriteLine("PROV_ENDPOINT api.luminagridph.com $expectedIsrgSha")
    $rEp = Read-LinesUntil $sp '^OK:PROV_ENDPOINT=SET_AWAITING_CA_PEM|^ERR:' 5000
    if (-not $rEp.Matched -or $rEp.Matched -notlike 'OK:*') { throw "PROV_ENDPOINT failed: $($rEp.Matched)" }
    Write-Host ("  " + $rEp.Matched)

    $sp.DiscardInBuffer()
    $sp.WriteLine('PROV_CA_BEGIN')
    $rBeg = Read-LinesUntil $sp '^OK:PROV_CA_SEND_PEM_THEN_PROV_CA_END|^ERR:' 5000
    if (-not $rBeg.Matched -or $rBeg.Matched -notlike 'OK:*') { throw "PROV_CA_BEGIN failed: $($rBeg.Matched)" }
    foreach ($pl in $isrgPemLines) {
        $sp.WriteLine($pl.Trim())
        Start-Sleep -Milliseconds 30
    }
    $sp.WriteLine('PROV_CA_END')
    $rEnd = Read-LinesUntil $sp '^OK:PROV_CA=VERIFIED_AND_APPROVED|^ERR:' 6000
    if (-not $rEnd.Matched -or $rEnd.Matched -notlike 'OK:*') { throw "PROV_CA_END failed: $($rEnd.Matched)" }
    Write-Host ("  " + $rEnd.Matched)

    Write-Host '[5/5] Reloading NVS config (RELOAD_CFG) and verifying final STATUS...' -ForegroundColor Cyan
    $sp.DiscardInBuffer()
    $sp.WriteLine('RELOAD_CFG')
    $stAfter = Read-LinesUntil $sp '^PHASE22D_STATUS:' 8000
    if (-not $stAfter.Matched) { throw 'No post-update PHASE22D_STATUS received.' }
    Write-Host ("  AFTER: " + $stAfter.Matched)

    foreach ($req in @('node=node002', 'sid=2', 'sms=DISARMED', 'smsTo=SET', 'gprs=DISARMED', 'hmacKey=SET', 'endpoint=VALID', 'benchVerified=false')) {
        if ($stAfter.Matched -notmatch [regex]::Escape($req)) {
            throw "POST_CHECK_FAILED: Missing expected token $req in final STATUS."
        }
    }

    [void][IO.Directory]::CreateDirectory($outDir)
    $doc = [ordered]@{
        completedUtc        = [DateTimeOffset]::UtcNow.ToString('o')
        port                = $Port
        statusBefore        = $stBefore.Matched
        statusAfter         = $stAfter.Matched
        stabilityDurationS  = $StabilityDurationSec
        sampleIntervalS     = $SampleIntervalSec
        stabilitySamples    = @($samples)
        ntpTest             = [ordered]@{
            startedUtc      = $ntpStart.ToString('o')
            finishedUtc     = $ntpEnd.ToString('o')
            elapsedMs       = $ntpSw.ElapsedMilliseconds
            summary         = $ntpRes.Matched
            sapbrClosed     = $sapbrLine
            cntpResult      = $cntpResLine
            server          = $ntpServerLine
            rawCclkBefore   = $cclkBeforeLine
            rawCclkAfter    = $cclkAfterLine
        }
        modemQuietMs        = $quietSw.ElapsedMilliseconds
        postQuietModemCheck = $postQuietCheck
        tlsTrustAnchor      = [ordered]@{
            pemFile         = $isrgPemPath
            expectedSha256  = $expectedIsrgSha
            verifiedSha256  = $actualSha
            provEndpointRes = $rEp.Matched
            provCaRes       = $rEnd.Matched
        }
    }
    [IO.File]::WriteAllText($reportPath, ($doc | ConvertTo-Json -Depth 8), $utf8)
    Write-Host ("PHASE60C_QUALIFICATION=PASS REPORT={0}" -f $reportPath) -ForegroundColor Green
    exit 0
} finally {
    if ($sp) { $sp.Dispose() }
}
