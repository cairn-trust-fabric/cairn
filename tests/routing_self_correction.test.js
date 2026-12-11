/**
 * tests/routing_self_correction.test.js
 * --------------------------------------
 * A router that contradicts its own instruction is corrected — on EVERY route.
 *
 * THE OBSERVED FAILURE, 2026-08-11
 * "Set up a script to monitor my CPU usage every hour", sent as the THIRD message of
 * a conversation, was routed to a run-a-script action and created nothing.
 *
 * Both routing self-corrections lived inline in `#processIntentInner` and nowhere
 * else. server.js sends message #1 of a conversation to `processIntent` and every
 * message after it to `processIntentLocalFirst`, so a routing mistake was corrected
 * on the first message and uncorrected on all the rest.
 *
 * That is exactly the shape §4 records for the verification chain — "the entire
 * verification chain was conditional on a script being requested in the FIRST message
 * of a conversation... A1 passed for weeks because it was always typed first". It was
 * fixed there and never fixed here.
 *
 * AND THE INTENT WAS DECIDED FIVE TIMES. The same question — does this request imply
 * a new script — had five regexes across two files, which had already drifted: the
 * copy driving a self-correction omitted `automate`, and the recurring pattern was
 * `every \d+`, which does not match "every hour" at all. The observed request only
 * registered as recurring because it also contained the word "monitor".
 */

import { deriveRequestIntent } from '../src/orchestrator/requestIntent.js';

describe('One reading of the request, shared by the router and the judgement', () => {
    test('the request that provoked this implies a new script AND recurrence', () => {
        const i = deriveRequestIntent('Set up a script to monitor my CPU usage every hour');
        expect(i.impliesNewScript).toBe(true);
        expect(i.recurringIntent).toBe(true);
    });

    test('"every hour" is recurring on its own, without the word monitor', () => {
        // The inherited pattern was `every \d+`, which needs a digit. "Run the backup
        // every hour" was read as a one-off — the mistake routing rule 8 exists to
        // prevent, arriving through the detector rather than the router.
        const i = deriveRequestIntent('write a script to run the backup every hour');
        expect(i.recurringIntent).toBe(true);
        expect(i.impliesNewScript).toBe(true);
    });

    test('other recurrence phrasings are all caught', () => {
        for (const w of ['hourly', 'daily', 'nightly', 'every 15 minutes', 'each morning', 'periodically']) {
            expect(deriveRequestIntent(`write a script to check disk space ${w}`).recurringIntent).toBe(true);
        }
    });

    test('`automate` counts as a create verb — the drift that existed', () => {
        expect(deriveRequestIntent('automate the nightly backup job').impliesNewScript).toBe(true);
    });

    test('running an existing script is not a request to create one', () => {
        expect(deriveRequestIntent('run my disk_monitor.ps1').impliesNewScript).toBe(false);
        expect(deriveRequestIntent('what is the weather today').impliesNewScript).toBe(false);
    });

    test('the outcome assertion reads intent from the same function', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/orchestrator/outcomeAssertion.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // The router deciding a turn and the assertion judging it must read the
        // request the same way, or the assertion reports a shortfall the router had no
        // way to avoid.
        expect(code).toMatch(/deriveRequestIntent\(/);
        // And no copy is left behind to drift again.
        expect(code).not.toMatch(/create\|build\|write\|make\|generate/);
        expect(code).not.toMatch(/script\|automation\|tool\|program\|utility/);
    });
});

describe('The correction is reachable from both routes', () => {
    let code;

    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');
        code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    });

    test('one implementation, called from two places', () => {
        // Definition plus exactly two call sites. A third inline copy is how this
        // came to exist on one route only.
        expect((code.match(/#selfCorrectRouting\(/g) || []).length).toBe(3);
    });

    test('both inner methods call it', () => {
        for (const decl of ['async #processIntentInner(', 'async #processIntentLocalFirstInner(']) {
            const start = code.indexOf(decl);
            expect(start).toBeGreaterThan(-1);
            // Scan forward to the next method declaration to stay inside this one.
            const rest = code.slice(start + decl.length);
            const nextMethod = rest.search(/\n    (async )?#[a-zA-Z]+\(/);
            const body = nextMethod === -1 ? rest : rest.slice(0, nextMethod);
            expect(body).toMatch(/#selfCorrectRouting\(/);
        }
    });

    test('it runs BEFORE the trust-chain gate on both routes', () => {
        // The correction is what puts the action INTO CODE_GENERATION_ACTIONS.
        // Running it afterwards would decide the trust chain from the very token the
        // correction exists to replace.
        // `this.` is load-bearing: without it the DEFINITION matches too, and the
        // ordering assertion then passes vacuously for it — the next
        // CODE_GENERATION_ACTIONS anywhere later in the file satisfies it. A guard
        // that counts its own definition as a call site is checking three things and
        // proving two.
        let from = 0;
        let checked = 0;
        for (;;) {
            const call = code.indexOf('this.#selfCorrectRouting(routingPlan', from);
            if (call === -1) break;
            const gate = code.indexOf('CODE_GENERATION_ACTIONS.has(routingPlan.action)', call);
            expect(gate).toBeGreaterThan(call);
            checked++;
            from = call + 1;
        }
        expect(checked).toBe(2);
    });

    test('a recurring request that needs scheduling is recorded, not guessed at', () => {
        // A recurring request needs the script to exist before it can be scheduled, so
        // the turn creates it and the outcome assertion reports the schedule as still
        // unmet. Inventing a cron expression to "finish the job" would be a guess
        // presented as the operator's instruction.
        expect(code).toMatch(/schedulingStillRequired/);
    });
});
