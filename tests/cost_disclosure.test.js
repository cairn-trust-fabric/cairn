/**
 * tests/cost_disclosure.test.js
 * -----------------------------
 * A5: "Cost metering with cloud orchestration — there is never any cost, no cost
 * line exists."
 *
 * The metering itself was correct the whole time. THREE separate things hid it,
 * and each alone was sufficient:
 *
 *   1. The cost broadcast rendered into the LOG stream, not the answer. Correct
 *      per §7 for a running feed, wrong for "what did that just cost me".
 *   2. No caller ever passed `traceId` to the meter, so every CLOUD_SPEND row
 *      landed with trace_id = null and no spend could be attributed to the turn
 *      that incurred it. The adapter accepted the parameter; nothing supplied it.
 *   3. The operator's model (`gemini-3.6-flash`) is not on a price sheet dated
 *      2026-08-04, so cost was null.
 *
 * The third is the dangerous one and the reason this file exists: an absent
 * figure where a number belongs reads as free. It must be conspicuous and must
 * carry its remedy, because otherwise the operator finds out from a bill.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { renderCostDisclosure } from '../src/orchestrator/costDisclosure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Cost disclosure — from the ledger, never estimated', () => {
    const NOW = Date.now();

    test('a turn with no cloud call says nothing at all', async () => {
        // Silence, not "0.00". A zero would invite the reader to conclude the
        // cloud was used and was free.
        expect(await renderCostDisclosure('no-such-trace', NOW)).toBe('');
        expect(await renderCostDisclosure(null, NOW)).toBe('');
    });

    test('a ledger read that throws never breaks the answer', async () => {
        // Metering annotates an answer; it must not be able to destroy one.
        expect(await renderCostDisclosure(undefined, NOW)).toBe('');
    });

    // ── THE TURN WINDOW ─────────────────────────────────────────────────────
    // §72.4: several turns of one run each appended "Cloud spend: 0.0114 USD~
    // across 1 call" — THE IDENTICAL FIGURE, on turns that did different work,
    // on a run whose seven pillars were all local. It was recorded as
    // unexplained, with two candidate readings: a stale value re-rendered, or
    // something genuinely reaching the cloud on turns that should not.
    //
    // It is the first. `sessionId` here is `conv.id`, the CONVERSATION id, so
    // filtering CLOUD_SPEND by trace alone returned every cloud call the whole
    // conversation had made and printed it under "Cost for this turn". One early
    // routing call was being re-reported by every later turn.
    //
    // Worth stating plainly because the other reading would have been an egress
    // finding against a claim the privacy card makes: nothing was reaching the
    // cloud on those turns.
    test('without a turn window it prints nothing rather than the conversation total', async () => {
        // Refusing beats defaulting. A default of 0 restores the old behaviour at
        // the first call site that forgets the argument, and the symptom is again
        // a plausible number in the right place — which is the failure class this
        // codebase is organised against.
        expect(await renderCostDisclosure('any-trace')).toBe('');
        expect(await renderCostDisclosure('any-trace', undefined)).toBe('');
        expect(await renderCostDisclosure('any-trace', NaN)).toBe('');
        expect(await renderCostDisclosure('any-trace', 'earlier')).toBe('');
    });

    test('the window is applied to the ledger read, not merely accepted', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'costDisclosure.js'), 'utf8');
        expect(src).toMatch(/Date\.parse\(d\.timestamp\)\s*>=\s*since/);
    });

    test('it reads the camelCase field the store actually returns', async () => {
        // listDecisions maps trace_id → traceId on the way out. Filtering on the
        // COLUMN name matched nothing and rendered an empty cost line on every
        // turn — a wrong-field bug indistinguishable from "this turn was free".
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'costDisclosure.js'), 'utf8');
        expect(src).toMatch(/d\.traceId === traceId/);
        expect(src).not.toMatch(/d\.trace_id === traceId/);
    });

    test('it never invents a rate', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'costDisclosure.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // Matches IDENTIFIERS, not the word "estimate" wherever it appears. The
        // first version banned /estimate/i across the whole file and duly matched
        // the module's own honesty disclaimer — "from the decision ledger, not
        // estimated" — so the rule failed on the sentence promising the rule.
        // A ban on a substring is a ban on talking about the thing.
        expect(code).not.toMatch(
            /\b(DEFAULT_RATE|FALLBACK_RATE|fallbackRate|approxRate|estimateCost|guessRate)\b/,
        );
        // The only arithmetic is on a rate that came from the sheet: there is no
        // literal price anywhere in this file.
        expect(code).not.toMatch(/inPerMTok\s*[:=]\s*[0-9]/);
        expect(code).not.toMatch(/outPerMTok\s*[:=]\s*[0-9]/);
    });
});

describe('Spend is attributable to the turn that incurred it', () => {
    test('the routing call passes traceId to the meter', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        expect(src).toMatch(/traceId: sessionId,/);
    });

    test('every planner.decompose call site passes it too', async () => {
        // Planning is a real cloud call on every spawn_agents turn, often the
        // larger of the two. Unattributed, it makes a per-turn figure understate
        // itself — which is worse than no figure, because it gets believed.
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        const all = (src.match(/planner\.decompose\(/g) || []).length;
        const withId = (src.match(/planner\.decompose\([^)]*sessionId\)/g) || []).length;
        expect(all).toBeGreaterThan(0);
        expect(withId).toBe(all);
    });

    test('the cost line is rendered at the single exit point', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        // The turn's start time travels with the trace id. Asserted together,
        // because the trace id ALONE is the conversation and was the defect.
        expect(src).toContain('await renderCostDisclosure(sessionId, turnStartedAtMs)');
        // After the verification block: a reader scanning up from the bottom of a
        // long answer should reach the verification before the invoice.
        expect(src.indexOf('text += renderVerificationDisclosure(')).toBeLessThan(
            src.indexOf('await renderCostDisclosure(sessionId, turnStartedAtMs)'),
        );
    });
});

describe('Windows Sandbox is closed by whoever opened it', () => {
    let src;
    beforeAll(async () => {
        src = await fs.readFile(path.join(ROOT, 'src', 'utils', 'windowsSandbox.js'), 'utf8');
    });

    test('teardown is confirmed, not assumed', () => {
        // killSandbox swallowed every error and returned nothing, so callers could
        // only assume — and an operator-facing message was written on that
        // assumption which turned out to contradict the code.
        expect(src).toMatch(/async function killSandbox\(\)/);
        expect(src).toMatch(/isSandboxAlreadyRunning\(\)\)\) return true;/);
        expect(src).toMatch(/sandboxClosed: closed/);
    });

    test('every exit path closes it', () => {
        // Timeout, unreadable payload, success, and thrown error.
        expect((src.match(/killSandbox\(\)/g) || []).length).toBeGreaterThanOrEqual(5);
    });

    test('the disclosure states what was measured, not a policy', async () => {
        const { renderVerificationDisclosure } =
            await import('../src/orchestrator/verificationDisclosure.js');
        const { GRADE } = await import('../src/forge/assuranceGrades.js');
        const base = {
            assuranceGrade: GRADE.SANDBOX_EXECUTED,
            syntaxChecked: true,
            checker: 'powershell',
            crucibleResult: {
                sandboxed: true,
                method: 'windows_sandbox',
                assuranceTier: GRADE.SANDBOX_EXECUTED,
                ranSuccessfully: true,
                output: 'ok',
            },
        };

        const closed = renderVerificationDisclosure({
            ...base,
            crucibleResult: { ...base.crucibleResult, sandboxClosed: true },
        });
        expect(closed).toMatch(/has closed it/);
        // The previous wording claimed CAIRN would NOT close it, while the code
        // called killSandbox on every path. An operator-facing claim that
        // contradicts the code is the §1 pattern in its purest form.
        expect(closed).not.toMatch(/will not close it for you/);

        const stuck = renderVerificationDisclosure({
            ...base,
            crucibleResult: { ...base.crucibleResult, sandboxClosed: false },
        });
        expect(stuck).toMatch(/still shutting down/);
    });

    test('Docker is still never stopped', async () => {
        const { renderVerificationDisclosure } =
            await import('../src/orchestrator/verificationDisclosure.js');
        const { GRADE } = await import('../src/forge/assuranceGrades.js');
        const block = renderVerificationDisclosure({
            assuranceGrade: GRADE.SANDBOX_EXECUTED,
            syntaxChecked: true,
            checker: 'node --check',
            crucibleResult: {
                sandboxed: true,
                method: 'docker',
                assuranceTier: GRADE.SANDBOX_EXECUTED,
                ranSuccessfully: true,
                output: 'ok',
                environmentStartedByCairn: true,
            },
        });
        // The asymmetry is deliberate: CAIRN's own disposable VM is safe to close;
        // Docker may be hosting containers that have nothing to do with CAIRN.
        expect(block).toMatch(/Stop it yourself/);
        expect(block).not.toMatch(/has closed it/);
    });
});

describe('The block names the file, and the gag covers output-denial', () => {
    test('the verification block prints the saved filename', async () => {
        const { renderVerificationDisclosure } =
            await import('../src/orchestrator/verificationDisclosure.js');
        const { GRADE } = await import('../src/forge/assuranceGrades.js');
        const block = renderVerificationDisclosure({
            assuranceGrade: GRADE.SANDBOX_EXECUTED,
            syntaxChecked: true,
            checker: 'powershell',
            savedAs: 'capture_cim_error.ps1',
            crucibleResult: {
                sandboxed: true,
                method: 'docker',
                assuranceTier: GRADE.SANDBOX_EXECUTED,
                ranSuccessfully: true,
                output: 'ok',
            },
        });
        // One A4 response named two different scripts in three sentences, and
        // neither was the file on disk.
        expect(block).toContain('- Script: `capture_cim_error.ps1`');
    });

    test('save_script attaches the final filename it actually used', async () => {
        const src = await fs.readFile(path.join(ROOT, 'tools', 'executor.js'), 'utf8');
        expect(src).toMatch(/lastSaveVerification = \{ \.\.\.verification, savedAs: filename \}/);
    });

    test('the gag forbids claiming there was no output', async () => {
        const { codeVerificationGag } = await import('../src/orchestrator/verificationDisclosure.js');
        // A4: "executed without producing any output" and "no detailed error
        // information was captured", printed directly above a block showing the
        // error captured in full. Denying output is a claim about a run the model
        // did not see, exactly like denying execution.
        const gag = codeVerificationGag();
        expect(gag).toMatch(/produced NO output/);
        expect(gag).toMatch(/no error details were returned/);
    });
});
