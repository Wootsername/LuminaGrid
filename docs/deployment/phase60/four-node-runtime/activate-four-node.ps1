[CmdletBinding(DefaultParameterSetName = 'Readiness')]
param(
    [Parameter(ParameterSetName = 'Readiness')][switch]$Readiness,
    [Parameter(ParameterSetName = 'Readiness')][ValidatePattern('^[1-4]{1,4}$')][string]$Sids = '1234',
    [Parameter(Mandatory, ParameterSetName = 'Staging')][switch]$StagingOnly,
    [Parameter(Mandatory, ParameterSetName = 'Production')][switch]$Production,
    [Parameter(Mandatory, ParameterSetName = 'Production')][switch]$ApproveFourNode,
    [Parameter(Mandatory, ParameterSetName = 'Production')]
    [Parameter(Mandatory, ParameterSetName = 'Staging')][string]$RunId,
    [Parameter(Mandatory, ParameterSetName = 'Production')][string]$ApprovalReference,
    [Parameter(ParameterSetName = 'Production')][switch]$ScheduledHost
)

$ErrorActionPreference = 'Stop'
if ($Production -and (!$ApproveFourNode -or $RunId -cnotmatch '^four-node-[a-z0-9-]{4,39}$' -or
    $ApprovalReference -cnotmatch '^(?:FOUR-NODE-(?:LIVE|OPERATE)-\d{8}-[A-Z0-9-]{3,32}|NODE34-SEQUENTIAL-PRODUCTION-\d{8}-[0-9]{2}|NODE4-RECEIPT-PRODUCTION-20261130-03)$')) {
    throw 'Separate live four-node approval is required'
}
if ($StagingOnly -and $RunId -cnotmatch '^four-node-[a-z0-9-]{4,39}$') { throw 'Invalid staging run identity' }
foreach ($name in @('NODE_OPTIONS','NODE_EXTRA_CA_CERTS','NODE_TLS_REJECT_UNAUTHORIZED','FIREBASE_DATABASE_EMULATOR_HOST',
    'FIREBASE_AUTH_EMULATOR_HOST','FIREBASE_DATABASE_URL','FIREBASE_SERVICE_ACCOUNT','GOOGLE_APPLICATION_CREDENTIALS','GCLOUD_PROJECT')) {
    if ([Environment]::GetEnvironmentVariable($name)) { throw 'Unsafe environment override' }
}
$base = Join-Path $env:LOCALAPPDATA 'LuminaGrid'
$stage = Join-Path $base 'phase60-four-node'
$node = Join-Path $base 'tools\node-24.22.3\node.exe'
if ((Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash -ne '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6') {
    throw 'Pinned Node digest failed'
}

function Assert-RestrictedAcl([string]$File) {
    if ((Get-Item -LiteralPath $File).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Stage 10 path is a reparse point' }
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($me,'S-1-5-18','S-1-5-32-544')
    $acl = Get-Acl -LiteralPath $File
    $owner = ([Security.Principal.NTAccount]::new($acl.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value
    if ($owner -notin $trusted) { throw 'Unexpected Windows file owner' }
    foreach ($grant in $acl.Access) {
        if ($grant.AccessControlType -ne 'Allow') { continue }
        if ($grant.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
            throw 'Windows credential or control ACL grants another principal access'
        }
    }
}

$authSids = @($Sids.ToCharArray() | ForEach-Object { [string]$_ })
if ($Production) {
    Assert-RestrictedAcl $stage
    $permitFile = Join-Path $stage ($RunId + '.live-approval.json')
    Assert-RestrictedAcl $permitFile
    $permit = Get-Content -LiteralPath $permitFile -Raw | ConvertFrom-Json
    if ($permit.scope -ceq 'four-node-operation') {
        $authSids = @($permit.sids)
    }
}
if ($ScheduledHost -and $permit.scope -cne 'four-node-operation') {
    throw 'Scheduled hosting is restricted to normal operation'
}
if (($authSids -join ',') -cnotmatch '^[1-4](,[1-4]){0,3}$' -or
    ($authSids -join ',') -cne (($authSids | Sort-Object -Unique) -join ',')) { throw 'Invalid active SID scope' }
if ($StagingOnly) { Assert-RestrictedAcl $stage }
$credentials = @('phase22n\runtime\node1-hmac.hex','phase22n\runtime\node2-hmac.hex',
    'node3\credentials\node3-hmac.hex','node4\credentials\node4-hmac.hex')
if (-not $StagingOnly) {
    $credentials += @($authSids | ForEach-Object { 'phase22n\runtime\node' + $_ + '-firebase-auth.json' })
    $credentials += 'credentials\luminagrid-workers-sa.json'
}
foreach ($relative in $credentials) {
    Assert-RestrictedAcl (Join-Path $base $relative)
}
if (-not ($Production -or $StagingOnly)) {
    & $node (Join-Path $PSScriptRoot 'production-readiness-four-node.cjs') 'read-only' ($authSids -join ',')
    exit $LASTEXITCODE
}

foreach ($relative in @('phase59\active-session.json','phase60-stage8\origin.lock','phase60-stage10\origin.lock','phase60-four-node\origin.lock')) {
    if (Test-Path -LiteralPath (Join-Path $base $relative)) { throw 'Existing runtime owner prevents startup' }
}
if (Get-NetTCPConnection -LocalPort 8443 -State Listen -ErrorAction SilentlyContinue) { throw 'Origin port 8443 is already owned' }
if ($Production -and $permit.scope -ceq 'four-node-operation' -and !$ScheduledHost) {
    & (Join-Path $PSScriptRoot 'start-four-node-operation-task.ps1') -RunId $RunId -ApprovalReference $ApprovalReference
    exit $LASTEXITCODE
}
$legacyLock = Join-Path $base 'phase59\activation.lock'
$exclusive = [IO.File]::Open($legacyLock,'Open','Read','None')
try {
    if ($StagingOnly) { & $node (Join-Path $PSScriptRoot 'windows-four-node.cjs') 'staging' $RunId }
    elseif ($ScheduledHost) { & $node (Join-Path $PSScriptRoot 'windows-four-node.cjs') 'scheduled' $RunId $ApprovalReference }
    else { & $node (Join-Path $PSScriptRoot 'windows-four-node.cjs') 'supervisor' $RunId $ApprovalReference }
    $result = $LASTEXITCODE
} finally { $exclusive.Dispose() }
exit $result
