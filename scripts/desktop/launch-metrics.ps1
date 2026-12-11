# Launch the CAIRN metrics dashboard — per-asset download counts, views, clones.
#
# Target of the "CAIRN Download Data" desktop shortcut.
#
# ── WHY IT REFRESHES RATHER THAN JUST SERVING ───────────────────────────────
#
# `tools/cairn-metrics/server.js` serves `data/cairn-metrics-latest.json` from
# disk and only refetches when asked with `?refresh=1`. On 2026-09-27 that cache
# was harvested on 3 September — three weeks and four releases stale. A dashboard
# opening on numbers that old is worse than no dashboard, because it looks live.
#
# So this opens the page WITH the refresh parameter.
#
# ── ABOUT THE TOKEN ─────────────────────────────────────────────────────────
#
# Release asset download counts are public and need no credential. GitHub's
# traffic endpoints — views and clones — require push access, so without a token
# those two panels come back empty while downloads still work.
#
# If `gh` is signed in, its token is passed to the child process for this run
# only. It is never written to a file, never printed, and never stored. If `gh`
# is absent or signed out, the dashboard still runs and this says which half you
# are missing rather than leaving you to wonder why a panel is blank.

$ErrorActionPreference = 'Stop'

$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$Server = Join-Path $Root 'tools\cairn-metrics\server.js'
$Port = 4242
$Url = "http://localhost:$Port/?refresh=1"

Set-Location $Root
$Host.UI.RawUI.WindowTitle = 'CAIRN Download Data'

Write-Host ''
Write-Host '  CAIRN — downloads, views and clones' -ForegroundColor Cyan
Write-Host '  -----------------------------------'
Write-Host "  repo   $Root"
Write-Host "  url    $Url"

# Say how old the cached figures are, so a failed refresh is visible rather than
# silently serving history.
$Latest = Join-Path $Root 'data\cairn-metrics-latest.json'
if (Test-Path $Latest) {
    try {
        $h = (Get-Content $Latest -Raw | ConvertFrom-Json).harvested_at
        if ($h) {
            $age = [math]::Round(((Get-Date) - [datetime]$h).TotalDays)
            $colour = if ($age -gt 7) { 'Yellow' } else { 'Gray' }
            Write-Host "  cache  harvested $h  ($age day(s) old)" -ForegroundColor $colour
        }
    }
    catch { Write-Host '  cache  present, but its timestamp could not be read' -ForegroundColor Yellow }
}
else {
    Write-Host '  cache  none yet — the first load fetches from GitHub' -ForegroundColor Yellow
}
Write-Host ''

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host '  Node is not on PATH.' -ForegroundColor Red
    Read-Host '  Press Enter to close'
    exit 1
}
if (-not (Test-Path $Server)) {
    Write-Host "  Metrics server not found at $Server" -ForegroundColor Red
    Read-Host '  Press Enter to close'
    exit 1
}

if (Get-Command gh -ErrorAction SilentlyContinue) {
    $t = (& gh auth token 2>$null)
    if ($LASTEXITCODE -eq 0 -and $t) {
        # GITHUB_TOKEN, not GH_TOKEN, and the reason is load-bearing.
        # fetch-metrics.js resolves the token as
        #     options.token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN
        # and loadEnv() fills GITHUB_TOKEN from the repository .env when it is
        # unset. On 2026-09-27 that .env held a REVOKED token, which therefore
        # beat a perfectly good GH_TOKEN and produced seven 401s and a dashboard
        # of zeros. Setting the higher-precedence name means loadEnv leaves it
        # alone and the live session wins.
        $env:GITHUB_TOKEN = $t.Trim()
        Write-Host '  auth   using your gh session (downloads, views and clones)' -ForegroundColor Green
    }
    else {
        Write-Host '  auth   gh is installed but not signed in — downloads only, no traffic data' -ForegroundColor Yellow
    }
}
else {
    Write-Host '  auth   no gh — downloads only, no traffic data' -ForegroundColor Yellow
}
Write-Host ''

if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
    Write-Host "  Already serving on $Port — opening it rather than starting a second." -ForegroundColor Yellow
    Start-Process $Url
    Write-Host ''
    Read-Host '  Press Enter to close'
    exit 0
}

Start-Job -Name 'CairnMetricsOpen' -ScriptBlock {
    param($u, $p)
    for ($i = 0; $i -lt 40; $i++) {
        if (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) {
            Start-Sleep -Milliseconds 400   # let the first request find a route
            Start-Process $u; return
        }
        Start-Sleep -Milliseconds 250
    }
} -ArgumentList $Url, $Port | Out-Null

Write-Host '  Starting. The browser opens when it is listening.' -ForegroundColor Green
Write-Host '  The first load refetches from GitHub, so give it a few seconds.'
Write-Host '  Ctrl-C here stops the server.'
Write-Host ''

try {
    node $Server
}
finally {
    Remove-Item Env:\GITHUB_TOKEN -ErrorAction SilentlyContinue
    Get-Job -Name 'CairnMetricsOpen' -ErrorAction SilentlyContinue | Remove-Job -Force -ErrorAction SilentlyContinue
    Write-Host ''
    Write-Host '  Metrics server stopped.' -ForegroundColor Cyan
    Read-Host '  Press Enter to close'
}
