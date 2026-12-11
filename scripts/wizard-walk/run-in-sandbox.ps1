# Runs inside Windows Sandbox at logon. It does as little as possible on
# purpose: the whole value of this test is that a PERSON walks the screens, so
# anything automated here is a screen nobody looked at.
#
# It records the clean-machine baseline, then launches the installer with NO
# /S flag so the NSIS UI appears and the host driver can click through it.

$ErrorActionPreference = 'Continue'
Start-Transcript -Path 'C:\out\transcript.txt' -Force | Out-Null

function Note($m) {
    $line = ('{0:HH:mm:ss}  {1}' -f (Get-Date), $m)
    Write-Host $line
    Add-Content -Path 'C:\out\log.txt' -Value $line
}

# The evidence file carries its own conditions, so no result from it is quoted
# without them. See README.md "The sandbox is not a baseline".
Note '=== LIMITS: no internet access (no egress), no GPU, 8 GB. NOT representative of a'
Note '    machine that runs CAIRN: evidence of what screens say and whether flows complete'
Note '    under these conditions only; never capability, performance, downloads or hardware. ==='
Note '=== clean machine, before install ==='
Note ('ProgramFiles CAIRN dir exists : ' + (Test-Path 'C:\Program Files\CAIRN Trust Fabric'))
Note ('AppData CAIRN dir exists      : ' + (Test-Path "$env:APPDATA\cairn-trust-fabric"))
Note ('network reachable             : ' + (Test-Connection -ComputerName '1.1.1.1' -Count 1 -Quiet -ErrorAction SilentlyContinue))

$exe = Get-ChildItem 'C:\dist' -Filter 'CAIRN-Trust-Fabric-Setup-*.exe' | Select-Object -First 1
if (-not $exe) { Note 'NO INSTALLER FOUND IN C:\dist'; Stop-Transcript | Out-Null; return }
Note ('installer                     : ' + $exe.Name + '  ' + [math]::Round($exe.Length / 1MB, 1) + ' MB')

# Copy it local first. Running straight off the read-only mapped folder is not
# what a downloader does, and NSIS writes its uninstaller beside itself.
Copy-Item $exe.FullName 'C:\Users\WDAGUtilityAccount\Desktop\' -Force
$local = Join-Path 'C:\Users\WDAGUtilityAccount\Desktop' $exe.Name
Note ('copied to desktop             : ' + (Test-Path $local))

Note ''
Note '=== launching the installer WITH ITS UI (no /S) ==='
Note 'From here the host drives it: PrintWindow to see, SetCursorPos+mouse_event to click.'
Start-Process -FilePath $local

# Keep the logon shell alive so the transcript stays open and C:\out stays
# writable for the screens that follow.
#
# ── AND OBSERVE, WITHOUT DRIVING (added 2026-09-29) ─────────────────────────
# The 2.10.13 walk's Launch button seemed to need two clicks, and the host's
# captures could not say whether the first click was lost or the frame was
# stale. This writes what the GUEST saw to C:\out\probe.txt, one line whenever
# it changes: the foreground window, the start time of every CAIRN process, and
# the guest's pointer. A relaunch is a new start time, whatever the capture
# shows. It clicks nothing. Sampled every 500 ms, so a pointer that moves and
# clicks inside one sample is not seen; it narrows the question, not closes it.
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Fg {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [StructLayout(LayoutKind.Sequential)] public struct P { public int X; public int Y; }
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out P p);
}
'@
$last = ''
while ($true) {
    try {
        $h = [Fg]::GetForegroundWindow()
        $sb = New-Object System.Text.StringBuilder 256
        [void][Fg]::GetWindowText($h, $sb, 256)
        $fgPid = [uint32]0
        [void][Fg]::GetWindowThreadProcessId($h, [ref]$fgPid)
        $fgName = (Get-Process -Id $fgPid -ErrorAction SilentlyContinue).ProcessName
        $cairn = Get-Process -Name 'CAIRN Trust Fabric' -ErrorAction SilentlyContinue |
            Sort-Object StartTime | ForEach-Object { '{0}@{1:HH:mm:ss}' -f $_.Id, $_.StartTime }
        # The GUEST's pointer. A host click lands where this is, not where the
        # host cursor is, if the guest has not caught up with the move yet.
        $p = New-Object Fg+P
        [void][Fg]::GetCursorPos([ref]$p)
        $now = "fg=[$fgName $fgPid '$($sb.ToString())'] cairn=[$($cairn -join ' ')] ptr=$($p.X),$($p.Y)"
        if ($now -ne $last) {
            Add-Content -Path 'C:\out\probe.txt' -Value ('{0:HH:mm:ss.fff}  {1}' -f (Get-Date), $now)
            $last = $now
        }
    } catch {
        Add-Content -Path 'C:\out\probe.txt' -Value ('{0:HH:mm:ss.fff}  probe error: {1}' -f (Get-Date), $_.Exception.Message)
    }
    Start-Sleep -Milliseconds 500
}
