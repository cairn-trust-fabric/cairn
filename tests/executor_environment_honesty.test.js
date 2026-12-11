/**
 * tests/executor_environment_honesty.test.js
 * -------------------------------------------
 * Acceptance suite for the `execute_command` environment-honesty fix.
 *
 * THE DEFECT. `run_saved_script` was fixed so that a failure of the *machine*
 * (missing binary, execution policy refusal, timeout, denied permissions) is
 * reported as such instead of as `Script failed:`. Its ad-hoc sibling
 * `execute_command` was written on a separate code path and never audited, so it
 * kept the original shape: `exec()` with an interpolated command string, and
 * every failure — environmental or not — surfaced as `Command failed: ${stderr}`.
 *
 * That is the house pattern the handover names as the most expensive one in this
 * codebase: a failure wearing the costume of a different failure. The operator
 * reads `Command failed:` and goes looking at their command. The command is fine;
 * PowerShell never ran it.
 *
 * WHY THESE TESTS ARE SHAPED LIKE THIS. A test asserting that
 * `classifyEnvironmentFailure()` returns the right string would have passed
 * before the fix too — the function already existed and was already correct. The
 * defect was that `execute_command` did not CALL it. So these tests drive the
 * real `executeTool('execute_command', …)` entry point with a stubbed
 * `child_process` and assert on what the caller is actually told.
 *
 * `child_process` is mocked before `tools/executor.js` is imported, which is the
 * only ordering that works under ESM. Platform is forced to win32 because the
 * function returns UNSUPPORTED PLATFORM first on anything else — without this the
 * suite would pass on Linux while testing nothing, which is the `PATH`-emptying
 * mistake recorded in the handover, repeated.
 *
 * Runs fully offline. No PowerShell is ever spawned.
 */

import { jest } from '@jest/globals';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-execenv-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

// Captured per-test: the next callback outcome the fake execFile should produce.
let nextOutcome = { err: null, stdout: '', stderr: '' };
let lastCall = null;

const execFileMock = jest.fn((bin, argv, opts, cb) => {
    lastCall = { bin, argv, opts };
    // Async, like the real thing — a synchronous callback would let a bug in the
    // promise wiring pass unnoticed.
    setImmediate(() => cb(nextOutcome.err, nextOutcome.stdout, nextOutcome.stderr));
    return { pid: 1234 };
});

// ── MOCK THE WHOLE MODULE, NOT THE THREE FUNCTIONS THIS SUITE USES ───────────
// A Jest ESM module mock REPLACES child_process for the entire module graph, not
// just for the file under test. The first version of this factory returned only
// exec/execFile/spawn, so every other importer in the graph lost everything else:
// the suite failed with "does not provide an export named 'ChildProcess'" from a
// dependency this test has no interest in.
//
// Spreading the real module keeps every export intact and overrides only the
// process-starting functions that must not touch the host. The real module is
// imported BEFORE the mock is registered — `unstable_mockModule` is not hoisted
// the way CJS `jest.mock` is, so this order is load-bearing.
const actualCp = await import('node:child_process');

const cpMock = {
    ...actualCp,
    exec: jest.fn((cmd, opts, cb) => {
        const done = typeof opts === 'function' ? opts : cb;
        if (done) setImmediate(() => done(null, '', ''));
        return { pid: 1234 };
    }),
    execFile: execFileMock,
    spawn: jest.fn(() => ({ on: () => {}, stdout: { on: () => {} }, stderr: { on: () => {} } })),
};
cpMock.default = cpMock;

// Both specifiers. Node treats 'child_process' and 'node:child_process' as the
// same module; Jest's registry keys on the string, so a dependency importing the
// prefixed form would otherwise get the real one and defeat the isolation.
jest.unstable_mockModule('child_process', () => cpMock);
jest.unstable_mockModule('node:child_process', () => cpMock);

jest.unstable_mockModule('../src/api/approvals.js', () => ({
    requestApproval: jest.fn(async () => 'approve'),
    resolveApproval: jest.fn(),
}));

let executorModule;
let realPlatform;

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });

    realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

    executorModule = await import('../tools/executor.js');
});

afterAll(async () => {
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

beforeEach(() => {
    nextOutcome = { err: null, stdout: '', stderr: '' };
    lastCall = null;
    execFileMock.mockClear();
});

// `get-` is in READ_ONLY_PREFIXES, so these commands skip the approval prompt.
// The approval gate has its own suite; it is not what is under test here.
const runCommand = (command = 'Get-Process') =>
    executorModule.executeTool('execute_command', { command }, [], null);

describe('execute_command: environment failures are not reported as command failures', () => {
    test('execution policy refusal is named as an environment block, not a failed command', async () => {
        const err = Object.assign(new Error('Command failed'), { code: 1 });
        nextOutcome = {
            err,
            stdout: '',
            stderr: 'File.ps1 cannot be loaded because running scripts is disabled on this system.',
        };

        const result = await runCommand();

        expect(result).toContain('EXECUTION BLOCKED BY ENVIRONMENT');
        expect(result).toContain('execution policy');
        // The regression itself: the old code returned this instead.
        expect(result).not.toContain('Command failed:');
    });

    test('a missing powershell.exe is named as absent, not as a failed command', async () => {
        nextOutcome = {
            err: Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }),
            stdout: '',
            stderr: '',
        };

        const result = await runCommand();

        expect(result).toContain('EXECUTION BLOCKED BY ENVIRONMENT');
        expect(result).toContain('powershell.exe');
        expect(result).toContain('not installed or not on PATH');
        expect(result).not.toContain('Command failed:');
    });

    test('a timeout is reported as a timeout, with side effects left possible', async () => {
        nextOutcome = {
            err: Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }),
            stdout: '',
            stderr: '',
        };

        const result = await runCommand();

        expect(result).toContain('EXECUTION TIMED OUT');
        expect(result).not.toContain('Command failed:');
    });

    test('a GENUINE command error is still reported as a genuine error', async () => {
        // The inverse guarantee, and the reason classifyEnvironmentFailure returns
        // null rather than guessing. Blanket-classifying everything as
        // "environment" would hide real defects behind a reassuring message —
        // which would be the same bug pointed the other way.
        nextOutcome = {
            err: Object.assign(new Error('Command failed'), { code: 1 }),
            stdout: '',
            stderr: "The term 'Get-Nonsense' is not recognized as the name of a cmdlet.",
        };

        const result = await runCommand('Get-Nonsense');

        expect(result).toContain('Command failed:');
        expect(result).toContain('not recognized');
        expect(result).not.toContain('EXECUTION BLOCKED');
    });
});

describe('execute_command: no shell is in the execution path', () => {
    test('powershell is invoked via argv array, never an interpolated command string', async () => {
        nextOutcome = { err: null, stdout: 'ok', stderr: '' };

        await runCommand();

        expect(execFileMock).toHaveBeenCalledTimes(1);
        expect(lastCall.bin).toBe('powershell.exe');
        expect(Array.isArray(lastCall.argv)).toBe(true);

        // Bypass is process-scoped and load-bearing: without it every run fails on
        // a stock Windows client, whose default policy is Restricted.
        expect(lastCall.argv).toEqual(
            expect.arrayContaining(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']),
        );

        // The script path is passed as its own argv element. Interpolated into a
        // shell string, a vault path containing a space or `&` was a broken or
        // injectable command line.
        const fileArg = lastCall.argv[lastCall.argv.indexOf('-File') + 1];
        expect(fileArg).toMatch(/\.ps1$/);
        expect(fileArg).not.toContain('"');
    });

    test('successful output is returned unchanged', async () => {
        nextOutcome = { err: null, stdout: '  Handles  NPM(K)  \n', stderr: '' };

        const result = await runCommand();

        expect(result).toBe('Handles  NPM(K)');
    });
});
