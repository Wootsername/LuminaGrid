[CmdletBinding(DefaultParameterSetName = 'Rehearsal')]
param(
    [Parameter(ParameterSetName = 'Rehearsal')][switch]$Rehearse,
    [Parameter(ParameterSetName = 'Production', Mandatory)][switch]$Production,
    [Parameter(ParameterSetName = 'Staging', Mandatory)][switch]$StagingOnly,
    [Parameter(ParameterSetName = 'Production', Mandatory)]
    [Parameter(ParameterSetName = 'Staging', Mandatory)]
    [ValidatePattern('^[a-z0-9-]{8,48}$')][string]$RunId,
    [Parameter(ParameterSetName = 'Production', Mandatory)]
    [ValidatePattern('^[A-Za-z0-9._-]{5,96}$')][string]$ApprovalReference,
    [Parameter(ParameterSetName = 'Production', Mandatory)][switch]$ApproveStage8
)

$ErrorActionPreference = 'Stop'
if ($PSCmdlet.ParameterSetName -eq 'Rehearsal') {
    & node --test (Join-Path $PSScriptRoot 'test-stage7-runtime.cjs')
    exit $LASTEXITCODE
}

$site = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$node = Join-Path $site 'tools\node-24.22.3\node.exe'
$expected = '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'
if (!(Test-Path -LiteralPath $node -PathType Leaf) -or (Get-FileHash -LiteralPath $node).Hash -ne $expected) {
    throw 'Pinned Node runtime is missing or fails its checksum.'
}
if (Test-Path -LiteralPath (Join-Path $site 'phase59\active-session.json')) {
    throw 'Phase 59B is active. Keep the independent Node 1 session untouched.'
}

$runtime = Join-Path $PSScriptRoot 'pilot-runtime-60.cjs'
if ($StagingOnly) {
    & $node $runtime origin staging $RunId
    exit $LASTEXITCODE
}

if (!$Production -or !$ApproveStage8) { throw 'Explicit Stage 8 approval is required.' }
$previous = $env:LUMINAGRID_PHASE60_STAGE8_APPROVED
try {
    $env:LUMINAGRID_PHASE60_STAGE8_APPROVED = '1'
    & $node $runtime origin production $RunId $ApprovalReference
    $result = $LASTEXITCODE
} finally {
    $env:LUMINAGRID_PHASE60_STAGE8_APPROVED = $previous
}
exit $result
