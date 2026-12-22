[CmdletBinding()]
param()

# LuminaGrid Phase 60B - Secret-Safe Local Setup for Existing Node 2 Firebase Auth Account.
# Run directly in your local PowerShell window. Password is read via Read-Host -AsSecureString
# (never echoed, never logged, never passed on command line, never printed).

$ErrorActionPreference = 'Stop'

$runtimeDir = Join-Path $env:LOCALAPPDATA 'LuminaGrid\phase22n\runtime'
$node1File = Join-Path $runtimeDir 'node1-firebase-auth.json'
$node2File = Join-Path $runtimeDir 'node2-firebase-auth.json'
$nodeExe = Join-Path $env:LOCALAPPDATA 'LuminaGrid\tools\node-24.22.3\node.exe'
$verifier = Join-Path $PSScriptRoot 'verify-node2-firebase-auth.cjs'
$expectedUid = 'AUTxrmpmUka9R9w0SX42AlMdAc42'

if (-not (Test-Path -LiteralPath $node1File -PathType Leaf)) {
    throw "Reference node1-firebase-auth.json missing at $node1File"
}
$n1 = Get-Content -LiteralPath $node1File -Raw | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace($n1.apiKey)) { throw 'Missing Firebase apiKey in node1-firebase-auth.json' }

Write-Host '======================================================================' -ForegroundColor Cyan
Write-Host '  Node 2 Existing Firebase Auth Account - Secure Local Setup' -ForegroundColor Cyan
Write-Host '======================================================================' -ForegroundColor Cyan
Write-Host "Target existing UID : $expectedUid (node002 / sid=2)"
Write-Host 'Nothing you type is sent to chat or logged to console history.'
Write-Host ''

$email = (Read-Host 'Enter existing Node 2 Firebase Auth email (e.g. node002@luminagrid.local)').Trim()
if ([string]::IsNullOrWhiteSpace($email)) { throw 'Email cannot be empty.' }

$secPwd = Read-Host 'Enter existing Node 2 Firebase Auth password (hidden)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
try {
    $plainPwd = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    if ([string]::IsNullOrEmpty($plainPwd)) { throw 'Password cannot be empty.' }
    $doc = [ordered]@{
        apiKey         = [string]$n1.apiKey
        expectedUid    = $expectedUid
        deviceEmail    = $email
        devicePassword = $plainPwd
    }
    $json = $doc | ConvertTo-Json -Depth 4
    [IO.File]::WriteAllText($node2File, $json, [Text.UTF8Encoding]::new($false))
    $plainPwd = ''
} finally {
    if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

$acl = (Get-Item -LiteralPath $node2File).GetAccessControl('Access')
$acl.SetAccessRuleProtection($true, $false)
$acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.WindowsIdentity]::GetCurrent().User, 'FullControl', 'None', 'None', 'Allow'))
[IO.File]::SetAccessControl($node2File, $acl)

Write-Host 'Saved user-only ACL file %LOCALAPPDATA%\LuminaGrid\phase22n\runtime\node2-firebase-auth.json.'
Write-Host 'Verifying existing Firebase Auth sign-in and UID match (read-only)...'
& $nodeExe $verifier
if ($LASTEXITCODE -ne 0) {
    Remove-Item -LiteralPath $node2File -Force -ErrorAction SilentlyContinue
    throw 'Firebase Auth UID verification failed. Removed unverified local file.'
}
Write-Host 'Done. Existing Node 2 Firebase Authentication account verified cleanly.' -ForegroundColor Green
exit 0
