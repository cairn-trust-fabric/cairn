# Launch the CAIRN Licence Minter console.
#
# Target of the "CAIRN Licence Minter" desktop shortcut.
#
# ── WHY THIS IS A SCRIPT AND NOT A SHORTCUT STRAIGHT TO NODE ────────────────
#
# Three things have to be true before the minter is useful, and a bare shortcut
# checks none of them:
#
#   1. The working directory must be the repository root, because the minter
#      resolves its key as `./ISSUER-PRIVATE-KEY.pem` — a shortcut launched from
#      the Desktop would look for the key on the Desktop.
#   2. Starting a SECOND minter on a port the first already holds produces a
#      confusing crash. If 7801 is already serving, this opens the browser at it
#      and says so.
#   3. The key's absence should be one clear sentence, not a stack trace.
#
# The window stays open: the minter logs what it issues, and Ctrl-C is how you
# stop it.

$ErrorActionPreference = 'Stop'

$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$Minter = Join-Path $Root 'tools\licence-minter\cairn-licence-minter.mjs'
$Port = 7801
$Url = "http://127.0.0.1:$Port"

Set-Location $Root
$Host.UI.RawUI.WindowTitle = 'CAIRN Licence Minter'

Write-Host ''
Write-Host '  CAIRN Licence Minter' -ForegroundColor Cyan
Write-Host '  --------------------'
Write-Host "  repo   $Root"
Write-Host "  url    $Url"
Write-Host ''

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host '  Node is not on PATH. The minter needs Node 18+.' -ForegroundColor Red
    Read-Host '  Press Enter to close'
    exit 1
}

if (-not (Test-Path $Minter)) {
    Write-Host "  Minter not found at $Minter" -ForegroundColor Red
    Read-Host '  Press Enter to close'
    exit 1
}

# The key is the one secret whose loss cannot be repaired, so say plainly when it
# is missing rather than letting the minter fail on a file read.
$Key = Join-Path $Root 'ISSUER-PRIVATE-KEY.pem'
if (-not (Test-Path $Key)) {
    Write-Host '  ISSUER-PRIVATE-KEY.pem is not in the repository root.' -ForegroundColor Yellow
    Write-Host '  The minter cannot sign without it. Point it elsewhere with:'
    Write-Host "     node tools\licence-minter\cairn-licence-minter.mjs --serve --key <path>"
    Write-Host ''
    Read-Host '  Press Enter to close'
    exit 1
}

if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
    Write-Host "  Something is already serving on $Port — opening it rather than starting a second." -ForegroundColor Yellow
    Start-Process $Url
    Write-Host ''
    Read-Host '  Press Enter to close'
    exit 0
}

Start-Job -Name 'CairnMinterOpen' -ScriptBlock {
    param($u, $p)
    # Wait for the listener rather than sleeping a guessed interval.
    for ($i = 0; $i -lt 40; $i++) {
        if (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) {
            Start-Process $u; return
        }
        Start-Sleep -Milliseconds 250
    }
} -ArgumentList $Url, $Port | Out-Null

Write-Host '  Starting. The browser opens when it is listening.' -ForegroundColor Green
Write-Host '  Ctrl-C here stops the minter.'
Write-Host ''

try {
    node $Minter --serve --port $Port
}
finally {
    Get-Job -Name 'CairnMinterOpen' -ErrorAction SilentlyContinue | Remove-Job -Force -ErrorAction SilentlyContinue
    Write-Host ''
    Write-Host '  Minter stopped.' -ForegroundColor Cyan
    Read-Host '  Press Enter to close'
}
