/**
 * src/fleet/benchmarkPlausibility.js
 * -----------------------------------
 * Is this throughput figure a measurement, or an artefact?
 *
 * ─── THE RUN THAT PRODUCED THIS MODULE ───────────────────────────────────────
 *
 * `vault/fleet_config.json` on the author's machine, read 2026-08-16:
 *
 *     model              recorded t/s   benchmark run
 *     deepseek-r1:8b        30.01        2026-08-08
 *     deepseek-r1:14b       12.52        2026-07-24
 *     gemma2:9b              1.11        2026-08-14
 *     qwen2.5:7b             0.94        2026-08-14
 *     llama3.2:1b            0.79        2026-08-14
 *     gemma2:2b              0.48        2026-08-14
 *
 * Every model re-benchmarked on 2026-08-14 came back between 0.48 and 1.11 t/s.
 * A 1B model at 0.79 t/s on a host where an 8B had measured 30 t/s is not a
 * property of the model. The cause was `runSpeedProbe` dividing `eval_count` by
 * HOST WALL CLOCK, which includes queueing and a cold weight load; that is fixed
 * at source in `runLocalModel`, which now reports Ollama's `eval_duration`
 * separately.
 *
 * This module exists because fixing the source is not enough. The bad numbers
 * were written, displayed as "0.5 t/s" beside the pillar they backed, and
 * multiplied into model selection by `getBestModelForCapability`
 * (`score += tps * 10 * speedWeight`) — for two days, with nothing anywhere
 * objecting. A pipeline that can write an impossible number needs something that
 * refuses it, not only a corrected producer, because the next producer will be
 * written by someone who does not know why this one was careful.
 *
 * That argument is already settled in this codebase. `isPlausibleSizeGB` in
 * `modelLibrary.js` exists for exactly this reason and says so: "a parser that
 * has drifted onto the wrong column still produces a number". A timer measuring
 * the wrong interval also still produces a number.
 *
 * ─── WHY ONLY THE DEEPSEEK ENTRIES LOOKED RIGHT ──────────────────────────────
 *
 * Running the cohort check over the author's registry flags ten of twelve
 * benchmarked models, and the two survivors are `deepseek-r1:8b` and
 * `deepseek-r1:14b`. That is not a coincidence and it is the confirmation that
 * the wall-clock theory is correct rather than merely plausible.
 *
 * The probe prompt is short, so for most models the response is short: a second
 * or two of generation behind a load that can take twenty. Wall clock is then
 * almost entirely load, and the reported rate is off by a factor of ten or more.
 * The r1 models emit long `<think>` blocks before answering, so they generate for
 * far longer than they take to load, and the same arithmetic error costs them
 * only a few percent.
 *
 * A defect whose magnitude depends on how verbose the model is will look like a
 * property of the models to anyone reading the column. That is what it looked
 * like for two days.
 *
 * ─── WHY THE BOUND IS SHAPED LIKE THIS ───────────────────────────────────────
 *
 * The bound must reject the artefact without rejecting a legitimately slow
 * machine, and those overlap: 0.5 t/s IS achievable for a 70B model on a CPU-only
 * host. So an absolute floor cannot work, and a floor scaled by model size only
 * is not much better.
 *
 * What made the 2026-08-14 run obviously wrong was not any single value. It was
 * that a 1B and an 8B measured within a factor of two of each other. Generation
 * throughput is roughly inversely proportional to the weights touched per token —
 * which for a DENSE model is all of them — so on one host a 1B should outrun an
 * 8B by something close to 8x. When it does not, the thing being measured is not
 * generation.
 *
 * So there are two checks and they answer different questions:
 *
 *   isPlausibleTps()          — could this number be a throughput at all?
 *   findImplausibleCohort()   — do these numbers make sense NEXT TO EACH OTHER?
 *
 * The second is the one that would have caught the real defect, and it can only
 * run over a set. Both return reasons rather than booleans, because a rejected
 * benchmark must be able to tell the operator what was wrong with it.
 */

/**
 * What produced a benchmark result, so a result can be told from a stale one.
 *
 * ─── THE COLUMN THAT COMPARED TWO DIFFERENT MEASUREMENTS ────────────────────
 *
 * `vault/fleet_config.json` on the author's machine, read 2026-08-19:
 *
 *     model                     score    run date     grader
 *     llama3:latest             71%      2026-07-27   old
 *     phi4:latest               65%      2026-07-24   old
 *     deepseek-r1:14b           47%      2026-07-24   old
 *     qwen2.5:7b                19%      2026-08-17   new
 *     qwen2.5-coder:14b         13%      2026-08-14   new
 *     mistral:7b-instruct-fp16   0%      2026-08-14   new
 *
 * Every result at or above 47% predates 2026-08-10. Every result at or below 19%
 * postdates it. That is not a fact about the models.
 *
 * On 2026-08-10 the harness gained real tool-ARGUMENT capture. Before it, the
 * only thing recoverable from a run was the tool NAME, parsed out of a broadcast
 * log line — so `expectedArgsRegex` on eight of the sixteen tasks was never
 * checked, and every one of those tasks passed on a name match alone. The same
 * day the suite went from seventeen tasks to sixteen. Half the assertions
 * appeared, one task vanished, and nothing marked the results that came before.
 *
 * So the two sets are not comparable, and `getBestModelForCapability` was comparing them:
 * a July 12/17 and an August 2/16 sat in one column feeding one score.
 *
 * ─── WHY A VERSION AND NOT A DATE ───────────────────────────────────────────
 *
 * A date needs a reader who knows what happened on 2026-08-10, which means the
 * knowledge lives in someone's head and expires. A version is checked by code.
 * Bump it whenever a change would move scores without the models changing:
 * grading logic, the assertions a task carries, or the task set itself.
 */
/**
 * ── 2 -> 3 ON 2026-08-29 ────────────────────────────────────────────────────
 * `resultIsGradable` was applied to the whole mock output, including the generic
 * branch's echo of the model's OWN arguments. A model that named the answer in a
 * tool argument had the assertion read as harness contamination and the task
 * struck from its denominator — so different models lost different tasks and two
 * recorded scores were not two results on one benchmark.
 *
 * Measured across the operator's live fleet before the fix: every model between
 * 0 and 4 of 16, a 122B scoring 1 and a 2B scoring 2, with role assignment
 * ranking on it. The column had no ordering in it.
 *
 * The rule above says to bump on "grading logic ... that would move scores
 * without the models changing", and this does exactly that. Every v2 result is
 * therefore ABSENT rather than low, which is the honest reading and also the one
 * that stops the noise column being ranked on until a re-benchmark replaces it.
 */
export const GRADER_VERSION = 3;

/**
 * Results from an older grader are ABSENT, not low.
 *
 * The distinction is the whole point. A 13% recorded by the current grader is
 * evidence about a model; a 71% recorded by one that skipped half its assertions
 * is evidence about the grader. Scoring the second as though it were the first
 * ranks models by when they happened to be benchmarked.
 *
 * Absent is a state this code already handles well — `getBestModelForCapability` falls
 * back to capability heuristics, and the panel renders "not benchmarked". Both
 * are honest. A stale number dressed as a current one is not.
 */
export function benchmarkIsCurrent(benchmarks) {
    return Boolean(benchmarks) && Number(benchmarks.graderVersion) === GRADER_VERSION;
}

/**
 * Nothing generates faster than this locally, on any hardware CAIRN targets.
 * Set well above real figures: this is a "the arithmetic is wrong" bound, not a
 * performance opinion.
 */
const MAX_CREDIBLE_TPS = 5000;

/**
 * Below this, no local model on any host is doing useful work, and the figure is
 * far more likely to be a timer measuring a load or a queue.
 */
const MIN_CREDIBLE_TPS = 0.05;

/**
 * How far an observed throughput ratio may diverge from the one the models' sizes
 * predict before the pair is judged incoherent.
 *
 * Deliberately loose. Quantisation, GQA width, GPU-versus-CPU placement, KV
 * pressure and the sampler all move real throughput by large factors, and this
 * must not become a performance opinion. It is set to catch a 24x divergence, not
 * a 3x one.
 */
const COHORT_RATIO_TOLERANCE = 8;

/**
 * Could this be a throughput measurement at all?
 *
 * @param {number} tps
 * @returns {{ok: true} | {ok: false, reason: string}}
 *
 * Returns a shape the caller cannot mistake for success — `{ok:false}` is truthy,
 * so a caller must read `.ok`. Handover §1's second-order trap, avoided by not
 * offering a bare boolean.
 */
export function isPlausibleTps(tps) {
    if (typeof tps !== 'number' || !Number.isFinite(tps)) {
        return { ok: false, reason: 'The benchmark did not produce a finite number.' };
    }
    if (tps <= 0) {
        return { ok: false, reason: 'A throughput of zero or less is not a measurement.' };
    }
    if (tps < MIN_CREDIBLE_TPS) {
        return {
            ok: false,
            reason: `${tps.toFixed(3)} tokens/sec is below anything a local model achieves while generating. This is far more likely to be a timer that measured a model load or a queue wait than a generation rate.`,
        };
    }
    if (tps > MAX_CREDIBLE_TPS) {
        return {
            ok: false,
            reason: `${tps.toFixed(1)} tokens/sec exceeds what local inference achieves on any supported hardware, so the figure is treated as a measurement fault rather than a result.`,
        };
    }
    return { ok: true };
}

/**
 * Parse "5.2GB" / "18 GB" to a number. Returns null rather than guessing, which
 * matters because a wrong size here would produce a wrong verdict about a right
 * benchmark.
 */
export function parseSizeGB(size) {
    if (typeof size === 'number' && Number.isFinite(size)) return size;
    const m = /([\d.]+)\s*GB/i.exec(String(size || ''));
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Parameter count in billions, from the tag. `llama3.2:1b` -> 1, `qwen2.5:14b` -> 14.
 *
 * ── WHY THIS IS PREFERRED OVER ON-DISK SIZE ─────────────────────────────────
 * Generation cost scales with the parameters touched per token, which for a dense
 * model is all of them. On-disk size is that number multiplied by a quantisation
 * factor, so the same architecture at q4 and at bf16 differs threefold in GB and
 * not at all in the quantity this check cares about. Using GB would make a
 * full-precision build look like a much larger model and suppress a real finding.
 *
 * It is also simply more available: on this machine's `fleet_config.json`, eight
 * of fourteen benchmarked entries carry no `size` field at all, and every one of
 * them carries its parameter count in its tag.
 *
 * Returns null for a tag with no size marker, and null is not treated as small.
 */
export function parseParamsB(model) {
    const m = /:(\d+(?:\.\d+)?)b\b/i.exec(String(model || ''));
    if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > 0) return n;
    }
    // `…:270m` and similar. Expressed in billions so one axis serves both.
    const mm = /:(\d+(?:\.\d+)?)m\b/i.exec(String(model || ''));
    if (mm) {
        const n = Number(mm[1]);
        if (Number.isFinite(n) && n > 0) return n / 1000;
    }
    return null;
}

/**
 * The cost axis for one model: parameters if the tag states them, otherwise
 * on-disk size as a rough stand-in.
 *
 * The two are not the same unit, so a set mixing them would compare nonsense.
 * `findImplausibleCohort` therefore records which axis each entry used and only
 * compares entries that agree.
 */
export function costAxis(model, meta) {
    const params = parseParamsB(model);
    if (params !== null) return { value: params, axis: 'params' };
    const gb = parseSizeGB(meta?.size);
    if (gb !== null) return { value: gb, axis: 'sizeGB' };
    return { value: null, axis: null };
}

/**
 * Which benchmarks in this set contradict each other?
 *
 * Takes the registry shape — `{ [model]: {size, benchmarks:{tps}} }` — and
 * returns the entries whose throughput cannot be reconciled with a smaller
 * model's on the same host.
 *
 * Only compares a model against a STRICTLY SMALLER one, and only flags the
 * LARGER-or-equal-speed side, because the defect direction is a big model
 * appearing as fast as a small one. Flagging both would blame a correct
 * measurement for its neighbour's fault.
 *
 * Models without a size or without a benchmark are skipped, not assumed. An
 * unknown is not evidence.
 *
 * @returns {Array<{model, tps, sizeGB, reason}>}
 */
export function findImplausibleCohort(registry = {}) {
    // ── WHY BOTH COSTS ARE COMPUTED FOR EVERY ENTRY ─────────────────────────
    // This used `costAxis` per model — parameters when the tag states them,
    // gigabytes otherwise — and then grouped by axis, skipping any group with
    // fewer than two members. On a real fleet that is fatal: `qwen2.5:7b` lands
    // on parameters while `llama3:latest` and `phi4:latest` land on gigabytes,
    // so the set splits into groups of one and the loop `continue`s past all of
    // them. Run over the author's registry it flagged ZERO models, while this
    // file's own opening comment claims it "flags ten of twelve".
    //
    // The two artefacts it exists to catch — `phi4:latest` at 0.47 t/s and
    // `llama3:latest` at 0.44 — were in the gigabytes group together, where they
    // agree with each other, and the one model fast enough to expose them was in
    // the other group. A guard that silently answers "nothing wrong" is worse
    // than no guard, because its silence is read as a result.
    //
    // So the axis is chosen for the SET, not per model: whichever unit the most
    // entries can express, which keeps every comparable model in one comparison.
    // Gigabytes is available for anything the registry knows the size of, which
    // is everything Ollama reports.
    const entries = [];
    for (const [model, meta] of Object.entries(registry || {})) {
        const tps = meta?.benchmarks?.tps;
        if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) continue;
        entries.push({
            model,
            tps,
            params: parseParamsB(model),
            sizeGB: parseSizeGB(meta?.size),
        });
    }
    if (entries.length < 2) return [];

    const withParams = entries.filter((e) => e.params !== null);
    const withSize = entries.filter((e) => e.sizeGB !== null);

    // Parameters are the better proxy where every entry has them — they describe
    // the compute per token directly, whereas on-disk size also moves with
    // quantisation. Gigabytes wins only by covering more of the set.
    const group = withParams.length >= withSize.length ? withParams : withSize;
    const axis = group === withParams ? 'params' : 'sizeGB';
    if (group.length < 2) return [];
    for (const e of group) e.cost = axis === 'params' ? e.params : e.sizeGB;

    const flagged = [];

    // ── THE REFERENCE IS THE FASTEST, NOT THE AVERAGE ───────────────────────
    // The defect being caught understates throughput — a load or a queue wait
    // added to the denominator can only make a figure smaller. So the fastest
    // model in the set is the one least likely to be affected, and it is the
    // only defensible reference. An average would be dragged down by the very
    // entries under suspicion and would then clear them.
    const reference = group.reduce((a, b) => (b.tps > a.tps ? b : a));

    for (const e of group) {
        if (e.model === reference.model) continue;
        // Throughput should fall roughly as cost rises, so the expected ratio
        // against the reference is the inverse cost ratio.
        const expected = reference.cost / e.cost;
        const observed = e.tps / reference.tps;
        if (observed <= 0) continue;
        const divergence = expected / observed;
        if (divergence > COHORT_RATIO_TOLERANCE) {
            const unit = axis === 'params' ? 'B parameters' : ' GB';
            flagged.push({
                model: e.model,
                tps: e.tps,
                cost: e.cost,
                axis,
                reason:
                    `${e.model} (${e.cost}${unit}) measured ${e.tps.toFixed(2)} tokens/sec while ` +
                    `${reference.model} (${reference.cost}${unit}) measured ${reference.tps.toFixed(2)} on the same machine. ` +
                    `Size predicts these should be within about ${expected.toFixed(1)}x of each other; they differ by ` +
                    `${(1 / observed).toFixed(0)}x, which is ${divergence.toFixed(0)} times further apart than the models explain. ` +
                    `That points at the benchmark timing something other than generation, such as a cold weight load, rather than at the model.`,
            });
        }
    }
    return flagged;
}

/**
 * The one call a producer should make before writing a throughput figure.
 *
 * `evalDurationMs` is Ollama's own generation time. When it is present it is the
 * correct divisor and wall clock is not used at all. When it is absent — an older
 * Ollama, or a path that does not report it — the figure is still computed, but
 * it is returned with `basis: 'wall_clock'` so nothing downstream can present it
 * as a generation rate without saying so.
 *
 * @returns {{tps: number|null, basis: 'generation'|'wall_clock'|'rejected', reason: string|null}}
 */
export function deriveTps({ evalCount, evalDurationMs = null, durationMs = null } = {}) {
    if (!evalCount || evalCount <= 0) {
        return {
            tps: null,
            basis: 'rejected',
            reason: 'No tokens were generated, so there is no rate to report.',
        };
    }

    const useGeneration = Number.isFinite(evalDurationMs) && evalDurationMs > 0;
    const ms = useGeneration ? evalDurationMs : durationMs;
    if (!Number.isFinite(ms) || ms <= 0) {
        return { tps: null, basis: 'rejected', reason: 'No usable duration was reported for this run.' };
    }

    const tps = evalCount / (ms / 1000);
    const check = isPlausibleTps(tps);
    if (!check.ok) {
        return { tps: null, basis: 'rejected', reason: check.reason };
    }

    return {
        tps,
        basis: useGeneration ? 'generation' : 'wall_clock',
        reason: useGeneration
            ? null
            : 'The inference backend did not report generation time separately, so this rate includes model load and queue time and is an upper bound on elapsed cost rather than a generation rate.',
    };
}
