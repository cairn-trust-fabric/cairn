/**
 * tests/recency_guard.test.js
 * ----------------------------
 * An answer must not assert a time-sensitive fact it never looked up.
 *
 * THE OBSERVED FAILURE, 2026-08-11
 * "Research what the latest stable Python release is, then write me a short summary
 * of what changed in it" was answered with:
 *
 *     "As of my last update, the latest stable version of Python is 3.10.6."
 *
 * Nothing was searched. The system prompt already forbids exactly this — "you MUST
 * NOT answer from your internal knowledge... you must state that you cannot provide
 * a definitive answer without searching the web" — and the model narrated the
 * failure ("there was an oversight, as I did not provide information about the
 * latest stable Python release") before committing it anyway.
 *
 * A prompt instruction is a request the model honours most of the time, which is
 * the worst outcome available. `stripBoldMarkers` and `scriptedCommands` reached
 * the same conclusion: if the product promises something about its own output,
 * inference is not an acceptable way to keep the promise.
 *
 * TWO WAYS THIS FEATURE COULD BE WORSE THAN NOTHING, both pinned below:
 *
 *   - Firing on ordinary answers. Every false positive costs a real search, a real
 *     model call and real cloud spend on a turn that was fine.
 *   - Silently keeping the claim when grounding fails. An unverified version number
 *     shown without a caveat is the whole defect; shown with one it is the honest
 *     floor.
 */

import { assessRecency, renderGroundingNote } from '../src/orchestrator/recencyGuard.js';

describe('It fires on an unsourced claim about the present', () => {
    test('the real answer that provoked this', () => {
        const r = assessRecency(
            "It seems there was an oversight. As of my last update, the latest stable version of Python is 3.10.6. However, it's important to check the official Python website.",
            [],
        );
        expect(r.needsGrounding).toBe(true);
        // The evidence quote justifies an extra paid round trip to the operator, so
        // it has to be readable. An earlier version split on the nearest '.' and
        // produced "...version of Python is 3." — cut mid-version, because a version
        // number is full of dots.
        expect(r.evidence).toBe('As of my last update, the latest stable version of Python is 3.10.6.');
    });

    test('cutoff phrasing alone is enough — the model is saying so in words', () => {
        // The highest-precision signal available: not an inference about content,
        // but the model announcing it is answering from memory.
        for (const t of [
            'As of my knowledge cutoff I cannot be certain.',
            'At the time of my last training this was accurate.',
            "I don't have access to real-time data.",
            'My training data only goes up to a certain point.',
        ]) {
            expect(assessRecency(t, []).needsGrounding).toBe(true);
        }
    });

    test('a recency word and a specific value in one sentence', () => {
        expect(assessRecency('The current stable release is 3.12.4.', []).needsGrounding).toBe(true);
        expect(assessRecency('The most recent figures are from 2024.', []).needsGrounding).toBe(true);
    });
});

describe('It leaves ordinary answers alone', () => {
    test('a turn that actually searched is never re-grounded', () => {
        // This check is about MISSING grounding, not correctness. An answer that
        // searched and still got it wrong is a different problem.
        const r = assessRecency('The latest stable version of Python is 3.13.1.', ['search_web']);
        expect(r.needsGrounding).toBe(false);
        expect(r.grounded).toBe(true);
    });

    test('a bare version number is not a claim about the world', () => {
        // "install pandas 2.1.0" is a perfectly good unsourced sentence, and
        // treating it as a recency claim would fire a paid search constantly.
        expect(assessRecency('Install pandas 2.1.0 and then run the script.', []).needsGrounding).toBe(false);
    });

    test('a recency word far from any value does not count', () => {
        // Across a whole answer these co-occur by chance. Both shapes must appear in
        // the SAME sentence.
        const t = 'Use the latest approach here.\n\nThe server listens on port 8080.';
        expect(assessRecency(t, []).needsGrounding).toBe(false);
    });

    test('versions inside code are evidence, not assertions', () => {
        const fenced = 'Here you go:\n```\npip install requests==2.31.0  # latest\n```\nThat is all.';
        expect(assessRecency(fenced, []).needsGrounding).toBe(false);
        expect(assessRecency('Run `pip install django==5.0` for the current setup.', []).needsGrounding).toBe(
            false,
        );
    });

    test('empty and ordinary prose do nothing', () => {
        expect(assessRecency('', []).needsGrounding).toBe(false);
        expect(assessRecency('I have saved the script to the Automation Vault.', []).needsGrounding).toBe(
            false,
        );
    });
});

describe('The note explains the round trip the operator paid for', () => {
    const verdict = { basis: 'the answer asserts a current version', evidence: 'the latest is 3.10.6' };

    test('a successful re-answer says what it cost', () => {
        const note = renderGroundingNote({ ...verdict, searched: true, replaced: true });
        expect(note).toMatch(/rewritten from those results/i);
        // The cost is disclosed rather than hidden: a round trip the operator cannot
        // account for is worse than one they can, and it makes a false positive
        // visible as a false positive rather than as unexplained slowness.
        expect(note).toMatch(/one extra search and one extra model call/i);
        expect(note).toContain('the latest is 3.10.6');
    });

    test('a failed search NEVER leaves the claim looking sourced', () => {
        const note = renderGroundingNote({
            ...verdict,
            searched: true,
            replaced: false,
            reason: 'the search returned nothing usable',
        });
        expect(note).toMatch(/is NOT sourced/);
        expect(note).toMatch(/unverified/);
        expect(note).toContain('the search returned nothing usable');
    });

    test('a search that could not run says so, and still caveats the answer', () => {
        const note = renderGroundingNote({
            ...verdict,
            searched: false,
            replaced: false,
            reason: 'network unavailable',
        });
        expect(note).toMatch(/could not be run/);
        expect(note).toMatch(/unverified/);
    });
});

describe('The guard is wired into the single exit point', () => {
    let code;

    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');
        code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    });

    test('#runTurn grounds the prose before any measured block is appended', () => {
        const ground = code.indexOf('#groundRecencyClaims(');
        const verification = code.indexOf('renderVerificationDisclosure(measured)');
        expect(ground).toBeGreaterThan(-1);
        expect(verification).toBeGreaterThan(-1);
        // Grounding rewrites the answer. Running it after the verification block was
        // appended would re-synthesise text containing machine-rendered evidence,
        // and the rewrite would swallow it.
        expect(ground).toBeLessThan(verification);
    });

    test('the retrieval slot is drained unconditionally', () => {
        // The sibling slot for save verification was consumed inside a `||` chain,
        // so a grade from one turn was rendered by the next. A retrieval leaking
        // forward is the same defect pointed at grounding: turn N's search making
        // turn N+1's unsourced claim look sourced.
        expect(code).toMatch(/const retrievals = consumeTurnRetrievals\(\);/);
        expect(code).not.toMatch(/\|\|\s*consumeTurnRetrievals\(\)/);
    });

    test('it is bounded to one attempt per turn', () => {
        // A second failure is a real failure and must reach the operator rather than
        // becoming a loop they cannot see.
        expect(code).toMatch(/__recencyGroundingAttempted/);
    });

    test('the search goes through the governance gate, not around it', () => {
        const seg = code.slice(code.indexOf('#groundRecencyClaims(text, {'));
        expect(seg).toMatch(/toolRegistry\.executeTool\(\s*'search_web'/);
    });
});

describe('Retrieval is recorded at the gate, so every route counts', () => {
    test('search_memory is not treated as grounding', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/gateway/toolRegistry.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        const set = /RETRIEVAL_TOOLS = new Set\(\[([^\]]*)\]\)/.exec(code);
        expect(set).not.toBeNull();
        // Local memory can be exactly as stale as the model's weights. Retrieving
        // from it establishes nothing about a fact that changes over time, which is
        // the only thing this signal is used for.
        expect(set[1]).not.toContain('search_memory');
        expect(set[1]).toContain('search_web');
    });

    test('a retrieval that threw is not counted as grounding', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/gateway/toolRegistry.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // Recorded only after a completed dispatch: a failed search looked nothing
        // up, and counting it would let it stand in as grounding for a claim nothing
        // established.
        const push = code.indexOf('turnRetrievals.push(name)');
        // Inside `await withCallRecord(...)` since 2026-12-28, which returns only when it does.
        expect(code).toContain('const result = await withCallRecord(');
        const dispatch = code.indexOf('() => this.#dispatch(');
        expect(push).toBeGreaterThan(-1);
        expect(dispatch).toBeGreaterThan(-1);
        expect(dispatch).toBeLessThan(push);
    });
});
