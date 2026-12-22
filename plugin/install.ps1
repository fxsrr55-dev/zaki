#requires -Version 5.1
<#
Installs the OpenCode Infinite plugin from this folder:

  1. builds the Rust sidecar into plugin\sidecar\bin (uses cargo),
  2. stages wireproxy.exe, tor.exe and psiphon-tunnel-core.exe beside it (uses the prebuilt copies
     in a release archive; otherwise copies from an installed OpenCode Rune, or downloads the
     pinned/verified release),
  3. adds this plugin folder to the global opencode.json without touching any other setting,
  4. with -Run, starts `opencode`; with -Smoke, checks the local sidecar control API first.

Usage:
  powershell -NoProfile -ExecutionPolicy Bypass -File .\plugin\install.ps1 -Run
#>
[CmdletBinding()]
param(
    [switch]$Run,
    [switch]$Smoke,
    [switch]$SkipBuild,
    [switch]$SkipRegister
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

$pluginDir = (Resolve-Path $PSScriptRoot).Path
$sidecarDir = Join-Path $pluginDir 'sidecar'
$binDir = Join-Path $sidecarDir 'bin'
$tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path -LiteralPath $tarExe)) { $tarExe = 'tar.exe' }

New-Item -ItemType Directory -Force -Path $binDir | Out-Null

function Step([string]$Message) {
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function First-Existing([string[]]$Candidates) {
    foreach ($candidate in $Candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    return $null
}

function Install-Wireproxy {
    $target = Join-Path $binDir 'wireproxy.exe'
    if (Test-Path -LiteralPath $target) { return }

    $candidates = @()
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\OpenCode Rune\resources\bin\wireproxy.exe')
        $portable = Join-Path $env:LOCALAPPDATA 'rune-opencode-portable'
        if (Test-Path -LiteralPath $portable) {
            foreach ($dir in (Get-ChildItem -LiteralPath $portable -Directory | Sort-Object Name -Descending)) {
                $candidates += (Join-Path $dir.FullName 'resources\bin\wireproxy.exe')
            }
        }
    }
    $cmd = Get-Command wireproxy.exe -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }

    $found = First-Existing $candidates
    if ($found) {
        Step "Staging wireproxy from $found"
        Copy-Item -LiteralPath $found -Destination $target -Force
        return
    }

    Step 'Downloading wireproxy 1.1.3 (verified)'
    $url = 'https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_windows_amd64.tar.gz'
    $want = 'bce041ea9fe0f8a3351301dcbe29cdf6a523bb25cf9c62f17ebb5699a8051d0f'
    $archive = Join-Path $env:TEMP 'wireproxy_windows_amd64.tar.gz'
    try {
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive -TimeoutSec 180
        $have = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($have -ne $want) { throw "wireproxy archive checksum mismatch: $have" }
        & $tarExe -xzf $archive -C $binDir wireproxy.exe
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $target)) { throw 'wireproxy.exe did not unpack' }
    } finally {
        Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue
    }
}

function Install-Tor {
    $torDir = Join-Path $binDir 'tor'
    $target = Join-Path $torDir 'tor.exe'
    if (Test-Path -LiteralPath $target) { return }
    New-Item -ItemType Directory -Force -Path $torDir | Out-Null

    $candidates = @()
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\OpenCode Rune\resources\tor\Tor\tor.exe')
        $portable = Join-Path $env:LOCALAPPDATA 'rune-opencode-portable'
        if (Test-Path -LiteralPath $portable) {
            foreach ($dir in (Get-ChildItem -LiteralPath $portable -Directory | Sort-Object Name -Descending)) {
                $candidates += (Join-Path $dir.FullName 'resources\tor\Tor\tor.exe')
            }
        }
    }
    $cmd = Get-Command tor.exe -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }

    $found = First-Existing $candidates
    if ($found) {
        Step "Staging Tor from $found"
        Copy-Item -LiteralPath $found -Destination $target -Force
        return
    }

    Step 'Downloading the latest Tor Expert Bundle (checksum from sha256sums-signed-build.txt)'
    $index = (Invoke-WebRequest -UseBasicParsing -Uri 'https://dist.torproject.org/torbrowser/' -TimeoutSec 60).Content
    $versions = @()
    foreach ($m in [regex]::Matches($index, '(\d+\.\d+(?:\.\d+)?)/')) {
        $v = $m.Groups[1].Value
        if ($versions -notcontains $v) { $versions += $v }
    }
    if ($versions.Count -eq 0) { throw 'could not read the Tor Expert Bundle version list' }
    $latest = $versions | Sort-Object { [version]$_ } -Descending | Select-Object -First 1
    $name = "tor-expert-bundle-windows-x86_64-$latest.tar.gz"
    $base = "https://dist.torproject.org/torbrowser/$latest"
    $url = "$base/$name"
    $sums = (Invoke-WebRequest -UseBasicParsing -Uri "$base/sha256sums-signed-build.txt" -TimeoutSec 60).Content
    $match = [regex]::Match($sums, "(?mi)^([0-9a-f]{64})\s+" + [regex]::Escape($name) + "\s*$")
    if (-not $match.Success) { throw "no published checksum for $name" }
    $want = $match.Groups[1].Value.ToLowerInvariant()
    $archive = Join-Path $env:TEMP $name
    $tmp = Join-Path $env:TEMP ('oc-infinite-tor-' + [guid]::NewGuid().ToString('N'))
    try {
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive -TimeoutSec 600
        $have = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($have -ne $want) { throw "Tor Expert Bundle checksum mismatch: $have" }
        New-Item -ItemType Directory -Force -Path $tmp | Out-Null
        & $tarExe -xzf $archive -C $tmp
        if ($LASTEXITCODE -ne 0) { throw 'Tor Expert Bundle did not unpack' }
        $tor = Get-ChildItem -LiteralPath $tmp -Recurse -Filter 'tor.exe' -File | Select-Object -First 1
        if (-not $tor) { throw 'tor.exe was not found in the Tor Expert Bundle' }
        Copy-Item -LiteralPath $tor.FullName -Destination $target -Force
    } finally {
        Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Install-TorPluggableTransports {
    $src = Join-Path (Split-Path -Parent $pluginDir) 'opencode-app\resources\tor\Tor\pluggable_transports'
    $dst = Join-Path $binDir 'tor\pluggable_transports'
    if (-not (Test-Path -LiteralPath $src -PathType Container)) { return }
    New-Item -ItemType Directory -Force -Path $dst | Out-Null
    Copy-Item -Path (Join-Path $src '*') -Destination $dst -Recurse -Force
    Step "Staged Tor pluggable transports in $dst"
}

function Install-Psiphon {
    $target = Join-Path $binDir 'psiphon-tunnel-core.exe'
    if (Test-Path -LiteralPath $target) { return }
    Step 'Downloading official psiphon-tunnel-core.exe (Psiphon-Labs/psiphon-tunnel-core-binaries, pinned and verified)'
    $url = 'https://raw.githubusercontent.com/Psiphon-Labs/psiphon-tunnel-core-binaries/5ef8dc79dc7cb19b0db998bbe6c595e856f49439/windows/psiphon-tunnel-core-i686.exe'
    $want = '1e211bdd7a584faa9f9bad345595ed57249e6b867d17bb5da4c70a6f0e041db4'
    $download = Join-Path $env:TEMP ('psiphon-tunnel-core-' + [guid]::NewGuid().ToString('N') + '.exe')
    try {
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $download -TimeoutSec 180
        $have = (Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($have -ne $want) {
            Write-Warning "psiphon-tunnel-core.exe checksum mismatch ($have); skipping install"
            return
        }
        Move-Item -LiteralPath $download -Destination $target -Force
    } catch {
        Write-Warning "Could not download psiphon-tunnel-core.exe: $($_.Exception.Message)"
    } finally {
        Remove-Item -LiteralPath $download -Force -ErrorAction SilentlyContinue
    }
}

function Check-NativeAddon {
    $addon = Join-Path $pluginDir 'native\deepai-machine-rs\deepai_machine_rs.node'
    if (-not (Test-Path -LiteralPath $addon -PathType Leaf)) {
        Write-Warning "DeepAI native addon missing: $addon (DeepAI provider will fall back without hardware machine header)."
    }
}

function Install-Sidecar {
    $binary = Join-Path $binDir 'infinite-sidecar.exe'
    $inputs = @()
    $inputs += Get-ChildItem -LiteralPath (Join-Path $sidecarDir 'src') -File
    $inputs += Get-ChildItem -LiteralPath (Join-Path $sidecarDir 'vendor') -Recurse -File -ErrorAction SilentlyContinue
    $inputs += Get-ChildItem -LiteralPath (Join-Path $sidecarDir 'resources') -Recurse -File -ErrorAction SilentlyContinue
    $inputs += Get-Item -LiteralPath (Join-Path $sidecarDir 'Cargo.toml')
    if (Test-Path -LiteralPath (Join-Path $sidecarDir 'Cargo.lock')) {
        $inputs += Get-Item -LiteralPath (Join-Path $sidecarDir 'Cargo.lock')
    }
    $needBuild = -not (Test-Path -LiteralPath $binary)
    if (-not $needBuild) {
        $stamp = (Get-Item -LiteralPath $binary).LastWriteTimeUtc
        $needBuild = [bool]($inputs | Where-Object { $_.LastWriteTimeUtc -gt $stamp })
    }
    if ($needBuild -and -not $SkipBuild) {
        $cargo = Get-Command cargo -ErrorAction SilentlyContinue
        if (-not $cargo) {
            throw 'cargo not found. Install Rust, or place a prebuilt infinite-sidecar.exe in plugin\sidecar\bin and use -SkipBuild.'
        }
        Step 'Building the Rust sidecar (cargo build --release --locked)'
        & cargo build --release --locked --manifest-path (Join-Path $sidecarDir 'Cargo.toml')
        if ($LASTEXITCODE -ne 0) { throw 'cargo build failed' }
        Copy-Item -LiteralPath (Join-Path $sidecarDir 'target\release\infinite-sidecar.exe') -Destination $binary -Force
    }
    if (-not (Test-Path -LiteralPath $binary)) { throw "sidecar binary missing: $binary" }
}

function Install-Agents {
    $source = Join-Path (Split-Path -Parent $pluginDir) 'agents'
    $target = Join-Path $binDir 'agents'
    if (-not (Test-Path -LiteralPath $source -PathType Container)) { return }
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    $changed = $false
    foreach ($file in (Get-ChildItem -LiteralPath $source -File -Filter '*.md' -ErrorAction SilentlyContinue)) {
        $dest = Join-Path $target $file.Name
        $same = (Test-Path -LiteralPath $dest -PathType Leaf) -and
            ((Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash)
        if (-not $same) {
            Copy-Item -LiteralPath $file.FullName -Destination $dest -Force
            $changed = $true
        }
    }
    if ($changed) { Step "Staged Auto JB presets in $target" }
}

function Register-Plugin {
    $config = $env:OPENCODE_CONFIG
    if (-not $config) { $config = Join-Path $env:USERPROFILE '.config\opencode\opencode.json' }
    $configDir = Split-Path -Parent $config
    if ($configDir -and -not (Test-Path -LiteralPath $configDir)) {
        New-Item -ItemType Directory -Force -Path $configDir | Out-Null
    }
    $pluginPath = ($pluginDir -replace '\\', '/')

    if (Test-Path -LiteralPath $config) {
        $raw = [IO.File]::ReadAllText($config)
        try { $cfg = $raw | ConvertFrom-Json } catch { throw "cannot parse ${config}: $($_.Exception.Message)" }
        $backup = "$config.bak-opencode-infinite"
        if (-not (Test-Path -LiteralPath $backup)) { Copy-Item -LiteralPath $config -Destination $backup -Force }
    } else {
        $cfg = [pscustomobject]@{ '$schema' = 'https://opencode.ai/config.json'; plugins = @() }
    }

    $existing = @()
    if ($cfg.PSObject.Properties.Name -contains 'plugins' -and $null -ne $cfg.plugins) {
        $existing = @($cfg.plugins)
    }
    $already = $false
    foreach ($entry in $existing) {
        if ($entry -is [string] -and ($entry -ieq $pluginPath -or $entry -ieq $pluginDir)) { $already = $true }
    }
    if (-not $already) {
        $existing += $pluginPath
        if ($cfg.PSObject.Properties.Name -contains 'plugins') {
            $cfg.plugins = $existing
        } else {
            $cfg | Add-Member -NotePropertyName plugins -NotePropertyValue $existing
        }
        $json = $cfg | ConvertTo-Json -Depth 100 -Compress
        [IO.File]::WriteAllText($config, $json, (New-Object System.Text.UTF8Encoding($false)))
        Step "Registered $pluginPath in $config"
    } else {
        Step "Plugin already registered in $config"
    }
}

function Invoke-Smoke {
    Step 'Smoke test: starting sidecar with a temporary state directory'
    $tmp = Join-Path $env:TEMP ('oc-infinite-smoke-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $oldState = $env:INFINITE_STATE_DIR
    $oldLookDir = $env:INFINITE_HOST_LOOK_DIR
    $oldPort = $env:INFINITE_CONTROL_PORT
    $env:INFINITE_STATE_DIR = $tmp
    $env:INFINITE_HOST_LOOK_DIR = $tmp
    $env:INFINITE_CONTROL_PORT = '18139'
    $control = 'http://127.0.0.1:18139'
    $proc = Start-Process -FilePath (Join-Path $binDir 'infinite-sidecar.exe') -PassThru -WindowStyle Hidden
    try {
        # The sidecar writes control.token before it binds the port; every control call needs it.
        $status = $null
        $auth = $null
        foreach ($i in 1..40) {
            Start-Sleep -Milliseconds 250
            try {
                $tokenFile = Join-Path $tmp 'control.token'
                if (-not (Test-Path $tokenFile)) { continue }
                $token = (Get-Content $tokenFile -Raw).Trim()
                if (-not $token) { continue }
                $auth = @{ Authorization = "Bearer $token" }
                $status = Invoke-RestMethod -Uri "$control/status" -Headers $auth -TimeoutSec 2
                if ($status.ok) { break }
            } catch { }
        }
        if (-not $status -or -not $status.ok) { throw 'sidecar did not answer on 127.0.0.1:18139' }
        $tokens = Invoke-RestMethod -Uri "$control/tokens" -Headers $auth -TimeoutSec 5
        $history = Invoke-RestMethod -Uri "$control/history" -Headers $auth -TimeoutSec 5
        $options = Invoke-RestMethod -Uri "$control/options" -Headers $auth -TimeoutSec 5
        $look = Invoke-RestMethod -Uri "$control/look" -Headers $auth -TimeoutSec 5
        if (-not $look.ok) { throw 'sidecar /look did not answer' }
        $saved = Invoke-RestMethod -Method Post -Uri "$control/look" -Headers $auth -ContentType 'application/json' -Body '{"bgOpacity":42}' -TimeoutSec 5
        if (-not $saved.ok -or $saved.look.bgOpacity -ne 42) { throw 'sidecar /look did not persist the test look' }
        Write-Host ("sidecar: mode={0} active={1} ip={2} warp_tunnel={3} tokens_all={4} ip_buckets={5} history={6} auto={7} attempts={8} look={9}" -f `
            $status.mode, $status.active, $status.ip, $status.warp_direct, $tokens.allTime.total, $tokens.ipCount, @($history.history).Count, $options.auto, $options.attempts, $look.path)
    } finally {
        try { Invoke-RestMethod -Method Post -Uri "$control/stop" -Headers $auth -TimeoutSec 10 | Out-Null } catch { }
        Start-Sleep -Milliseconds 300
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        $env:INFINITE_STATE_DIR = $oldState
        if ($null -eq $oldLookDir) { Remove-Item Env:INFINITE_HOST_LOOK_DIR -ErrorAction SilentlyContinue } else { $env:INFINITE_HOST_LOOK_DIR = $oldLookDir }
        if ($null -eq $oldPort) { Remove-Item Env:INFINITE_CONTROL_PORT -ErrorAction SilentlyContinue } else { $env:INFINITE_CONTROL_PORT = $oldPort }
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Install-Sidecar
Install-Wireproxy
Install-Tor
Install-TorPluggableTransports
Install-Psiphon
Install-Agents
Check-NativeAddon
if (-not $SkipRegister) { Register-Plugin }
if ($Smoke) { Invoke-Smoke }

Write-Host ''
Write-Host "Plugin ready: $pluginDir" -ForegroundColor Green
Write-Host 'In OpenCode, run /infinite status or /infinite new-ip inside a chat.'
Write-Host 'Restart OpenCode if it was already running before this install.'

if ($Run) {
    $opencode = Get-Command opencode -ErrorAction SilentlyContinue
    if (-not $opencode) { throw 'opencode CLI not found on PATH' }
    Step 'Starting opencode'
    & $opencode.Source
    exit $LASTEXITCODE
}
