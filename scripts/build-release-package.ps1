[CmdletBinding()]
param(
    [string]$OutputDir = '',
    [string]$Version = '1.0.0-capstone42'
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not $OutputDir) { $OutputDir = Join-Path $repoRoot 'release-artifacts' }
New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null

$zipName = "LuminaGrid-Source.zip"
$zipPath = Join-Path $OutputDir $zipName
$stageTmp = Join-Path $OutputDir '_zip_stage'
if (Test-Path -LiteralPath $stageTmp) { Remove-Item -LiteralPath $stageTmp -Recurse -Force }
if (Test-Path -LiteralPath $zipPath)  { Remove-Item -LiteralPath $zipPath -Force }

$excludeDirs = @('.git', '.firebase', '.continue', '.qodo', 'node_modules', '.luminagrid-demo', 'CAPSTONE42_SUBMISSION', 'manuscript', 'release-artifacts', 'dist', 'artifacts')
$excludeExts = @('.sqlite', '.sqlite-wal', '.sqlite-shm', '.sqlite3', '.log', '.pem', '.key', '.p12', '.pfx', '.elf', '.map', '.bin', '.zip')
$excludeFiles = @('-', '.env', 'database-debug.log', '.luminagrid-install.json', '.luminagrid-mode.json', 'serviceAccountKey.json', 'update-coords.js', '_debug.js')

# Secret scan regexes (detect actual credential material; never print matched values)
$secretPatterns = @(
    '-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----',
    '"private_key_id"\s*:\s*"[0-9a-fA-F]{16,}"',
    'CLOUDFLARE_TUNNEL_TOKEN\s*=\s*[A-Za-z0-9._-]{20,}',
    'eyJhbGciOi[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}'
)

$copiedCount = 0
$secretHits = @()

function Copy-CleanTree([string]$src, [string]$dst) {
    New-Item -ItemType Directory -Path $dst -Force | Out-Null
    foreach ($item in (Get-ChildItem -LiteralPath $src -Force)) {
        if ($item.PSIsContainer) {
            if ($excludeDirs -contains $item.Name) { continue }
            Copy-CleanTree $item.FullName (Join-Path $dst $item.Name)
        } else {
            if ($excludeFiles -contains $item.Name) { continue }
            if ($item.Name -like '.env.*' -and $item.Name -ne '.env.example') { continue }
            if ($item.Name -match 'service.?account.*\.json$') { continue }
            if ($excludeExts -contains $item.Extension.ToLowerInvariant()) { continue }

            $target = Join-Path $dst $item.Name
            Copy-Item -LiteralPath $item.FullName -Destination $target
            $script:copiedCount++

            if ($item.Extension.ToLowerInvariant() -notin @('.png','.jpg','.jpeg','.ico','.gif','.pdf','.docx','.mp4','.woff','.woff2','.ttf')) {
                foreach ($pat in $secretPatterns) {
                    if (Select-String -LiteralPath $target -Pattern $pat -Quiet -ErrorAction SilentlyContinue) {
                        $script:secretHits += ("{0} matched [{1}]" -f $item.FullName.Substring($repoRoot.Length + 1), $pat)
                    }
                }
            }
        }
    }
}

Write-Host "[PACKAGER] Staging clean release tree from $repoRoot ..." -ForegroundColor Cyan
Copy-CleanTree $repoRoot (Join-Path $stageTmp 'LuminaGrid')

if ($secretHits.Count -gt 0) {
    Remove-Item -LiteralPath $stageTmp -Recurse -Force
    throw ("Secret scan blocked packaging:`n  - " + ($secretHits -join "`n  - "))
}

Compress-Archive -Path (Join-Path $stageTmp 'LuminaGrid') -DestinationPath $zipPath -CompressionLevel Optimal
Remove-Item -LiteralPath $stageTmp -Recurse -Force

$hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash
$sumFile = Join-Path $OutputDir 'SHA256SUMS.txt'
"$hash  $zipName" | Set-Content -LiteralPath $sumFile -Encoding ASCII

Write-Host "[PASS] Packaged $copiedCount clean files into $zipPath" -ForegroundColor Green
Write-Host "[PASS] SHA-256: $hash" -ForegroundColor Green
