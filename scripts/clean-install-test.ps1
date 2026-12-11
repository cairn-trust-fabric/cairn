# scripts/clean-install-test.ps1
# ---------------------------------------------------------------------------
# Install CAIRN on a machine that has never seen it, and check what happened.
#
# WHY THIS EXISTS
# docs/CLAIMS.md has kept "Windows installer" at Partial since 2026-08-22 for one
# stated reason: no CLEAN-machine install had ever been performed. Every install
# this project has observed was an upgrade over something already there, on the
# author's own machine, which is the machine least able to tell you what a new
# user experiences. ROADMAP-V3 R1b is that gap.
#
# Windows Sandbox is a pristine Windows 11 with no CAIRN, no Ollama, no leftover
# registry keys and no Program Files directory -- which is exactly the machine
# that was missing. It is also disposable, so nothing here can touch the host's
# own installation.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/clean-install-test.ps1
#
# Requires Windows Sandbox (Pro/Enterprise, feature enabled) and a built
# installer in dist/. Expect minutes: a VM boots, then Electron installs.
#
# ASCII ONLY, and for the reason recorded in verify-install.ps1: `powershell
# -File` is Windows PowerShell 5.1, which decodes a BOM-less file as CP1252, so a
# single em dash in a comment turns this into a syntax error. That defect has
# already been shipped once in this repository.

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $repo 'dist'
$installer = Get-ChildItem -Path $dist -Filter 'CAIRN-Trust-Fabric-Setup-*.exe' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1

if (-not $installer) {
    Write-Host "No installer in dist/. Run 'npm run build:win' first." -ForegroundColor Red
    exit 1
}

if (-not (Test-Path "$env:SystemRoot\System32\WindowsSandbox.exe")) {
    Write-Host "Windows Sandbox is not present on this machine." -ForegroundColor Red
    Write-Host "It needs Windows Pro or Enterprise with the optional feature enabled."
    exit 1
}

# Results come back through a mapped folder. The sandbox cannot write to a
# read-only mapping, and everything else it does is discarded when it closes.
# A FRESH directory per run, never a reused one. Windows Sandbox's `vmmem`
# process holds a mapped folder open after the VM window closes and cannot be
# force-killed, so deleting the previous results is a race this script kept
# losing. Creating a new directory has no such failure mode, and it keeps the
# earlier runs -- which are the evidence.
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$outDir = Join-Path $repo "scratch\clean-install\$stamp"
New-Item -ItemType Directory -Path $outDir -Force | Out-Null

Write-Host ""
Write-Host "  Clean-machine install test" -ForegroundColor Cyan
Write-Host "  --------------------------------------------------------------"
Write-Host "  installer   $($installer.Name)  ($([math]::Round($installer.Length/1MB,1)) MB)"
Write-Host "  results     $outDir"
Write-Host ""

# The script the sandbox runs at logon. Written out rather than inlined into the
# .wsb, because a LogonCommand is a single command line and this is not.
$inner = @'
$ErrorActionPreference = 'Continue'
Start-Transcript -Path 'C:\out\transcript.txt' -Force | Out-Null

function Note($m) { Write-Host $m; Add-Content -Path 'C:\out\log.txt' -Value $m }

Note "=== clean machine, before install ==="
Note ("ProgramFiles CAIRN dir exists : " + (Test-Path 'C:\Program Files\CAIRN Trust Fabric'))
$before = @(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
                              'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' `
            -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*CAIRN*' })
Note ("registered CAIRN products    : " + $before.Count)

Note ""
Note "=== installing silently (/S) ==="
$exe = Get-ChildItem 'C:\dist' -Filter 'CAIRN-Trust-Fabric-Setup-*.exe' | Select-Object -First 1
Note ("running " + $exe.Name)
$p = Start-Process -FilePath $exe.FullName -ArgumentList '/S' -PassThru -Wait
Note ("installer exit code          : " + $p.ExitCode)

# NSIS /S returns before the files have all settled on a slow VM.
Start-Sleep -Seconds 20

Note ""
Note "=== after install ==="
$after = @(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
                             'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' `
           -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*CAIRN*' })
foreach ($a in $after) { Note ("  registered: " + $a.DisplayName + "  ver " + $a.DisplayVersion) }
Note ("registered CAIRN products    : " + $after.Count)

$exePath = 'C:\Program Files\CAIRN Trust Fabric\CAIRN Trust Fabric.exe'
Note ("executable present           : " + (Test-Path $exePath))
if (Test-Path $exePath) {
    $v = (Get-Item $exePath).VersionInfo.ProductVersion
    Note ("executable version          : " + $v)
}

# The COMMON desktop, not just the user's. A per-machine install puts the
# desktop shortcut in C:\Users\Public\Desktop, and the first version of this
# script looked only at the user profile -- so it reported one shortcut where
# there were two, and the discrepancy against verify-install.ps1 is what showed
# the search was wrong rather than the installer.
$sc = @(Get-ChildItem 'C:\ProgramData\Microsoft\Windows\Start Menu\Programs' -Filter '*CAIRN*' -Recurse -ErrorAction SilentlyContinue)
$sc += @(Get-ChildItem 'C:\Users\Public\Desktop' -Filter '*CAIRN*' -ErrorAction SilentlyContinue)
$sc += @(Get-ChildItem 'C:\Users\WDAGUtilityAccount\Desktop' -Filter '*CAIRN*' -ErrorAction SilentlyContinue)
Note ("shortcuts found              : " + $sc.Count)
foreach ($s in $sc) { Note ("  shortcut: " + $s.FullName) }

Note ""
Note "=== the project's own verifier, run on a clean install ==="
& powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\scripts\verify-install.ps1' *>&1 |
    ForEach-Object { Note ("  " + $_) }
Note ("verifier exit code           : " + $LASTEXITCODE)

Note ""
Note "=== does it start? ==="
if (Test-Path $exePath) {
    $proc = Start-Process -FilePath $exePath -PassThru -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 25
    $alive = $null -ne (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue)
    Note ("process alive after 25s      : " + $alive)
    if ($alive) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
} else {
    Note "skipped - no executable"
}

Note ""
Note "=== uninstall, which is the operation that caused HANDOVER 45 ==="
# The MSI removing files the NSIS install owned is what destroyed a working
# 2.5.0 (HANDOVER 45.1). The MSI is gone, but nobody has ever watched the NSIS
# uninstaller run either, and an uninstaller that leaves an executable behind or
# takes the registration without the files is the same class of defect.
$un = $after | Where-Object { $_.UninstallString } | Select-Object -First 1
if ($un) {
    $cmd = $un.QuietUninstallString
    if (-not $cmd) { $cmd = $un.UninstallString }
    Note ("uninstall string             : " + $cmd)
    $exeOnly = $cmd -replace '^"([^"]+)".*$', '$1'
    if (Test-Path $exeOnly) {
        $u = Start-Process -FilePath $exeOnly -ArgumentList '/S' -PassThru -Wait
        Note ("uninstaller exit code        : " + $u.ExitCode)
        Start-Sleep -Seconds 20
    } else {
        Note ("could not locate uninstaller at " + $exeOnly)
    }
} else {
    Note "no uninstall string recorded"
}

Note ""
Note "=== after uninstall ==="
$post = @(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
                            'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' `
          -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*CAIRN*' })
Note ("registered CAIRN products    : " + $post.Count + "   (want 0)")
Note ("executable still present     : " + (Test-Path $exePath) + "   (want False)")
$scPost = @(Get-ChildItem 'C:\ProgramData\Microsoft\Windows\Start Menu\Programs' -Filter '*CAIRN*' -Recurse -ErrorAction SilentlyContinue)
$scPost += @(Get-ChildItem 'C:\Users\Public\Desktop' -Filter '*CAIRN*' -ErrorAction SilentlyContinue)
Note ("shortcuts remaining          : " + $scPost.Count + "   (want 0)")
Note ("install dir remaining        : " + (Test-Path 'C:\Program Files\CAIRN Trust Fabric'))

Note ""
Note "=== the verifier, on the uninstalled machine ==="
# HANDOVER 45.2: this printed PASSED over a DESTROYED installation. It was
# hardened to assert on ABSENCE. A clean uninstall must now read as clean, and a
# half-removed one must not read as PASSED.
& powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\scripts\verify-install.ps1' *>&1 |
    ForEach-Object { Note ("  " + $_) }
Note ("verifier exit code           : " + $LASTEXITCODE)

Stop-Transcript | Out-Null
Set-Content -Path 'C:\out\DONE' -Value 'done'

# Close the sandbox. The host script said "it closes itself when the run
# finishes" and, until this line existed, it did not -- the VM sat open holding
# the mapped folder, so the NEXT run failed trying to clear its own results
# directory. A message describing behaviour the code did not have; the same shape
# as HANDOVER 51.
Start-Sleep -Seconds 2
Stop-Computer -Force
'@

$innerPath = Join-Path $outDir 'run-in-sandbox.ps1'
Set-Content -Path $innerPath -Value $inner -Encoding ASCII

$wsb = @"
<Configuration>
  <VGpu>Disable</VGpu>
  <!-- Networking is DISABLED on purpose. The NSIS installer tries to download
       Ollama, and the documented behaviour when that is blocked is that CAIRN
       installs anyway and reports it. This exercises that path rather than
       assuming it. -->
  <Networking>Disable</Networking>
  <MappedFolders>
    <MappedFolder>
      <HostFolder>$dist</HostFolder>
      <SandboxFolder>C:\dist</SandboxFolder>
      <ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>$(Join-Path $repo 'scripts')</HostFolder>
      <SandboxFolder>C:\scripts</SandboxFolder>
      <ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>$outDir</HostFolder>
      <SandboxFolder>C:\out</SandboxFolder>
      <ReadOnly>false</ReadOnly>
    </MappedFolder>
  </MappedFolders>
  <LogonCommand>
    <Command>powershell -NoProfile -ExecutionPolicy Bypass -File C:\out\run-in-sandbox.ps1</Command>
  </LogonCommand>
</Configuration>
"@

$wsbPath = Join-Path $outDir 'clean-install.wsb'
Set-Content -Path $wsbPath -Value $wsb -Encoding ASCII

Write-Host "  Launching Windows Sandbox. A window will open; leave it alone." -ForegroundColor Yellow
Write-Host "  It closes itself when the run finishes."
Write-Host ""

Start-Process -FilePath "$env:SystemRoot\System32\WindowsSandbox.exe" -ArgumentList $wsbPath

$donePath = Join-Path $outDir 'DONE'
$deadline = (Get-Date).AddMinutes(18)
while (-not (Test-Path $donePath) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 5
}

if (Test-Path $donePath) {
    # Give the VM a moment to release the mapped folder, so a following run can
    # clear it. Bounded: a sandbox that will not close is not worth waiting on.
    $shutBy = (Get-Date).AddSeconds(90)
    while ((Get-Process -Name 'WindowsSandboxServer' -ErrorAction SilentlyContinue) -and (Get-Date) -lt $shutBy) {
        Start-Sleep -Seconds 3
    }

    Write-Host "  Run finished. Result:" -ForegroundColor Green
    Write-Host ""
    Get-Content (Join-Path $outDir 'log.txt') | ForEach-Object { Write-Host "  $_" }
    exit 0
}

Write-Host "  Timed out after 18 minutes. The sandbox may still be running." -ForegroundColor Red
Write-Host "  Partial output, if any, is in $outDir"
exit 1
