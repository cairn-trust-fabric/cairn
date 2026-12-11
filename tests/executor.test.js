import { jest } from '@jest/globals';
import cp from 'child_process';

jest.unstable_mockModule('../src/api/approvals.js', () => ({
    requestApproval: jest.fn(),
    resolveApproval: jest.fn(),
}));

// Removed fs/promises mock to avoid breaking node internals

const executorModule = await import('../tools/executor.js');
const approvalsModule = await import('../src/api/approvals.js');

describe('Executor Security Tests', () => {
    let execSpy;

    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('Unapproved command strictly triggers approval_required flow and blocks if denied', async () => {
        approvalsModule.requestApproval.mockResolvedValueOnce('deny');

        const result = await executorModule.executeTool(
            'execute_command',
            { command: 'mkdir danger_test' },
            [],
            null,
        );

        expect(approvalsModule.requestApproval).toHaveBeenCalledWith(
            'execute_command',
            'mkdir danger_test',
            'native_exec',
            'terminal',
            null,
            null,
        );
        expect(result).toContain('SECURITY BLOCK');
        expect(result).toContain('User denied permission');
        expect(result).toContain('User denied permission');
    });

    test('Substring text in chat history NO LONGER bypasses the security gate', async () => {
        approvalsModule.requestApproval.mockResolvedValueOnce('deny');

        // The old vulnerability: saying "yes" bypassed the security check
        const chatHistoryWithBypassAttempt = [{ role: 'user', content: 'yes, go ahead and do it' }];

        const result = await executorModule.executeTool(
            'execute_command',
            { command: 'format Z:' },
            chatHistoryWithBypassAttempt,
            null,
        );

        expect(approvalsModule.requestApproval).toHaveBeenCalled();
        expect(result).toContain('SECURITY BLOCK');
        expect(result).toContain('SECURITY BLOCK');
    });

    test('Approved command executes after explicit permission is granted', async () => {
        // ── THE APPROVAL IS THE PROPERTY. THE OUTCOME IS PLATFORM-SPECIFIC ──
        // `execute_command` runs PowerShell, so off Windows it refuses with
        // UNSUPPORTED PLATFORM — correctly, and consistently with `docs/CLAIMS.md`,
        // which records PowerShell structural analysis as ABSENT on Linux rather
        // than equivalent.
        //
        // This asserted the Windows outcome unconditionally and failed the first
        // time the suite ran on Linux, in CI, on 2026-08-24. Linux packages had
        // shipped in 2.5.1 and nothing had ever executed this suite there.
        //
        // What matters on BOTH platforms is that approval was sought before
        // anything ran. Asserting the outcome per platform covers the documented
        // Linux limitation as well, which nothing did before.
        approvalsModule.requestApproval.mockResolvedValueOnce('approve');

        const result = await executorModule.executeTool(
            'execute_command',
            { command: 'non_existent_command_123' },
            [],
            null,
        );

        // Platform-independent: permission was requested, not assumed.
        expect(approvalsModule.requestApproval).toHaveBeenCalled();

        if (process.platform === 'win32') {
            expect(result).toBe('[Command ran successfully with no output]');
        } else {
            // Refused for the stated reason, and it must NAME the platform rather
            // than failing vaguely — an operator on Linux needs to know this is a
            // missing capability and not a broken command.
            expect(result).toContain('UNSUPPORTED PLATFORM');
            expect(result).toContain(process.platform);
            // And it must not be reported as a success.
            expect(result).not.toContain('ran successfully');
        }
    });
});
