/**
 * src/fleet/thinkingBudget.js
 * ----------------------------
 * How many tokens to allow a model that spends some of them thinking.
 *
 * ── THE DEFECT THIS EXISTS FOR ──────────────────────────────────────────────
 *
 * A reasoning model emits two streams: `message.thinking` and `message.content`.
 * They share ONE budget. `num_predict` caps the total, so a model that thinks for
 * longer than the budget allows stops on `done_reason: "length"` having produced
 * reasoning and **no answer at all**.
 *
 * CAIRN reads only `message.content`. So that turn arrives as an empty string and
 * is reported as *"the model returned nothing at all"* — which is true, and
 * useless, and blames the model for a budget this side chose.
 *
 * Measured directly against `qwen3.5:35b-a3b` on 2026-09-02, same prompt twice:
 *
 *   num_predict 120    878 chars of thinking, content "", done_reason "length"
 *   num_predict 1500   878 chars of thinking, content "BRIDGE OK", "stop"
 *
 * The model was working correctly in both runs. Only the budget differed.
 *
 * ── WHY NOT `think: false` ──────────────────────────────────────────────────
 *
 * Ollama can disable reasoning outright, and that would make the symptom vanish
 * immediately. It was considered and rejected: these models are assigned to the
 * pillars BECAUSE they reason, and silently turning that off would leave the
 * operator with a model that answers faster and worse, with nothing saying why.
 * A budget that accounts for thinking keeps the capability and fixes the cause.
 *
 * ── WHY THE CAPABILITY IS PROBED, NEVER INFERRED FROM THE NAME ──────────────
 *
 * `POST /api/show` reports `capabilities`, and `thinking` is one of them. That is
 * a measurement. The alternative — matching `r1`, `qwen3`, `thinking` in the tag —
 * is the `name.includes(...)` table this fleet already removed once for failing
 * in both directions at once. Verified 2026-09-02: both `qwen3.5:35b-a3b` on the
 * Spark and `qwen3.8:latest` on this machine report `thinking`, and neither name
 * says so.
 */

/**
 * Tokens a reasoning model is allowed to spend BEFORE its answer starts, on top
 * of whatever the caller budgeted for the answer itself.
 *
 * Not a measurement — a headroom allowance, and it is named as one. 1024 covers
 * the observed thinking on this fleet with room to spare; the observed figure for
 * a one-line answer was around 220 tokens, and a synthesis prompt over real tool
 * output reasons for considerably longer.
 */
export const THINKING_HEADROOM_TOKENS = 1024;

/** Never expand a caller's budget beyond this. A runaway is still a fault. */
export const MAX_THINKING_BUDGET = 8192;

/**
 * Does this model reason before answering?
 *
 * Reads the probed capability and nothing else. A model whose capabilities were
 * never probed returns `false` — which yields the previous behaviour exactly,
 * rather than a guess dressed as a measurement.
 */
export function modelThinks(modelName, registry = {}) {
    return registry?.[modelName]?.thinks === true;
}

/**
 * The `num_predict` to send.
 *
 * @param {string} modelName
 * @param {object} registry     MODEL_REGISTRY, for the probed capability
 * @param {number} requested    what the caller asked for
 * @returns {{numPredict:number, adjusted:boolean, reason:string|null}}
 */
export function budgetFor(modelName, registry, requested) {
    const base = Number(requested) > 0 ? Number(requested) : 2048;
    if (!modelThinks(modelName, registry)) {
        return { numPredict: base, adjusted: false, reason: null };
    }
    const raised = Math.min(base + THINKING_HEADROOM_TOKENS, MAX_THINKING_BUDGET);
    if (raised <= base) {
        return { numPredict: base, adjusted: false, reason: null };
    }
    return {
        numPredict: raised,
        adjusted: true,
        reason:
            `${modelName} reports the "thinking" capability, so its reasoning and its answer share one ` +
            `budget. Raised from ${base} to ${raised} tokens so the answer is not cut off by the reasoning.`,
    };
}

/**
 * Did this response spend everything on thinking and produce no answer?
 *
 * ── WHY THIS IS REPORTED SEPARATELY FROM "EMPTY" ────────────────────────────
 *
 * An empty answer has several causes and they need different actions: a refusal,
 * a broken prompt, a model that has genuinely finished. THIS one — reasoned to
 * the token limit, never started the answer — is a budget fault on CAIRN's side,
 * and telling the operator "the model returned nothing" for it sends them to
 * inspect a model that behaved correctly.
 *
 * Requires BOTH signals. `done_reason: "length"` alone is an ordinary truncation
 * of a real answer; thinking with empty content on a natural `stop` is a model
 * that chose to say nothing. Only the pair is diagnostic.
 *
 * @param {{content?:string, thinking?:string, doneReason?:string}} r
 */
export function exhaustedByThinking(r = {}) {
    const noAnswer = !String(r.content ?? '').trim();
    const thought = String(r.thinking ?? '').trim().length > 0;
    return noAnswer && thought && r.doneReason === 'length';
}

/** What to tell the operator when that happens. */
export function renderThinkingExhaustion(modelName, numPredict) {
    return (
        `${modelName} used its entire ${numPredict}-token budget reasoning and did not begin an answer. ` +
        `That is a budget on this side, not a failure of the model — raise it for this pillar, or assign ` +
        `a model that reasons more briefly.`
    );
}

/**
 * The `stop` sequences to send for this model.
 *
 * ── STOP STRINGS ARE APPLIED TO THE REASONING STREAM TOO ────────────────────
 *
 * CAIRN sends ten stop strings on every call. Seven are chat-template control
 * tokens — `<|im_end|>`, `<|im_start|>`, `<|eot_id|>`, `</s>` and friends — and
 * three are conversational guards that stop a model role-playing a transcript.
 *
 * On an ordinary model that is harmless and useful. On a REASONING model it is
 * neither, because Ollama matches `stop` against everything the model emits
 * INCLUDING its thinking — and a model reasoning about a conversation writes
 * prose about that conversation, and emits its template's own control tokens at
 * the boundary between reasoning and answer. Either kind of match ends the
 * generation before the answer has begun, and the turn arrives as empty content
 * with `done_reason: "stop"`, indistinguishable from a model that chose to say
 * nothing.
 *
 * ── MEASURED, BECAUSE THE FIRST TWO ATTEMPTS TO NAME THE CAUSE WERE WRONG ───
 *
 * Identical prompt and options against `qwen3.5:122b`, eight runs per condition
 * on 2026-09-03:
 *
 *   CAIRN's full stop list          4 of 8 produced NO answer   (50%)
 *   minus the ChatML control pair   1 of 8                      (13%)
 *   no stop list at all             0 of 8                      ( 0%)
 *
 * Every single run ended on `done_reason: "stop"`. The failures are sharply
 * bimodal — 20 to 39 generated tokens against 617 to 1757 for the successes —
 * which is what a premature stop match looks like and is not what running out of
 * budget looks like.
 *
 * **Two earlier diagnoses of this same symptom were wrong**, and both were drawn
 * from single runs: the token budget, and then a specific stop token identified
 * by leaving one out at a time. At a 50% base rate a one-run comparison is a coin
 * toss, and it produced a confident and incorrect answer twice. The rates above
 * are the smallest sample that separates these conditions at all.
 *
 * ── WHY REMOVE THEM ENTIRELY RATHER THAN FILTER ─────────────────────────────
 *
 * Ollama's own template already declares each model's terminators, so the control
 * tokens were always redundant — they duplicate what the runtime does correctly
 * and add a way for it to go wrong. The conversational guards are a real control,
 * but they are prose, and prose is exactly what reasoning is made of; the 13%
 * residual above is them. A guard that silently costs one turn in eight is not a
 * guard worth keeping on the models it breaks.
 *
 * Non-thinking models are untouched. They emit no reasoning stream, the measured
 * failure cannot occur, and the guards go on doing their job.
 */
export function stopSequencesFor(modelName, registry, defaults) {
    if (!modelThinks(modelName, registry)) return defaults;
    return [];
}
