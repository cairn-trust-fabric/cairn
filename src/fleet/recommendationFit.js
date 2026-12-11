/**
 * src/fleet/recommendationFit.js
 * -------------------------------
 * Can this machine actually run the model we are about to recommend?
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * Nothing asked. `fetchWebRecommendations` sent the host's memory to Gemini as
 * one advisory line in a prompt, parsed whatever came back, stamped provenance
 * on it and broadcast it. A model that ignored the size constraint — which they
 * routinely do, because the popular answer to "best coding model" is the big one
 * — produced a card the operator could click. The static fallback was no better:
 * one boolean at 32 GB, so every machine below that was offered a 14B.
 *
 * The panel above those cards then said "Based on your hardware limits", which
 * made the omission invisible. §20 is what that costs: six of seven pillars
 * pinned to models that were not on the machine, each one a larger sibling of
 * what was actually running, and nothing anywhere said so.
 *
 * ── THE RULE THIS MODULE EXISTS TO KEEP ─────────────────────────────────────
 * A recommendation is only withheld when a size is KNOWN to exceed what the host
 * has. A size that could not be established leaves fit `unknown` and the
 * recommendation is offered with that stated — refusing on an absent measurement
 * is the same over-claim as recommending on one, pointing the other way
 * (`assessPlacement` reaches this conclusion first and this module defers to it).
 *
 * And nothing disappears silently. §16: guidance belongs in what the interface
 * says, not in which controls it withholds. Withheld entries travel WITH the
 * payload, with the size, the limit and the basis attached, so the panel can
 * show what was excluded and why rather than presenting a shorter list as though
 * it were the whole answer.
 */

import { assessVariant, PLACEMENT, isPlausibleSizeGB, parseSizeToGB } from './modelLibrary.js';

export { PLACEMENT };

/**
 * How the size used for a fit decision was arrived at.
 *
 * These are not interchangeable and the panel renders them differently. A
 * measured on-disk size and a figure derived from the digits in a model name are
 * different kinds of claim, and this codebase has been bitten every time one has
 * been allowed to wear the other's clothes — `0.5 t/s` beside six pillars,
 * `28.2 t/s` under the heading "Speed", "8 GB of measured headroom".
 */
export const SIZE_BASIS = {
    /** Ollama reported the bytes on disk. This one is a measurement. */
    INSTALLED: 'installed_on_disk',
    /** Derived from the parameter count in the tag. An estimate, and labelled. */
    ESTIMATED: 'estimated_from_parameter_count',
    /** Neither was available. Fit is not decided on this. */
    UNKNOWN: 'unknown',
};

/**
 * Gigabytes per billion parameters at Ollama's default quantisation.
 *
 * Ollama serves Q4_K_M unless a tag says otherwise, which is a little over four
 * and a half bits per weight. Checked against the library's own published sizes
 * rather than derived from the arithmetic alone:
 *
 *     qwen2.5-coder:7b    4.7 GB    estimate 4.3
 *     qwen2.5-coder:14b   9.0 GB    estimate 8.7
 *     gemma2:9b           5.4 GB    estimate 5.6
 *     gemma2:27b         16.0 GB    estimate 16.7
 *     qwen2.5:32b        20.0 GB    estimate 19.8
 *
 * It runs low on models under about 3B, where the embedding tables are a large
 * share of the weights and small builds are often shipped at a higher precision
 * — llama3.2:1b is 1.3 GB against an estimate of 0.6. That error is in the
 * forgiving direction for the only decision this figure is used for: a 1B model
 * is not the one that gets withheld for being too large. It is not corrected
 * with a curve, because a curve fitted to five points is a fabrication with more
 * decimal places.
 */
// Exported so `installedModelMeetsRole` in src/fleet/index.js can apply CAIRN's
// size ceiling to a `:latest` tag that states no parameter count. One calibrated
// figure, two readers — a second copy would be a fabrication with the same
// decimal places and none of the five measurements behind it.
export const GB_PER_BILLION_PARAMS = 0.62;

/**
 * Pull the parameter count out of a tag suffix. `32b` -> 32, `1.5b` -> 1.5,
 * `270m` -> 0.27, `7b-instruct-q4_K_M` -> 7.
 *
 * Returns null when the tag carries none, which is the honest answer for
 * `latest`, `nomic-embed-text` and anything else that names no size. Null
 * travels; it is never filled in.
 */
export function parseParameterBillions(tagOrSuffix) {
    const s = String(tagOrSuffix || '');
    const suffix = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
    for (const part of suffix.split('-')) {
        const m = /^(\d+(?:\.\d+)?)([bm])$/i.exec(part);
        if (!m) continue;
        const n = Number(m[1]);
        if (!Number.isFinite(n) || n <= 0) continue;
        return m[2].toLowerCase() === 'm' ? n / 1000 : n;
    }
    return null;
}

/** The part after the colon, which is what `classifyVariant` reads. */
export function variantSuffix(modelTag) {
    const s = String(modelTag || '');
    const i = s.indexOf(':');
    return i === -1 ? 'latest' : s.slice(i + 1) || 'latest';
}

/**
 * How big is this model, and how do we know?
 *
 * The installed registry is preferred over the estimate whenever it has the
 * model, because a figure Ollama reported off disk beats one inferred from a
 * name. Most recommendations are for models that are NOT installed — that is
 * rather the point of a recommendation — so the estimate carries the common
 * case, and says that it is one.
 */
export function sizeForModelTag(modelTag, registry = {}) {
    const tag = String(modelTag || '');
    const entry = registry?.[tag] || registry?.[`${tag}:latest`];
    const measured = entry ? parseSizeToGB(entry.size) : null;
    if (isPlausibleSizeGB(measured)) {
        return { sizeGB: measured, sizeBasis: SIZE_BASIS.INSTALLED };
    }

    const params = parseParameterBillions(tag);
    if (params !== null) {
        const est = Math.round(params * GB_PER_BILLION_PARAMS * 10) / 10;
        if (isPlausibleSizeGB(est)) {
            return { sizeGB: est, sizeBasis: SIZE_BASIS.ESTIMATED };
        }
    }

    return { sizeGB: null, sizeBasis: SIZE_BASIS.UNKNOWN };
}

/** Wording for the size, so no surface can print an estimate as a measurement. */
export function describeSize({ sizeGB, sizeBasis }) {
    if (sizeBasis === SIZE_BASIS.INSTALLED) return `${sizeGB} GB on disk`;
    if (sizeBasis === SIZE_BASIS.ESTIMATED) return `about ${sizeGB} GB (estimated from the parameter count)`;
    return 'size not established';
}

/**
 * Judge one recommendation against the host.
 *
 * Delegates to `assessVariant`, which already carries the VRAM-versus-system
 * split, the unified-memory case, the 1 GB runtime reserve and the three-state
 * placement. Duplicating any of that here would produce a second answer to a
 * question this repository has already answered once — and the two would drift.
 */
/**
 * @param {object} rec  a recommendation, carrying at least `model` and `role`
 * @param {object} host  this machine's profile, from `hostFromProfile()`
 * @param {object} [registry]  the installed-model registry, for a known size
 * @param {object} [pinnedHosts]  role -> {id, label, boundary, host}, for a
 *        role pinned to a declared host other than this machine (ADR-0022).
 *        `host` is that endpoint's `hostFromEndpoint()` shape when the
 *        operator has declared its hardware, else absent.
 */
export function assessRecommendationFit(rec, host, registry = {}, pinnedHosts = {}) {
    const modelTag = rec?.modelTag || rec?.model || '';
    const { sizeGB, sizeBasis } = sizeForModelTag(modelTag, registry);

    // ── "DOES IT FIT" IS THE WRONG QUESTION FOR A PILLAR THAT RUNS ELSEWHERE ──
    //
    // `assessVariant` below answers "does it fit THIS machine", and a pillar
    // pinned to a declared accelerator does not run on this machine at all.
    // Judging it here would either wrongly withhold a model correctly sized for
    // the accelerator (TOO_LARGE for a desktop it was never meant to touch) or
    // wrongly claim a fit this code has no way to have checked.
    //
    // Unless the operator has DECLARED that host's capacity: a declaration is
    // not a guess — it is the same "declared over inferred" rule ADR-0022
    // already applies to `boundary`, so it is judged exactly like this
    // machine's own profile, just sourced from `pinned.host` instead. Absent
    // that, this returns UNKNOWN with a reason naming the actual host — the
    // same rule §16 applies to an unprobed local machine, pointed at a host
    // that was never probed at all.
    const pinned = pinnedHosts?.[String(rec?.role || '').toLowerCase()];
    if (pinned && !pinned.host) {
        return {
            ...rec,
            sizeGB,
            sizeBasis,
            sizeLabel: describeSize({ sizeGB, sizeBasis }),
            placement: PLACEMENT.UNKNOWN,
            fitsInMemory: null,
            fitReason:
                `Sized for "${pinned.label}" (a declared ${pinned.boundary} host), not this machine — ` +
                `CAIRN does not measure that host's memory, so no fit is claimed.`,
        };
    }

    const assessed = assessVariant(
        { tag: variantSuffix(modelTag), sizeGB },
        (pinned ? pinned.host : host) || {},
    );

    return {
        ...rec,
        sizeGB,
        sizeBasis,
        sizeLabel: describeSize({ sizeGB, sizeBasis }),
        placement: assessed.placement,
        fitsInMemory: assessed.fitsInMemory,
        // `assessVariant` writes the sentence, including which figure it judged
        // against and whether that figure was measured. Rewriting it here would
        // be a second copy of the wording that has already been corrected twice.
        fitReason: assessed.reason,
    };
}

/**
 * Split a set of recommendations into what is offered and what is withheld.
 *
 * Withheld means one thing only: a size we have, exceeding memory we MEASURED.
 * `PLACEMENT.UNKNOWN` is never withheld — see the header. Neither is
 * `PLACEMENT.SPILL`: it runs, slowly, and §16 settled that the operator is the
 * one entitled to make that trade as long as the cost is stated.
 *
 * ── AN UNPROBED HOST REFUSES NOTHING, AND THIS WAS FOUND BY A TEST ──────────
 * The first version of this function withheld on `placement === TOO_LARGE` and
 * nothing else. On a host whose probe had failed, `headroomGB` is the labelled
 * 8 GB fallback — so it removed a 14B and a 32B from the panel, on a machine that
 * might have had 128 GB, and reported "3 recommendations withheld as too large
 * for this machine" on the strength of a number nobody read.
 *
 * That is the §16 rule pointing the other way: asserting a spill from an absent
 * measurement is the same over-claim as asserting a fit from one. Labelling on an
 * assumption is honest, because the label carries the assumption with it —
 * `assessVariant` writes "8 GB of assumed headroom" — but REMOVING a row is a
 * stronger act than labelling one, and it may only be taken on a figure that came
 * off the machine.
 */
export function gateRecommendations(recs, { host = {}, registry = {}, pinnedHosts = {} } = {}) {
    const assessed = (Array.isArray(recs) ? recs : []).map((r) =>
        assessRecommendationFit(r, host, registry, pinnedHosts),
    );

    // `=== false` rather than a falsy test. A host object from a caller that
    // predates the flag carries neither true nor false, and treating "the field
    // is absent" as "the probe failed" would silently disable the gate.
    const unmeasured = host?.hostMeasured === false;

    const isTooLarge = (r) => r.placement === PLACEMENT.TOO_LARGE;
    const offered = assessed.filter((r) => unmeasured || !isTooLarge(r));
    const withheld = unmeasured ? [] : assessed.filter(isTooLarge);

    return { offered, withheld };
}
