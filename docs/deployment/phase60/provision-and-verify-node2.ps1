[CmdletBinding()]
param(
    [string]$Port = 'COM8',
    [ValidateSet('VerifyBoot', 'ProvisionNvs', 'ProvisionSmsInteractive', 'ReadOnlyCheck')]
    [string]$Action = 'VerifyBoot',
    [ValidateRange(3, 20)][int]$DiagRawSeconds = 6
)

# LuminaGrid Phase 60B - Secret-Safe Node 2 Serial Boot Check, NVS Provisioning & Read-Only Diagnostics.
# Normal boot mode ONLY (DTR=false, RTS=false). NEVER prints HMAC secrets, passwords, or phone numbers.
# Always keeps GPRS and SMS DISARMED.

$ErrorActionPreference = 'Stop'

$runtimeDir = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase22n\runtime'
$node1HmacFile = Join-Path $runtimeDir 'node1-hmac.hex'
$node2HmacFile = Join-Path $runtimeDir 'node2-hmac.hex'
$caPemFile = Join-Path $runtimeDir 'tunnel-root-ca.pem'
$utf8 = [Text.UTF8Encoding]::new($false)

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

function Read-LinesUntil([IO.Ports.SerialPort]$Sp, [string]$Pattern, [int]$TimeoutMs = 8000) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $captured = [Collections.Generic.List[string]]::new()
    $matched = $null
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        try {
            $raw = $Sp.ReadLine()
            $line = $raw.TrimEnd("`r")
            if ($line) {
                $captured.Add((Redact $line))
                if ($Pattern -and $line -match $Pattern) {
                    $matched = $line
                    return [PSCustomObject]@{ Matched = $matched; Lines = @($captured) }
                }
            }
        } catch [TimeoutException] {
            # keep waiting until overall TimeoutMs elapses
        }
    }
    return [PSCustomObject]@{ Matched = $matched; Lines = @($captured) }
}

function Ensure-UniqueNode2Hmac {
    if (-not (Test-Path -LiteralPath $node1HmacFile -PathType Leaf)) {
        throw "Reference node1-hmac.hex missing at $node1HmacFile"
    }
    $n1Hex = (Get-Content -LiteralPath $node1HmacFile -Raw).Trim().ToLowerInvariant()
    $created = $false
    if (Test-Path -LiteralPath $node2HmacFile -PathType Leaf) {
        $n2Hex = (Get-Content -LiteralPath $node2HmacFile -Raw).Trim().ToLowerInvariant()
        if ($n2Hex -notmatch '^[0-9a-f]{64}$') { throw 'Existing node2-hmac.hex is malformed.' }
        if ($n2Hex -ceq $n1Hex) { throw 'SECURITY_VIOLATION: node2-hmac.hex matches node1-hmac.hex.' }
        return [PSCustomObject]@{ Hex = $n2Hex; Created = $false }
    }
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        do {
            $rng.GetBytes($bytes)
            $n2Hex = ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
        } while ($n2Hex -ceq $n1Hex)
    } finally {
        $rng.Dispose()
        [Array]::Clear($bytes, 0, $bytes.Length)
    }
    [IO.File]::WriteAllText($node2HmacFile, $n2Hex, $utf8)
    $acl = (Get-Item -LiteralPath $node2HmacFile).GetAccessControl('Access')
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.WindowsIdentity]::GetCurrent().User, 'FullControl', 'None', 'None', 'Allow'))
    [IO.File]::SetAccessControl($node2HmacFile, $acl)
    $created = $true
    return [PSCustomObject]@{ Hex = $n2Hex; Created = $created }
}

function Get-CertDerSha256([string]$PemPath) {
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($PemPath)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash($cert.RawData)
        return ([BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
        $cert.Dispose()
    }
}

$sp = $null
try {
    $sp = Open-Node2Serial $Port

    if ($Action -eq 'VerifyBoot') {
        $sp.DiscardInBuffer()
        $sp.WriteLine('STATUS')
        $res = Read-LinesUntil $sp '^PHASE22D_STATUS:' 8000
        if (-not $res.Matched) { throw 'No PHASE22D_STATUS line received from Node 2 on COM8.' }
        Write-Output $res.Matched
        $fields = $res.Matched.Substring('PHASE22D_STATUS:'.Length).Split(',')
        foreach ($req in 'node=node002','sid=2','relayMode=HARDWARE_LDR_CONTROL','gpio26=UNUSED','gprs=DISARMED','sms=DISARMED','benchVerified=false') {
            if ($fields -cnotcontains $req) {
                Write-Host "[WARNING] Boot STATUS missing expected token: $req" -ForegroundColor Yellow
            }
        }
        exit 0
    }

    if ($Action -eq 'ProvisionNvs') {
        if (-not (Test-Path -LiteralPath $caPemFile -PathType Leaf)) {
            throw "CA root PEM missing at $caPemFile"
        }
        $hmacInfo = Ensure-UniqueNode2Hmac
        $caDerSha = Get-CertDerSha256 $caPemFile
        $caPemLines = @((Get-Content -LiteralPath $caPemFile) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })

        # Always keep GPRS & SMS disarmed and clear any inherited/stale credentials first
        foreach ($cmd in @('SET_FLAG GPRS 0', 'SET_FLAG SMS 0', 'PROV_CLEAR')) {
            $sp.DiscardInBuffer()
            $sp.WriteLine($cmd)
            Start-Sleep -Milliseconds 350
        }
        $null = Read-LinesUntil $sp '^OK:PROV_CLEARED' 3000

        # 1. Provision unique Node 2 HMAC secret (never logged)
        $sp.DiscardInBuffer()
        $sp.WriteLine("PROV_HMAC $($hmacInfo.Hex)")
        $rHmac = Read-LinesUntil $sp '^OK:PROV_HMAC=SET' 4000
        if (-not $rHmac.Matched) { throw 'Node 2 rejected PROV_HMAC.' }
        Write-Host ("PROV_HMAC=OK (uniqueNode2KeyCreated={0}, distinctFromNode1=True)" -f $hmacInfo.Created) -ForegroundColor Green

        # 2. Provision endpoint host + CA DER SHA-256
        $sp.DiscardInBuffer()
        $sp.WriteLine("PROV_ENDPOINT api.luminagridph.com $caDerSha")
        $rEp = Read-LinesUntil $sp '^OK:PROV_ENDPOINT=SET_AWAITING_CA_PEM' 4000
        if (-not $rEp.Matched) { throw 'Node 2 rejected PROV_ENDPOINT.' }
        Write-Host "PROV_ENDPOINT=OK (host=api.luminagridph.com, caDerSha256=$caDerSha)" -ForegroundColor Green

        # 3. Provision Root CA PEM
        $sp.DiscardInBuffer()
        $sp.WriteLine('PROV_CA_BEGIN')
        $rBeg = Read-LinesUntil $sp '^OK:PROV_CA_SEND_PEM_THEN_PROV_CA_END' 4000
        if (-not $rBeg.Matched) { throw 'Node 2 rejected PROV_CA_BEGIN.' }
        foreach ($pl in $caPemLines) {
            $sp.WriteLine($pl.Trim())
            Start-Sleep -Milliseconds 30
        }
        $sp.WriteLine('PROV_CA_END')
        $rEnd = Read-LinesUntil $sp '^OK:PROV_CA=VERIFIED_AND_APPROVED|^ERR:PROV_CA' 5000
        if (-not $rEnd.Matched -or $rEnd.Matched -notlike 'OK:*') {
            throw "Node 2 rejected CA PEM ($($rEnd.Matched))."
        }
        Write-Host "PROV_CA_PEM=OK ($($rEnd.Matched))" -ForegroundColor Green

        # Verify GPRS & SMS remain strictly disarmed
        $sp.DiscardInBuffer()
        $sp.WriteLine('STATUS')
        $rSt = Read-LinesUntil $sp '^PHASE22D_STATUS:' 6000
        Write-Output $rSt.Matched
        exit 0
    }

    if ($Action -eq 'ProvisionSmsInteractive') {
        $secPhone = Read-Host 'Enter authorized SMS recipient in E.164 format (e.g. +639XXXXXXXXX, hidden)' -AsSecureString
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPhone)
        try {
            $plainPhone = ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)).Trim()
            if ($plainPhone -notmatch '^\+[0-9]{10,15}$') { throw 'Invalid E.164 format (expected + followed by 10..15 digits).' }
            $sp.DiscardInBuffer()
            $sp.WriteLine("PROV_SMS $plainPhone")
            $plainPhone = ''
        } finally {
            if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
        }
        $rSms = Read-LinesUntil $sp '^OK:PROV_SMS=SET|^ERR:PROV_SMS' 4000
        if (-not $rSms.Matched -or $rSms.Matched -notlike 'OK:*') { throw "Node 2 rejected PROV_SMS ($($rSms.Matched))." }
        Write-Host 'PROV_SMS=OK (recipient stored privately in Node 2 NVS; flag_sms remains DISARMED)' -ForegroundColor Green
        $sp.DiscardInBuffer()
        $sp.WriteLine('STATUS')
        $rSt = Read-LinesUntil $sp '^PHASE22D_STATUS:' 6000
        Write-Output $rSt.Matched
        exit 0
    }

    if ($Action -eq 'ReadOnlyCheck') {
        $sp.DiscardInBuffer()
        $sp.WriteLine('STATUS')
        $st = Read-LinesUntil $sp '^PHASE22D_STATUS:' 6000

        $sp.DiscardInBuffer()
        $sp.WriteLine('MODEM_CHECK')
        $mc = Read-LinesUntil $sp '^MODEM_CHECK:' 25000

        $sp.DiscardInBuffer()
        $sp.WriteLine('DIAG RAW ON')
        $rawStart = Read-LinesUntil $sp '^OK:DIAG_RAW=ON' 3000
        $rawSample = Read-LinesUntil $sp '^__NEVER_MATCH__' ($DiagRawSeconds * 1000)
        $sp.WriteLine('DIAG RAW OFF')
        $rawStop = Read-LinesUntil $sp '^OK:DIAG_RAW=OFF' 3000

        $outDir = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase60'
        [void][IO.Directory]::CreateDirectory($outDir)
        $outPath = Join-Path $outDir 'node2-stage3-verify.json'
        $doc = [ordered]@{
            checkedUtc = [DateTimeOffset]::UtcNow.ToString('o')
            port       = $Port
            status     = $st.Matched
            modemCheck = $mc.Matched
            modemLines = $mc.Lines
            diagRaw    = @($rawSample.Lines | Where-Object { $_ -match '^DIAG_RAW:|^LDR:' })
        }
        [IO.File]::WriteAllText($outPath, ($doc | ConvertTo-Json -Depth 6), $utf8)

        Write-Output ("STATUS=" + $st.Matched)
        Write-Output ("MODEM_CHECK=" + $mc.Matched)
        Write-Output '--- DIAG_RAW SAMPLES ---'
        foreach ($dl in ($doc.diagRaw | Select-Object -First 10)) { Write-Output $dl }
        Write-Output ("SAVED=" + $outPath)
        exit 0
    }
} finally {
    if ($sp) { $sp.Dispose() }
}
