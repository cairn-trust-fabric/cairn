/**
 * tests/sota_recommendation_provenance.test.js
 * ---------------------------------------------
 * A model recommendation is a claim about the outside world. This suite pins
 * the rule that it may not carry evidence it did not earn.
 *
 * THE DEFECT THIS PINS
 * `getHardwareFallbackRecs()` returned a hardcoded list in which every entry
 * carried:
 *
 *     release_date: '2026 SOTA Release'
 *     source_name:  'LMSYS Leaderboard'
 *     source_url:   'https://chat.lmsys.org'
 *     reason:       'Ultra-fast sub-30ms security policy gatekeeper.'
 *
 * Nothing consulted LMSYS or EvalPlus. Nothing measured 30ms. The models named
 * are 2024 releases labelled as 2026 SOTA. The panel then rendered the date as a
 * badge and the source as a GREEN CLICKABLE LINK with an external-link icon,
 * under the heading "Web-Grounded Upgrade Recommendations", with the status feed
 * reading "Web-grounded recommendations ready."
 *
 * Four surfaces, one fabrication: a hardcoded list presented as a dated, cited,
 * freshly searched result, in the affirmative colour, with a receipt attached.
 * That is §1 at its most complete — not a wrong value but a manufactured
 * evidence trail, which is worse, because it survives being checked casually.
 *
 * AND THE DELIVERY PATH THREW
 * `broadcastFallbackRecommendations` called `getHardwareFallbackRecs` from
 * module scope while it was declared inside `fetchWebRecommendations`. It raised
 * ReferenceError on its first statement on every call. Its documented purpose
 * was to guarantee the UI receives a recommendations_ready event when the live
 * search times out; the API route caught the error into console.error, a surface
 * with no reader in a packaged build (§5), and the panel spun forever.
 *
 * That one is asserted by CALLING it. A test that imported it and checked it was
 * a function would have passed throughout.
 */

import {
    getHardwareFallbackRecs,
    broadcastStaticMatrix,
    broadcastFallbackRecommendations,
    RECOMMENDATION_PROVENANCE,
} from '../src/fleet/harness.js';

describe('The built-in list does not dress itself as a search result', () => {
    const lists = [
        ['large host', getHardwareFallbackRecs(128)],
        ['small host', getHardwareFallbackRecs(8)],
    ];

    test.each(lists)('%s: no entry carries a citation or a release date', (_label, recs) => {
        expect(recs.length).toBeGreaterThan(0);
        for (const r of recs) {
            // The three fields the panel renders as evidence.
            expect(r.release_date).toBeUndefined();
            expect(r.source_name).toBeUndefined();
            expect(r.source_url).toBeUndefined();
        }
    });

    test.each(lists)('%s: every entry states that it is static', (_label, recs) => {
        for (const r of recs) {
            expect(r.provenance).toBe(RECOMMENDATION_PROVENANCE.STATIC);
            // Carried per entry, not once on the envelope: the panel caches the
            // array to localStorage and replays it without the envelope.
            expect(r.provenanceNote).toMatch(/built-in|not searched|not a current recommendation/i);
        }
    });

    test.each(lists)('%s: no reason quotes a measurement nobody took', (_label, recs) => {
        for (const r of recs) {
            // "Ultra-fast sub-30ms security policy gatekeeper" named a latency
            // this project has never measured for that model on any machine —
            // the calcTpsVal defect (a speed under a heading, interpolated from
            // a model name) arriving through a different door.
            expect(r.reason).not.toMatch(/\d+\s*ms\b/i);
            expect(r.reason).not.toMatch(/\d+\s*t\/s\b/i);
            // And no freshness claim, which is what "2026 SOTA Release" was.
            expect(r.reason).not.toMatch(/\bSOTA\b|state.of.the.art|latest release/i);
        }
    });

    test('every pillar is covered, so the list is still useful', () => {
        const roles = getHardwareFallbackRecs(128)
            .map((r) => r.role)
            .sort();
        expect(roles).toEqual(['atlas', 'beacon', 'cairn', 'compass', 'crucible', 'forge', 'path'].sort());
    });

    test('host memory still changes the recommendation', () => {
        // The honesty fix must not flatten the one thing this list is FOR.
        const big = getHardwareFallbackRecs(128).find((r) => r.role === 'forge');
        const small = getHardwareFallbackRecs(8).find((r) => r.role === 'forge');
        expect(big.model).not.toBe(small.model);
    });
});

describe('The fallback broadcast actually broadcasts', () => {
    test('broadcastFallbackRecommendations does not throw, and emits recommendations', () => {
        // Asserted by CALLING it. It raised ReferenceError on every invocation
        // for as long as it existed, and any test that merely checked it was
        // exported would have been green throughout.
        const sent = [];
        expect(() => broadcastFallbackRecommendations((m) => sent.push(m))).not.toThrow();

        expect(sent).toHaveLength(1);
        expect(sent[0].type).toBe('recommendations_ready');
        expect(sent[0].recommendations.length).toBeGreaterThan(0);
        expect(sent[0].source).toBe(RECOMMENDATION_PROVENANCE.STATIC);
    });

    test('the envelope names the provenance so the panel can read it', () => {
        const sent = [];
        broadcastStaticMatrix((m) => sent.push(m), 64);
        expect(sent[0].source).toBe(RECOMMENDATION_PROVENANCE.STATIC);
        // The panel keys its heading off this. 'hardware_matrix' was the old
        // value and was never read by anything.
        expect(sent[0].recommendations.every((r) => r.provenance === sent[0].source)).toBe(true);
    });

    test('a missing broadcaster is not an error, and still returns the list', () => {
        // The API layer calls this inside a catch. Throwing here would replace
        // one silent failure with another.
        expect(() => broadcastFallbackRecommendations(null)).not.toThrow();
        expect(broadcastStaticMatrix(null, 64).length).toBeGreaterThan(0);
    });
});

describe('The panel does not restate the claim the data dropped', () => {
    // A source scan, because the renderer is inline in index.html with no module
    // boundary to import — the case handover §9 allows, with the scanner guarded.
    // Comments are stripped first: four of the nine pinned-source failures in
    // that section matched a COMMENT explaining the very defect being guarded,
    // and the comments added here quote the removed strings verbatim.
    const stripComments = (src) =>
        src
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:])\/\/.*$/gm, '$1')
            .replace(/<!--[\s\S]*?-->/g, '');

    let stripped;
    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        stripped = stripComments(await fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8'));
    });

    test('the heading is chosen, not asserted', () => {
        // It was a single unconditional template literal reading "Web-Grounded
        // Upgrade Recommendations", printed over the built-in list too.
        expect(stripped).toContain('Built-In Compatibility List');
        expect(stripped).toMatch(/provenance === 'static_matrix'/);
    });

    test('the status feed distinguishes a search from a fallback', () => {
        expect(stripped).toContain('Showing the built-in compatibility list');
    });

    test('the panel does not claim a basis the data does not have', () => {
        // ── TWO SENTENCES, BOTH MEASUREMENTS THAT NEVER HAPPENED ────────────
        // 1. "Based on your hardware limits and fleet performance, these are the
        //    current SOTA models recommended." Host memory went to Gemini as one
        //    advisory line in a prompt and nothing enforced it; no benchmark
        //    figure was in that prompt or in the built-in matrix at all.
        // 2. "Incumbent Fleet Evaluated: N installed model(s) assessed against
        //    host hardware capacity." Printed on every render, including the
        //    "Assess Fleet SOTA Upgrades" button, which runs no benchmark.
        //
        // Both are authored prose in the grammar of a measurement — the same
        // defect as `0.5 t/s` beside six pillars and the two hardcoded Trust
        // cards — and the first is why the missing feasibility check went
        // unnoticed: a reader told the list respects their hardware does not
        // check whether it does.
        expect(stripped).not.toMatch(/Based on your hardware limits and fleet performance/i);
        expect(stripped).not.toMatch(/Incumbent Fleet Evaluated/i);
        expect(stripped).not.toMatch(/assessed against host hardware capacity/i);
    });

    test('each card states the size it was judged on, and how that size is known', () => {
        // The cards carried role, model, reason and a citation, and no size at
        // all — so an operator choosing between :14b and :32b on a 10 GB card had
        // nothing on this screen that distinguished them. §20 is the bill for
        // that: every phantom pillar pin was a larger sibling of what was running.
        expect(stripped).toMatch(/sizeLabel/);
        expect(stripped).toMatch(/Spills to system memory/);
        expect(stripped).toMatch(/Runs on the GPU/);
    });

    test('what was filtered out is shown, not silently dropped', () => {
        // §16's rule, in the direction that is easy to miss: a filtered list
        // rendered as the whole list gives guidance by withholding rows, which is
        // the same error as giving it by withholding controls.
        expect(stripped).toMatch(/withheld/);
        expect(stripped).toMatch(/withheld as too large for this machine/i);
    });

    test('a citation is gated on provenance, and marked unverified', () => {
        // The badge is rendered from model-asserted fields that nothing checks,
        // so it may not use the affirmative colour the panel uses for
        // "Installed" (#10b981), and it must say what it is.
        expect(stripped).toMatch(/canCite/);
        expect(stripped).toContain('(unverified)');
    });
});

describe('The vocabulary does not promise verification nobody performs', () => {
    test('registry_verified exists now, and only because something resolves', async () => {
        // This test used to assert the OPPOSITE: that no verified-sounding member
        // existed, because nothing in this codebase resolved a model name against
        // a registry and a value claiming otherwise would have been the defect the
        // vocabulary prevents. Its comment said "add it when something checks, and
        // this test should be what fails". modelAdvisor.js checks now, so it did,
        // and it changed from forbidding the member to constraining it.
        const values = Object.values(RECOMMENDATION_PROVENANCE);
        expect(values).toContain('static_matrix');
        expect(values).toContain('model_asserted');
        expect(values).toContain('registry_verified');

        // The constraint that replaces the prohibition: the module that stamps
        // registry_verified must be the one that fetches and parses the registry.
        // A cheaper module importing the value and applying it would restore the
        // original defect under a name that says it did not.
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const advisor = await fs.readFile(path.join(ROOT, 'src/fleet/modelAdvisor.js'), 'utf8');
        expect(advisor).toMatch(/REGISTRY_VERIFIED/);
        expect(advisor).toMatch(/parseLibraryIndex/);

        // And harness.js, which only ever asserts or falls back, must not claim it.
        const harness = await fs.readFile(path.join(ROOT, 'src/fleet/harness.js'), 'utf8');
        expect(harness).not.toMatch(/REGISTRY_VERIFIED/);
    });
});
