/**
 * tests/context_demand.test.js
 * -----------------------------
 * Acceptance suite for: sizing the context window from what the work actually
 * needs, instead of from a constant somebody reasoned their way to.
 *
 * ─── THE TWO GUESSES THIS REPLACES ───────────────────────────────────────────
 *
 * `contextWindow.js` sized a window from the architecture maximum and a memory
 * estimate. Neither says anything about the workload, and on the author's machine
 * on 2026-08-19 they were wrong in both directions at once:
 *
 *     model                window offered   prompts actually sent
 *     qwen2.5-coder:14b        27,306          ~600-800 tokens
 *     gemma2:2b                 8,192            6,114 tokens
 *
 * The coder holds PATH, FORGE and CRUCIBLE and was handed thirty times the
 * largest prompt it had ever seen — about 7.5 GB of KV cache, which does not fit
 * beside 9 GB of weights on a 10 GB card, so it spilled to system RAM and ran
 * several times slower for headroom nothing used.
 *
 * The fix applied first was a 4,096-token floor, defended in a comment about what
 * a coding agent "should" need. The first measurement taken contradicted it. Both
 * numbers were guesses about a workload made by people not looking at the
 * workload — which is the actual defect, and it is not fixed by choosing a better
 * constant.
 *
 * Ollama has reported the true figure on every call from the beginning:
 * `prompt_eval_count`, its own tokeniser's count of what the model was shown.
 * `runLocalModel` already read it, to bill tokens, and threw it away.
 *
 * ─── WHAT THESE TESTS ARE ABOUT ──────────────────────────────────────────────
 *
 * Mostly restraint. A floor derived from observation can only ever RAISE a
 * window, and only within what the architecture permits. That it can only raise
 * is what makes a single observation safe to act on — the protection against a
 * small first prompt is the margin, not a waiting period. Every test below that
 * looks like it is testing a refusal is testing the thing that keeps this from
 * becoming a third guess.
 *
 * Runs fully offline. No model is called and nothing is written to the vault.
 */

import { jest } from '@jest/globals';
import {
    recordPromptTokens,
    demandFloorFor,
    getContextDemand,
    _resetContextDemand,
    _cancelPendingFlush,
} from '../src/fleet/contextDemand.js';
import { numCtxFor } from '../src/fleet/contextWindow.js';

beforeEach(() => _resetContextDemand({}));
// `recordPromptTokens()` arms a real 10-second debounced write on every call in
// this file. "Runs fully offline. Nothing is written to the vault" was true
// only for the duration of each test -- the armed timer survives it and fires
// into whatever CAIRN_VAULT_DIR happens to be by then, in a later suite's
// worker. Cancelled rather than merely reset, so nothing outlives this file.
afterAll(() => {
    _cancelPendingFlush();
    jest.useRealTimers();
});

/** Feed one model n identical observations. */
const observe = (model, tokens, times = 1) => {
    for (let i = 0; i < times; i++) recordPromptTokens(model, tokens);
};

describe('recording what Ollama reported', () => {
    test('the peak is kept, not the last value', () => {
        observe('m', 500);
        observe('m', 9000);
        observe('m', 300);
        expect(getContextDemand().m.peakTokens).toBe(9000);
        expect(getContextDemand().m.observations).toBe(3);
    });

    test('a missing or zero count is not an observation', () => {
        // Ollama omits `prompt_eval_count` when it served the prompt from its own
        // cache. Recording that as "this call needed no context" would drag the
        // peak down on precisely the models used most.
        observe('m', 4000);
        recordPromptTokens('m', 0);
        recordPromptTokens('m', null);
        recordPromptTokens('m', undefined);
        recordPromptTokens('m', NaN);
        recordPromptTokens('m', -1);
        expect(getContextDemand().m).toMatchObject({ peakTokens: 4000, observations: 1 });
    });

    test('a call with no model name records nothing', () => {
        recordPromptTokens(null, 4000);
        recordPromptTokens('', 4000);
        expect(getContextDemand()).toEqual({});
    });

    test('models are tracked separately', () => {
        observe('small', 400, 6);
        observe('big', 7000, 6);
        expect(getContextDemand().small.peakTokens).toBe(400);
        expect(getContextDemand().big.peakTokens).toBe(7000);
    });
});

describe('what the record is allowed to claim', () => {
    test('one observation counts, because a floor can only raise', () => {
        // ── THE THRESHOLD THIS REPLACES ─────────────────────────────────────
        // It was 5, on the argument that the first prompt a model sees is the
        // smallest it will ever see and sizing on it would shrink the window
        // exactly as the session starts needing it.
        //
        // That is true of a TARGET and false of a FLOOR, and this is a floor: it
        // never lowers a window. So one observation cannot do the harm the
        // threshold guarded against, while withholding it does real harm —
        // qwen2.5-coder:14b sat at 1,820 tokens with a measured 790-token demand
        // for four calls, waiting for evidence CAIRN already had.
        //
        // The protection against a small first prompt is the margin, not a delay.
        observe('m', 5000);
        const floor = demandFloorFor('m');
        expect(floor).not.toBeNull();
        expect(floor.observations).toBe(1);
        expect(floor.tokens).toBeGreaterThan(5000);
    });

    test('an unobserved model says nothing rather than zero', () => {
        // Null is "no evidence" and the caller falls back to what it would have
        // done anyway. Zero would be a claim, and the claim would be wrong.
        expect(demandFloorFor('never-seen')).toBeNull();
    });

    test('the floor covers the reply as well as the prompt', () => {
        // num_ctx holds the prompt AND everything generated from it. A floor at
        // the bare peak leaves no room for the answer, which is why a peak is
        // wrong even in principle rather than merely tight.
        observe('m', 1000, 5);
        const withDefault = demandFloorFor('m');
        const withBigger = demandFloorFor('m', 8000);
        expect(withBigger.tokens).toBeGreaterThan(withDefault.tokens);
        expect(withDefault.tokens).toBeGreaterThan(1000 + 2048);
    });

    test('the reported peak and sample size travel with the floor', () => {
        // A number that cannot say what it is based on is the thing this whole
        // area was rebuilt to stop producing.
        observe('m', 3000, 7);
        expect(demandFloorFor('m')).toMatchObject({ peakTokens: 3000, observations: 7 });
    });
});

describe('the floor raises a window, and never lifts a cap', () => {
    const registry = {
        // Memory-capped well below what the architecture allows.
        'tight:14b': { numCtx: 4096, contextBasis: 'capped_by_memory', architectureMaxCtx: 32768 },
        // Already generous.
        'roomy:8b': { numCtx: 27000, contextBasis: 'capped_by_memory', architectureMaxCtx: 131072 },
        // At its architecture limit; there is nowhere further to go.
        'atmax:2b': { numCtx: 8192, contextBasis: 'architecture', architectureMaxCtx: 8192 },
    };

    test('a model whose real prompts exceed its window is raised', () => {
        observe('tight:14b', 6000, 5);
        const r = numCtxFor('tight:14b', registry, { demandFloor: demandFloorFor('tight:14b') });
        expect(r.tokens).toBeGreaterThan(4096);
        expect(r.basis).toBe('observed_demand');
        // And it says why, naming the evidence.
        expect(r.reason).toMatch(/6000 tokens over 5 observed calls/);
    });

    test('a window already above observed demand is left alone', () => {
        // The common case, and the one that must not churn. 700-token prompts
        // against a 27,000-token window need no intervention at all.
        observe('roomy:8b', 700, 20);
        const r = numCtxFor('roomy:8b', registry, { demandFloor: demandFloorFor('roomy:8b') });
        expect(r.tokens).toBe(27000);
        expect(r.basis).toBe('capped_by_memory');
    });

    test('the architecture maximum is never exceeded, whatever the demand', () => {
        // Asking for a window the model does not have is not a bigger window, it
        // is a failed request.
        observe('atmax:2b', 7000, 10);
        const r = numCtxFor('atmax:2b', registry, { demandFloor: demandFloorFor('atmax:2b') });
        expect(r.tokens).toBe(8192);
    });

    test('demand raises only up to the architecture maximum, not past it', () => {
        observe('tight:14b', 20000, 10);
        const floor = demandFloorFor('tight:14b');
        // 3x margin on 20000 + 2048 is far beyond the 32768 the model supports.
        expect(floor.tokens).toBeGreaterThan(32768);
        const r = numCtxFor('tight:14b', registry, { demandFloor: floor });
        expect(r.tokens).toBe(32768);
    });

    test('with no demand record the resolver behaves exactly as before', () => {
        // The whole feature has to be inert on a fresh install, or a first run
        // behaves differently from every later one for reasons nobody can see.
        for (const key of Object.keys(registry)) {
            expect(numCtxFor(key, registry, { demandFloor: null })).toEqual(numCtxFor(key, registry));
        }
    });

    test('an unprobed model is not rescued by demand', () => {
        // No numCtx means the probe has not finished or failed. That is a
        // different problem, and the honest answer is still the disclosed
        // default — inventing a window out of prompt sizes would report a
        // measurement CAIRN does not have.
        observe('unprobed:1b', 9000, 10);
        const r = numCtxFor(
            'unprobed:1b',
            { 'unprobed:1b': { numCtx: null, contextBasis: 'not_probed' } },
            { demandFloor: demandFloorFor('unprobed:1b') },
        );
        expect(r.basis).toBe('unknown');
    });
});

describe('the measured cases that produced this module', () => {
    // Real figures from the author machine, 2026-08-19, read from Ollama own
    // prompt_eval_count rather than estimated from characters.
    test('qwen2.5-coder:14b is not inflated by a workload it does not have', () => {
        // 600-800 token prompts. The old 4,096 floor was defended as protecting
        // this model, and it never needed protecting.
        const registry = {
            'qwen2.5-coder:14b': {
                numCtx: 4096,
                contextBasis: 'capped_by_memory',
                architectureMaxCtx: 32768,
            },
        };
        observe('qwen2.5-coder:14b', 800, 20);
        const r = numCtxFor('qwen2.5-coder:14b', registry, {
            demandFloor: demandFloorFor('qwen2.5-coder:14b'),
        });
        // 3 x (800 + 2048) = 8544, so it is raised — but nowhere near the 27,306
        // the fallback rule was handing it, and its KV cache still fits the card.
        expect(r.tokens).toBeGreaterThan(4096);
        expect(r.tokens).toBeLessThan(12000);
    });

    test('gemma2:2b, at 75% of its window, is the one that genuinely needs room', () => {
        // 6,114 tokens into an 8,192 architecture window on ordinary research
        // turns. There is nowhere to raise it to — the architecture is the cap —
        // and that is the finding: this model is the wrong size for the job, which
        // is a fleet decision and not something a window can fix.
        const registry = {
            'gemma2:2b': { numCtx: 8192, contextBasis: 'architecture', architectureMaxCtx: 8192 },
        };
        observe('gemma2:2b', 6114, 10);
        const floor = demandFloorFor('gemma2:2b');
        expect(floor.tokens).toBeGreaterThan(8192);
        expect(numCtxFor('gemma2:2b', registry, { demandFloor: floor }).tokens).toBe(8192);
    });
});

describe('the floor that is arithmetic rather than taste', () => {
    // A window smaller than the generation CAIRN is about to request cannot
    // succeed at any workload, observed or not. Derived from `num_predict`, a
    // value this codebase sets, rather than from an opinion about what an agent
    // needs — which is how the discarded 4,096 constant was arrived at.
    const registry = {
        'tiny-window:14b': {
            numCtx: 1820,
            contextBasis: 'capped_by_memory',
            architectureMaxCtx: 32768,
        },
    };

    test('a window below the generation budget is raised on the FIRST call', () => {
        // The regression that removing the invented floor introduced: the demand
        // record is empty until a call has been made, so nothing else can catch
        // this one.
        const r = numCtxFor('tiny-window:14b', registry, { demandFloor: null, reservedForOutput: 2048 });
        expect(r.tokens).toBeGreaterThanOrEqual(4096);
        expect(r.basis).toBe('generation_floor');
        expect(r.reason).toMatch(/2048 generated tokens/);
    });

    test('it scales with the generation actually requested', () => {
        const small = numCtxFor('tiny-window:14b', registry, { reservedForOutput: 256 });
        const large = numCtxFor('tiny-window:14b', registry, { reservedForOutput: 4096 });
        expect(large.tokens).toBeGreaterThan(small.tokens);
    });

    test('observed demand outranks it once demand is the larger of the two', () => {
        observe('tiny-window:14b', 9000);
        const r = numCtxFor('tiny-window:14b', registry, {
            demandFloor: demandFloorFor('tiny-window:14b'),
            reservedForOutput: 2048,
        });
        expect(r.basis).toBe('observed_demand');
        expect(r.tokens).toBeGreaterThan(4096);
    });

    test('it never exceeds the architecture maximum either', () => {
        const capped = {
            'small-arch:2b': { numCtx: 2048, contextBasis: 'architecture', architectureMaxCtx: 2048 },
        };
        expect(numCtxFor('small-arch:2b', capped, { reservedForOutput: 8192 }).tokens).toBe(2048);
    });

    test('a window already above it is left completely alone', () => {
        const roomy = {
            'fine:8b': { numCtx: 27000, contextBasis: 'capped_by_memory', architectureMaxCtx: 131072 },
        };
        expect(numCtxFor('fine:8b', roomy, { reservedForOutput: 2048 })).toEqual({
            tokens: 27000,
            basis: 'capped_by_memory',
        });
    });
});
