/**
 * tests/outcome_assertion_route_parity.test.js
 * --------------------------------------------
 * Disclosure happens at ONE exit point, so a new route cannot skip it.
 *
 * THE HISTORY THIS ENCODES
 * This file originally checked that both routing methods carried the snapshot
 * and the assertion. That was already the wrong test — it enumerated the routes
 * known at the time, so it passed while a third route fabricated an entire
 * assurance report:
 *
 *   1. processIntent guarded, processIntentLocalFirst not. A script requested in
 *      any message after the first was never syntax-checked, never sandboxed and
 *      never graded, and the synthesiser invented a grade for it.
 *   2. Both guarded — but `spawn_agents` returns ~200 lines earlier, and the
 *      browser-fallback branches return early as well. A2 came back with
 *      "Final Assurance Grade: A", invented Windows service names, and a
 *      recommendations section, for a script that was never written.
 *
 * Guards attached per route will always miss a route. So the test changed shape
 * with the code: it no longer asks "is every route guarded", it asks "is there
 * exactly one exit, and is it impossible to leave without passing through it".
 * That property does not need updating when a route is added, which is the whole
 * point — a test that must be extended by whoever adds the next route is a test
 * that will not be.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { Orchestrator } from '../src/orchestrator/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORCHESTRATOR = path.join(ROOT, 'src', 'orchestrator', 'index.js');

/**
 * Extract a method body by brace matching from the END of its signature.
 *
 * Starting from the first '{' after the name is wrong when the signature
 * destructures a parameter — `#runTurn(inner, { userMessage, ... })` matched the
 * parameter object and returned it as the body, so an earlier version of this
 * test reported the finaliser as empty and would have passed with the
 * disclosures deleted.
 */
function extractMethod(source, declaration) {
    const start = source.indexOf(declaration);
    if (start === -1) return null;

    let i = source.indexOf('(', start);
    let depth = 0;
    for (; i < source.length; i++) {
        if (source[i] === '(') depth++;
        else if (source[i] === ')' && --depth === 0) break;
    }
    const open = source.indexOf('{', i);
    if (open === -1) return null;

    depth = 0;
    for (let j = open; j < source.length; j++) {
        if (source[j] === '{') depth++;
        else if (source[j] === '}' && --depth === 0) return source.slice(open, j + 1);
    }
    return null;
}

describe('Turn finalisation — one exit, no per-route guards', () => {
    let source;

    beforeAll(async () => {
        source = await fs.readFile(ORCHESTRATOR, 'utf8');
    });

    test('the brace matcher survives a destructured parameter', () => {
        // Guarding the guard. If this regresses, every assertion below silently
        // inspects the wrong text.
        const body = extractMethod('class X { async m(a, { b, c }) { return 42; } }', 'async m(');
        expect(body).toContain('return 42');
        expect(body).not.toContain('b, c');
    });

    test('the public entry points delegate to the finaliser and do nothing else', () => {
        for (const decl of ['async processIntent(', 'async processIntentLocalFirst(']) {
            const body = extractMethod(source, decl);
            expect(body).not.toBeNull();
            expect(body).toContain('#runTurn(');
            // No work outside the finaliser: anything done here is by definition
            // outside the guarantee it provides.
            expect(body).not.toContain('executeTool(');
            expect(body).not.toContain('runLocalModel(');
        }
    });

    test('the finaliser snapshots, renders verification, and asserts outcomes', () => {
        const body = extractMethod(source, 'async #runTurn(');
        expect(body).not.toBeNull();
        expect(body).toContain('snapshotVaultState(');
        expect(body).toContain('renderVerificationDisclosure(');
        expect(body).toContain('#discloseOutcomes(');
    });

    test('the snapshot is taken before the inner turn runs', () => {
        // Taken afterwards it would include whatever the turn just wrote, and
        // the assertion would pass unconditionally — worse than not running.
        const body = extractMethod(source, 'async #runTurn(');
        expect(body.indexOf('snapshotVaultState(')).toBeLessThan(body.indexOf('await inner(ctx)'));
    });

    test('no inner method discloses on its own', () => {
        // Inline disclosure would reintroduce per-route handling and, worse,
        // double-render on the routes that have it.
        for (const decl of ['async #processIntentInner(', 'async #processIntentLocalFirstInner(']) {
            const body = extractMethod(source, decl);
            expect(body).not.toBeNull();
            expect(body).not.toContain('renderVerificationDisclosure(');
            expect(body).not.toContain('#discloseOutcomes(');
        }
    });

    test('the inner methods are private and unreachable from outside', () => {
        const o = new Orchestrator();
        expect(typeof o.processIntent).toBe('function');
        expect(typeof o.processIntentLocalFirst).toBe('function');
        expect(o.processIntentInner).toBeUndefined();
        expect(o.processIntentLocalFirstInner).toBeUndefined();
        expect(o.runTurn).toBeUndefined();
    });

    test('the early-return routes still exist, so this is not passing vacuously', () => {
        // The agent path and the browser fallbacks are the returns that were
        // missed. If they disappear, this suite must stop claiming to cover them.
        const inner = extractMethod(source, 'async #processIntentInner(');
        expect(inner).toContain("routingPlan.action === 'spawn_agents'");
        // The agent route's return was `modelUsed: 'multi-agent-local'` until
        // 2026-08-16, when attribution was added so a single-model plan could
        // reach Tier 2. The anchor is the fallback rather than the whole literal,
        // because pinning the exact expression makes this test fail on any change
        // to the line — which is what it just did, for a change that strengthened
        // the route it is here to protect.
        expect(inner).toMatch(/multi-agent-local/);
        // Several distinct return points, all funnelling through one exit.
        expect((inner.match(/\n\s+return \{/g) || []).length).toBeGreaterThan(2);
    });

    test('every route publishes its routing plan to the finaliser', () => {
        // Without this the assertion has no instruction to derive outcomes from
        // on the routes that return early.
        for (const decl of ['async #processIntentInner(', 'async #processIntentLocalFirstInner(']) {
            const body = extractMethod(source, decl);
            expect(body).toContain('ctx.routingPlan = routingPlan;');
        }
    });
});

describe('The grade assertion reads the same measurement as the disclosure', () => {
    test('#runTurn publishes the measured grade for sandbox_grade_achieved', async () => {
        // A3 printed a disclosure block stating `sandbox_executed` and, directly
        // beneath it, "no verification grade was recorded — the script was not
        // generated via FORGE, so sandbox execution could not have occurred".
        // Both were rendered faithfully; they read different sources, and the
        // assertion's source was never set. Two components built to stop the
        // system contradicting itself, contradicting each other.
        const src = await fs.readFile(ORCHESTRATOR, 'utf8');
        const start = src.indexOf('async #runTurn(');
        let i = src.indexOf('(', start);
        let depth = 0;
        for (; i < src.length; i++) {
            if (src[i] === '(') depth++;
            else if (src[i] === ')' && --depth === 0) break;
        }
        const open = src.indexOf('{', i);
        depth = 0;
        let body = '';
        for (let j = open; j < src.length; j++) {
            if (src[j] === '{') depth++;
            else if (src[j] === '}' && --depth === 0) {
                body = src.slice(open, j + 1);
                break;
            }
        }

        expect(body).toContain('plan.__sandboxGrade');
        // Same object the disclosure renders from — not a second lookup that can
        // drift away from it.
        expect(body).toContain('result.verification || ctx.verification');
        // And published before the assertion runs, or it reads undefined.
        expect(body.indexOf('plan.__sandboxGrade')).toBeLessThan(body.indexOf('#discloseOutcomes('));
    });
});

describe('A measurement from one turn cannot be rendered by the next', () => {
    // OBSERVED IN PRODUCTION, 2026-08-11.
    //
    // Turn 1: "Write a Python script that prints the first 20 Fibonacci numbers".
    // Saved, sandboxed, graded — correct.
    //
    // Turn 2, same conversation: "Research what the latest stable Python release
    // is". No code generated, nothing verified. It rendered:
    //
    //     Verification — measured by the system, not written by the model.
    //     - Script: `fibonacci.py`
    //     - Assurance grade: `sandbox_executed`
    //     ... the verbatim Fibonacci output ...
    //
    // The cause is `||` short-circuiting. The line was
    //   result.verification || ctx.verification || consumeLastSaveVerification()
    // so whenever the orchestrator had its own verification the consume never ran
    // and save_script's slot stayed loaded for the next turn to find.
    //
    // consumeLastSaveVerification's own comment says it is consumed rather than
    // read "so a later turn cannot render a stale grade as if it were its own".
    // The chain made that consume conditional on exactly the case it was guarding.
    //
    // This is §1 at its most expensive: not a wrong value, a REAL measurement
    // presented as belonging to work that never happened, under the one heading the
    // operator is told to trust over the model's prose.

    test('the save slot is drained unconditionally, not as a fallback branch', async () => {
        const src = await fs.readFile(ORCHESTRATOR, 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // Comments stripped first: the comment explaining this quotes the old
        // expression, and four of the nine failures in the 2026-08-08 session came
        // from a negative assertion matching a comment about the very bug.
        expect(code).not.toMatch(/\|\|\s*consumeLastSaveVerification\(\)/);
        // Drained on its own statement, so no operand ordering can skip it.
        expect(code).toMatch(/const\s+\w+\s*=\s*consumeLastSaveVerification\(\);/);
    });

    test('the drain happens before the value is chosen', async () => {
        // Reads the file itself: `source` is scoped to the first describe block in
        // this file, and referencing it from here threw "source is not defined" —
        // which the runner reports as a failing assertion rather than as a broken
        // test, so it would read as the property being violated.
        const src = await fs.readFile(ORCHESTRATOR, 'utf8');
        const body = extractMethod(src, 'async #runTurn(');
        expect(body).not.toBeNull();
        const drain = body.indexOf('consumeLastSaveVerification()');
        const choose = body.indexOf('const measured =');
        expect(drain).toBeGreaterThan(-1);
        expect(choose).toBeGreaterThan(-1);
        // Both found before comparing: `-1 < n` passes for the wrong reason.
        expect(drain).toBeLessThan(choose);
    });

    test('consumeLastSaveVerification really does clear on read', async () => {
        const { consumeLastSaveVerification } = await import('../tools/executor.js');
        // Whatever is there, a second read must be empty. If this ever returns a
        // value twice, draining first fixes nothing.
        consumeLastSaveVerification();
        expect(consumeLastSaveVerification()).toBeNull();
    });
});

describe('The learning loop is reachable from the turn path', () => {
    // THE HISTORY THIS ENCODES
    // Both learning tiers were built, unit-tested and listed as working in
    // docs/CLAIMS.md while never having run once. `recordOutcome` and
    // `induceSkill` are reachable only from Contract.settle(), and nothing outside
    // tests ever constructed a Contract — vault/memory.db held 0 rows in
    // model_outcomes against 302 ledger entries, and vault/skills/induced.json did
    // not exist. tests/learning_loop.test.js was green throughout, because it
    // proved the machinery works WHEN INVOKED and nothing proved it was invoked.
    //
    // So this asserts the property that was actually missing: the finaliser — the
    // one place every route must pass through — settles a contract. A unit test of
    // the learning modules cannot fail if this wire is cut again.
    let source;

    beforeAll(async () => {
        source = await fs.readFile(ORCHESTRATOR, 'utf8');
    });

    test('the finaliser settles a turn contract', () => {
        const body = extractMethod(source, 'async #runTurn(');
        expect(body).not.toBeNull();
        expect(body).toContain('#settleTurnContract(');
    });

    test('it settles from the same assertion the disclosure rendered', () => {
        // Two independent evaluations of one question is how the verification
        // block and the outcome assertion came to contradict each other on the
        // same page. The verdict routing learns from and the disclosure the
        // operator reads must be the same observation.
        const body = extractMethod(source, 'async #runTurn(');
        expect(body).toContain('assertion: outcome.assertion');
        expect(body.indexOf('#discloseOutcomes(')).toBeLessThan(body.indexOf('#settleTurnContract('));
    });

    test('the settle carries the real turn start, not its own construction time', () => {
        // The contract is built in the finaliser, so a constructor-time clock
        // reports ~0ms into the latency term of outcomeRouting's score.
        const body = extractMethod(source, 'async #runTurn(');
        expect(body).toContain('turnStartedAtMs');
        expect(body.indexOf('const turnStartedAtMs')).toBeLessThan(body.indexOf('await inner(ctx)'));
    });

    test('a failed check does not become a verdict against the model', () => {
        // checkFailed and a null assertion must stay distinguishable. Collapsing
        // them would record "criteria unmet" for a fault in CAIRN's own checker —
        // the environment-versus-competence line, which this codebase has had to
        // redraw in the sandbox probe, the syntax canary and the cost meter.
        const settle = extractMethod(source, 'async #settleTurnContract(');
        expect(settle).not.toBeNull();
        expect(settle).toContain('if (checkFailed) return null;');
        expect(settle).toContain('if (!assertion) return null;');

        const disclose = extractMethod(source, 'async #discloseOutcomes(');
        expect(disclose).toContain('checkFailed: true');
        expect(disclose).toContain('checkFailed: false');
    });

    test('the turn contract cannot park in REPAIRING and record nothing', () => {
        // A turn is over when it settles. Any repair budget sends every FAILING
        // turn to REPAIRING, which deliberately records no outcome — so the loop
        // would keep every success and drop every failure while appearing to work.
        const settle = extractMethod(source, 'async #settleTurnContract(');
        expect(settle).toContain('maxRepairAttempts: 0');
    });
});
