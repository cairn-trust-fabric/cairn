/**
 * scripts/run-live-sandbox.mjs
 * -----------------------------
 * Runs the live Windows Sandbox round trip, which the default test run excludes.
 *
 * WHY THIS SCRIPT EXISTS RATHER THAN A DOCUMENTED COMMAND LINE
 *
 * The first version of the instruction was:
 *
 *     npx cross-env RUN_LIVE_SANDBOX=1 npm test -- tests/live_windows_sandbox.test.js
 *
 * which fails twice over, and both failures are the kind ADR-0006 is about —
 * advice that cannot succeed, handed to someone who will assume they typed it
 * wrong:
 *
 *   1. `cross-env` is not a dependency of this project. `npx` would fetch it
 *      from the network, which is a strange requirement for running a test.
 *      `RUN_LIVE_SANDBOX=1 npm test` without it is a bash-ism and sets nothing
 *      in PowerShell, which is the operator's shell.
 *   2. Naming the file does NOT override `testPathIgnorePatterns`. Jest filters
 *      explicitly-listed paths through the ignore list as well, so the command
 *      would have reported "no tests found" — a result indistinguishable from a
 *      suite that ran and passed if you were not reading carefully.
 *
 * So: one command, correct on any platform.
 *
 *     npm run test:live-sandbox
 *
 * Requires Windows Pro/Enterprise with the Windows Sandbox optional feature
 * enabled, virtualisation on in firmware, and no other sandbox instance running
 * (Windows permits exactly one system-wide). Expect minutes, not seconds — a VM
 * boots.
 */

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = [
    '--experimental-vm-modules',
    path.join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js'),
    '--config',
    path.join(ROOT, 'jest.config.mjs'),
    // Override the ignore list rather than editing it: the file stays excluded
    // from `npm test`, which is the point of it being a separate suite.
    '--testPathIgnorePatterns',
    '/node_modules/',
    '--runTestsByPath',
    path.join(ROOT, 'tests', 'live_windows_sandbox.test.js'),
];

const child = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, RUN_LIVE_SANDBOX: '1' },
});

child.on('exit', (code, signal) => {
    if (signal) {
        console.error(`\nLive sandbox run terminated by signal ${signal}.`);
        process.exit(1);
    }
    process.exit(code ?? 1);
});
