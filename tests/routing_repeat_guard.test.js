/**
 * tests/routing_repeat_guard.test.js
 * ------------------------------------
 * A follow-up message must not silently re-trigger an execute-class action
 * (run_saved_script, run_daemon_script, execute_command, run_python_sandbox)
 * that was already attempted moments ago with the same arguments.
 *
 * THE OBSERVED FAILURE, 2026-08-26
 * "run the sandbox probe script" -> denied, reported plainly. "I did approve
 * the prompt" -- pushback about that denial, not a new instruction -- but the
 * local follow-up router re-selected run_saved_script anyway and it was
 * silently attempted, and denied, a second time. See #guardAgainstSilentRepeat
 * in src/orchestrator/index.js, and executionDisclosure.js for the companion
 * fix to how the result is then described.
 *
 * THE GUARD DECIDES FROM A MEASURED OUTCOME, NOT AN INTENTION
 * The first version armed on any execute-class routing, so it refused repeats of
 * calls that had SUCCEEDED -- with a fixed sentence asserting "it did not go
 * through" that nothing had measured. Every test below that expects an
 * interception must therefore first report the refusal through
 * __testNoteExecuteOutcome, exactly as both routing paths now do after dispatch.
 * A test that drives only the guard half is how that defect passed a green suite.
 *
 * Exercised through __testGuardAgainstSilentRepeat, a thin seam onto the
 * otherwise-private method — the same pattern toolRegistry.js uses for
 * #checkDeclaredArguments (__testCheck). The Orchestrator constructor does no
 * real work, so this is a real behavioural test, not a structural one.
 */

import { jest } from '@jest/globals';
import { Orchestrator } from '../src/orchestrator/index.js';

// What tools/executor.js actually returns when the operator denies the prompt.
// The guard reads the measured tool output, so the test supplies the real string
// rather than a stand-in that happens to satisfy the check as it is written today.
const DENIED = "SECURITY BLOCK: User denied permission to run script: 'sandbox_probe.ps1'.";

describe('the silent-repeat guard', () => {
    let orchestrator;
    let sid;

    beforeEach(() => {
        orchestrator = new Orchestrator();
        // A fresh, unique session id per test so the module-level tracking maps
        // (shared across the whole file under test) cannot leak state between
        // tests that happen to run in the same process.
        sid = `test-session-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    });

    test('a first attempt is never intercepted', () => {
        const plan = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        const result = orchestrator.__testGuardAgainstSilentRepeat(plan, {
            sessionId: sid,
            broadcastMsg: null,
        });
        expect(result).toBeNull();
        expect(plan.action).toBe('run_saved_script'); // untouched
    });

    test('an identical repeat OF A REFUSED ATTEMPT is intercepted with a deterministic reply', () => {
        const plan1 = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan1, { sessionId: sid, broadcastMsg: null });
        orchestrator.__testNoteExecuteOutcome(
            sid,
            'run_saved_script',
            { scriptName: 'sandbox_probe.ps1' },
            DENIED,
        );

        const plan2 = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        const result = orchestrator.__testGuardAgainstSilentRepeat(plan2, {
            sessionId: sid,
            broadcastMsg: null,
        });

        expect(result).not.toBeNull();
        expect(typeof result.text).toBe('string');
        expect(result.text).toContain('run_saved_script');
        expect(result.text).toContain('sandbox_probe.ps1');
        // Never model-generated — modelUsed must not name a real model.
        expect(result.modelUsed).toBe('routing-guard');
        // Rewritten so downstream outcome assertions do not judge a turn that
        // never actually dispatched anything against the original action.
        expect(plan2.action).toBe('reply_to_user');
    });

    test('the very next message, whatever it says, is let through — the approval prompt is the real gate', () => {
        const plan1 = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan1, { sessionId: sid, broadcastMsg: null });
        orchestrator.__testNoteExecuteOutcome(
            sid,
            'run_saved_script',
            { scriptName: 'sandbox_probe.ps1' },
            DENIED,
        );

        const plan2 = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan2, { sessionId: sid, broadcastMsg: null }); // intercepted

        const plan3 = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        const result3 = orchestrator.__testGuardAgainstSilentRepeat(plan3, {
            sessionId: sid,
            broadcastMsg: null,
        });

        expect(result3).toBeNull();
        expect(plan3.action).toBe('run_saved_script'); // proceeds as a real dispatch would see it
    });

    test('a repeat with different arguments is not treated as the same attempt', () => {
        const plan1 = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan1, { sessionId: sid, broadcastMsg: null });

        const plan2 = { action: 'run_saved_script', actionArgs: { scriptName: 'some_other_script.ps1' } };
        const result = orchestrator.__testGuardAgainstSilentRepeat(plan2, {
            sessionId: sid,
            broadcastMsg: null,
        });

        expect(result).toBeNull();
    });

    test('different sessions never share the guard state', () => {
        const planA = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        orchestrator.__testGuardAgainstSilentRepeat(planA, { sessionId: sid, broadcastMsg: null });

        const otherSession = `${sid}-other`;
        const planB = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        const result = orchestrator.__testGuardAgainstSilentRepeat(planB, {
            sessionId: otherSession,
            broadcastMsg: null,
        });

        expect(result).toBeNull();
    });

    test('read-only and low-risk actions are never gated by this guard', () => {
        const plan1 = { action: 'search_web', actionArgs: { query: 'weather' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan1, { sessionId: sid, broadcastMsg: null });

        const plan2 = { action: 'search_web', actionArgs: { query: 'weather' } };
        const result = orchestrator.__testGuardAgainstSilentRepeat(plan2, {
            sessionId: sid,
            broadcastMsg: null,
        });

        // search_web is not in SELF_GATED_TOOLS at all — the guard must not fire
        // for it regardless of repetition.
        expect(result).toBeNull();
    });

    test('with no sessionId, the guard cannot track state and never intercepts', () => {
        const plan1 = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan1, { sessionId: null, broadcastMsg: null });

        const plan2 = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        const result = orchestrator.__testGuardAgainstSilentRepeat(plan2, {
            sessionId: null,
            broadcastMsg: null,
        });

        expect(result).toBeNull();
    });

    test('a repeat of an attempt that SUCCEEDED is let through -- re-running a working script is ordinary', () => {
        const plan1 = { action: 'run_saved_script', actionArgs: { scriptName: 'disk_check.ps1' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan1, { sessionId: sid, broadcastMsg: null });
        orchestrator.__testNoteExecuteOutcome(
            sid,
            'run_saved_script',
            { scriptName: 'disk_check.ps1' },
            'Disk usage: 41%',
        );

        const plan2 = { action: 'run_saved_script', actionArgs: { scriptName: 'disk_check.ps1' } };
        const result = orchestrator.__testGuardAgainstSilentRepeat(plan2, {
            sessionId: sid,
            broadcastMsg: null,
        });

        expect(result).toBeNull();
        expect(plan2.action).toBe('run_saved_script');
    });

    test('an attempt whose outcome was never measured does not arm the guard', () => {
        // The turn threw, or #selfCorrectRouting rewrote the action before it
        // could dispatch, so noteExecuteOutcome never ran. Failing towards "let
        // it through" is deliberate: the approval prompt is the real boundary.
        const plan1 = { action: 'execute_command', actionArgs: { command: 'whoami' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan1, { sessionId: sid, broadcastMsg: null });

        const plan2 = { action: 'execute_command', actionArgs: { command: 'whoami' } };
        const result = orchestrator.__testGuardAgainstSilentRepeat(plan2, {
            sessionId: sid,
            broadcastMsg: null,
        });

        expect(result).toBeNull();
    });

    test('the reply states only that the previous attempt was refused, never an unmeasured outcome', () => {
        const plan1 = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan1, { sessionId: sid, broadcastMsg: null });
        orchestrator.__testNoteExecuteOutcome(
            sid,
            'run_saved_script',
            { scriptName: 'sandbox_probe.ps1' },
            DENIED,
        );

        const plan2 = { action: 'run_saved_script', actionArgs: { scriptName: 'sandbox_probe.ps1' } };
        const result = orchestrator.__testGuardAgainstSilentRepeat(plan2, {
            sessionId: sid,
            broadcastMsg: null,
        });

        expect(result.text).toContain('refused');
        // The sentence the first version shipped, which was false whenever the
        // first attempt had in fact gone through.
        expect(result.text).not.toContain('did not go through');
    });

    test('a success after a refusal disarms the guard -- no alternating block', () => {
        const args = { scriptName: 'sandbox_probe.ps1' };
        const plan = () => ({ action: 'run_saved_script', actionArgs: args });

        orchestrator.__testGuardAgainstSilentRepeat(plan(), { sessionId: sid, broadcastMsg: null });
        orchestrator.__testNoteExecuteOutcome(sid, 'run_saved_script', args, DENIED);

        // Intercepted, then confirmed, then it actually runs.
        orchestrator.__testGuardAgainstSilentRepeat(plan(), { sessionId: sid, broadcastMsg: null });
        orchestrator.__testGuardAgainstSilentRepeat(plan(), { sessionId: sid, broadcastMsg: null });
        orchestrator.__testNoteExecuteOutcome(sid, 'run_saved_script', args, 'probe ok');

        // The first version re-armed on the confirmation and refused every other
        // request in a run/run/run sequence: through, blocked, through, blocked.
        const result = orchestrator.__testGuardAgainstSilentRepeat(plan(), {
            sessionId: sid,
            broadcastMsg: null,
        });
        expect(result).toBeNull();
    });

    test('broadcasts a log line when it intercepts, so the interception is visible live, not only in the audit trail', () => {
        const broadcastMsg = jest.fn();
        const plan1 = { action: 'run_daemon_script', actionArgs: { scriptName: 'monitor.ps1' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan1, { sessionId: sid, broadcastMsg });
        orchestrator.__testNoteExecuteOutcome(
            sid,
            'run_daemon_script',
            { scriptName: 'monitor.ps1' },
            DENIED,
        );

        const plan2 = { action: 'run_daemon_script', actionArgs: { scriptName: 'monitor.ps1' } };
        orchestrator.__testGuardAgainstSilentRepeat(plan2, { sessionId: sid, broadcastMsg });

        expect(broadcastMsg).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'log', message: expect.stringContaining('routing guard') }),
        );
    });
});

describe('the guard is wired into both routing paths, not one', () => {
    let code;

    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    });

    test('one implementation, called from exactly two routing places', () => {
        // Definition + the two real call sites + the __testGuardAgainstSilentRepeat
        // seam's own call = 4. A fifth occurrence would mean a third inline copy —
        // exactly how the sibling correction (#selfCorrectRouting) ended up on one
        // route only, per tests/routing_self_correction.test.js.
        expect((code.match(/#guardAgainstSilentRepeat\(/g) || []).length).toBe(4);
    });

    test('both inner methods call it, before dispatch can happen', () => {
        for (const decl of ['async #processIntentInner(', 'async #processIntentLocalFirstInner(']) {
            const start = code.indexOf(decl);
            expect(start).toBeGreaterThan(-1);
            const rest = code.slice(start + decl.length);
            const nextMethod = rest.search(/\n    (async )?#[a-zA-Z]+\(/);
            const body = nextMethod === -1 ? rest : rest.slice(0, nextMethod);
            expect(body).toMatch(/this\.#guardAgainstSilentRepeat\(/);
            // The result is checked and returned from — not just called and
            // discarded, which would compute the guard and then dispatch anyway.
            expect(body).toMatch(/if \(repeatGuardResult\) return repeatGuardResult;/);
        }
    });

    test('reads the same SELF_GATED_TOOLS set tools/executor.js exports, not a second copy', () => {
        expect(code).toMatch(
            /import\s*\{[^}]*SELF_GATED_TOOLS[^}]*\}\s*from\s*'\.\.\/\.\.\/tools\/executor\.js'/,
        );
    });
});
