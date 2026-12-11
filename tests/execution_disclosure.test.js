/**
 * tests/execution_disclosure.test.js
 * -----------------------------------
 * The outcome of an execute-class tool call is machine-rendered, and the model
 * is told not to characterise it in its own words.
 *
 * THE OBSERVED FAILURE, 2026-08-26
 * "run the sandbox probe script" -> denied, reported plainly. "I did approve
 * the prompt" -- pushback about that denial, not a new instruction -- but the
 * local follow-up router re-selected run_saved_script anyway, and it was
 * denied a second time. The synthesiser, given that fresh SECURITY BLOCK
 * result alongside chat history already discussing the first denial, wrote a
 * reply that read entirely as commentary on the FIRST attempt and disclosed
 * nothing about the second. See src/orchestrator/executionDisclosure.js.
 */

import { renderExecutionDisclosure, executionResultGag } from '../src/orchestrator/executionDisclosure.js';

const SELF_GATED = new Set([
    'run_saved_script',
    'run_daemon_script',
    'execute_command',
    'run_python_sandbox',
]);

describe('renderExecutionDisclosure', () => {
    test('renders nothing when no action was execute-class', () => {
        expect(renderExecutionDisclosure({ action: 'search_web', toolOutput: 'results' }, SELF_GATED)).toBe(
            '',
        );
    });

    test('renders nothing when nothing was supplied', () => {
        expect(renderExecutionDisclosure(null, SELF_GATED)).toBe('');
        expect(renderExecutionDisclosure(undefined, SELF_GATED)).toBe('');
    });

    test('states DENIED plainly for a SECURITY BLOCK result', () => {
        const block = renderExecutionDisclosure(
            {
                action: 'run_saved_script',
                toolOutput: "SECURITY BLOCK: User denied permission to run script: 'sandbox_probe.ps1'.",
            },
            SELF_GATED,
        );
        expect(block).toContain('run_saved_script');
        expect(block).toContain('- Result: denied');
        expect(block).toContain('SECURITY BLOCK');
    });

    test('states blocked-before-running for a Strix contract violation', () => {
        const block = renderExecutionDisclosure(
            {
                action: 'run_saved_script',
                toolOutput: "SECURITY CONTRACT VIOLATION: Strix Security Audit BLOCKED execution of 'x.ps1'.",
            },
            SELF_GATED,
        );
        expect(block).toContain('- Result: blocked before it could run');
    });

    test('states ran for anything else, including a real script output', () => {
        const block = renderExecutionDisclosure(
            { action: 'run_saved_script', toolOutput: '2026-08-27 CAIRN_SANDBOX_PROBE' },
            SELF_GATED,
        );
        expect(block).toContain('- Result: ran');
        expect(block).toContain('CAIRN_SANDBOX_PROBE');
    });

    test('the output is machine-rendered verbatim, not paraphrased, and is truncated past the cap rather than silently cut', () => {
        const long = 'x'.repeat(2000);
        const block = renderExecutionDisclosure({ action: 'execute_command', toolOutput: long }, SELF_GATED);
        expect(block).toContain('truncated at 1200 characters');
        expect(block).toContain('x'.repeat(1200));
        expect(block).not.toContain('x'.repeat(1201));
    });

    test('is keyed off the caller-supplied tool set, not a hardcoded copy', () => {
        // A caller passing a DIFFERENT set is honoured — this module must not carry
        // its own opinion about which tools are execute-class, or it becomes the
        // second list SELF_GATED_TOOLS in tools/executor.js can silently drift from.
        const narrow = new Set(['run_saved_script']);
        expect(renderExecutionDisclosure({ action: 'execute_command', toolOutput: 'ran' }, narrow)).toBe('');
    });
});

describe('executionResultGag', () => {
    test('forbids speculating about cause, referencing "the log", and comparing across turns', () => {
        const gag = executionResultGag();
        expect(gag).toMatch(/speculate/i);
        expect(gag).toMatch(/"the log"/);
        expect(gag).toMatch(/earlier turn/i);
    });
});
