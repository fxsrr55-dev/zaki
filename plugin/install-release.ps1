#requires -Version 5.1
<#
Installs the OpenCode Infinite plugin from a published release (no Rust toolchain needed):

  1. resolves the latest plugin-v* release (or uses -Version),
  2. downloads opencode-infinite-plugin-<version>.zip from the GitLab package registry,
  3. checks its SHA-256 against SHA256SUMS at the release tag,
  4. extracts plugin\ and agents\ into the per-user install folder,
  5. runs plugin\install.ps1 -SkipBuild (stages helpers and registers the plugin).

Usage:
  powershell -NoProfile -ExecutionPolicy Bypass -File .\plugin\install-release.ps1 -Run
#>
[CmdletBinding()]
param(
    [string]$Version,
    [string]$InstallDir,
    [switch]$Run,
    [switch]$Smoke,
    [switch]$SkipRegister
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

$projectId = '88367491'
$api = "https://gitlab.com/api/v4/projects/$projectId"
$rawBase = 'https://gitlab.com/jekooo/opencode-infinite/-/raw'

function Step([string]$Message) {
    Write-Host "==> $Message" -ForegroundColor Cyan
}

if (-not $Version) {
    Step 'Resolving the latest plugin release'
    $releases = Invoke-RestMethod -Uri "$api/releases?per_page=100" -TimeoutSec 60
    foreach ($release in $releases) {
        if ($release.tag_name -match '^plugin-v(.+)$') {
            $Version = $Matches[1]
            break
        }
    }
    if (-not $Version) { throw 'no plugin-v* release found; pass -Version' }
}
$tag = "plugin-v$Version"

if (-not $InstallDir) {
    $base = $env:LOCALAPPDATA
    if (-not $base) { $base = $env:USERPROFILE }
    $InstallDir = Join-Path $base 'Programs\opencode-infinite-plugin'
}

$zipName = "opencode-infinite-plugin-$Version.zip"
$zipUrl = "$api/packages/generic/opencode-infinite-plugin/$Version/$zipName"
$sumsUrl = "$rawBase/$tag/SHA256SUMS"
$zipPath = Join-Path $env:TEMP $zipName

Step "Downloading $zipName"
Invoke-WebRequest -UseBasicParsing -Uri $zipUrl -OutFile $zipPath -TimeoutSec 600

Step "Verifying SHA-256 against $tag SHA256SUMS"
$sums = (Invoke-WebRequest -UseBasicParsing -Uri $sumsUrl -TimeoutSec 60).Content
$pattern = "(?mi)^([0-9a-f]{64})\s+" + [regex]::Escape($zipName) + "\s*$"
$match = [regex]::Match($sums, $pattern)
if (-not $match.Success) {
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    throw "no published checksum for $zipName in $sumsUrl"
}
$want = $match.Groups[1].Value.ToLowerInvariant()
$have = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($have -ne $want) {
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    throw "plugin archive checksum mismatch: $have"
}

try {
    if (-not (Test-Path -LiteralPath $InstallDir)) {
        New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    }
    Step "Extracting to $InstallDir"
    Expand-Archive -LiteralPath $zipPath -DestinationPath $InstallDir -Force
} finally {
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
}

$installer = Join-Path $InstallDir 'plugin\install.ps1'
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
    throw "installer missing after extract: $installer"
}

$arguments = @{ SkipBuild = $true }
if ($Run) { $arguments.Run = $true }
if ($Smoke) { $arguments.Smoke = $true }
if ($SkipRegister) { $arguments.SkipRegister = $true }

Step "Running $installer"
& $installer @arguments
