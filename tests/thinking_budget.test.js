/**
 * tests/thinking_budget.test.js
 * ------------------------------
 * A reasoning model's thinking and its answer share one token budget.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 *
 * `num_predict` caps the TOTAL. A model that reasons for longer than the budget
 * allows stops on `done_reason: "length"` having produced reasoning and no answer
 * at all. CAIRN read only `message.content`, so that arrived as an empty string
 * and was reported as *"the model returned nothing at all"* — true, useless, and
 * blaming the model for a budget this side chose.
 *
 * Measured against `qwen3.5:35b-a3b`, same prompt, 2026-09-02:
 *
 *     num_predict 120    878 chars thinking, content "",          done "length"
 *     num_predict 1500   878 chars thinking, content "BRIDGE OK", done "stop"
 *
 * ── AND IT IS NOT ONLY THE BIG REMOTE MODELS ────────────────────────────────
 *
 * `qwen3.8:latest` on the operator's own machine reports `thinking` too. Neither
 * tag says so, which is why the capability is probed from `/api/show` and never
 * inferred from the name — the `name.includes(...)` table this fleet removed once
 * already for failing in both directions.
 */

import {
    budgetFor,
    modelThinks,
    exhaustedByThinking,
    renderThinkingExhaustion,
    THINKING_HEADROOM_TOKENS,
    MAX_THINKING_BUDGET,
} from '../src/fleet/thinkingBudget.js';

const REGISTRY = {
    'qwen3.5:35b-a3b': { thinks: true },
    'qwen3.8:latest': { thinks: true },
    'llama3.2:1b': { thinks: false },
    'never-probed:1b': {},
};

describe('who gets extra budget', () => {
    test('[1] a probed thinking model does', () => {
        const r = budgetFor('qwen3.5:35b-a3b', REGISTRY, 2048);
        expect(r.adjusted).toBe(true);
        expect(r.numPredict).toBe(2048 + THINKING_HEADROOM_TOKENS);
    });

    test('[2] a non-thinking model is untouched', () => {
        // Load-bearing: raising this for everything would change the cost and
        // latency of every call in the product to fix a fault in some of them.
        const r = budgetFor('llama3.2:1b', REGISTRY, 2048);
        expect(r.adjusted).toBe(false);
        expect(r.numPredict).toBe(2048);
    });

    test('[3] an UNPROBED model is treated as non-thinking, not as unknown', () => {
        // Reproduces the previous behaviour exactly rather than guessing on a
        // value that changes how many tokens every call is allowed.
        expect(budgetFor('never-probed:1b', REGISTRY, 2048).adjusted).toBe(false);
        expect(budgetFor('not-in-registry:7b', REGISTRY, 2048).adjusted).toBe(false);
        expect(modelThinks('never-probed:1b', REGISTRY)).toBe(false);
    });

    test('[4] a local model that thinks gets it too', () => {
        // The operator's own qwen3.8:latest reports the capability. This is not a
        // remote-host problem.
        expect(budgetFor('qwen3.8:latest', REGISTRY, 2048).adjusted).toBe(true);
    });

    test('[5] the raise is bounded — a runaway is still a fault', () => {
        const r = budgetFor('qwen3.5:35b-a3b', REGISTRY, MAX_THINKING_BUDGET);
        expect(r.numPredict).toBe(MAX_THINKING_BUDGET);
        expect(r.adjusted).toBe(false);
    });

    test('[6] the adjustment explains itself', () => {
        // A token budget that silently differs from what a caller asked for is
        // exactly the kind of adjustment that becomes folklore.
        const r = budgetFor('qwen3.5:35b-a3b', REGISTRY, 2048);
        expect(r.reason).toContain('qwen3.5:35b-a3b');
        expect(r.reason).toContain('2048');
        expect(r.reason).toContain(String(2048 + THINKING_HEADROOM_TOKENS));
    });
});

describe('telling exhaustion apart from an ordinary empty answer', () => {
    test('[7] the real failure is recognised', () => {
        // The measured case: reasoned, produced nothing, stopped on length.
        expect(
            exhaustedByThinking({ content: '', thinking: 'a long chain of reasoning', doneReason: 'length' }),
        ).toBe(true);
    });

    test('[8] a truncated REAL answer is not this', () => {
        // done_reason "length" alone is ordinary truncation. Treating it as
        // exhaustion would replace a partial answer with a diagnostic.
        expect(
            exhaustedByThinking({ content: 'a partial answer', thinking: 'reasoning', doneReason: 'length' }),
        ).toBe(false);
    });

    test('[9] a model that chose to say nothing is not this either', () => {
        // Reasoned, produced nothing, and stopped NATURALLY. That is the model's
        // decision, not a budget fault, and the two need different actions.
        expect(exhaustedByThinking({ content: '', thinking: 'reasoning', doneReason: 'stop' })).toBe(false);
    });

    test('[10] an empty answer with no reasoning at all is not this', () => {
        expect(exhaustedByThinking({ content: '', thinking: '', doneReason: 'length' })).toBe(false);
        expect(exhaustedByThinking({})).toBe(false);
    });

    test('[11] the message blames the budget, not the model', () => {
        const msg = renderThinkingExhaustion('qwen3.5:122b', 3072);
        expect(msg).toContain('qwen3.5:122b');
        expect(msg).toContain('3072');
        expect(msg).toMatch(/budget on this side, not a failure of the model/i);
    });
});
