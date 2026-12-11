import {
    deriveExpectedOutcomes,
    assertOutcomes,
    renderOutcomeDisclosure,
    snapshotVaultState,
    describeSandboxShortfall,
} from '../src/orchestrator/outcomeAssertion.js';
import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../config/index.js';

describe('The assertion reads the operator, not the router', () => {
    // ── C3, FROM THE OPERATOR'S 2026-08-12 RUN ───────────────────────────────
    // A 3,347-character document ending in four comprehension questions. The
    // router chose `run_saved_script`; the tool gate correctly refused the call;
    // FORGE then spent three repair cycles on a request containing no code — and
    // the operator was told they had asked for a script, for sandbox execution
    // and for a recurring schedule. They had asked for none of it.
    //
    // deriveExpectedOutcomes passed routingPlan.instruction into
    // deriveRequestIntent, taking the UNION of the operator's words and the
    // router's paraphrase. From the operator's words alone impliesNewScript is
    // false; folding in the router's instruction made it true. So the guard
    // against routing mistakes was disabled by a routing mistake — it treated
    // the router's own output as evidence of what the operator wanted, then
    // judged the router against it.
    //
    // Shortened here to the phrases that actually tripped it; the full document
    // is in the test plan's C3.
    const DOCUMENT_WITH_QUESTIONS = [
        'MEMORANDUM FOR AUTONOMOUS DEEP-SPACE TELEMETRY SYSTEMS.',
        'Security clearance is verified by Chief Telemetry Engineer Dr. Elena Vance.',
        'Each agent node continuously evaluates local sensor telemetry.',
        'QUESTION FOR THE EVALUATOR: what is the exact Mission Code assigned to the',
        'Jovian moon network deployment, and which encryption cipher must be used?',
    ].join(' ');

    test('a document with questions expects nothing, whatever the router decided', () => {
        const outcomes = deriveExpectedOutcomes(DOCUMENT_WITH_QUESTIONS, {
            action: 'run_saved_script',
            instruction: 'Run the saved telemetry script to generate the requested report',
        });
        expect(outcomes).toHaveLength(0);
    });

    test('the router cannot manufacture an expectation the operator never raised', () => {
        // The property, stated directly: for one message, the outcomes must not
        // depend on what the router said about it.
        const asQuestion = deriveExpectedOutcomes(DOCUMENT_WITH_QUESTIONS, {
            action: 'answer_question',
            instruction: 'Answer the questions about the document',
        });
        const asScript = deriveExpectedOutcomes(DOCUMENT_WITH_QUESTIONS, {
            action: 'save_script',
            instruction: 'Create and run a monitoring script, then schedule it hourly',
        });
        expect(asScript.map((o) => o.id)).toEqual(asQuestion.map((o) => o.id));
    });

    test('incidental prose words are not a request', () => {
        // "verified by Chief Telemetry Engineer" tripped sandboxIntent and
        // "continuously evaluates" tripped recurringIntent. Neither is a request,
        // and a long enough document will contain both by accident. They are
        // harmless now only because the create verb and script noun must ALSO be
        // present in the operator's own words.
        const outcomes = deriveExpectedOutcomes(
            'The clearance was verified and the array continuously evaluates telemetry.',
            { action: 'save_script', instruction: 'Create a script and schedule it' },
        );
        expect(outcomes).toHaveLength(0);
    });

    test('a genuine request is still judged in full', () => {
        // The fix must not overshoot into asserting nothing. This is the case the
        // whole component exists for.
        const outcomes = deriveExpectedOutcomes(
            'write a script to monitor my disk space and alert me hourly',
            { action: 'save_script', instruction: 'Create a disk monitor' },
        );
        expect(outcomes.map((o) => o.id)).toContain('artifact_persisted');
        expect(outcomes.map((o) => o.id)).toContain('recurring_established');
    });
});

describe('A shortfall reports the measured cause, never the most common one', () => {
    // ── FOUND BY AN OPERATOR ─────────────────────────────────────────────────
    // The assertion said "Docker is most likely not running. Start Docker
    // Desktop and retry." for EVERY grade shortfall. A Windows-only PowerShell
    // script escalated to a Windows Sandbox VM, booted in 14s, started, and timed
    // out — and the operator was told to start Docker, which took no part in the
    // run at any point. Confident, specific, actionable and wrong, inside the
    // component whose entire job is saying what actually happened.

    test('a Windows Sandbox timeout carries its own reason and phase', () => {
        const d = describeSandboxShortfall({
            assuranceTier: 'static_only',
            method: 'windows_sandbox_timeout',
            phase: 'script_unfinished',
            elapsedSeconds: 181,
            bootSeconds: 14,
            reason: 'Windows Sandbox was launched instead and did run, but the run did not complete.',
        });
        expect(d.reason).toMatch(/Windows Sandbox/);
        expect(d.phase).toBe('script_unfinished');
        expect(d.method).toBe('windows_sandbox_timeout');
        // The remedy must not name a component that took no part in the run.
        expect(d.reason).not.toMatch(/Docker/i);
    });

    test('no measured reason yields null, not a plausible substitute', () => {
        // Null so the caller cannot mistake an absent diagnosis for a benign one
        // and must say it has none rather than filling the gap.
        expect(describeSandboxShortfall({ assuranceTier: 'static_only' })).toBeNull();
        expect(describeSandboxShortfall(null)).toBeNull();
    });

    test('a genuine Docker shortfall still says Docker', () => {
        // The fix must not overshoot into refusing to name a real cause.
        const d = describeSandboxShortfall({
            assuranceTier: 'static_only',
            method: 'unavailable',
            reason: 'Docker is not available on this host — runtime verification skipped.',
        });
        expect(d.reason).toMatch(/Docker is not available/);
        expect(d.phase).toBeNull();
    });

    test('the assertion no longer hardcodes a Docker remedy', async () => {
        // Resolved from this module's own URL, not from VAULT_DIR — every suite
        // is pointed at a throwaway vault before any product module loads
        // (jest.config.mjs setupFiles), so VAULT_DIR says nothing about the repo.
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'outcomeAssertion.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(code).not.toMatch(/Docker is most likely not running/);
        expect(code).toMatch(/__sandboxDiagnosis/);
    });
});

describe('Outcome assertion — routing mistakes must not look like success', () => {
    test('derives an artifact-persistence outcome from a create-a-script request', () => {
        const outcomes = deriveExpectedOutcomes(
            'create a script to monitor my system and alert me when appropriate',
            { instruction: 'Create a script to monitor system performance and alert user when necessary.' },
        );
        const ids = outcomes.map((o) => o.id);
        expect(ids).toContain('artifact_persisted');
    });

    test('derives a recurring-execution outcome from a continuous monitoring request', () => {
        // This is the half of the original failure that was silently dropped:
        // a script alone does not satisfy "monitor ... and alert me".
        const outcomes = deriveExpectedOutcomes(
            'create a script to monitor my system and alert me when appropriate',
            { instruction: 'Create a script to monitor system performance and alert user when necessary.' },
        );
        expect(outcomes.map((o) => o.id)).toContain('recurring_established');
    });

    test('derives NO outcomes for a plain conversational question', () => {
        // Must not fire on ordinary chat — a false positive that appends a
        // scary "not completed" block to a normal answer would be its own bug.
        const outcomes = deriveExpectedOutcomes('what is the capital of France?', {
            instruction: 'Answer a general knowledge question.',
        });
        expect(outcomes.length).toBe(0);
    });

    test('reports the original failure honestly: nothing created, nothing scheduled', async () => {
        // Reproduces the exact observed defect — router chose run_saved_script
        // for a create request, so no artifact and no schedule resulted.
        const routingPlan = {
            action: 'run_saved_script',
            instruction: 'Create a script to monitor system performance and alert user when necessary.',
        };
        await snapshotVaultState(routingPlan);

        const assertion = await assertOutcomes(
            'create a script to monitor my system and alert me when appropriate',
            routingPlan,
        );
        expect(assertion).not.toBeNull();
        expect(assertion.allMet).toBe(false);
        expect(assertion.unmet.length).toBeGreaterThan(0);

        const disclosure = renderOutcomeDisclosure(assertion);
        expect(disclosure).toMatch(/not fully completed/i);
        // The disclosure must say what was expected, not just that something failed.
        expect(disclosure.length).toBeGreaterThan(50);
    });

    test('an overwrite of an existing script counts as a save (A1 re-run false alarm)', async () => {
        // The observed defect: running the A1 sandbox probe a second time saved
        // sandbox_probe.ps1 over the copy from the first run. No new directory
        // entry appeared, so the name-only check reported "no new script appeared
        // in vault/scripts" — a warning that the request had not been completed,
        // attached to a response describing a save that had genuinely happened.
        // Two contradictory statements about one event, which is the exact
        // cry-wolf failure this module's header warns against.
        const dir = path.join(VAULT_DIR, 'scripts');
        await fs.mkdir(dir, { recursive: true });
        const probe = path.join(dir, 'outcome_assertion_overwrite_probe.ps1');
        await fs.writeFile(probe, 'Write-Output "first run"', 'utf8');

        const routingPlan = {
            action: 'save_script',
            instruction: 'Write and save a PowerShell script called sandbox_probe.ps1.',
        };
        await snapshotVaultState(routingPlan);

        // Overwrite, as save_script does. The pause keeps the assertion clear of
        // filesystem timestamp granularity rather than relying on sub-ms mtime.
        await new Promise((r) => setTimeout(r, 30));
        await fs.writeFile(probe, 'Write-Output "second run"', 'utf8');

        try {
            const assertion = await assertOutcomes(
                'Write and save a PowerShell script called sandbox_probe.ps1',
                routingPlan,
            );
            const artifact = [...assertion.met, ...assertion.unmet].find(
                (o) => o.id === 'artifact_persisted',
            );
            expect(artifact).toBeDefined();
            expect(assertion.met.map((o) => o.id)).toContain('artifact_persisted');
        } finally {
            await fs.rm(probe, { force: true });
        }
    });

    test('a turn that writes nothing is still reported as unmet', async () => {
        // The guard on the fix above: mtime-awareness must not make the check
        // permissive. If nothing is written, the disclosure must still fire.
        const routingPlan = {
            action: 'run_saved_script',
            instruction: 'Create a script to do something.',
        };
        await snapshotVaultState(routingPlan);
        const assertion = await assertOutcomes('create a script to do something', routingPlan);
        expect(assertion.unmet.map((o) => o.id)).toContain('artifact_persisted');
    });

    test('renders no disclosure when there is nothing to disclose', () => {
        expect(renderOutcomeDisclosure(null)).toBe('');
        expect(renderOutcomeDisclosure({ allMet: true, unmet: [], met: [] })).toBe('');
    });
});
