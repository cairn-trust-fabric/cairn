# Host-side driver for the Windows Sandbox wizard walk.
#
# WHY PrintWindow AND NOT CopyFromScreen -- this cost a walk once already.
# The sandbox client renders through DirectX. Graphics.CopyFromScreen returns a
# STALE FRAME for it: three captures minutes apart hashed identically while the
# guest was demonstrably live. PrintWindow with PW_RENDERFULLCONTENT (2) asks
# the window to paint itself and gets the real thing. Every capture below is
# timestamped so liveness can be proved across a clock minute rather than
# assumed.
#
# WHY NOT vmrun -- it needs guest credentials. This method needs none.
#
# Coordinates are CLIENT coordinates: exactly what you read off a client-area
# screenshot, no offset arithmetic at the call site.

param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('capture', 'click', 'doubleclick', 'type', 'key', 'crop', 'info')]
    [string]$Action,
    [int]$X = 0,
    [int]$Y = 0,
    [int]$W = 0,
    [int]$H = 0,
    [string]$Text = '',
    [string]$Out = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

if (-not ('Native' -as [type])) {
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Native {
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, IntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr pid);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
}
'@
}

[void][Native]::SetProcessDPIAware()

function Get-SandboxWindow {
    $p = Get-Process -Name 'WindowsSandboxRemoteSession' -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 } |
        Select-Object -First 1
    if (-not $p) { throw 'No WindowsSandboxRemoteSession window. Is the sandbox running?' }
    return $p.MainWindowHandle
}

function Set-Foreground([IntPtr]$h) {
    # SetForegroundWindow alone fails from a background process -- Windows'
    # foreground lock. Attaching this thread's input queue to the target's
    # lifts it for the duration, which is the documented way in.
    [void][Native]::ShowWindow($h, 9)   # SW_RESTORE
    $me = [Native]::GetCurrentThreadId()
    $other = [Native]::GetWindowThreadProcessId($h, [IntPtr]::Zero)
    $attached = $false
    if ($me -ne $other) { $attached = [Native]::AttachThreadInput($me, $other, $true) }
    [void][Native]::BringWindowToTop($h)
    [void][Native]::SetForegroundWindow($h)
    if ($attached) { [void][Native]::AttachThreadInput($me, $other, $false) }
    Start-Sleep -Milliseconds 400
}

function Save-Capture([string]$path) {
    $h = Get-SandboxWindow
    $r = New-Object Native+RECT
    [void][Native]::GetClientRect($h, [ref]$r)
    $w = $r.Right - $r.Left
    $ht = $r.Bottom - $r.Top
    if ($w -le 0 -or $ht -le 0) { throw "Client area is ${w}x${ht}." }

    $bmp = New-Object System.Drawing.Bitmap $w, $ht
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    # 2 = PW_RENDERFULLCONTENT. Without it, DirectX content comes back blank.
    $ok = [Native]::PrintWindow($h, $hdc, 2)
    $g.ReleaseHdc($hdc)
    $g.Dispose()
    if (-not $ok) { $bmp.Dispose(); throw 'PrintWindow returned false.' }

    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $size = "$($bmp.Width)x$($bmp.Height)"
    $bmp.Dispose()

    $hash = (Get-FileHash -Path $path -Algorithm SHA256).Hash.Substring(0, 12)
    # The hash and the clock are printed together so a stale frame is visible
    # rather than inferred: same hash across a minute boundary means the capture
    # path is lying, not that the guest is idle.
    '{0}  {1}  sha {2}  {3}' -f (Get-Date -Format 'HH:mm:ss'), $size, $hash, $path
}

switch ($Action) {
    'info' {
        $h = Get-SandboxWindow
        $r = New-Object Native+RECT
        [void][Native]::GetClientRect($h, [ref]$r)
        "hwnd $h  client $($r.Right - $r.Left)x$($r.Bottom - $r.Top)"
    }
    'capture' {
        if (-not $Out) { throw 'capture needs -Out' }
        Save-Capture $Out
    }
    'crop' {
        if (-not $Out -or -not $Text) { throw 'crop needs -Text (source png) and -Out' }
        $src = [System.Drawing.Image]::FromFile($Text)
        $rect = New-Object System.Drawing.Rectangle $X, $Y, $W, $H
        $dst = New-Object System.Drawing.Bitmap $W, $H
        $g = [System.Drawing.Graphics]::FromImage($dst)
        $g.DrawImage($src, (New-Object System.Drawing.Rectangle 0, 0, $W, $H), $rect, [System.Drawing.GraphicsUnit]::Pixel)
        $g.Dispose()
        $dst.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
        $dst.Dispose()
        $src.Dispose()
        "cropped ${W}x${H} from ($X,$Y) -> $Out"
    }
    { $_ -in 'click', 'doubleclick' } {
        $h = Get-SandboxWindow
        Set-Foreground $h

        # -- THE CHECK THAT WAS MISSING, AND IT COST TWO CLICKS ---------------
        # PrintWindow renders a window even when another window covers it. So a
        # capture looks perfect while the sandbox sits BEHIND the operator's
        # browser -- and mouse_event goes to whatever is physically on top at
        # those screen coordinates, not to the window the screenshot came from.
        # Two clicks meant for Install landed in the operator's Chrome before
        # this check existed.
        #
        # ClientToScreen is correct regardless of focus, which is exactly what
        # made it feel safe. Verify what is actually AT the point instead of
        # trusting the mapping that produced it.
        $pt = New-Object Native+POINT
        $pt.X = $X
        $pt.Y = $Y
        [void][Native]::ClientToScreen($h, [ref]$pt)

        $atPoint = [Native]::WindowFromPoint($pt)
        $rootAtPoint = [Native]::GetAncestor($atPoint, 2)  # GA_ROOT
        if ($rootAtPoint -ne $h) {
            throw ("REFUSED: screen point ($($pt.X),$($pt.Y)) belongs to window $rootAtPoint, not the " +
                   "sandbox ($h). Something is covering it. Nothing was clicked.")
        }
        # Foreground is reported, NOT required, and the distinction matters.
        # WindowFromPoint already proves nothing else can receive this click:
        # the sandbox is physically on top at that pixel. Clicking a visible
        # window that does not have focus is what a person does to focus it, so
        # demanding foreground here would refuse the ordinary case. Typing is
        # different -- keystrokes go to the foreground window wherever the
        # mouse is -- and 'type' still requires it.
        $fg = [Native]::GetForegroundWindow()
        $note = if ($fg -eq $h) { 'foreground' } else { "not foreground (fg $fg), but on top at the point" }

        # -- AND THE CURSOR MUST STILL BE THERE WHEN THE BUTTON GOES DOWN ------
        # mouse_event presses the button wherever the cursor IS, not where
        # SetCursorPos put it. The host has one cursor, shared with the operator's
        # mouse: on the 2.10.14 walk the guest probe (C:\out\probe.txt) showed the
        # pointer sweeping across the guest desktop while an Install click was
        # sent, and the guest's foreground became the desktop -- the click
        # landed, somewhere else. So read the cursor back before pressing, and
        # again after releasing, and say so rather than report a click that may
        # have gone elsewhere.
        $here = { $c = New-Object Native+POINT; [void][Native]::GetCursorPos([ref]$c); $c }
        [void][Native]::SetCursorPos($pt.X, $pt.Y)
        Start-Sleep -Milliseconds 150
        $c = & $here
        if ([math]::Abs($c.X - $pt.X) -gt 1 -or [math]::Abs($c.Y - $pt.Y) -gt 1) {
            throw ("REFUSED: the cursor moved to ($($c.X),$($c.Y)) before the click, away from " +
                   "($($pt.X),$($pt.Y)). Someone else is moving the mouse. Nothing was clicked.")
        }
        $times = if ($Action -eq 'doubleclick') { 2 } else { 1 }
        for ($i = 0; $i -lt $times; $i++) {
            [Native]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)  # LEFTDOWN
            Start-Sleep -Milliseconds 40
            [Native]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)  # LEFTUP
            Start-Sleep -Milliseconds 60
        }
        $c = & $here
        if ([math]::Abs($c.X - $pt.X) -gt 1 -or [math]::Abs($c.Y - $pt.Y) -gt 1) {
            Write-Output ("clicked client ($X,$Y) -> screen ($($pt.X),$($pt.Y))  [$note]  " +
                "BUT the cursor was at ($($c.X),$($c.Y)) by the release: the click may have landed elsewhere. Re-capture.")
            exit 3
        }
        "clicked client ($X,$Y) -> screen ($($pt.X),$($pt.Y))  [$note]"
    }
    { $_ -in 'type', 'key' } {
        # Same reasoning as the click guard: keystrokes go to the FOREGROUND
        # window, so sending them without checking types into whatever the
        # operator happens to have open.
        $h = Get-SandboxWindow
        Set-Foreground $h
        $fg = [Native]::GetForegroundWindow()
        if ($fg -ne $h) {
            throw ("REFUSED: sandbox is not the foreground window (foreground is $fg). Nothing was typed.")
        }
        [System.Windows.Forms.SendKeys]::SendWait($Text)
        if ($Action -eq 'type') { "typed $($Text.Length) char(s)" } else { "sent key $Text" }
    }
}
