// src/fleet/contextWindow.js
//
// How many tokens may we actually give this model?
//
import { getLocale } from '../utils/locale.js';

// ── THE DEFECT THIS REPLACES ─────────────────────────────────────────────────
// `probeModelCapabilities` established context length by running
// `ollama show <model> --modelfile` and matching `PARAMETER num_ctx (\d+)`.
// That line exists only when the model's author explicitly set it. The
// architecture's real context length lives in the GGUF metadata and is reported
// by plain `ollama show`, which was never read.
//
// Measured on the operator's own fleet, 2026-08-12:
//
//     model                 real ctx   PARAMETER lines   CAIRN used
//     qwen2.5-coder:14b        32768         0             4096
//     llama3.2:1b             131072         0             4096
//     deepseek-r1:8b          131072         0             4096
//     gemma2:9b                 8192         0             4096
//     gemma2:2b                 8192         0             4096
//     qwen2.5:7b               32768         0             4096
//     nomic-embed-text          2048         1             4096
//
// Six of seven fell through to the default. FORGE's coder ran at 12% of its
// window and two models at 3%. This is not passive: `fleet/index.js` SENDS
// `num_ctx` to Ollama, so CAIRN was actively capping them, and Ollama truncates
// silently at `num_ctx` rather than erroring — the model then answers
// confidently on a prompt whose beginning was discarded. `agentRunner` also
// summarises history at 70% of this number, so it was compacting context that
// never needed compacting, lossily, to fit a limit that did not exist.
//
// ── AND THE OVERRIDE CANNOT BE TRUSTED EITHER ────────────────────────────────
// The single model that DOES carry `PARAMETER num_ctx` is `nomic-embed-text`,
// and it says 8192 against an architecture maximum of 2048. Four times the real
// window. So the modelfile value is not authority to be respected; it is one
// more claim to be bounded. Everything here takes a MINIMUM.

/** Used only when nothing could be established, and always disclosed as such. */
export const CONSERVATIVE_FALLBACK_TOKENS = 4096;

/**
 * The smallest window `contextCeilingForMemory` will report.
 *
 * Not a judgement about what a workload needs — that is `contextDemand`'s
 * question and this function has no way to answer it. This exists only so a
 * machine too small for a model yields a number rather than a zero or a null,
 * both of which downstream code would read as "no constraint".
 */
export const MIN_ALLOCATABLE_TOKENS = 512;

// Numbers shown to the operator are grouped in THEIR locale, never a hardcoded
// one. The first draft of describeContextWindow wrote `toLocaleString('en-GB')`
// and `tests/locale.test.js` failed it immediately — the same guard that exists
// because get_datetime hardcoded en-GB and calendar.js did it twice more (§4).
function group(n) {
    return typeof n === 'number' ? n.toLocaleString(getLocale()) : String(n);
}

/**
 * Architecture context length from plain `ollama show`.
 *
 * The default output, not `--modelfile`. This is GGUF metadata and is present
 * for every model, which is the whole point.
 */
export function parseContextLength(showOutput) {
    const m = /context length\s+(\d+)/i.exec(String(showOutput || ''));
    if (!m) return null;
    const n = Number(m[1]);
    // A context length of 0, or one large enough to be a parse of the wrong
    // field (embedding length, parameter count), is not a context length.
    return Number.isFinite(n) && n >= 512 && n <= 10_000_000 ? n : null;
}

/** Explicit author override from `ollama show --modelfile`, if any. */
export function parseModelfileNumCtx(modelfileOutput) {
    const m = /PARAMETER\s+num_ctx\s+(\d+)/i.exec(String(modelfileOutput || ''));
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n >= 512 ? n : null;
}

/**
 * A ceiling implied by available memory.
 *
 * The KV cache scales linearly with context and is allocated on top of the
 * weights, so a 131072-token window on a machine with a little headroom will
 * either fail to allocate or push the host into swap. On unified memory the
 * second is the likely one, and it does not throw — it just gets very slow
 * while every health check stays green (ADR-0014).
 *
 * This is an ESTIMATE and is labelled as one everywhere it surfaces. A true
 * figure needs layer count, KV head count and head dimension, none of which
 * `ollama show` reports.
 *
 * ── THE FIRST VERSION OF THIS WAS WRONG, AND WRONG IN THE BAD DIRECTION ──────
 * It used a flat 22 MB per 1000 tokens and its own comment called that
 * "deliberately pessimistic". Checking it against a real model showed the
 * opposite. deepseek-r1:8b is roughly 32 layers with 8 KV heads at 128
 * dimensions; at fp16 that is 2 x 32 x 8 x 128 x 2 bytes, about 128 KB per
 * token, so a 131072-token window needs on the order of 16 GB of KV cache. The
 * flat constant modelled it at 2.8 GB — a six-fold underestimate — and returned
 * a ceiling of 744,727 tokens on a 32 GB host, which is not a ceiling at all.
 *
 * A comment asserting the safe direction while the arithmetic ran the other way
 * is worse than no comment, because it stops the next person checking.
 *
 * KV cost scales with model depth and width, so it is estimated FROM MODEL SIZE,
 * which the registry already knows from `ollama list`.
 *
 * ── AND THE SECOND VERSION WAS STILL HALF THE TRUE COST ──────────────────────
 * The constant was 16 KB per token per GB of model, calibrated from arithmetic
 * on deepseek-r1's published layer counts. Measured on the operator's own
 * machine on 2026-08-19, by sending Ollama the very `num_ctx` CAIRN sends and
 * reading `ollama ps`:
 *
 *     model            weights   num_ctx    resident   implied KB/token/GB
 *     deepseek-r1:8b     5.2GB    131072      25.0GB          30.5
 *     llama3.2:1b        1.3GB    131072       6.0GB          28.9
 *
 * Two models, two architectures, one figure. The constant below is that figure
 * rounded up, and it is now a MEASUREMENT with the method written down rather
 * than a derivation from spec sheets.
 *
 * This mattered because the ceiling never ran at all — see the parse note in
 * `contextCeilingForMemory` — so nothing had ever compared the estimate against
 * a real allocation.
 */
const ESTIMATED_KV_KB_PER_TOKEN_PER_GB_MODEL = 32;

/**
 * @param {number} freeGB   memory available to hold the weights AND the KV cache
 * @param {number|string} modelGB  size of the model; the registry stores this as
 *                                 a string like "5.2GB", which is accepted
 */
export function contextCeilingForMemory(freeGB, modelGB = null) {
    const gb = Number(freeGB);
    if (!Number.isFinite(gb) || gb <= 0) return null;

    // ── THE PARSE THAT MADE THIS ENTIRE FUNCTION DEAD CODE ───────────────────
    // This was `Number(modelGB)`. Its only production caller passes
    // `MODEL_REGISTRY[modelName]?.size`, and the registry stores size as the
    // STRING "5.2GB" — `fleet/index.js` builds it with
    // `(model.size / 1e9).toFixed(1) + 'GB'`. `Number("5.2GB")` is NaN, so every
    // real call took the `return null` below, `resolveContextWindow` saw no
    // ceiling, and CAIRN sent Ollama the architecture maximum for every model on
    // every machine.
    //
    // The tests passed throughout because they pass numbers. Nothing in the suite
    // ever handed this function the shape the product hands it — the same gap as
    // the `?.addEventListener` on a deleted button: correct logic, never reached.
    //
    // Consequence, measured: deepseek-r1:8b at the architecture maximum of 131072
    // is 25GB resident. On this host it fell back to 69% CPU and took 19.7s to
    // load and 5.7s to evaluate a four-token prompt; on a smaller host Ollama
    // refuses the allocation and answers 500, which is what the operator saw
    // while the same model run directly — at Ollama's own 4096 default — was
    // fine. `parseFloat` handles both the string and the number.
    //
    // Same host, same model, after the parse was fixed: the ceiling resolves to
    // 15,123 tokens, and `ollama ps` reports 7.3GB at 100% GPU. 25GB spilling to
    // CPU became 7.3GB resident on the card, from one parse.
    const size = typeof modelGB === 'string' ? parseFloat(modelGB) : Number(modelGB);
    // Without a model size there is nothing to scale by, and inventing one would
    // put a fabricated ceiling in front of a real model. Report no ceiling and
    // let the architecture maximum stand: an unknown constraint must not become
    // an asserted one.
    if (!Number.isFinite(size) || size <= 0) return null;

    // ── THE WEIGHTS ARE NOT FREE ────────────────────────────────────────────
    // The budget was `freeGB / 2` — half of total memory to the KV cache, with
    // the weights unaccounted for. They are resident for the whole session and
    // they are the first thing loaded, so the memory a KV cache can actually
    // have is what is left AFTER them. At the old figures a 5.2GB model on a
    // 24GB host was offered 12GB of KV budget out of the 18.8GB that exists.
    //
    // Half of the remainder, not all of it: prompt evaluation, the compute
    // buffers and the host itself all need room, and on unified memory an
    // over-commit does not throw — it swaps, and every health check stays green
    // (ADR-0014).
    //
    // A model larger than the memory given still yields a ceiling rather than
    // null — a no-ceiling-at-all would hand it the architecture maximum, which
    // is the worst possible answer for the tightest possible machine.
    //
    // ── AND THE FLOOR IS NOT A CONSTANT ─────────────────────────────────────
    // This returned `Math.max(512, tokens)` and was then changed to
    // `Math.max(CONSERVATIVE_FALLBACK_TOKENS, tokens)` on the argument that a
    // window below 4,096 would truncate a coding agent's prompt. That argument
    // was reasoned, not measured, and the first measurement contradicted it:
    // qwen2.5-coder:14b — which holds PATH, FORGE and CRUCIBLE — was sending
    // prompts of 600 to 800 tokens. The constant was picked to protect a workload
    // that had never been looked at.
    //
    // Both numbers were guesses about the work, made in a function that knows
    // only about memory. This function now answers only the question it can
    // actually answer — how much will fit — and the floor comes from
    // `contextDemand`, which reads what has genuinely been sent. A hard minimum
    // of one token is not useful either, so the bound is the smallest window that
    // can hold anything at all; `numCtxFor` raises it to observed demand where
    // there is evidence, and where there is none nothing is asserted.
    const budgetKB = (Math.max(0, gb - size) * 1024 * 1024) / 2;
    const perToken = ESTIMATED_KV_KB_PER_TOKEN_PER_GB_MODEL * size;
    const tokens = Math.floor(budgetKB / perToken);
    return Math.max(MIN_ALLOCATABLE_TOKENS, tokens);
}

/**
 * Resolve the window to use, and say what decided it.
 *
 * `basis` is the point of this function. A number on its own cannot distinguish
 * "this model really does support 32768" from "we could not find out and used a
 * default", and those lead to different actions — the second is worth
 * investigating and the first is not. The old code returned 4096 for both.
 *
 * @returns {{tokens:number, basis:string, reason:string|null, architectureMax:number|null}}
 */
export function resolveContextWindow({
    architectureMax = null,
    modelfileOverride = null,
    memoryCeiling = null,
} = {}) {
    if (architectureMax === null && modelfileOverride === null) {
        return {
            tokens: CONSERVATIVE_FALLBACK_TOKENS,
            basis: 'unknown',
            architectureMax: null,
            reason: `Neither the architecture context length nor an explicit num_ctx could be read for this model, so a conservative ${CONSERVATIVE_FALLBACK_TOKENS} is in use. This is a default, not a measurement, and the model may support far more.`,
        };
    }

    // Everything is a bound, nothing is an authority. The only model on this
    // machine carrying an explicit override declares four times its
    // architecture's real window, so taking the override at face value would
    // over-commit by 4x on precisely the model that bothered to state one.
    const candidates = [architectureMax, modelfileOverride, memoryCeiling].filter(
        (n) => typeof n === 'number' && Number.isFinite(n) && n > 0,
    );
    const tokens = Math.min(...candidates);

    let basis = 'architecture';
    let reason = null;
    if (tokens === memoryCeiling && memoryCeiling < (architectureMax ?? Infinity)) {
        basis = 'capped_by_memory';
        reason = `The model supports ${architectureMax} tokens, but the estimated KV cache for that window does not fit the memory measured free on this machine. This ceiling is an estimate, not a measurement of the model.`;
    } else if (
        modelfileOverride !== null &&
        tokens === modelfileOverride &&
        modelfileOverride < (architectureMax ?? Infinity)
    ) {
        basis = 'capped_by_modelfile';
        reason = `The packaged model sets num_ctx to ${modelfileOverride}, below the architecture maximum of ${architectureMax}.`;
    } else if (
        modelfileOverride !== null &&
        architectureMax !== null &&
        modelfileOverride > architectureMax
    ) {
        reason = `The packaged model declares num_ctx ${modelfileOverride}, which exceeds its architecture maximum of ${architectureMax}. The architecture value is used; the declaration is not evidence the model can do it.`;
    }

    return { tokens, basis, reason, architectureMax };
}

/**
 * The `num_ctx` to send to Ollama for this model, and what decided it.
 *
 * ── ONE HELPER, BECAUSE FIXING ONE ROUTE NEVER FIXES ITS SIBLINGS ────────────
 * The probe fix made the registry correct, and the panel then displayed the
 * right figure — but knowing a number and sending it are different things. Six
 * places call Ollama. Four are housekeeping (`keep_alive: 0` unloads, warm-up
 * pings) and need nothing. Of the two that actually infer, only `runLocalModel`
 * set `num_ctx`; `memory/compiler.js` sent none at all and got Ollama's default,
 * which is precisely the cap the whole exercise removed — on the workload that
 * benefits most, since compiling memory means summarising accumulated history.
 *
 * That is handover §1's third-order trap verbatim: four places spawn PowerShell,
 * the fix landed on one, and the identical defect sat in its sibling past a
 * green test run. So the value is resolved HERE, once, and
 * `tests/context_window.test.js` fails if an inference call site appears without
 * it.
 *
 * The fallback is honest about itself. `numCtx` is null between boot and the
 * probe completing, and stays null if the probe failed — and a silent 4096 in
 * that window is indistinguishable from a model that genuinely has one.
 *
 * ── AND THE WORKLOAD GETS A VOTE ────────────────────────────────────────────
 * Everything above answers "what may this model have", from the architecture and
 * from the memory. Neither is a statement about the WORK, and the two of them
 * together were wrong in both directions on the same machine on the same day:
 * qwen2.5-coder:14b was offered 27,306 tokens for prompts measured at 600-800,
 * while gemma2:2b ran at 75% of its 8,192 window on ordinary research turns.
 *
 * `contextDemand` supplies the third input — what has actually been sent, from
 * Ollama's own `prompt_eval_count`. It is used ONLY as a floor, and only where
 * the hardware allows it: it can rescue a model whose memory ceiling came out
 * below its real demand, and it cannot lift a window above the memory ceiling or
 * the architecture maximum. A floor from evidence, under a cap from physics.
 *
 * ── AND ONE FLOOR THAT IS ARITHMETIC, NOT TASTE ─────────────────────────────
 * A model given a window smaller than the number of tokens CAIRN is about to ask
 * it to GENERATE cannot succeed at any workload, observed or not. `num_predict`
 * is 2,048, and the window has to hold the generation and the prompt that
 * prompted it. So the minimum is derived from a number this codebase already
 * sets, rather than from an opinion about what an agent "should" need — which is
 * exactly how the discarded 4,096 constant was arrived at, and why the first
 * measurement contradicted it.
 *
 * This matters on the FIRST call, before anything has been observed. Removing the
 * invented floor and relying on demand alone left qwen2.5-coder:14b resolving to
 * 1,820 tokens on a 10GB card — below the 2,048 it was about to be asked to
 * produce — which is a regression the demand record cannot fix, because the
 * record is empty until a call has been made.
 *
 * `demandFloor` is injected rather than imported so this module stays pure and
 * `tests/context_window.test.js` can exercise every combination without state.
 *
 * @param {string} modelName
 * @param {object} registry  MODEL_REGISTRY
 * @param {object} [opts]
 * @param {{tokens:number, peakTokens:number, observations:number}|null} [opts.demandFloor]
 *        what observed prompts say this model needs, or null where nothing has
 *        been observed. Null means "no evidence", never zero.
 * @param {number} [opts.reservedForOutput] the `num_predict` this call will use.
 * @returns {{tokens:number, basis:string, reason?:string}}
 */
export function numCtxFor(modelName, registry, { demandFloor = null, reservedForOutput = 2048 } = {}) {
    const entry = registry?.[modelName];
    const architectureMax = entry?.architectureMaxCtx ?? null;

    if (entry && Number.isFinite(entry.numCtx) && entry.numCtx > 0) {
        const resolved = entry.numCtx;
        const basis = entry.contextBasis || 'architecture';

        // Generation plus at least as much prompt. Below this the request is
        // incoherent whatever the workload turns out to be.
        const generationFloor = Math.max(0, Number(reservedForOutput) || 0) * 2;
        const wanted = Math.max(generationFloor, demandFloor?.tokens || 0);

        // The floor only ever raises, and only within what the architecture
        // permits. Raising past the architecture maximum would ask for a window
        // the model does not have.
        if (wanted > resolved) {
            const cap = Math.min(architectureMax ?? Infinity, wanted);
            if (Number.isFinite(cap) && cap > resolved) {
                const fromDemand = demandFloor && demandFloor.tokens >= generationFloor;
                return {
                    tokens: cap,
                    basis: fromDemand ? 'observed_demand' : 'generation_floor',
                    reason: fromDemand
                        ? `Raised from ${resolved} to ${cap}: prompts to this model have reached ${demandFloor.peakTokens} tokens over ${demandFloor.observations} observed calls, and a window sized below observed work truncates it silently.`
                        : `Raised from ${resolved} to ${cap}: CAIRN asks this model for up to ${reservedForOutput} generated tokens, and a window must hold the generation and the prompt that produced it.`,
                };
            }
        }
        return { tokens: resolved, basis };
    }

    return {
        tokens: CONSERVATIVE_FALLBACK_TOKENS,
        // Not 'architecture'. The caller is entitled to know this figure was a
        // default rather than a reading, which is the distinction the basis
        // exists for everywhere else in this file.
        basis: 'unknown',
    };
}

/**
 * Human-readable, for the fleet panel and the digest.
 * Says the basis, because a bare number invites the reader to assume it measured.
 */
export function describeContextWindow(resolved) {
    if (!resolved) return 'Context window not established.';
    const n = group(resolved.tokens);
    switch (resolved.basis) {
        case 'unknown':
            return `${n} tokens (default — could not be established)`;
        case 'capped_by_memory':
            return `${n} tokens (limited by estimated memory, model supports ${group(resolved.architectureMax)})`;
        case 'capped_by_modelfile':
            return `${n} tokens (set by the packaged model)`;
        default:
            return `${n} tokens`;
    }
}
