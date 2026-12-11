#Requires -Version 5.1
<#
    system_monitor.ps1
    ------------------
    A SAMPLER, not a daemon. It takes one reading, decides whether anything is
    worth saying, prints a single JSON object, and exits. Recurrence is the
    scheduler's job (schedule_task), not an infinite loop in here.

    WHY IT EMITS JSON RATHER THAN A REPORT
    The previous version printed prose. Prose has to be interpreted by a language
    model before anyone can act on it, and a model handed prose it did not receive
    will reconstruct it — which is exactly how a monitoring summary reached the
    operator containing "[CPU usage value]" where a number should have been. A
    JSON object with an explicit `alerts` array removes the interpretation step:
    the script decides what is significant, because the script is the thing with
    the thresholds and the history.

    WHY IT KEEPS STATE
    "Precision" means telling the operator what CHANGED. Without a watermark, a
    crash that happened once is re-reported every five minutes until it falls out
    of the 24-hour window, and the operator learns to ignore the alerts — at which
    point the monitor is worse than nothing, because it is trusted and mute.
    State lives in a single JSON file beside the script's own vault.

    OUTPUT CONTRACT (consumed by tools/scheduler.js deriveAlerts)
        {
          "collectedAt": "<ISO8601>",
          "sampled":  { "cpuPercent": <n|null>, "ramPercent": <n|null>, ... },
          "unavailable": [ { "metric": "...", "reason": "..." } ],
          "alerts": [ { "level": "INFO|WARN|CRITICAL", "title": "...", "body": "..." } ]
        }

    A metric that could not be read goes in `unavailable` with a reason. It NEVER
    appears in `sampled` as 0, because a counter that failed to read and a CPU
    genuinely at 0% are different facts and one of them is alarming.
#>

[CmdletBinding()]
param(
    # Sustained-load threshold. A single spike is not an incident; the point of
    # sampling repeatedly below is to avoid alerting on one.
    [int]$CpuPercentThreshold = 85,
    [int]$RamPercentThreshold = 90,
    [int]$DiskFreePercentFloor = 10,

    # CPU is sampled this many times and averaged. One Get-Counter reading is
    # noise — it catches whatever happened to be running for that instant, which
    # on a desktop is frequently the sampler itself.
    [int]$CpuSamples = 5,

    [string]$StatePath = (Join-Path $env:APPDATA 'cairn-trust-fabric\vault\monitor_state.json')
)

$ErrorActionPreference = 'Stop'

$result = [ordered]@{
    collectedAt = (Get-Date).ToString('o')
    sampled     = [ordered]@{}
    unavailable = @()
    alerts      = @()
}

function Add-Unavailable {
    param([string]$Metric, [string]$Reason)
    $result.unavailable += [ordered]@{ metric = $Metric; reason = $Reason }
}

function Add-Alert {
    param([string]$Level, [string]$Title, [string]$Body)
    $result.alerts += [ordered]@{ level = $Level; title = $Title; body = $Body }
}

# ── State ─────────────────────────────────────────────────────────────────────
# Read first, write once at the end. If the read fails we start from empty rather
# than aborting: losing the watermark means some duplicate alerts, which is a far
# better failure than the monitor refusing to run.
$state = [ordered]@{
    lastCrashRecordId = 0
    lastDownloadTicks = 0
    lastRunAt         = $null
}
try {
    if (Test-Path -LiteralPath $StatePath) {
        $loaded = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
        foreach ($k in @('lastCrashRecordId', 'lastDownloadTicks', 'lastRunAt')) {
            if ($null -ne $loaded.$k) { $state[$k] = $loaded.$k }
        }
    }
} catch {
    Add-Unavailable -Metric 'state' -Reason "could not read $StatePath ($($_.Exception.Message)); duplicate alerts are possible this run"
}

$firstRun = ($null -eq $state.lastRunAt)

# ── CPU ───────────────────────────────────────────────────────────────────────
try {
    $samples = @()
    for ($i = 0; $i -lt $CpuSamples; $i++) {
        $c = Get-Counter '\Processor(_Total)\% Processor Time' -ErrorAction Stop
        $samples += [double]$c.CounterSamples[0].CookedValue
        if ($i -lt ($CpuSamples - 1)) { Start-Sleep -Milliseconds 400 }
    }
    $cpuAvg = [math]::Round(($samples | Measure-Object -Average).Average, 1)
    $result.sampled.cpuPercent = $cpuAvg
    $result.sampled.cpuSamples = $CpuSamples

    if ($cpuAvg -ge $CpuPercentThreshold) {
        # Name the processes, because "CPU is high" is not actionable and the
        # operator's next question is always "doing what?".
        $top = Get-Process | Sort-Object CPU -Descending |
               Select-Object -First 3 |
               ForEach-Object { "$($_.ProcessName) (CPU time $([math]::Round($_.CPU,0))s)" }
        Add-Alert -Level 'WARN' `
                  -Title "CPU sustained at $cpuAvg% across $CpuSamples samples" `
                  -Body ("Top processes by accumulated CPU time:`n" + ($top -join "`n"))
    }
} catch {
    Add-Unavailable -Metric 'cpuPercent' -Reason $_.Exception.Message
}

# ── Memory ────────────────────────────────────────────────────────────────────
try {
    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
    $totalKb = [double]$os.TotalVisibleMemorySize
    $freeKb  = [double]$os.FreePhysicalMemory
    if ($totalKb -gt 0) {
        $usedPct = [math]::Round((($totalKb - $freeKb) / $totalKb) * 100, 1)
        $result.sampled.ramPercent = $usedPct
        $result.sampled.ramFreeGb  = [math]::Round($freeKb / 1MB, 2)

        if ($usedPct -ge $RamPercentThreshold) {
            Add-Alert -Level 'WARN' `
                      -Title "Memory at $usedPct% used" `
                      -Body "$([math]::Round($freeKb / 1MB, 2)) GB physical memory free."
        }
    } else {
        Add-Unavailable -Metric 'ramPercent' -Reason 'TotalVisibleMemorySize reported as 0'
    }
} catch {
    Add-Unavailable -Metric 'ramPercent' -Reason $_.Exception.Message
}

# ── Disk ──────────────────────────────────────────────────────────────────────
try {
    $volumes = Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction Stop
    $disks = @()
    foreach ($v in $volumes) {
        if ([double]$v.Size -le 0) { continue }
        $freePct = [math]::Round(([double]$v.FreeSpace / [double]$v.Size) * 100, 1)
        $disks += [ordered]@{
            drive       = $v.DeviceID
            freePercent = $freePct
            freeGb      = [math]::Round([double]$v.FreeSpace / 1GB, 1)
        }
        if ($freePct -le $DiskFreePercentFloor) {
            Add-Alert -Level 'CRITICAL' `
                      -Title "Drive $($v.DeviceID) has $freePct% free" `
                      -Body "$([math]::Round([double]$v.FreeSpace / 1GB, 1)) GB remaining of $([math]::Round([double]$v.Size / 1GB, 1)) GB."
        }
    }
    $result.sampled.disks = $disks
} catch {
    Add-Unavailable -Metric 'disks' -Reason $_.Exception.Message
}

# ── Application crashes ───────────────────────────────────────────────────────
# Watermarked on RecordId, not on a time window. A 24-hour window re-reports the
# same crash on every run; RecordId is monotonic per log, so "greater than the
# last one I reported" means "genuinely new" and nothing is announced twice.
try {
    $filter = @{ LogName = 'Application'; ProviderName = 'Application Error'; StartTime = (Get-Date).AddDays(-1) }
    $events = @(Get-WinEvent -FilterHashtable $filter -MaxEvents 50 -ErrorAction Stop)

    $newEvents = @($events | Where-Object { [int64]$_.RecordId -gt [int64]$state.lastCrashRecordId })
    $result.sampled.crashesSinceLastRun = $newEvents.Count

    if ($events.Count -gt 0) {
        $state.lastCrashRecordId = ([int64](($events | Measure-Object -Property RecordId -Maximum).Maximum))
    }

    # On a first run everything looks new. Reporting a day of history as though it
    # just happened would be a false alarm on the monitor's own installation.
    if ($newEvents.Count -gt 0 -and -not $firstRun) {
        $summary = $newEvents |
            Select-Object -First 5 |
            ForEach-Object {
                $app = ($_.Properties[0].Value)
                "$($_.TimeCreated.ToString('HH:mm:ss'))  $app"
            }
        Add-Alert -Level 'WARN' `
                  -Title "$($newEvents.Count) application crash$(if ($newEvents.Count -ne 1) {'es'}) since the last check" `
                  -Body ($summary -join "`n")
    }
} catch [System.Diagnostics.Eventing.Reader.EventLogNotFoundException] {
    Add-Unavailable -Metric 'crashes' -Reason 'Application event log not found'
} catch {
    # "No events were found" is a normal, healthy result and must not be reported
    # as an inability to check — that would put a permanent false warning on a
    # machine that simply is not crashing.
    if ($_.Exception.Message -match 'No events were found') {
        $result.sampled.crashesSinceLastRun = 0
    } else {
        Add-Unavailable -Metric 'crashes' -Reason $_.Exception.Message
    }
}

# ── New downloads ─────────────────────────────────────────────────────────────
try {
    $downloads = Join-Path $env:USERPROFILE 'Downloads'
    if (Test-Path -LiteralPath $downloads) {
        $since = [datetime]::FromFileTimeUtc([int64]$state.lastDownloadTicks)
        $files = @(Get-ChildItem -LiteralPath $downloads -File -ErrorAction Stop |
                   Where-Object { $_.CreationTimeUtc -gt $since })

        $result.sampled.newDownloads = $files.Count
        $latest = Get-ChildItem -LiteralPath $downloads -File -ErrorAction SilentlyContinue |
                  Sort-Object CreationTimeUtc -Descending | Select-Object -First 1
        if ($latest) { $state.lastDownloadTicks = $latest.CreationTimeUtc.ToFileTimeUtc() }

        if ($files.Count -gt 0 -and -not $firstRun) {
            $names = $files | Select-Object -First 10 |
                     ForEach-Object { "$($_.Name)  ($([math]::Round($_.Length / 1MB, 2)) MB)" }
            Add-Alert -Level 'INFO' `
                      -Title "$($files.Count) new file$(if ($files.Count -ne 1) {'s'}) in Downloads" `
                      -Body ($names -join "`n")
        }
    } else {
        Add-Unavailable -Metric 'newDownloads' -Reason "no Downloads folder at $downloads"
    }
} catch {
    Add-Unavailable -Metric 'newDownloads' -Reason $_.Exception.Message
}

# ── Persist state ─────────────────────────────────────────────────────────────
$state.lastRunAt = (Get-Date).ToString('o')
try {
    $dir = Split-Path -Parent $StatePath
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    ($state | ConvertTo-Json -Depth 5) | Set-Content -LiteralPath $StatePath -Encoding UTF8
} catch {
    Add-Unavailable -Metric 'state' -Reason "could not write $StatePath ($($_.Exception.Message)); alerts may repeat"
}

# A metric that could not be read is itself worth one alert, once. A monitor with
# a blind spot the operator does not know about is the failure this whole file is
# written against.
if ($result.unavailable.Count -gt 0 -and -not $firstRun) {
    $lines = $result.unavailable | ForEach-Object { "$($_.metric): $($_.reason)" }
    Add-Alert -Level 'WARN' `
              -Title "$($result.unavailable.Count) metric$(if ($result.unavailable.Count -ne 1) {'s'}) could not be read" `
              -Body (($lines -join "`n") + "`n`nThese are NOT being monitored until this is resolved.")
}

# Single JSON object on stdout. Nothing else is printed, so the scheduler can
# parse it without stripping banner text.
$result | ConvertTo-Json -Depth 6 -Compress
exit 0
