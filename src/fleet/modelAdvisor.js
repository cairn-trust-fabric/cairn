// src/fleet/modelAdvisor.js
//
// The single place that answers "which models should this machine run, and
// which of them can it actually run".
//
// ── WHY THIS EXISTS AT ALL ───────────────────────────────────────────────────
// There were two implementations of that question. `harness.js` served the
// Settings panel, `src/setup/index.js` served a clean install with its own
// Gemini prompt, its own VRAM rule and its own static fallback. The 2026-08-12
// provenance fix touched only the first, so first run — the path an operator
// hits before they have any reason to trust the product — kept the older
// behaviour. Two implementations of one decision is the pattern §11 records for
// the fleet panel (a model table that existed twice and drifted) and §4 for
// detectLanguage (two heuristics, the wrong one on the path the operator hit).
//
// So: one resolver, both callers. Not a merge of the two prompts — a single
// pipeline with the model-asserted step made optional, because first run may
// have no cloud key at all and must still produce something honest.
//
// ── THE PIPELINE, AND WHY IT IS THIS ORDER ───────────────────────────────────
//   1. What does the registry actually offer?     (measured)
//   2. Which of those fit this machine?           (measured against headroom)
//   3. Does a cloud model have an opinion?        (optional, and only a lead)
//   4. Rank, and state the provenance of each.
//
// Step 3 is last and cannot introduce a model that step 1 did not find. That
// ordering is the whole design: a recommendation the registry cannot confirm is
// a name, and a name beside an Install button is a promise the product cannot
// keep.

import {
    LIBRARY_SOURCE,
    fetchLibraryPage,
    parseLibraryIndex,
    parseModelTags,
    selectVariantForHost,
    RECOMMENDATION_PROVENANCE,
} from './modelLibrary.js';

/**
 * Capability requirements per pillar, as PROPERTIES rather than model names.
 *
 * This is the part that could not be written before. `getBestModelForCapability('coding')`
 * picked by substring, so it "cannot tell a 1.5B coder from a 32B one" — its own
 * comment. The library publishes capability badges (`tools`, `vision`,
 * `thinking`, `embedding`), so a role can now state what it NEEDS and be matched
 * structurally.
 *
 * `requires` is a hard filter and `prefers` only orders. ATLAS requiring
 * `embedding` is not a preference: a chat model in that slot produces vectors
 * that are not vectors.
 */
/**
 * ── `excludes` EXISTS BECAUSE THE EXCLUSION LIVED IN ONE OF TWO COPIES ──────
 *
 * `requires` says what a role must have. Nothing said what a role must NOT have,
 * and one capability matters in that direction: an embedding model in a chat slot
 * produces vectors where prose was expected.
 *
 * `autoAssignSotaFleetRoles` knew this and enforced it inline —
 * `if (role !== 'atlas' && caps.includes('embedding')) return false;` — while
 * `getBestModelForCapability`, which is the function that actually picks the model at
 * runtime, did not. Every non-ATLAS role declares `requires: []` or
 * `requires: ['tools']`, so an embedding model failed no filter and was ranked on
 * score alone for BEACON, CAIRN and COMPASS. Demonstrated with a two-model
 * registry: `nomic-embed-text` won BEACON, the live chat pillar.
 *
 * `getBestModelForCapability`'s own comment claims this was fixed — "an embedding model in
 * a chat slot produces vectors where prose was expected" — describing a filter
 * that was never in that function. The knowledge was in the codebase and in the
 * wrong copy, which is the same shape as CRUCIBLE going missing from one of two
 * identical role lists.
 *
 * So it is stated once, here, where `requires` already is, and every consumer
 * reads it.
 */
/**
 * ── THE FIELDS ADDED 2026-08-22, AND WHY EACH ONE IS HERE ───────────────────
 *
 * A pillar's requirements were described in five places that disagreed: this
 * table, `PILLAR_SCHEMAS` and `CONTRACT_ENFORCEMENT` in contracts/pillarContracts.js,
 * `CAIRN_MAX_PARAMS_B` in fleet/index.js, and seven hand-written prose labels in
 * the SOTA prompt in fleet/harness.js. The prose labels are what the cloud model
 * was given, so the richest description of a pillar was not the one used to choose
 * its model.
 *
 * `maxParamsB` — MOVED here from `CAIRN_MAX_PARAMS_B`, not copied. It was enforced
 * in `autoAssignSotaFleetRoles` and `getBestModelForCapability` and was absent from this
 * table, so `recommendFleet` — the panel with the Install button — would happily
 * recommend a 32B model for CAIRN that assignment then refused. One constraint in
 * one of two copies, which is the exact defect this file's header was written to
 * end, reproduced inside the file that ended it.
 *
 * `enforcement` — BLOCKING or ADVISORY, which IS the structured-output
 * requirement stated in the form that can be verified. A first draft of this table
 * carried a separate `needsStructuredOutput` flag; it was removed before shipping
 * because it could not be grounded. `PILLAR_SCHEMAS` describes the payload CAIRN
 * hands its own contract validator, NOT what the model must emit — BEACON's
 * `message` is prose that CAIRN wraps, not JSON the model produced — so deriving
 * the flag from those schemas would have read a fact about CAIRN's internals as a
 * fact about model capability. Every pillar dispatched through `runAgent` is
 * constrained by `REACT_OUTPUT_SCHEMA` regardless, which makes the flag true
 * almost everywhere and therefore useless as a discriminator.
 *
 * What survives is the part that is both true and load-bearing: where enforcement
 * is BLOCKING, a model that cannot hold a schema fails the pillar outright instead
 * of degrading. That is what the SOTA prompt needs to be told.
 *
 * It is duplicated from `CONTRACT_ENFORCEMENT` rather than imported, and that is a
 * deliberate trade rather than an oversight:
 * pillarContracts.js pulls in the audit writer and the assurance grades, and this
 * module is imported by the setup wizard and the agent runner specifically because
 * it is light — its own header calls it "the light module the advisor can import
 * without pulling this whole graph". So the duplication is prevented by a test
 * that imports both and asserts they match, rather than by an import that would
 * make first-run heavier.
 *
 * ── WHAT IS DELIBERATELY NOT HERE ───────────────────────────────────────────
 * `minContext`. There is no per-pillar context floor to record: `contextDemand.js`
 * measures what has ACTUALLY been sent, per model, from real traffic. Inventing a
 * number per pillar would be fabricating a requirement and then selecting against
 * it — a measurement-shaped value with no measurement behind it, which is the
 * failure `docs/CLAIMS.md` exists to catch.
 */
export const ROLE_REQUIREMENTS = {
    cairn: {
        requires: [],
        excludes: ['embedding'],
        prefers: ['tools'],
        capability: 'general',
        // Not a performance preference. The gate runs on every tool call, must fail
        // closed with no network, and has a sub-30ms budget; a dense 27B cannot meet
        // that on the hardware CAIRN targets.
        maxParamsB: 4,
        enforcement: 'BLOCKING',
        note: 'Gates every tool call, so latency matters more than depth.',
    },
    path: {
        requires: ['tools'],
        excludes: ['embedding'],
        prefers: ['thinking'],
        capability: 'reasoning',
        maxParamsB: null,
        enforcement: 'ADVISORY',
        note: 'Routes and plans, and must be able to call tools.',
    },
    beacon: {
        requires: [],
        excludes: ['embedding'],
        prefers: [],
        capability: 'general',
        maxParamsB: null,
        enforcement: 'ADVISORY',
        note: 'Conversational. No structural requirement beyond not being an embedding model.',
    },
    compass: {
        requires: [],
        excludes: ['embedding'],
        prefers: ['thinking'],
        capability: 'reasoning',
        maxParamsB: null,
        enforcement: 'ADVISORY',
        note: 'Governance and audit reasoning over structured input.',
    },
    atlas: {
        requires: ['embedding'],
        excludes: [],
        prefers: [],
        capability: null,
        maxParamsB: null,
        enforcement: 'ADVISORY',
        note: 'Vector memory. An embedding model, not a chat model.',
    },
    forge: {
        requires: ['tools'],
        excludes: ['embedding'],
        prefers: ['thinking'],
        capability: 'coding',
        maxParamsB: null,
        enforcement: 'BLOCKING',
        note: 'Writes code and drives a repair loop.',
    },
    crucible: {
        requires: ['tools'],
        excludes: ['embedding'],
        prefers: ['thinking'],
        capability: 'coding',
        maxParamsB: null,
        enforcement: 'BLOCKING',
        note: 'Reads sandbox output and proposes repairs.',
    },
};

/**
 * Describe every pillar for a model that has to recommend backings for them.
 *
 * ── WHY THIS IS GENERATED AND NOT WRITTEN ───────────────────────────────────
 * The SOTA query in harness.js listed the seven pillars as hand-written prose:
 * `"cairn" (Enterprise Security & Tool Gatekeeper)`. Seven marketing labels, and
 * they were the ONLY description the cloud model ever received — so the richest
 * statement of what a pillar needs was not the one used to choose its model.
 *
 * Everything the model was not told is a real selection criterion that existed in
 * code at the time: CAIRN's 4B ceiling (enforced in two functions), ATLAS's hard
 * `embedding` requirement, the `tools` requirement on PATH, FORGE and CRUCIBLE,
 * and which pillars are BLOCKING — where a model that cannot hold a schema fails
 * the pillar outright rather than degrading.
 *
 * Generating the block means adding a requirement to `ROLE_REQUIREMENTS` reaches
 * the cloud query for free, and there is no second copy to forget. It also keeps
 * the local ranker and the remote suggester reading the same specification, which
 * is the whole point: a lead that cannot satisfy `meetsRole` is a wasted
 * suggestion, and until now the model had no way to know what `meetsRole` wanted.
 *
 * Deliberately plain text rather than JSON. This is going into a prose prompt
 * beside other prose instructions, and a nested JSON blob in that position reads
 * as data to be echoed rather than as constraints to be satisfied.
 */
export function describePillarsForPrompt() {
    return PILLARS.map((role) => {
        const s = ROLE_REQUIREMENTS[role];
        const parts = [];

        if (s.requires.length) parts.push(`MUST publish the ${s.requires.join(' and ')} capability`);
        if (s.excludes.length) parts.push(`must NOT be ${s.excludes.join(' or ')}`);
        if (s.maxParamsB) parts.push(`must be ${s.maxParamsB}B parameters or smaller`);
        if (s.prefers.length) parts.push(`prefer ${s.prefers.join(' and ')}`);
        if (s.enforcement === 'BLOCKING') {
            // Stated as a consequence rather than a label. "BLOCKING" is CAIRN's
            // internal vocabulary and means nothing to the model being asked.
            parts.push(
                'output is validated and a malformed response STOPS the turn, so schema reliability matters more than eloquence',
            );
        }

        const constraints = parts.length ? parts.join('; ') : 'no structural constraint';
        return `   - "${role}": ${s.note} (${constraints})`;
    }).join('\n');
}

/**
 * Parse a library badge size token — `7b`, `1.5b`, `270m` — into billions.
 *
 * Separate from `parseParamsB` in benchmarkPlausibility.js, which reads an
 * INSTALLED TAG (`qwen2.5:7b`) and requires the colon. Relaxing that regex to
 * accept a bare token would make it match the `3b` inside a name like
 * `qwen3b-instruct`, so the two inputs get two parsers rather than one loosened
 * one. `splitBadges` has already validated the shape of what arrives here.
 *
 * Returns null for anything unparseable, and null is never treated as small.
 */
export function parseBadgeParamsB(token) {
    const m = /^(\d+(?:\.\d+)?)([bm])$/i.exec(String(token || '').trim());
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) return null;
    return m[2].toLowerCase() === 'm' ? n / 1000 : n;
}

/**
 * Does this library entry publish ANY build a role's size ceiling permits?
 *
 * An entry is a model FAMILY — `qwen2.5` ships 0.5b through 72b — so the question
 * is whether a usable build exists, not whether the family as a whole is small.
 * `resolveModelForHost` picks the specific build later, when the operator opens it.
 *
 * An entry that publishes no parsable size is NOT excluded: unknown is not the
 * same as too large, and refusing a model because its badges were unreadable
 * would silently narrow the library on a parsing failure.
 */
export function fitsSizeCeiling(entry, role) {
    const cap = ROLE_REQUIREMENTS[role]?.maxParamsB;
    if (!cap) return { ok: true, reason: null };

    const sizes = (entry.parameterSizes || []).map(parseBadgeParamsB).filter((n) => n !== null);
    if (sizes.length === 0) return { ok: true, reason: null };
    if (sizes.some((n) => n <= cap)) return { ok: true, reason: null };

    return {
        ok: false,
        reason: `${role.toUpperCase()} runs on every tool call and is capped at ${cap}B; the smallest build of this model is ${Math.min(...sizes)}B.`,
    };
}

export const PILLARS = Object.keys(ROLE_REQUIREMENTS);

/**
 * Does this library entry satisfy a role's hard requirements?
 *
 * Returns a reason on failure rather than a bare false, because the panel shows
 * the operator WHY a model is not offered for a slot. "No models available" with
 * no explanation is the shape that gets read as a broken product.
 */
export function meetsRole(entry, role) {
    const spec = ROLE_REQUIREMENTS[role];
    if (!spec) return { ok: false, reason: `"${role}" is not a pillar.` };
    const have = entry.capabilities || [];
    const missing = spec.requires.filter((c) => !have.includes(c));
    if (missing.length) {
        return {
            ok: false,
            reason: `${role.toUpperCase()} requires ${missing.join(' and ')}; this model does not publish ${missing.length > 1 ? 'those capabilities' : 'that capability'}.`,
        };
    }
    // Stated as plainly as the requirement, because the panel shows this to the
    // operator and "not offered" with no reason is what reads as a broken product.
    const disqualifying = (spec.excludes || []).filter((c) => have.includes(c));
    if (disqualifying.length) {
        return {
            ok: false,
            reason: `${role.toUpperCase()} cannot be backed by a model whose job is ${disqualifying.join(' and ')} — it would return vectors where this pillar needs prose.`,
        };
    }
    // The size ceiling is a REQUIREMENT and belongs beside the other two, not in
    // the score. Ranking a too-large model lower still offers it an Install button;
    // `autoAssignSotaFleetRoles` would then refuse to assign what the panel had
    // just recommended, and the operator would be left to work out which of the two
    // surfaces was lying — the same shape as the daemon panel naming a script the
    // vault did not contain.
    const size = fitsSizeCeiling(entry, role);
    if (!size.ok) return size;

    return { ok: true, reason: null };
}

/**
 * Score for ranking. Deliberately crude and deliberately NOT presented as
 * quality.
 *
 * Popularity is not a measurement of fitness — it is a measurement of how many
 * people pulled something, which is dominated by age and by which models
 * tutorials happen to name. It orders a list; it must never appear next to a
 * word like "best". Tier 2 outcome routing is the thing that measures fitness,
 * from this machine's own results, and it stays the authority once it has data.
 */
export function rankScore(entry, role, measured = null) {
    const spec = ROLE_REQUIREMENTS[role] || { prefers: [] };
    const have = entry.capabilities || [];
    const preferred = spec.prefers.filter((c) => have.includes(c)).length;
    // log10 so a 118M-pull model does not bury everything newer.
    const popularity = entry.pulls ? Math.log10(entry.pulls) : 0;
    // Recency, bounded: a model updated today is interesting, one updated
    // yesterday is not meaningfully different.
    const freshness = entry.ageDays === null ? 0 : Math.max(0, 3 - Math.log10(entry.ageDays + 1));

    // ── THIS MACHINE'S OWN RESULTS OUTRANK EVERYTHING ELSE ───────────────────
    // The library publishes tools, thinking, vision and embedding and NO coding
    // badge, so FORGE cannot be told apart from PATH on capability alone — five
    // of seven pillars shortlist much the same models. The tempting fix is to
    // match "-coder" in the name, which is precisely the substring heuristic
    // outcomeRouting.js exists to replace: it "cannot tell a 1.5B coder from a
    // 32B one, cannot notice that a model is failing".
    //
    // The honest discriminator is Tier 2. Where this machine has actually run a
    // model for this capability, that measurement dominates, because it is the
    // only input here that is about fitness rather than about popularity.
    // Absent measurement contributes NOTHING rather than a default, so an
    // unmeasured model is ordered on published facts instead of being penalised
    // for a run that never happened.
    let measuredBonus = 0;
    if (measured && measured.observations >= MIN_MEASURED_OBSERVATIONS) {
        // Centred on 0.5 so a model that fails here is pushed DOWN, not merely
        // left unpromoted. A dataset of wins teaches routing nothing.
        measuredBonus = (measured.successRate - 0.5) * 20;
    }

    return preferred * 4 + freshness * 2 + popularity + measuredBonus;
}

/**
 * Below this, a success rate is one lucky run rather than evidence. Mirrors
 * MIN_OBSERVATIONS in outcomeRouting.js, which exists because "one lucky first
 * run makes a model look perfect and it captures all subsequent traffic".
 */
export const MIN_MEASURED_OBSERVATIONS = 5;

/**
 * Build recommendations for a host, verified against the registry.
 *
 * @param {object} host         { platformTags, headroomGB }
 * @param {object} opts.leads   optional model-asserted names to prioritise
 * @param {number} opts.perRole how many candidates to return per pillar
 */
export async function recommendFleet(
    host,
    { fetchImpl = null, leads = [], perRole = 3, measuredFor = null } = {},
) {
    const indexPage = await fetchLibraryPage(LIBRARY_SOURCE.index, { fetchImpl });
    if (!indexPage.ok) {
        // Not an empty recommendation set. The caller must be able to tell
        // "the registry is unreachable" from "nothing suits this machine",
        // because only one of them is worth retrying.
        return { ok: false, reason: indexPage.reason, roles: {}, source: LIBRARY_SOURCE.label };
    }

    const parsed = parseLibraryIndex(indexPage.body);
    if (!parsed.ok) return { ok: false, reason: parsed.reason, roles: {}, source: LIBRARY_SOURCE.label };

    const leadNames = new Set(
        leads.map((l) =>
            String(l || '')
                .split(':')[0]
                .toLowerCase(),
        ),
    );
    const roles = {};

    for (const role of PILLARS) {
        // Injected rather than imported: this module stays pure and testable,
        // and the caller owns the database handle. `measuredFor(capability)`
        // returns { [modelName]: {observations, successRate} } or null.
        const capability = ROLE_REQUIREMENTS[role].capability;
        const measuredByModel = (capability && measuredFor && measuredFor(capability)) || {};

        const eligible = [];
        for (const entry of parsed.entries) {
            const fit = meetsRole(entry, role);
            if (!fit.ok) continue;
            // Local outcomes are keyed on the installed tag, so a library entry
            // matches on its base name. Exact enough: a measurement of
            // `qwen2.5-coder:14b` is evidence about `qwen2.5-coder`, and the card
            // states the observation count so the operator can judge it.
            const measured =
                measuredByModel[entry.name] ||
                Object.entries(measuredByModel).find(([m]) => m.split(':')[0] === entry.name)?.[1] ||
                null;
            eligible.push({
                ...entry,
                measured,
                score: rankScore(entry, role, measured) + (leadNames.has(entry.name.toLowerCase()) ? 6 : 0),
                // A cloud model's suggestion survives here only as an ordering
                // nudge on an entry the registry independently confirmed. It can
                // never introduce a name, which is what made the old path
                // unverifiable.
                suggestedByModel: leadNames.has(entry.name.toLowerCase()),
            });
        }
        eligible.sort((a, b) => b.score - a.score);
        roles[role] = {
            requirement: ROLE_REQUIREMENTS[role].note,
            candidates: eligible.slice(0, perRole).map((e) => ({
                name: e.name,
                capabilities: e.capabilities,
                parameterSizes: e.parameterSizes,
                pulls: e.pulls,
                ageDays: e.ageDays,
                description: e.description,
                suggestedByModel: e.suggestedByModel,
                // Carried so the panel can say "measured here" rather than
                // implying the ranking measured anything. Null where this machine
                // has never run it, which is most of the library.
                measured: e.measured,
                provenance: RECOMMENDATION_PROVENANCE.REGISTRY_VERIFIED,
                provenanceNote: `Listed in the ${LIBRARY_SOURCE.label} with the capabilities shown. Its installable builds and their fit for this machine are resolved separately, when you open it.`,
            })),
            // Stated rather than left as an empty array. ATLAS on a filtered
            // library can legitimately have no candidates, and that is different
            // from a fetch that failed.
            emptyReason:
                eligible.length === 0
                    ? `No model in the ${LIBRARY_SOURCE.label} publishes the ${ROLE_REQUIREMENTS[role].requires.join(' and ')} capability this pillar requires.`
                    : null,
        };
    }

    return { ok: true, reason: null, roles, source: LIBRARY_SOURCE.label, scanned: parsed.entries.length };
}

/**
 * Resolve one model's installable builds against this machine.
 *
 * Separate from recommendFleet deliberately: the index carries no per-build
 * sizes, so answering "will it run here" needs a second request per model. Doing
 * that for every candidate would be hundreds of requests to render a panel.
 * Called when the operator opens a model, which is also when the answer matters.
 */
export async function resolveModelForHost(modelName, host, { fetchImpl = null } = {}) {
    const page = await fetchLibraryPage(LIBRARY_SOURCE.tagsFor(modelName), { fetchImpl });
    if (!page.ok) return { ok: false, reason: page.reason, variants: [], chosen: null };

    const parsed = parseModelTags(page.body, modelName);
    if (!parsed.ok) return { ok: false, reason: parsed.reason, variants: [], chosen: null };

    const { chosen, bestEffort, assessed, reason } = selectVariantForHost(parsed.entries, host);

    // ── RECOMMEND, DO NOT RESTRICT ──────────────────────────────────────────
    // `chosen` is the build that fits this machine's graphics memory, and until
    // 2026-08-16 it was the ONLY one the panel would install: every other build
    // was rendered greyed-out with no affordance. That confused a recommendation
    // with a permission. An operator may have very good reasons to pull a build
    // CAIRN would not have picked — they are about to add a second GPU, they
    // want to compare quality against a slower run, they are staging a model for
    // a different machine — and none of those are CAIRN's call to make.
    //
    // `recommended` is what the panel highlights and preselects. Everything in
    // `variants` remains installable, with its own consequence stated on its own
    // row. Guidance is the strong default; the choice stays with the operator.
    const recommended = chosen || bestEffort || null;

    /** The context window a given build would actually give, from the tags page. */
    const contextFor = (tag) =>
        tag ? parsed.entries.find((e) => e.tag === tag)?.contextLength || null : null;

    return {
        ok: true,
        reason,
        chosen,
        bestEffort,
        recommended,
        // Per-build, so the panel can state the window for whichever build the
        // operator has selected rather than only for the recommended one. It was
        // a single value keyed to `chosen`, which meant selecting anything else
        // showed a context length belonging to a different build.
        variants: assessed.map((v) => ({ ...v, contextLength: contextFor(v.tag) })),
        // Retained for callers that only ever wanted the recommendation's window.
        contextLength: contextFor(recommended?.tag),
    };
}
