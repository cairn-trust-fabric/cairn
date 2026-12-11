// src/fleet/contextDemand.js
//
// How much context does this model's work ACTUALLY need on this machine?
//
// ─── WHY THIS EXISTS ─────────────────────────────────────────────────────────
//
// `contextWindow.js` answers "how much may we give this model" from two inputs:
// what the architecture supports, and what the memory can hold. Neither of them
// is a statement about the work. Between them they produced, on the author's
// machine on 2026-08-19:
//
//     model                window offered   prompts actually sent
//     qwen2.5-coder:14b        27,306          ~600-800 tokens
//     qwen2.5:7b               18,475           ~2,500 tokens
//     gemma2:2b                 8,192            6,114 tokens
//
// The coder holds PATH, FORGE and CRUCIBLE and was offered a window thirty times
// the largest prompt it had ever been given. That is not free: its KV cache at
// 27,306 tokens is about 7.5 GB, which does not fit beside 9 GB of weights on a
// 10 GB card, so it spills to system RAM and runs several times slower — buying
// headroom for context that no measured workload uses.
//
// And the number that replaced it was 4,096: a constant, chosen by reasoning
// about what a coding agent "should" need, and then contradicted by the first
// measurement taken. Both the old default and its replacement were guesses about
// the workload made by people not looking at the workload.
//
// Ollama has been reporting the true figure on every single call since the
// beginning. `prompt_eval_count` is the exact number of tokens the model saw,
// after its own tokeniser, and `runLocalModel` already reads it — to bill tokens,
// and then throws it away. The measurement was free and already in hand.
//
// ─── WHAT THIS IS NOT ────────────────────────────────────────────────────────
//
// It is not a cap on the prompt. Nothing here shortens anything. It reports what
// has been observed so `numCtxFor` can stop reserving memory for a workload that
// does not exist, and so a window is never sized below work already seen.
//
// It is not a prediction either. A peak over N observations is a floor under what
// is needed, not a ceiling on it — the next prompt may be larger. So the margin
// below is generous, and an unobserved model is left entirely alone rather than
// being given a small window on no evidence.

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

/**
 * Resolved per call, not once at import.
 *
 * It was a top-level `const`, which freezes it at whichever `VAULT_DIR` was in
 * effect the first time this module was imported into a process. Production
 * never changes `CAIRN_VAULT_DIR` mid-run, so this was invisible there — but
 * `scheduleFlush()` below arms a debounced write that can land *seconds* after
 * the call that triggered it, and a Jest worker imports this module ONCE and
 * keeps it cached across every test FILE that runs in it. A suite that
 * exercises the real generation path, sets its own temp `CAIRN_VAULT_DIR`, and
 * deletes it in `afterAll` had its debounced flush fire against a directory
 * that no longer existed, well after Jest had torn down that file's
 * environment — `console.warn`ing into a dead environment, which Jest reports
 * as "Cannot log after tests are done" and, under the low worker counts CI
 * runs with, took the whole green suite to a non-zero exit with nothing
 * failing. `inferenceEndpoint.js`'s `REGISTRY_PATH()` is a function for exactly
 * this reason; this was the one place that still held the constant it warns
 * against.
 */
const statePath = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'context_demand.json');

/**
 * How much room to leave above the largest prompt ever observed.
 *
 * ── WHY 3x AND NOT 1.2x ─────────────────────────────────────────────────────
 * The peak is a floor under future demand, not a ceiling on it. Three things
 * make the next prompt bigger than every previous one, and all of them are
 * ordinary rather than exceptional:
 *
 *   - conversation history grows within a session;
 *   - a search returning more text than usual;
 *   - the generated reply, which shares the window with the prompt.
 *
 * The last one is the reason a bare peak is wrong even in principle: `num_ctx`
 * has to hold the prompt AND everything generated from it, and `num_predict` is
 * 2,048. So the floor must clear peak + 2,048 before any growth allowance at all.
 *
 * 3x is cheap where it matters. The models this rescues are the ones whose KV
 * cache does not fit beside their weights, and for those, three times a small
 * measured demand is still far below the architecture maximum they were being
 * handed. Where 3x exceeds what the hardware allows, the memory ceiling still
 * wins — this only ever RAISES a floor, it never lifts a cap.
 */
const DEMAND_MARGIN = 3;

/**
 * Observations required before the record is allowed to influence a window.
 *
 * ── WHY THIS IS 1, HAVING BEEN 5 ────────────────────────────────────────────
 * The argument for 5 was that the first prompt a model sees is the smallest it
 * will ever see, because no history has accumulated — so sizing on it would
 * shrink the window exactly as the session starts needing it.
 *
 * That argument is correct about a TARGET and wrong about a FLOOR, and this is a
 * floor: it can only ever raise a window, never lower one. One observation
 * therefore cannot do the harm the threshold was guarding against, and holding it
 * back does real harm — a model sat below its own measured demand for four calls
 * while CAIRN waited for evidence it already had.
 *
 * The protection against a first small prompt is the margin, not a delay.
 */
const MIN_OBSERVATIONS = 1;

/**
 * model -> { peakTokens, observations, lastSeen }
 *
 * Deliberately tiny and flat. This is evidence, and evidence that needs a schema
 * to read is evidence nobody checks.
 */
let demand = {};
let loaded = false;
let dirty = false;

export async function loadContextDemand() {
    if (loaded) return demand;
    try {
        const raw = await fs.readFile(statePath(), 'utf8');
        const parsed = JSON.parse(raw);
        demand = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        demand = {};
    }
    loaded = true;
    return demand;
}

/**
 * How long to wait after an observation before writing.
 *
 * A write per inference would put a synchronous-ish disk hit on the hot path for
 * a file that changes by one number. A perpetual `setInterval` is not the
 * alternative either — this module's neighbour carries a long note about exactly
 * that, recording that `refreshModels` was polled forever to serve three moments
 * that could each have called it directly. So the timer is scheduled BY an
 * observation and cancelled by the next one: no activity, no timer, nothing
 * running in the background of an idle app.
 */
const FLUSH_DEBOUNCE_MS = 10_000;
let flushTimer = null;

function scheduleFlush() {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
        flushTimer = null;
        saveContextDemand().catch(() => {});
    }, FLUSH_DEBOUNCE_MS);
    // Unref'd so a pending write never keeps the process alive. Losing the last
    // few observations to a shutdown costs a marginally stale window next boot;
    // holding the process open to record them would be a worse trade, and is the
    // kind of stray handle that makes tests hang.
    flushTimer.unref?.();
}

/** Flushed on a debounce rather than per call — this is on the inference hot path. */
export async function saveContextDemand() {
    if (!dirty) return;
    dirty = false;
    try {
        await fs.writeFile(statePath(), JSON.stringify(demand, null, 2), 'utf8');
    } catch (e) {
        // Losing an observation costs a slightly stale window next boot. It must
        // never cost the inference that produced it.
        console.warn(`[FLEET] Context demand not persisted: ${e.message}`);
    }
}

/**
 * Record the true prompt size Ollama reported for one call.
 *
 * @param {string} modelName
 * @param {number} promptTokens  `prompt_eval_count` from the Ollama response
 */
export function recordPromptTokens(modelName, promptTokens) {
    if (!modelName) return;
    const n = Number(promptTokens);
    // Zero is not an observation. Ollama omits `prompt_eval_count` when the
    // prompt was served from its own cache, and treating that as "this call
    // needed no context" would drag the peak down on exactly the models used
    // most.
    if (!Number.isFinite(n) || n <= 0) return;

    const prev = demand[modelName] || { peakTokens: 0, observations: 0, lastSeen: null };
    demand[modelName] = {
        peakTokens: Math.max(prev.peakTokens || 0, n),
        observations: (prev.observations || 0) + 1,
        lastSeen: new Date().toISOString(),
    };
    dirty = true;
    scheduleFlush();
}

/**
 * What this model's observed work implies its window must be at least.
 *
 * Returns null where there is no basis — an unobserved model, or one seen too
 * few times. Null means "this says nothing", and the caller must fall back to
 * what it would have done anyway. It must never mean zero.
 *
 * @param {string} modelName
 * @param {number} [reservedForOutput] tokens the reply will need in the same
 *        window; defaults to the `num_predict` runLocalModel uses.
 * @returns {{tokens:number, peakTokens:number, observations:number}|null}
 */
export function demandFloorFor(modelName, reservedForOutput = 2048) {
    const d = demand[modelName];
    if (!d || !d.peakTokens || (d.observations || 0) < MIN_OBSERVATIONS) return null;
    return {
        tokens: Math.ceil((d.peakTokens + reservedForOutput) * DEMAND_MARGIN),
        peakTokens: d.peakTokens,
        observations: d.observations,
    };
}

/** Operator-facing, for the fleet panel and the digest. */
export function getContextDemand() {
    return JSON.parse(JSON.stringify(demand));
}

/** Test seam. Not exported for production use. */
export function _resetContextDemand(seed = {}) {
    demand = { ...seed };
    loaded = true;
    dirty = false;
}

/**
 * Cancel a pending debounced flush without waiting for it.
 *
 * Test seam. A suite that calls `recordPromptTokens()` through the real
 * generation path arms a real background write; without this, that write
 * survives the test file that armed it and can fire into a vault the suite has
 * already deleted. `scheduleFlush()`'s `unref()` keeps it from blocking process
 * exit, but does nothing about it firing WHILE the process is still running
 * other suites, which is the case that mattered here.
 */
export function _cancelPendingFlush() {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    dirty = false;
}
