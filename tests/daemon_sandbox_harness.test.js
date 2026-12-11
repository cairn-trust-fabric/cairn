/**
 * tests/daemon_sandbox_harness.test.js
 * -------------------------------------
 * Tests for continuous monitoring / daemon loop detection and sandbox harness handling.
 */

import { detectDaemonLoop } from '../src/utils/windowsSandbox.js';
import { chooseSandboxForPowerShell } from '../src/utils/sandbox.js';
import { GRADE } from '../src/forge/assuranceGrades.js';

describe('Daemon loop detection across runtimes', () => {
    test('detects PowerShell while($true) continuous loops', () => {
        const psCode = `
$downloads = 'C:\\Users\\alex\\Downloads'
while ($true) {
    Start-Sleep -Seconds 300
    Get-ChildItem $downloads
}
`;
        const res = detectDaemonLoop(psCode, 'powershell');
        expect(res.isDaemon).toBe(true);
        expect(res.hits.length).toBeGreaterThan(0);
    });

    test('detects PowerShell do-while continuous loops and FileSystemWatcher', () => {
        const watcherCode = `
$watcher = New-Object System.IO.FileSystemWatcher
$watcher.Path = 'C:\\Downloads'
Register-ObjectEvent $watcher 'Created' -Action { Write-Host 'New file' }
while (1) { Start-Sleep -Seconds 10 }
`;
        const res = detectDaemonLoop(watcherCode, 'powershell');
        expect(res.isDaemon).toBe(true);
    });

    test('single-pass sampler is NOT flagged as a daemon', () => {
        const samplerCode = `
$downloads = 'C:\\Users\\alex\\Downloads'
$recent = Get-ChildItem $downloads | Where-Object { $_.CreationTime -gt (Get-Date).AddMinutes(-5) }
if ($recent) {
    [System.Windows.Forms.MessageBox]::Show("New files found: $($recent.Count)")
}
exit 0
`;
        const res = detectDaemonLoop(samplerCode, 'powershell');
        expect(res.isDaemon).toBe(false);
        expect(res.hits.length).toBe(0);
    });

    test('detects Python continuous loops', () => {
        const pyDaemon = `
import time
while True:
    print("polling...")
    time.sleep(30)
`;
        const res = detectDaemonLoop(pyDaemon, 'python');
        expect(res.isDaemon).toBe(true);
    });

    test('detects JavaScript continuous loops and setInterval', () => {
        const jsDaemon = `
setInterval(() => {
    console.log("heartbeat");
}, 5000);
`;
        const res = detectDaemonLoop(jsDaemon, 'javascript');
        expect(res.isDaemon).toBe(true);
    });
});

describe('PowerShell sandbox routing with daemon detection', () => {
    test('routes PowerShell to Windows Sandbox when available', () => {
        const code = 'Get-ChildItem C:\\';
        const route = chooseSandboxForPowerShell(code, { windowsSandboxAvailable: true });
        expect(route.target).toBe('windows_sandbox');
    });

    test('routes Windows-specific APIs to Windows Sandbox even if not currently ready', () => {
        const code = 'Get-CimInstance Win32_OperatingSystem';
        const route = chooseSandboxForPowerShell(code, { windowsSandboxAvailable: false });
        expect(route.target).toBe('windows_sandbox');
        expect(route.hits.length).toBeGreaterThan(0);
    });
});
