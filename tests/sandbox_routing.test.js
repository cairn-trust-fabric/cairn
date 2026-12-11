/**
 * tests/sandbox_routing.test.js
 * ------------------------------
 * Which sandbox does a PowerShell script go to, and why?
 *
 * WHAT HAPPENED, 2026-08-13. The operator asked for a Downloads-folder monitor,
 * got `static_only` with "Docker is not available on this host", and asked the
 * obvious question: *why are you attempting to use docker for a windows
 * PowerShell script? you should use the windows VM sandbox*. They were right,
 * and Windows Sandbox was ENABLED on that machine at the time
 * (Containers-DisposableClientVM InstallState 1) with WindowsSandbox.exe present.
 *
 * The cause was the gate. Escalation required `detectWindowsOnlySurface()` to
 * match, and their script matched nothing — it uses
 * `Add-Type -AssemblyName System.Windows.Forms` and
 * `[System.Windows.Forms.MessageBox]::Show`, which exist on Windows and nowhere
 * else, and neither was in the list.
 *
 * Adding WinForms to the list would have fixed that script and left the shape
 * intact: a heuristic that must enumerate every Windows-only API, failing
 * silently into the wrong sandbox each time it misses one. So the preference is
 * inverted instead — the list can only ever be a LOWER BOUND on
 * Windows-specificity, and a lower bound is not a gate.
 *
 * Pure tests. The whole decision is code text plus one availability fact, so it
 * is answerable without a machine that can boot a VM — which §9 lesson 4 records
 * as the difference between testing the code and testing the machine.
 */

import { detectWindowsOnlySurface, chooseSandboxForPowerShell } from '../src/utils/sandbox.js';

// The operator's own script, as CAIRN generated it.
const DOWNLOADS_MONITOR = `$lastRun = $null
if (-not (Test-Path -Path $env:USERPROFILE\\Downloads\\monitor_last_run.txt)) {
    New-Item -Path $env:USERPROFILE\\Downloads\\monitor_last_run.txt -ItemType File | Out-Null
    Set-Content -Path $env:USERPROFILE\\Downloads\\monitor_last_run.txt -Value (Get-Date).ToString()
}
$lastRun = Get-Content -Path $env:USERPROFILE\\Downloads\\monitor_last_run.txt
$newFiles = Get-ChildItem -Path $env:USERPROFILE\\Downloads | Where-Object { $_.CreationTime -gt [datetime]$lastRun }
if ($newFiles.Count -gt 0) {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show("New files detected in Downloads folder")
}`;

// Nothing here is Windows-specific: it would run identically under pwsh on Linux.
const PORTABLE = `$total = 0
foreach ($i in 1..10) { $total += $i }
Write-Output "Total: $total"`;

describe('an available Windows Sandbox is always the right target for PowerShell', () => {
    test("the operator's script goes to Windows Sandbox, not Docker", () => {
        const route = chooseSandboxForPowerShell(DOWNLOADS_MONITOR, { windowsSandboxAvailable: true });
        expect(route.target).toBe('windows_sandbox');
    });

    test('so does a script with NO Windows-only construct at all', () => {
        // The property, stated directly: with the VM available the decision does
        // not depend on the pattern list, so the list being incomplete cannot
        // send a Windows script to a Linux container. A real Windows VM verifies
        // everything a pwsh container can and the Windows API surface as well, so
        // it is never the worse choice.
        expect(detectWindowsOnlySurface(PORTABLE)).toEqual([]);
        expect(chooseSandboxForPowerShell(PORTABLE, { windowsSandboxAvailable: true }).target).toBe(
            'windows_sandbox',
        );
    });
});

describe('without Windows Sandbox, the list decides whether a container may be tried', () => {
    test('Windows-only code still escalates, so the outcome names both closed doors', () => {
        // Deliberately NOT short-circuited to "no sandbox". Routing through the
        // VM attempt is what produces composeWindowsEscalationReason's message,
        // which carries "This is NOT evidence the script is faulty" — a clause
        // §14 requires to be asserted present rather than trusted to survive.
        const route = chooseSandboxForPowerShell(DOWNLOADS_MONITOR, { windowsSandboxAvailable: false });
        expect(route.target).toBe('windows_sandbox');
        expect(route.hits.length).toBeGreaterThan(0);
    });

    test('portable code falls to a container, and the reason admits the limit', () => {
        const route = chooseSandboxForPowerShell(PORTABLE, { windowsSandboxAvailable: false });
        expect(route.target).toBe('container');
        // The honesty that makes this branch acceptable: it says the detection is
        // a lower bound rather than implying the script was proven portable.
        expect(route.reason).toMatch(/lower bound/i);
    });
});

describe('the Windows-only surface list covers what it missed', () => {
    test("the operator's script is detected now", () => {
        const hits = detectWindowsOnlySurface(DOWNLOADS_MONITOR);
        // It matched ZERO patterns before 2026-08-13. This is the regression
        // guard for the fallback path — routing no longer depends on it, but a
        // miss here still means an environmental failure reported as a defect in
        // the operator's code.
        expect(hits.length).toBeGreaterThan(0);
        expect(hits.join(' ')).toMatch(/Windows\\\.Forms/);
    });

    test.each([
        ['WinForms', 'Add-Type -AssemblyName System.Windows.Forms'],
        ['COM automation', '$s = New-Object -ComObject WScript.Shell'],
        ['service control', 'Restart-Service -Name Spooler'],
        ['registry provider', 'Get-ItemProperty -Path HKLM:\\SOFTWARE\\Microsoft'],
        ['network adapters', 'Get-NetAdapter | Select-Object Name'],
        ['storage', 'Get-Volume -DriveLetter C'],
        ['toast notifications', 'New-BurntToastNotification -Text "hi"'],
        ['Windows env paths', 'Get-ChildItem -Path $env:LOCALAPPDATA'],
        ['scheduled tasks', 'Register-ScheduledTask -TaskName x'],
    ])('%s is Windows-only', (_label, code) => {
        expect(detectWindowsOnlySurface(code).length).toBeGreaterThan(0);
    });

    test.each([
        ['arithmetic', '$x = 1 + 1; Write-Output $x'],
        ['loops', 'foreach ($i in 1..10) { Write-Output $i }'],
        ['string work', '$s = "abc".ToUpper(); Write-Output $s'],
        ['relative paths', 'Get-Content ./data.txt | Measure-Object -Line'],
    ])('%s is not', (_label, code) => {
        // The negatives matter as much as the positives. A list greedy enough to
        // match everything would send every script to a VM that takes minutes to
        // boot and allows one instance at a time.
        expect(detectWindowsOnlySurface(code)).toEqual([]);
    });
});
