# Launch a clean-machine wizard walk in Windows Sandbox.
#
#   npm run walk:wizard                 # refuses a stale build
#   npm run walk:wizard -- -AllowStale  # walk it anyway, e.g. an already-released build
#
# Then drive it from the host with drive.ps1 (see README.md in this directory).
#
# WHY THIS REFUSES A STALE BUILD
# HANDOVER section 143: a 2.10.7 build was verified, reported passing, and was
# three src/ commits behind the notes written for it. Walking that build would
# have produced a clean result about code nobody was going to ship. A walk is
# only evidence about the commit the installer was built from, so this checks
# that nothing material has changed since.

param(
    [switch]$AllowStale,
    # Render the .wsb and stop. Proves the paths without booting a VM.
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$root    = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$dist    = Join-Path $root 'dist'
$scripts = Join-Path $root 'scripts'
$tmpl    = Join-Path $PSScriptRoot 'wizard-walk.wsb.template'

function Fail($msg) { Write-Host ''; Write-Host "  REFUSED  $msg" -ForegroundColor Red; Write-Host ''; exit 2 }

# -- Windows Sandbox present, and not already running -------------------------
$wsbExe = Join-Path $env:WINDIR 'System32\WindowsSandbox.exe'
if (-not (Test-Path $wsbExe)) {
    Fail 'Windows Sandbox is not installed. Enable the "Windows Sandbox" optional feature (Pro/Enterprise), then reboot.'
}
if (-not $DryRun -and (Get-Process -Name 'WindowsSandboxRemoteSession', 'WindowsSandboxClient' -ErrorAction SilentlyContinue)) {
    Fail 'A Windows Sandbox is already running. Only one instance is allowed; close it first.'
}

# -- Exactly one installer, and it is the version this tree says ---------------
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$installers = @(Get-ChildItem $dist -Filter 'CAIRN-Trust-Fabric-Setup-*.exe' -ErrorAction SilentlyContinue)
if ($installers.Count -eq 0) { Fail 'No installer in dist/. Run npm run build:win first.' }
if ($installers.Count -gt 1) { Fail ('More than one installer in dist/: ' + ($installers.Name -join ', ') + '. Walk one build at a time.') }
$exe = $installers[0]
if ($exe.Name -ne "CAIRN-Trust-Fabric-Setup-$version.exe") {
    Fail "dist/ holds $($exe.Name) but package.json says $version."
}

# -- Is the build current with the tree? --------------------------------------
# Prefer the commit the build recorded in dist/RELEASE.md (written by
# release:sign). Before signing there is none, so fall back to comparing the
# installer's age with the last commit that touched shipped code.
$material = @('src', 'tools', 'public', 'config')
$stale = $null
$releaseMd = Join-Path $dist 'RELEASE.md'
Push-Location $root
try {
    if (Test-Path $releaseMd) {
        $m = Select-String -Path $releaseMd -Pattern 'Built from commit `([0-9a-f]{7,40})`' | Select-Object -First 1
        if ($m) {
            $built = $m.Matches[0].Groups[1].Value
            $changed = @(git diff --name-only "$built" HEAD -- @material 2>$null |
                         Where-Object { $_ -and $_ -ne 'src/version.js' })
            if ($changed.Count -gt 0) {
                $stale = "the build records commit $built and $($changed.Count) shipped file(s) changed since: " +
                         (($changed | Select-Object -First 4) -join ', ') + $(if ($changed.Count -gt 4) { ', ...' } else { '' })
            }
        }
    } else {
        $lastTs = [int64](git log -1 --format=%ct -- @material)
        $lastCommit = [DateTimeOffset]::FromUnixTimeSeconds($lastTs).LocalDateTime
        if ($exe.LastWriteTime -lt $lastCommit) {
            $stale = "the installer was built $($exe.LastWriteTime) and shipped code was committed after it, at $lastCommit"
        }
    }
} finally { Pop-Location }

if ($stale) {
    if (-not $AllowStale) {
        Fail ("This build is not the tree: $stale. A walk would be evidence about code that is not " +
              'on main. Rebuild, or pass -AllowStale to walk it deliberately (e.g. an already-released build).')
    }
    Write-Host "  WARNING  walking a stale build on purpose: $stale" -ForegroundColor Yellow
}

# -- Render the .wsb into a fresh run directory and launch ---------------------
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = Join-Path $root "scratch\clean-install\$stamp-wizard"
New-Item -ItemType Directory -Force -Path $out | Out-Null

$wsb = (Get-Content $tmpl -Raw).
    Replace('{{DIST}}', $dist).
    Replace('{{SCRIPTS}}', $scripts).
    Replace('{{OUT}}', $out)
$wsbPath = Join-Path $out 'wizard-walk.wsb'
Set-Content -Path $wsbPath -Value $wsb -Encoding ASCII

if ($DryRun) {
    Write-Host ''
    Write-Host "  DRY RUN  rendered $wsbPath and stopped. Nothing was launched."
    Write-Host ''
    exit 0
}

Start-Process -FilePath $wsbExe -ArgumentList "`"$wsbPath`""

$drive = Join-Path $PSScriptRoot 'drive.ps1'
Write-Host ''
Write-Host "  Walking $($exe.Name)"
Write-Host "  Run directory  $out"
Write-Host ''
# Stated on every run because a walk's results get quoted without their
# conditions. The operator, 2026-09-29: this must be known and managed in any
# assessment or conclusion. README.md "The sandbox is not a baseline".
Write-Host '  LIMITS  This sandbox has NO internet access (no egress) and NO GPU, and 8 GB.' -ForegroundColor Yellow
Write-Host '          It is not representative of a machine that runs CAIRN. A walk shows what' -ForegroundColor Yellow
Write-Host '          screens say and whether flows complete under these conditions; never' -ForegroundColor Yellow
Write-Host '          capability, performance, model downloads or hardware detection.' -ForegroundColor Yellow
Write-Host ''
Write-Host '  The sandbox boots in about a minute and opens the installer with its UI.'
Write-Host '  BRING THE SANDBOX WINDOW TO THE FRONT before driving it. drive.ps1 refuses'
Write-Host '  any click the sandbox is not physically under, but it cannot raise the'
Write-Host '  window for you; Windows correctly blocks that from a background process.'
Write-Host ''
Write-Host "    & '$drive' -Action capture -Out '$out\01.png'"
Write-Host "    & '$drive' -Action click -X <x> -Y <y>"
Write-Host ''
