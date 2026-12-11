/**
 * tests/fleet_prewarm_honesty.test.js
 *
 * A model that did not load must not be reported as ready.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * Observed 2026-08-22 in the Linux container (ROADMAP-V3 R5a), against an Ollama
 * that was running with an EMPTY model registry. CAIRN logged, in this order:
 *
 *     [FLEET VERIFICATION] Ollama registry empty or offline.
 *     [Harness] No models found in registry. Is Ollama running?
 *     [FLEET] Model llama3:latest pre-warmed and ready.
 *     [FLEET] Pre-warm complete: 2/2 tasks ready.
 *
 * It detected the empty registry twice and then reported success. Three separate
 * defects stacked to produce that:
 *
 *   1. `if (res.ok)` guarded only the BODY PARSE. `markModelWarm()`, the counter
 *      and the "pre-warmed and ready" line all ran unconditionally, so a 404
 *      "model not found" was indistinguishable from a load.
 *   2. `warmedCount++` appeared in all FOUR branches — both successes and both
 *      failures — so `warmed/total` was an attempt count wearing the word
 *      "ready", structurally incapable of showing a shortfall.
 *   3. The UI's `warmup_complete` handler relabelled every row 'VRAM Loaded OK',
 *      including rows it had marked 'failed' a second earlier.
 *
 * ── WHY IT SURVIVED ─────────────────────────────────────────────────────────
 * On a developer machine Ollama has models, so the failure branch never ran. It
 * took a clean environment where Ollama was PRESENT BUT EMPTY — which is the
 * ordinary state of a fresh container — to separate "reachable" from "has what
 * you asked for".
 *
 * This is the §45.2 shape: a success report over something that did not happen,
 * in a product whose entire value is reporting accurately on what happened.
 */

import fs from 'fs/promises';

const FLEET = new URL('../src/fleet/index.js', import.meta.url);
const UI = new URL('../public/components/index.js', import.meta.url);

/** The body of `preWarmModels`, which is where all three defects lived. */
async function preWarmSource() {
    const src = await fs.readFile(FLEET, 'utf8');
    const start = src.indexOf('export async function preWarmModels(');
    expect(start).toBeGreaterThan(-1);

    // Ends at the next top-level export.
    const after = src.indexOf('\nexport ', start + 10);
    return src.slice(start, after === -1 ? undefined : after);
}

/** Strip comments — they quote the defect at length and would match every guard. */
function codeOnly(block) {
    return block
        .split('\n')
        .filter((l) => {
            const t = l.trim();
            return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
        })
        .join('\n');
}

describe('pre-warm counts loads, not attempts', () => {
    test('a non-OK response from Ollama throws instead of being ignored', async () => {
        // The exact defect: `if (res.ok) { await res.json(); }` and then carry on
        // regardless. The guard must now be the negative one, and it must throw.
        const code = codeOnly(await preWarmSource());

        expect(code).toMatch(/if\s*\(\s*!res\.ok\s*\)/);
        expect(code).not.toMatch(/if\s*\(\s*res\.ok\s*\)\s*\{\s*await\s+res\.json\(\)\s*;?\s*\}/);
    });

    test('the success counter is not incremented on a failure path', async () => {
        // `warmedCount++` must not appear inside any catch block. It appeared in
        // both of them, which is what made 2/2 possible with zero models loaded.
        const block = await preWarmSource();
        const catches = [...block.matchAll(/\}\s*catch\s*\([^)]*\)\s*\{([\s\S]*?)\n        \}/g)];

        expect(catches.length).toBeGreaterThanOrEqual(2);
        for (const [, body] of catches) {
            expect(codeOnly(body)).not.toMatch(/warmedCount\s*\+\+/);
        }
    });

    test('progress is tracked separately from success', async () => {
        // The bar still has to advance on a failure. Merging the two counters is
        // precisely how a failure came to count as ready, so they stay separate.
        const code = codeOnly(await preWarmSource());
        expect(code).toMatch(/attemptedCount\s*\+\+/);
        expect(code).toMatch(/attempted:\s*attemptedCount/);
    });

    test('completion reports failures instead of only the ready count', async () => {
        const code = codeOnly(await preWarmSource());
        expect(code).toMatch(/failedCount/);
        expect(code).toMatch(/failed:\s*failedCount/);
        // The log line must be able to say FAILED.
        expect(code).toMatch(/FAILED/);
    });
});

describe('the UI cannot paint over a failure', () => {
    test('warmup_complete skips rows that already failed', async () => {
        const src = await fs.readFile(UI, 'utf8');
        const start = src.indexOf("if (data.type === 'warmup_complete')");
        expect(start).toBeGreaterThan(-1);
        const block = src.slice(start, start + 1800);

        // The unconditional relabel is gone, and a failed row is skipped.
        expect(codeOnly(block)).toMatch(/\.failed\)\s*return;/);
    });

    test('a failed row is recorded as failed when it fails', async () => {
        // The skip above is only as good as the flag it reads.
        const src = await fs.readFile(UI, 'utf8');
        expect(codeOnly(src)).toMatch(/warmupModelMap\[data\.model\]\.failed\s*=\s*true/);
    });

    test('progress follows attempts, so the ring advances on a failure', async () => {
        // The other half of the server fix, and it was MISSED first time round.
        // `warmed` stops incrementing on failure, so a UI that divides by `warmed`
        // freezes: with two of three models failing the ring sits at 0% while two
        // rows read "Failed to load", and the failed branch's own progress
        // recomputation becomes a guaranteed no-op.
        //
        // src/fleet/index.js broadcasts `attempted` for exactly this and the UI
        // did not read it -- a comment stating a requirement the code beside it
        // did not meet. Caught in code review, not by any test here.
        const src = await fs.readFile(UI, 'utf8');
        const code = codeOnly(src);

        expect(code).toMatch(/attempted\s*\?\?\s*d\.warmed/);
        // No progress calculation may divide by `warmed` any more.
        expect(code).not.toMatch(/\(data\.warmed\s*\/\s*data\.total\)/);
    });

    test('the completion message states the shortfall', async () => {
        const src = await fs.readFile(UI, 'utf8');
        const start = src.indexOf("if (data.type === 'warmup_complete')");
        const block = codeOnly(src.slice(start, start + 1800));
        expect(block).toMatch(/failed\s*>\s*0/);
        expect(block).toMatch(/failed to load/);
    });
});
