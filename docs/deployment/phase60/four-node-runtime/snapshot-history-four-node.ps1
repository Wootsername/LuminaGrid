[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$pinned = Join-Path $base 'tools\node-24.22.3\node.exe'
$expectedNode = '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'
if ((Get-FileHash -LiteralPath $pinned -Algorithm SHA256).Hash -ne $expectedNode) { throw 'Pinned Node digest failed' }
foreach ($owner in @('phase59\active-session.json','phase60-stage8\origin.lock','phase60-stage10\origin.lock','phase60-four-node\origin.lock')) {
    if (Test-Path -LiteralPath (Join-Path $base $owner)) { throw 'A runtime owner marker prevents snapshot capture' }
}

$parent = Join-Path $base 'phase60-four-node'
$destination = Join-Path $parent ('history-' + [Guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($parent)
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
foreach ($principal in @($identity,$system)) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
}
$null = [IO.Directory]::CreateDirectory($destination,$acl)

function Get-StreamDigest([IO.FileStream]$Stream) {
    $Stream.Position = 0
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($algorithm.ComputeHash($Stream))).Replace('-','').ToLowerInvariant() }
    finally { $algorithm.Dispose() }
}

function Copy-ReadLockedLedger([string]$Relative,[string]$Label,[string]$Expected = '') {
    $original = Join-Path $base $Relative
    $copyPath = Join-Path $destination ($Label + '.input.sqlite')
    $files = [ordered]@{}
    try {
        foreach ($suffix in @('','-wal','-shm','-journal')) {
            $file = $original + $suffix
            if ($suffix -and (-not (Test-Path -LiteralPath $file -PathType Leaf))) { continue }
            if ((Get-Item -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Ledger cannot use a reparse point' }
            $files[$suffix] = [IO.File]::Open($file,'Open','Read','Read')
        }
        if ($files.Contains('-journal') -and $files['-journal'].Length) { throw 'Rollback-journal state requires separate review' }
        $before = @{}
        foreach ($suffix in $files.Keys) { $before[$suffix] = Get-StreamDigest $files[$suffix] }
        if ($Expected -and $before[''] -ne $Expected) { throw 'Frozen source digest differs' }
        foreach ($suffix in @('','-wal')) {
            if (-not $files.Contains($suffix)) { continue }
            $source = $files[$suffix]
            $source.Position = 0
            $target = [IO.File]::Open(($copyPath + $suffix),'CreateNew','Write','None')
            try { $source.CopyTo($target) } finally { $target.Dispose() }
        }
        foreach ($suffix in @('','-wal','-shm','-journal')) {
            if ($files.Contains($suffix)) {
                if ((Get-StreamDigest $files[$suffix]) -ne $before[$suffix]) { throw 'Source ledger bytes changed' }
            } elseif (Test-Path -LiteralPath ($original + $suffix)) { throw 'Source sidecar appeared during capture' }
        }
        return @{ main = $before['']; wal = $before['-wal']; shm = $before['-shm']; walBytes = $(if ($files.Contains('-wal')) { $files['-wal'].Length } else { 0 }) }
    } finally { foreach ($stream in $files.Values) { $stream.Dispose() } }
}

# Node 1 standalone ledger grows monotonically when START_LUMINAGRID_NODE1.cmd runs;
# capture its current quiesced state and validate complete/nonce/integrity floor (>=101) in snapshot-history-four-node.cjs.
$node1 = Copy-ReadLockedLedger 'phase22n\runtime\node1-ledger.sqlite' 'phase58b-phase59b' ''
$node2 = Copy-ReadLockedLedger 'phase60-stage8\node2-qualification.sqlite' 'stage7-stage8' '46af4cf0feabfdde714e48d92a1ee3a8e59eb1558d440a40f13241a3227b0240'
$stage10 = Copy-ReadLockedLedger 'phase60-stage10\stage10.sqlite' 'stage10-qualified' '43e9f60d64b16f0624c8763010a9c6fec26491ecf736a6f7d95174efb6deeb03'
@{ sourceNode1 = $node1; sourceNode2 = $node2; sourceStage10 = $stage10 } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $destination 'source-digests.json') -Encoding ASCII
& $pinned (Join-Path $PSScriptRoot 'snapshot-history-four-node.cjs') $destination
exit $LASTEXITCODE
