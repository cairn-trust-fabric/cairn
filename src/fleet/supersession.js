// src/fleet/supersession.js
//
// Which installed models has a newer version of the same thing replaced?
//
// The operator's observation: "when a newer version of a model is used ie Qwen 3
// 8B and we have an older version ie Qwen 2.5, I can't think of a reasonable
// situation where the older model would really want to be retained." Models are
// several gigabytes each and Ollama never removes anything, so a fleet
// accumulates generations until someone goes looking.
//
// ── WHAT THIS DELIBERATELY WILL NOT DO ──────────────────────────────────────
// It proposes. It does not delete, and it is not consulted by anything that
// deletes. Removing a model is destructive, irreversible without a re-download,
// and the operator may have reasons this module cannot see — a reproducibility
// baseline, a comparison in progress, a model that is simply better at their
// work than its successor. Every caller here ends at a prompt.
//
// ── AND IT ONLY SPEAKS WHEN IT IS SURE ──────────────────────────────────────
// The failure mode that matters is proposing the deletion of a model that is not
// superseded at all. `qwen2.5-coder:14b` is not an older `qwen2.5:7b`; it is a
// different model. `llama3.2:1b` is not made redundant by `llama3.3:70b`, which
// will not run on the machine that needed the 1B. So the match requires the same
// family, the same variant, and a comparable parameter count, and differs in
// nothing but the version number.

/**
 * Split an Ollama tag into the parts that decide whether two models are the same
 * thing at different versions.
 *
 * `namespace/family<version><-variant>:<params><-qualifiers>`
 *
 *     qwen2.5-coder:14b        family qwen        v2.5   coder     14B
 *     llama3.1:8b              family llama       v3.1   —          8B
 *     gemma2:2b                family gemma       v2     —          2B
 *     deepseek-r1:8b           family deepseek-r  v1     —          8B
 *     openbmb/minicpm-o2.6:8b  family minicpm-o   v2.6   —          8B
 *     mistral:7b-instruct-fp16 family mistral     —      —          7B, instruct-fp16
 *     nomic-embed-text:latest  family …           —      —          —
 *
 * Returns null where there is no version to compare, which is most of the point:
 * `mistral:7b` carries no generation number, so nothing here can say whether some
 * other model supersedes it, and guessing would be how a model gets proposed for
 * deletion on the strength of a coincidence in its name.
 *
 * @returns {{family:string, version:number[], variant:string, paramsB:number|null,
 *            qualifiers:string, tag:string}|null}
 */
export function parseModelTag(name) {
    const raw = String(name || '').trim();
    if (!raw) return null;

    const [repoPart, tagPart = 'latest'] = raw.split(':');
    // The namespace is who published it, not what it is. `openbmb/minicpm-o2.6`
    // and a hypothetical `minicpm-o2.6` are the same model from two places, and
    // treating the prefix as part of the identity would hide that.
    const repo = repoPart.includes('/') ? repoPart.slice(repoPart.lastIndexOf('/') + 1) : repoPart;

    // Trailing version on the repo name: the digits that end it, or that sit
    // immediately before a variant word.
    const m = /^([a-z][a-z0-9]*(?:-[a-z]+)*?)(\d+(?:\.\d+)*)(?:-([a-z0-9-]+))?$/i.exec(repo);
    if (!m) return null;

    const [, family, versionText, variant = ''] = m;
    const version = versionText.split('.').map(Number);
    if (version.some((n) => !Number.isFinite(n))) return null;

    // Parameter count from the tag. `latest` carries none, and a model whose size
    // is unknown cannot be compared for size — so it is not compared at all.
    const p = /^(\d+(?:\.\d+)?)b\b/i.exec(tagPart);
    const paramsB = p ? Number(p[1]) : null;

    // Everything after the parameter count: quantisation, instruct/chat, fp16.
    // `mistral:7b-instruct-fp16` and `mistral:7b` are not interchangeable, so
    // these must match before one can supersede the other.
    const qualifiers = p ? tagPart.slice(p[0].length).replace(/^-/, '') : tagPart === 'latest' ? '' : tagPart;

    return {
        family: family.toLowerCase(),
        version,
        variant: variant.toLowerCase(),
        paramsB,
        qualifiers: qualifiers.toLowerCase(),
        tag: raw,
    };
}

/** -1, 0, 1 over dotted version numbers of any length. */
export function compareVersions(a, b) {
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
        const x = a[i] ?? 0;
        const y = b[i] ?? 0;
        if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
}

/**
 * How far apart two parameter counts may be and still be the same model class.
 *
 * Not zero, and this is the judgement in the module. Families rename across
 * generations — Llama 2's 7B became Llama 3's 8B, and Qwen 2.5's 7B became
 * Qwen 3's 8B — so demanding an exact match would miss the upgrade the operator
 * actually described. 25% admits 7B against 8B (14% apart) and 2B against 3B,
 * and refuses 7B against 14B or 1B against 27B, where the smaller model is very
 * often the only one that fits the machine and deleting it would be a real loss.
 */
const PARAM_CLASS_TOLERANCE = 0.25;

function sameParameterClass(a, b) {
    // Unknown against unknown is comparable — two `:latest` tags of the same
    // family are the same build. Unknown against known is not: nothing here can
    // tell whether they are the same size, and a guess would be a deletion.
    if (a === null && b === null) return true;
    if (a === null || b === null) return false;
    if (a === b) return true;
    return Math.abs(a - b) / Math.max(a, b) <= PARAM_CLASS_TOLERANCE;
}

/**
 * Installed models that a newer generation of the same model has replaced.
 *
 * @param {string[]} installed   model tags as Ollama reports them
 * @param {object} [opts]
 * @param {Record<string,string>} [opts.rolesByModel]  model -> the role it holds,
 *        so a proposal can say that removing it would strip a pillar. Models
 *        holding a role are STILL reported — silently omitting them would leave
 *        the operator with a superseded model, no proposal, and no explanation —
 *        but they are marked, and the caller must not offer a one-click delete
 *        for one. `/api/fleet/delete-model` refuses them regardless.
 * @returns {Array<{model:string, supersededBy:string, family:string, reason:string,
 *                  heldRole:string|null}>}
 */
export function findSupersededModels(installed, { rolesByModel = {} } = {}) {
    const parsed = (installed || []).map((n) => parseModelTag(n)).filter(Boolean);

    const out = [];

    for (const older of parsed) {
        // The newest installed model that is the same thing at a later version.
        // The NEWEST, not the first found: with 2.5, 3 and 3.1 all installed, 2.5
        // is superseded by 3.1, and naming 3 would send the operator round the
        // loop a second time.
        let best = null;
        for (const other of parsed) {
            if (other.tag === older.tag) continue;
            if (other.family !== older.family) continue;
            if (other.variant !== older.variant) continue;
            if (other.qualifiers !== older.qualifiers) continue;
            if (!sameParameterClass(other.paramsB, older.paramsB)) continue;
            if (compareVersions(other.version, older.version) <= 0) continue;
            if (!best || compareVersions(other.version, best.version) > 0) best = other;
        }
        if (!best) continue;

        const sizeNote =
            older.paramsB !== null && best.paramsB !== null && older.paramsB !== best.paramsB
                ? ` (${older.paramsB}B against ${best.paramsB}B — the same class, renamed across the generation)`
                : '';

        out.push({
            model: older.tag,
            supersededBy: best.tag,
            family: older.family,
            reason:
                `${best.tag} is a newer version of the same model${sizeNote}. ` +
                `Both are installed and both occupy disk.`,
            heldRole: rolesByModel[older.tag] || null,
        });
    }

    return out;
}

/**
 * The newest AVAILABLE model that supersedes a proposed one, or null.
 *
 * ── THE OPERATOR'S REPORT, 2026-08-28 ───────────────────────────────────────
 * *"The SOTA remains dated — it doesn't recommend newer versions of models, i.e.
 * Qwen 3.x over Qwen 2.x."* Their own fleet had qwen3.5 and qwen3.8 in it while
 * `getHardwareFallbackRecs` was still proposing `qwen2.5-coder` and `gemma2`,
 * because that table names literal tags and literal tags date the moment a
 * generation ships. A recommendation engine that proposes an older generation
 * than the operator is already running is not merely unhelpful — it is arguing
 * for a downgrade with the authority of a "SOTA" heading over it.
 *
 * This is `findSupersededModels` pointed the other way. That function asks "what
 * have I got that something newer has replaced"; this asks "before I propose
 * this, has something newer already replaced it". Same comparison rules, same
 * module, deliberately: two implementations of "is this the same model, newer"
 * is precisely how the `qwen3 -> qwen2.5` substitution table in harness.js came
 * to map real names onto tags that do not exist.
 *
 * ── IT CAN ONLY EVER RETURN A TAG SOMETHING ELSE VOUCHES FOR ────────────────
 * `candidates` are real tags — installed models, or entries the live library
 * index confirmed. Nothing here constructs a name. That is the rule
 * modelAdvisor.js states as its whole design ("a recommendation the registry
 * cannot confirm is a name, and a name beside an Install button is a promise the
 * product cannot keep"), and the rule harness.js's family-slug table broke when
 * it produced `qwen3.8:27b`, a tag that has never existed.
 *
 * Conservative in the same way `findSupersededModels` is: same family, same
 * variant, same qualifiers, comparable parameter count, strictly greater
 * version. `qwen2.5-coder:14b` is NOT upgraded to `qwen3.5:122b` — that is a
 * different variant at a different size, and on a machine sized for the 14B it
 * would be a recommendation that cannot load.
 *
 * @param {string} proposed    the tag about to be recommended
 * @param {string[]} candidates real tags that could be recommended instead
 * @returns {{tag:string, reason:string}|null}
 */
export function newerInstalledGeneration(proposed, candidates) {
    const target = parseModelTag(proposed);
    if (!target) return null;

    let best = null;
    for (const name of candidates || []) {
        if (name === proposed) continue;
        const other = parseModelTag(name);
        if (!other) continue;
        if (other.family !== target.family) continue;
        if (other.variant !== target.variant) continue;
        if (other.qualifiers !== target.qualifiers) continue;
        if (!sameParameterClass(other.paramsB, target.paramsB)) continue;
        if (compareVersions(other.version, target.version) <= 0) continue;
        if (!best || compareVersions(other.version, best.version) > 0) best = other;
    }

    if (!best) return null;
    return {
        tag: best.tag,
        reason: `${best.tag} is a newer generation of ${proposed} and is already available on this fleet.`,
    };
}
