/**
 * src/utils/modelSelection.js
 * ----------------------------
 * Choose a cloud model from what the key can actually see.
 *
 * WHY THIS REPLACES A CONSTANT
 * CAIRN shipped `gemini-1.5-flash` as its default. Google withdrew it from
 * generateContent, and every routing call 404'd on every install — reported to the
 * user as "the cloud provider could not be reached", which was false in a way that
 * cost an afternoon. Replacing it with `gemini-2.0-flash` would only reset the
 * clock on the same failure.
 *
 * Any hardcoded model name is a dated assumption. The key already gives us the live
 * list during setup, so the honest default is "the best of what this key can
 * actually use, verified", not a guess baked in months earlier.
 *
 * FOUR THINGS THIS GETS RIGHT THAT A NAIVE SORT WOULD NOT
 *
 * 1. Versions compare NUMERICALLY, segment by segment. Lexically, "3.10" sorts
 *    below "3.6" — which is wrong, and will be actively wrong the moment Google
 *    ships a x.10. Sorting strings would appear correct for a year and then quietly
 *    start choosing an older model.
 *
 * 2. Preview and experimental builds are DEMOTED, not preferred. They usually carry
 *    the highest version number, so "newest" alone reliably selects the least
 *    stable thing on offer — the opposite of a good default. They stay selectable;
 *    they are simply not chosen automatically.
 *
 * 3. Flash is preferred over Pro for CAIRN's default, and that is a routing
 *    decision rather than a quality judgement. The cloud call here is a short,
 *    high-frequency classification: read a request, emit a JSON routing decision.
 *    Pro costs materially more and is slower for no benefit on that task. Anyone
 *    who wants Pro can pick it.
 *
 * 4. The ranking is a LIST, not a winner. The caller verifies each candidate in
 *    order and takes the first that genuinely answers, because appearing in
 *    ListModels does not prove a model responds to generateContent — the exact gap
 *    that let a dead model sit in the configuration looking healthy.
 *
 * ORDER OF PRECEDENCE, stated so it is a decision rather than an accident:
 *   stable > preview  ·  preferred tier > other  ·  newer version > older  ·
 *   full > lite  ·  unsuffixed alias > pinned revision
 *
 * Version outranks the full/lite distinction deliberately. A newer-generation lite
 * build generally follows instructions better than an older-generation full one,
 * and this model's job is short JSON classification rather than long-form
 * reasoning. So gemini-2.5-flash-lite is preferred over gemini-2.0-flash.
 */

/** Parse "gemini-2.5-flash-preview-09" into comparable parts. */
export function parseModelName(name) {
    const n = String(name || '').toLowerCase();

    // First dotted or bare number group after the family, e.g. 2.5, 2.0, 1.5, 3
    const versionMatch = n.match(/(\d+(?:\.\d+)*)/);
    const version = versionMatch ? versionMatch[1].split('.').map(Number) : [0];

    const isPreview = /(preview|exp|experimental|beta|rc\d*|thinking)/.test(n);
    const isTuning = /(tuning|embedding|aqa|imagen|veo|tts|image-generation|native-audio)/.test(n);
    const isLite = /(lite|-8b\b|flash-8b)/.test(n);

    const tier = /pro/.test(n) ? 'pro' : /flash/.test(n) ? 'flash' : 'other';

    // A trailing -001 / -002 is a pinned revision of the same version, and a higher
    // revision of the same model is a straightforward improvement.
    const revMatch = n.match(/-(\d{3})$/);
    const revision = revMatch ? Number(revMatch[1]) : 0;

    return { name, version, tier, isPreview, isTuning, isLite, revision };
}

/** Numeric, segment-by-segment. [2,10] beats [2,6]; string sort gets this wrong. */
export function compareVersions(a, b) {
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
        const av = a[i] ?? 0;
        const bv = b[i] ?? 0;
        if (av !== bv) return bv - av; // descending
    }
    return 0;
}

/**
 * Rank models best-first for a given role.
 *
 * @param {string[]} names   model names that support generateContent
 * @param {object}   opts
 * @param {'flash'|'pro'} opts.prefer  tier to favour; 'flash' for routing
 * @param {boolean}  opts.allowPreview include preview/experimental builds
 */
export function rankModels(names, { prefer = 'flash', allowPreview = false } = {}) {
    const parsed = (names || [])
        .map(parseModelName)
        // Never auto-select something that cannot do the job at all.
        .filter((m) => !m.isTuning)
        .filter((m) => (allowPreview ? true : !m.isPreview));

    return parsed
        .sort((a, b) => {
            // Stable builds first — UNLESS previews were explicitly requested.
            //
            // By default a preview usually carries the highest version, so without
            // this the "newest" rule selects the least reliable option. But when
            // someone opts in, they are asking for the bleeding edge; ranking
            // previews last in that case would make the flag do almost nothing,
            // admitting them as options they could never actually be chosen from.
            if (!allowPreview && a.isPreview !== b.isPreview) return a.isPreview ? 1 : -1;

            // Preferred tier next. Flash for routing: short, frequent, cheap.
            const aPref = a.tier === prefer;
            const bPref = b.tier === prefer;
            if (aPref !== bPref) return aPref ? -1 : 1;

            // Then newest, compared as numbers.
            const v = compareVersions(a.version, b.version);
            if (v !== 0) return v;

            // Full models before lite/8b cut-downs at the same version.
            if (a.isLite !== b.isLite) return a.isLite ? 1 : -1;

            // The UNSUFFIXED alias wins over any pinned revision.
            //
            // "gemini-2.0-flash" tracks whatever Google currently considers that
            // model; "gemini-2.0-flash-001" is frozen and will eventually be
            // retired while the alias keeps working. Preferring the higher pin —
            // which an earlier version of this did — optimises for a number and
            // picks the option with the shorter remaining life. Auto-selection
            // should choose what stays correct longest without intervention.
            const aPinned = a.revision > 0;
            const bPinned = b.revision > 0;
            if (aPinned !== bPinned) return aPinned ? 1 : -1;

            // Between two pins, the higher revision is the newer build.
            if (a.revision !== b.revision) return b.revision - a.revision;

            return a.name.length - b.name.length;
        })
        .map((m) => m.name);
}

/**
 * Pick a model, verifying each candidate until one genuinely answers.
 *
 * Returns the first that works plus the reasoning, so the choice can be shown
 * rather than silently applied. Listing is not proof; only a real call is.
 *
 * @param {string[]} names
 * @param {(model:string)=>Promise<{ok:boolean, reason?:string}>} verify
 */
export async function selectBestModel(names, verify, opts = {}) {
    const ranked = rankModels(names, opts);
    if (ranked.length === 0) {
        return { model: null, ranked, tried: [], reason: 'No usable models were returned for this key.' };
    }

    const tried = [];
    // Bounded: three failures means something systemic, and hammering the API to
    // discover that is neither fast nor free.
    for (const candidate of ranked.slice(0, 3)) {
        const res = await verify(candidate);
        tried.push({ model: candidate, ok: res.ok, reason: res.reason || null });
        if (res.ok) {
            return {
                model: candidate,
                ranked,
                tried,
                reason:
                    tried.length === 1
                        ? `Selected ${candidate}: the newest stable ${opts.prefer || 'flash'} model this key can use, confirmed by a live request.`
                        : `Selected ${candidate} after ${tried.length - 1} higher-ranked option(s) failed to respond.`,
            };
        }
    }

    return {
        model: null,
        ranked,
        tried,
        reason: `None of the top ${tried.length} candidates responded. ${tried.map((t) => `${t.model}: ${t.reason}`).join('; ')}`,
    };
}
