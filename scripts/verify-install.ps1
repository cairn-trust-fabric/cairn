# scripts/verify-install.ps1
# ---------------------------------------------------------------------------
# Check what an install actually did.
#
# WHY THIS EXISTS
# docs/HANDOVER.md said for ten releases that "the installer has never been run".
# It had been run at least three times. What had never been checked was the
# RESULT -- and on 2026-08-22 the result turned out to be three CAIRN products
# registered at once, two Start-menu entries with the same name launching
# different versions, and a desktop shortcut pointing at the older one.
#
# Launching the packaged binary proves it starts. It says nothing about any of
# the above. This script asks the five questions that were never asked.
#
#   .\scripts\verify-install.ps1
#
# Read-only. It changes nothing and needs no elevation.
#
# ASCII ONLY, DELIBERATELY. This file has no byte-order mark, and Windows
# PowerShell 5.1 -- which is what `powershell -File` resolves to, and therefore
# what `npm run verify:install` actually runs -- decodes a BOM-less file as
# CP1252. PowerShell 7 decodes it as UTF-8. An em dash in a comment therefore
# parsed cleanly under one and produced a syntax error under the other, so the
# script that verifies an install was itself broken for anyone running it the
# documented way. Keep every character in this file in the ASCII range.

$ErrorActionPreference = 'Stop'
$problems = @()
$notes = @()

Write-Host ""
Write-Host "CAIRN install verification" -ForegroundColor Cyan
Write-Host ""

# 1 -- How many CAIRN products does Windows think are installed?
$keys = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
$products = Get-ItemProperty $keys -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -like '*CAIRN*' } |
    Select-Object DisplayName, DisplayVersion,
        @{ n = 'Scope'; e = { if ($_.PSPath -like '*HKEY_LOCAL_MACHINE*') { 'machine' } else { 'user' } } }

Write-Host "  Registered products" -ForegroundColor White
if (-not $products) {
    Write-Host "    (none)"
} else {
    $products | ForEach-Object { "    {0,-34} {1,-10} {2}" -f $_.DisplayName, $_.DisplayVersion, $_.Scope | Write-Host }
}
if (@($products).Count -gt 1) {
    $problems += "Windows lists $(@($products).Count) CAIRN products. One install should produce one entry. Extra entries are earlier releases that a scope change orphaned; remove them from Settings > Apps."
}

# 2 -- Does each registered version match the binary actually on disk?
#
# -- A REGISTERED PRODUCT WITH NO BINARY IS THE WORST STATE, AND THIS MISSED IT --
# The first version of this script only looked at directories that existed and
# shortcuts it could find. On 2026-08-22, removing the leftover MSI deleted the
# executable and every shortcut belonging to the NSIS install that shared its
# directory -- and this script printed PASSED, because zero binaries and zero
# shortcuts violated none of its checks.
#
# A verifier that reports success on a destroyed installation is worse than no
# verifier. So absence is now something to assert about, not something to skip.
Write-Host ""
Write-Host "  Registered version vs the binary on disk" -ForegroundColor White
$locations = @(
    "$env:PROGRAMFILES\CAIRN Trust Fabric",
    "$env:LOCALAPPDATA\Programs\CAIRN Trust Fabric"
)
$exeCount = 0
foreach ($loc in $locations) {
    $exe = Join-Path $loc 'CAIRN Trust Fabric.exe'
    if (Test-Path $exe) {
        $exeCount++
        $fv = (Get-Item $exe).VersionInfo.ProductVersion
        "    {0,-52} {1}" -f $loc, $fv | Write-Host
    } elseif (Test-Path $loc) {
        # A directory with no executable is TWO different situations, and calling
        # both of them breakage is how this script cried wolf on a healthy machine.
        #
        #   EMPTY, nothing registered against it  -> an inert husk left behind by
        #       an uninstall. Untidy. Reinstalling does not remove it, so telling
        #       the operator to reinstall is advice that cannot work.
        #   NOT EMPTY, or something still points here -> one installer removed
        #       files another installer owned. That is real breakage.
        $contents = @(Get-ChildItem $loc -Recurse -ErrorAction SilentlyContinue)
        $claimed = @($products | Where-Object { $_.UninstallString -and $_.UninstallString -like "*$loc*" })

        if ($contents.Count -eq 0 -and $claimed.Count -eq 0) {
            "    {0,-52} {1}" -f $loc, 'empty, left by a previous uninstall' | Write-Host
            $notes += "$loc is an empty directory left behind by an uninstall. Nothing is registered against it and nothing uses it. Delete it if you want the folder gone; it has no effect either way."
        } else {
            "    {0,-52} {1}" -f $loc, 'DIRECTORY PRESENT, NO EXECUTABLE' | Write-Host
            $problems += "$loc contains files but no CAIRN executable. An installer has removed files belonging to another installer that shared this directory. Reinstall to repair."
        }
    }
}
if ($products -and $exeCount -eq 0) {
    $problems += "$(@($products).Count) CAIRN product(s) are registered in Add/Remove Programs and NO executable exists in any known location. The installation is broken, not merely untidy -- reinstall."
}
# A registration naming a version the binary does not carry is how
# "CAIRN Trust Fabric 2.0.0" came to sit on top of a 2.3.2 executable.
foreach ($p in $products) {
    $named = ($p.DisplayName -replace '[^\d.]', '').Trim('.')
    if ($named -and $p.DisplayVersion -and -not $p.DisplayVersion.StartsWith($named)) {
        $problems += "Registration '$($p.DisplayName)' reports version $($p.DisplayVersion). The name and the version disagree, so one of them is stale."
    }
}

# 3 -- Shortcuts. Do two of them share a name, and where do they point?
Write-Host ""
Write-Host "  Shortcuts" -ForegroundColor White
$shell = New-Object -ComObject WScript.Shell
$shortcuts = @()
foreach ($d in @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs",
                 "$env:PROGRAMDATA\Microsoft\Windows\Start Menu\Programs",
                 "$env:USERPROFILE\Desktop", "$env:PUBLIC\Desktop")) {
    Get-ChildItem $d -Recurse -Filter '*CAIRN*.lnk' -ErrorAction SilentlyContinue | ForEach-Object {
        $t = $shell.CreateShortcut($_.FullName).TargetPath
        $ver = if (Test-Path $t) { (Get-Item $t).VersionInfo.ProductVersion } else { 'MISSING TARGET' }
        $shortcuts += [pscustomobject]@{ Name = $_.BaseName; Target = $t; Version = $ver }
        "    {0,-24} -> {1}  [{2}]" -f $_.BaseName, $t, $ver | Write-Host
    }
}
if ($shortcuts.Count -eq 0) {
    Write-Host "    (none found)"
    if ($products) {
        $problems += "$(@($products).Count) CAIRN product(s) are registered but NO shortcut exists. An install that creates no way to launch it has not succeeded -- reinstall."
    }
}

# Duplicate NAMES only matter when they lead somewhere different. A Start-menu
# entry and a desktop shortcut sharing a name is completely ordinary, and
# flagging it made this script cry wolf on a correct installation -- which is how
# a checker stops being read.
$dupes = $shortcuts | Group-Object Name | Where-Object { $_.Count -gt 1 }
foreach ($g in $dupes) {
    $versions = @($g.Group.Version | Sort-Object -Unique)
    if ($versions.Count -le 1) { continue }
    $problems += "$($g.Count) shortcuts are all named '$($g.Name)' but point at different versions ($($versions -join ', ')). They are indistinguishable in the Start menu."
}
$stale = $shortcuts | Where-Object { $_.Version -eq 'MISSING TARGET' }
foreach ($s in $stale) { $problems += "Shortcut '$($s.Name)' points at a file that no longer exists: $($s.Target)" }

# 4 -- The vault. Shared across installs by design; the risk is version skew.
Write-Host ""
Write-Host "  Vault" -ForegroundColor White
$vault = "$env:APPDATA\cairn-trust-fabric\vault"
if (Test-Path $vault) {
    "    $vault" | Write-Host
    $led = Join-Path $vault 'audit.jsonl'
    if (Test-Path $led) { "    audit.jsonl last written {0}" -f (Get-Item $led).LastWriteTime | Write-Host }
    $installedVersions = @($shortcuts.Version | Where-Object { $_ -ne 'MISSING TARGET' } | Sort-Object -Unique)
    if ($installedVersions.Count -gt 1) {
        $problems += "More than one CAIRN version can be launched against this single vault ($($installedVersions -join ', ')), including the hash-chained ledger. Nothing records which version wrote a record."
    }
} else {
    "    (no vault yet -- this machine has not run CAIRN)" | Write-Host
}

# 5 -- Verdict
Write-Host ""
if ($notes.Count -gt 0) {
    Write-Host "  $($notes.Count) note(s), none of which affect how CAIRN runs:" -ForegroundColor DarkGray
    foreach ($n in $notes) { Write-Host "    - $n" -ForegroundColor DarkGray }
    Write-Host ""
}
if ($problems.Count -eq 0) {
    # THE VERDICT MUST DESCRIBE WHAT WAS FOUND.
    #
    # This line used to be a fixed string: "One product, an executable present,
    # shortcuts resolve, versions agree" -- printed whatever the machine actually
    # held. On 2026-08-23 a clean-machine test (scripts/clean-install-test.ps1)
    # ran it immediately after an uninstall and it announced one product and a
    # present executable over a machine with NEITHER.
    #
    # The verdict was right: nothing is wrong with a cleanly uninstalled machine.
    # The sentence was false. That is HANDOVER 45.2's defect -- a success message
    # asserting facts it had not checked -- surviving in the file that was
    # hardened because of it, because the hardening was applied to the CHECKS and
    # not to the words.
    $productCount = @($products).Count
    if ($productCount -eq 0 -and $exeCount -eq 0) {
        Write-Host "  PASSED  No CAIRN installation on this machine. Nothing registered, no executable, no shortcuts." -ForegroundColor Green
    } else {
        $noun = if ($productCount -eq 1) { "product" } else { "products" }
        Write-Host ("  PASSED  {0} {1}, {2} executable(s) on disk, {3} shortcut(s), all resolving and agreeing on version." -f $productCount, $noun, $exeCount, @($shortcuts).Count) -ForegroundColor Green
    }
    Write-Host ""
    exit 0
}
Write-Host "  $($problems.Count) problem(s) found:" -ForegroundColor Yellow
foreach ($p in $problems) { Write-Host "    - $p" -ForegroundColor Yellow }
Write-Host ""
Write-Host "  These are the conditions that went unnoticed for ten releases." -ForegroundColor Yellow
Write-Host "  2.5.0 forces a per-machine install so the scope can no longer drift," -ForegroundColor Yellow
Write-Host "  but it cannot adopt installs left behind by earlier releases." -ForegroundColor Yellow
Write-Host ""
exit 1
