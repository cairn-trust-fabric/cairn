// src/fleet/modelLibrary.js
//
// Reads the Ollama model library so CAIRN can propose models that actually
// exist and can actually be pulled on THIS machine.
//
// ── WHY THE REGISTRY AND NOT A LANGUAGE MODEL ────────────────────────────────
// `fetchWebRecommendations` asks a grounded cloud model which models are best.
// A model asked for a model name will always produce one, and nothing checked
// whether the answer existed, was installable, or would fit. The provenance fix
// of 2026-08-12 made that honest — every such answer is now labelled
// `model_asserted` and shown as unverified — but honest and useless is still
// useless. This module is the other half: resolution against the registry CAIRN
// actually installs from.
//
// That last clause is the whole argument for the Ollama library over, say, the
// HuggingFace API. HuggingFace answers "does this model exist". Only the Ollama
// library answers "can this machine pull it and run it", which is the question
// the operator is really asking when a recommendation appears next to an
// Install button.
//
// ── A WORKED EXAMPLE, AND WHY PROSE IS THE WRONG SOURCE ──────────────────────
// Meta released Muse Glimmer on 2026-08-10. Two days later, secondary reporting
// still said it was "available via Ollama's MLX engine on Apple Silicon", which
// on a Windows host reads as "not for you". The tags endpoint at that moment
// listed q4_K_M, q8_0, bf16, nvfp4, mxfp8 and MLX variants side by side.
//
// The prose was accurate when written and stale within 48 hours. The registry
// was current because it IS the thing being described. Any recommendation built
// on commentary about a model inherits the staleness of the commentary; one
// built on the tag list does not.
//
// ── ON EGRESS ────────────────────────────────────────────────────────────────
// Same position as `publishedPrices.js`, and for the same reason: what leaves is
// a GET to a constant URL, with no query string, no body, no operator data and
// nothing from the vault. `egressGate.js` governs whether CONVERSATION CONTENT
// may cross a boundary (ADR-0010 §2) and is not the right check for a request
// that carries none. Routing it through would be theatre, and theatre in a trust
// control teaches people the control is decorative.

/**
 * Where a recommendation's claims came from. Carried on every recommendation.
 *
 * Defined here rather than in harness.js because this is the light module: the
 * advisor needs the vocabulary and must not pull the whole harness graph in to
 * get it. harness.js re-exports it, so every existing importer is unaffected.
 *
 * `REGISTRY_VERIFIED` was deliberately absent until 2026-08-12, with a test
 * enforcing its absence, because nothing resolved a model name against a
 * registry and a value claiming otherwise would have been the exact defect the
 * vocabulary exists to prevent. modelAdvisor.js now resolves, so it exists — and
 * the test changed from forbidding it to constraining who may use it.
 */
export const RECOMMENDATION_PROVENANCE = {
    /** A built-in compatibility list. Nothing was searched, nothing measured. */
    STATIC: 'static_matrix',
    /** A grounded cloud search said so. Not checked against any registry. */
    MODEL_ASSERTED: 'model_asserted',
    /** Found in the registry CAIRN installs from, with its published capabilities. */
    REGISTRY_VERIFIED: 'registry_verified',
};

export const LIBRARY_SOURCE = {
    label: 'Ollama model library',
    index: 'https://ollama.com/library',
    tagsFor: (model) => `https://ollama.com/library/${encodeURIComponent(model)}/tags`,
};

/**
 * Runtime and quantisation suffixes, and what each implies about portability.
 *
 * ── THE FIELD THAT WAS NOT ON THE ORIGINAL LIST ──────────────────────────────
 * A tag's suffix encodes a PLATFORM CONSTRAINT, not just a size/quality
 * trade-off. `muse-glimmer:30b-mlx` runs on Apple Silicon and nowhere else;
 * `30b-nvfp4` wants NVIDIA. Extracting capability, freshness, popularity and
 * size — all genuinely present on the page — still leaves an operator on a
 * Windows box being recommended an MLX build that will never load.
 *
 * `unknown` is a real and important answer. `dflash` appears on live tags today
 * and this module does not know what it means. An unrecognised suffix is
 * reported as unclassified and is NEVER assumed portable, on the same rule the
 * syntax checkers run on: a probe that could not determine something must not
 * assert the convenient answer. Ranking puts unknowns below known-good rather
 * than hiding them, because hiding them is how the newest format silently stops
 * being offered.
 */
export const VARIANT_RULES = [
    { match: /(^|-)mlx(-|$)/i, runtime: 'mlx', platforms: ['darwin-arm64'] },
    { match: /(^|-)nvfp4(-|$)/i, runtime: 'nvfp4', platforms: ['nvidia'] },
    { match: /(^|-)mxfp8(-|$)/i, runtime: 'mxfp8', platforms: ['nvidia', 'amd'] },
    // ── ACCELERATION MARKERS, ADDED 2026-08-16 ───────────────────────────────
    // `dflash` (Muse Glimmer's speculative decoding) and `mtp` (Qwen 3.8's
    // multi-token prediction) are DECODING strategies baked into the build. They
    // change how tokens are produced, not what hardware can produce them: both
    // ship alongside ordinary GGUF quantisations and load on the same runtimes.
    //
    // Until these entries existed, `classifyVariant` correctly refused to call
    // them portable — an unrecognised marker may carry any requirement — and
    // `selectVariantForHost` therefore filtered out 5 of 15 Muse Glimmer tags and
    // 3 of 12 Qwen 3.8 tags, including the accelerated ones. That was the right
    // behaviour and the wrong outcome, and the fix is to learn what the markers
    // mean rather than to relax the rule.
    //
    // They are marked portable because the weights are portable. A build carrying
    // one is larger on disk than its plain sibling — the draft model or extra
    // heads travel with it — and `assessVariant` already judges size, so nothing
    // extra is needed to keep an operator from over-committing memory.
    { match: /(^|-)dflash(-|$)/i, runtime: 'speculative', platforms: null },
    { match: /(^|-)mtp(-|$)/i, runtime: 'multi-token', platforms: null },
    { match: /(^|-)q\d+(_[a-z0-9]+)*(-|$)/i, runtime: 'gguf', platforms: null },
    // fp16 as well as f16/bf16. The first version listed only the latter two and
    // `1b-instruct-fp16` — a perfectly ordinary build — fell through to
    // "unclassified". Precision markers in the wild use all three spellings.
    { match: /(^|-)(f|bf|fp)(16|32)(-|$)/i, runtime: 'full-precision', platforms: null },
];

/**
 * `platforms: null` means portable — no known constraint.
 *
 * ── DECOMPOSED, BECAUSE A KNOWN MARKER CAN MASK AN UNKNOWN ONE ───────────────
 * The first version tested the whole tag against each rule and took the
 * narrowest match. Run against the live tag list it classified
 * `30b-bf16-dflash` as portable full-precision, because `bf16` matched and
 * `dflash` was never considered. That is the over-promising direction, in the
 * exact function written to prevent it: an unrecognised component might carry
 * any requirement at all, and a recognised neighbour is not evidence about it.
 *
 * Three distinct cases, and conflating the last two was the bug:
 *
 *   no marker at all (`latest`, `30b`)  -> the registry's default build, portable
 *   every marker recognised             -> narrowest constraint wins
 *   any marker unrecognised             -> unknown, not assumed portable
 *
 * The first case has to be separate or `latest` — the tag most operators would
 * pull — is excluded from every recommendation as "unclassified", which would
 * make this whole module useless in the name of caution.
 */
/**
 * Tag components that describe the MODEL, not the build.
 *
 * ── FOUND BY AN OPERATOR, ON THE REAL LIBRARY ────────────────────────────────
 * The rule "any unrecognised component makes the whole tag unknown" was correct
 * about `dflash` and catastrophically wrong about `instruct`. Every
 * `llama3.2:1b-instruct-q4_K_M` in the library — and that shape is most of it —
 * came back "unclassified build format" purely because `instruct` is not a
 * quantisation. Eleven of fourteen builds on one model were excluded from "runs
 * here" for a token that says nothing about whether it runs.
 *
 * Caution in the wrong place is still a wrong answer. It was the over-promising
 * direction that this function was written to avoid, so it failed the other way
 * instead and hid most of the library.
 *
 * The list stays SHORT and explicit rather than becoming a pattern. A genuinely
 * new build format must still fall through to `unknown` — that is what protects
 * against the next `dflash` — so only words already known to describe a model's
 * training or modality are ignorable.
 */
const MODEL_DESCRIPTORS = [
    'instruct',
    'chat',
    'text',
    'base',
    'it',
    'code',
    'vision',
    'uncensored',
    'tools',
    'thinking',
    'embed',
    'embedding',
];

export function classifyVariant(tag) {
    const suffix = String(tag || '');
    // Parameter sizes (30b, 1.5b, 270m), `latest`, and words describing the model
    // rather than the build are not runtime markers; they say nothing about
    // portability either way.
    const components = suffix
        .split('-')
        .filter(Boolean)
        .filter(
            (c) =>
                !/^\d+(\.\d+)?[bm]$/i.test(c) &&
                !/^latest$/i.test(c) &&
                !MODEL_DESCRIPTORS.includes(c.toLowerCase()),
        );

    if (components.length === 0) {
        return {
            runtime: 'default',
            platforms: null,
            portable: true,
            reason: null,
        };
    }

    const matched = [];
    const unrecognised = [];
    for (const c of components) {
        const rule = VARIANT_RULES.find((r) => r.match.test(c));
        if (rule) matched.push(rule);
        else unrecognised.push(c);
    }

    if (unrecognised.length > 0) {
        return {
            runtime: 'unknown',
            platforms: null,
            portable: false,
            reason: `"${unrecognised.join('", "')}" is not a build marker this version recognises, so "${suffix}" is treated as unclassified rather than portable. An unrecognised format may carry any requirement, and a recognised marker beside it is not evidence about it.`,
        };
    }

    // Several recognised markers (30b-mlx-bf16). The platform-locked one wins,
    // because that is the component that stops it loading.
    const chosen = matched.find((h) => h.platforms !== null) || matched[0];
    return {
        runtime: chosen.runtime,
        platforms: chosen.platforms,
        portable: chosen.platforms === null,
        reason: null,
    };
}

/**
 * Size bounds, in GB. Same purpose as the price plausibility bounds: a parser
 * that has drifted onto the wrong column still produces a number.
 */
const MIN_SIZE_GB = 0.01;
const MAX_SIZE_GB = 2000;

export function isPlausibleSizeGB(n) {
    return typeof n === 'number' && Number.isFinite(n) && n >= MIN_SIZE_GB && n <= MAX_SIZE_GB;
}

/** "18GB" / "4.7 GB" / "970MB" -> GB. Returns null rather than guessing. */
export function parseSizeToGB(cell) {
    const m = /([\d.]+)\s*(TB|GB|MB|KB)/i.exec(String(cell || ''));
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return null;
    const scale = { tb: 1024, gb: 1, mb: 1 / 1024, kb: 1 / (1024 * 1024) }[m[2].toLowerCase()];
    const gb = n * scale;
    return isPlausibleSizeGB(gb) ? Number(gb.toFixed(3)) : null;
}

/** "118.4M Pulls" -> 118400000. Ranking input only, never a quality claim. */
export function parsePulls(cell) {
    const m = /([\d.]+)\s*([KMB])?\s*Pulls/i.exec(String(cell || ''));
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return null;
    const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1;
    return Math.round(n * mult);
}

/**
 * "Updated 2 days ago" -> days. Relative dates only, so this is an approximation
 * and says so by returning a coarse unit rather than a fabricated timestamp.
 *
 * Returns null for anything unrecognised. A freshness filter that silently
 * treats unparseable as 0 promotes exactly the entries it failed to read.
 */
export function parseRelativeAgeDays(text) {
    const s = String(text || '').toLowerCase();
    if (/\b(yesterday)\b/.test(s)) return 1;
    if (/\b(today|just now|hours? ago|minutes? ago)\b/.test(s)) return 0;
    const m = /(\d+)\s+(day|week|month|year)s?\s+ago/.exec(s);
    if (!m) return null;
    const n = Number(m[1]);
    const unit = { day: 1, week: 7, month: 30, year: 365 }[m[2]];
    return Number.isFinite(n) ? n * unit : null;
}

/** Capability badges the library prints. Extracted, never inferred from a name. */
const KNOWN_CAPABILITIES = ['vision', 'tools', 'thinking', 'embedding', 'code'];

/** "tools thinking 1.5b 7b 14b" -> {capabilities, parameterSizes} */
export function splitBadges(text) {
    const tokens = String(text || '')
        .split(/\s+/)
        .filter(Boolean);
    const capabilities = [];
    const parameterSizes = [];
    for (const t of tokens) {
        const lower = t.toLowerCase();
        if (KNOWN_CAPABILITIES.includes(lower)) capabilities.push(lower);
        else if (/^\d+(\.\d+)?[bm]$/i.test(lower)) parameterSizes.push(lower);
        // Anything else is dropped deliberately: the badge row is the only place
        // capabilities are stated, and inventing a capability from an unknown
        // token would put a claim in the operator's filter that the page never
        // made.
    }
    return { capabilities, parameterSizes };
}

/**
 * Can this machine actually run this variant?
 *
 * Two independent facts, never collapsed into one "compatible" flag — the same
 * rule ADR-0013 applies to execution versus syntax capability. A variant can fit
 * in memory and still be the wrong runtime, and a single badge has to be wrong
 * about one of them in the direction that over-promises.
 */
/**
 * "measured" is a claim, so it is only made when something measured it.
 *
 * ── ONE SCREEN, TWO CONTRADICTORY STATEMENTS ─────────────────────────────────
 * Observed by an operator: the panel's status bar said "This machine has not
 * been probed in this process, so the figures below assume a conservative 8 GB",
 * and directly beneath it every rejected build said "Needs 18 GB against 8 GB of
 * MEASURED headroom". Both from the same request. The honest label at the top
 * was doing its job and this string was quietly undoing it.
 *
 * That is §1 in miniature and it was in text written during the session that
 * added the label — which is the whole reason the handover keeps saying a green
 * build only means the code and the test agree.
 */
function headroomPhrase(host) {
    if (host.hostMeasured === false) return 'assumed headroom';
    // A declared endpoint's capacity came from the operator, not a probe — a
    // real fact, but not the same KIND of fact as this machine's own
    // `systeminformation` reading, and the two must not read alike.
    return host.hostSource === 'declared' ? 'declared headroom' : 'measured headroom';
}

/**
 * Three fit states, not two.
 *
 * ── WHY THE OLD BOOLEAN WAS WRONG, AND WHEN IT STARTED MATTERING ────────────
 * `host.headroomGB` was `effectiveMemoryGB`, which is
 * `max(vramGB, floor(ramGB * 0.8))`. On the author's machine — 31 GB RAM, 10 GB
 * VRAM — that is 24, so an 18 GB build was judged to fit, against "measured
 * headroom", on a card that can hold ten.
 *
 * For a 7B that is a slowdown. For a DENSE 27-30B it is the difference between
 * usable and unusable, because a dense model touches every parameter on every
 * token and there is no sparse forward pass to hide the spill behind. Muse
 * Glimmer and Qwen 3.8 both ship nothing smaller than 17 GB, so this stopped
 * being theoretical in August 2026.
 *
 * The failure direction also inverts with the substrate, which ADR-0014 §4 spells
 * out: on discrete VRAM an over-commit is a loud OOM; on unified memory it is
 * eviction and swap — correct answers, far slower, nothing thrown, every health
 * check green.
 *
 * So `fitsInMemory` keeps its meaning (fits where it will actually run fast) and
 * `placement` carries the third state, with the consequence named rather than
 * left for the operator to discover.
 */
export const PLACEMENT = {
    GPU: 'gpu',
    SPILL: 'spill_to_system_ram',
    TOO_LARGE: 'too_large',
    UNKNOWN: 'unknown',
};

/**
 * Graphics memory as a NUMBER, or NaN when the machine has no separate pool.
 *
 * `Number(null)` is 0, not NaN. That single coercion defeated the reasoning
 * written into `assessPlacement` directly below: a host reporting `vramGB: null`
 * -- "there is no graphics-memory budget here" -- became a graphics card with
 * zero gigabytes, and every model was reported as spilling out of it.
 *
 * The comment there says an absent measurement must be treated as unknown rather
 * than as evidence of a spill. This is what makes that true.
 */
function graphicsMemoryGB(host) {
    const raw = host?.vramGB;
    if (raw === null || raw === undefined || raw === '') return NaN;
    return Number(raw);
}

function assessPlacement(sizeGB, host) {
    if (!isPlausibleSizeGB(sizeGB)) return { placement: PLACEMENT.UNKNOWN, fits: null };

    const vram = graphicsMemoryGB(host);
    const system = Number(host.systemMemoryGB ?? host.headroomGB);
    const unified = host.isUnifiedMemory === true;

    // ── ONE POOL, FOR TWO DIFFERENT REASONS ─────────────────────────────────
    // Unified memory genuinely has one pool: VRAM and system memory are the same
    // bytes, and splitting them would invent a distinction the hardware does not
    // have.
    //
    // A caller that supplied no VRAM figure is treated the same way, and that is
    // deliberate rather than lazy. Not knowing how much graphics memory a machine
    // has is not evidence that a model would spill — asserting a spill from an
    // absent measurement is the same over-claim as asserting a fit from one, just
    // pointing the other way. Judge on what is known and say nothing about the
    // rest.
    if (unified || !Number.isFinite(vram)) {
        if (!Number.isFinite(system)) return { placement: PLACEMENT.UNKNOWN, fits: null };
        return sizeGB <= system
            ? { placement: PLACEMENT.GPU, fits: true }
            : { placement: PLACEMENT.TOO_LARGE, fits: false };
    }

    if (!Number.isFinite(system)) {
        return { placement: PLACEMENT.UNKNOWN, fits: null };
    }

    // A little of the card is always taken by the KV cache and the runtime. One
    // gigabyte is a floor, not a model of it, and it is disclosed as an estimate
    // wherever it surfaces.
    const usableVram = Math.max(0, vram - 1);
    if (sizeGB <= usableVram) return { placement: PLACEMENT.GPU, fits: true };
    if (sizeGB <= system) return { placement: PLACEMENT.SPILL, fits: false };
    return { placement: PLACEMENT.TOO_LARGE, fits: false };
}

export function assessVariant(variant, host) {
    const { sizeGB, tag } = variant;
    const cls = classifyVariant(tag);

    const platformOk =
        cls.platforms === null ? true : cls.platforms.some((p) => (host.platformTags || []).includes(p));

    const { placement, fits } = assessPlacement(sizeGB, host);
    const vram = graphicsMemoryGB(host);
    const system = Number(host.systemMemoryGB ?? host.headroomGB);

    let placementReason = null;
    if (placement === PLACEMENT.SPILL) {
        placementReason =
            `Needs ${sizeGB} GB against ${Number.isFinite(vram) ? `${vram} GB of graphics memory` : "this machine's graphics memory"}, ` +
            `so part of it would run on the CPU. This model is dense — every parameter is used for every token — ` +
            `so spilling is not a small slowdown; expect single-digit tokens per second rather than tens. ` +
            `It fits in the ${system} GB of ${headroomPhrase(host)} overall, so it will load and run.`;
    } else if (placement === PLACEMENT.TOO_LARGE) {
        placementReason = `Needs ${sizeGB} GB, which exceeds the ${system} GB of ${headroomPhrase(host)} on this machine.`;
    } else if (placement === PLACEMENT.UNKNOWN) {
        placementReason =
            'Size or host memory could not be established, so fit is unknown rather than assumed.';
    }

    return {
        tag,
        sizeGB,
        runtime: cls.runtime,
        // 'unknown' is carried through rather than resolved to a boolean. Nothing
        // downstream may turn an unread fact into a negative or a positive.
        platformSupported: cls.runtime === 'unknown' ? 'unknown' : platformOk,
        fitsInMemory: fits,
        placement,
        reason:
            cls.reason ||
            (platformOk === false
                ? `This build targets ${cls.platforms.join(' or ')}, which this machine does not report.`
                : placementReason),
    };
}

/**
 * Pick the best variant for a host, and say why.
 *
 * The unit of recommendation is the TAG, never the model. `muse-glimmer` spans
 * 18 GB to 65 GB across its builds; recommending "muse-glimmer" without saying
 * which one is a recommendation the operator cannot act on, and on a smaller
 * host it is one they cannot act on at all.
 */
export function selectVariantForHost(variants, host) {
    const assessed = variants.map((v) => assessVariant(v, host));
    const runnable = assessed.filter((a) => a.platformSupported === true && a.fitsInMemory === true);

    if (runnable.length === 0) {
        // ── A SPILLING BUILD IS OFFERED, WITH ITS COST STATED ────────────────
        // Not silently: `chosen` stays null so nothing downstream treats this as
        // a clean recommendation, and the caller gets it as `bestEffort` with the
        // reason attached. On a 10 GB card every build of every current dense
        // model spills, and answering "nothing suits this machine" would be both
        // unhelpful and untrue — it runs, it is just slow, and the operator is
        // the one entitled to make that trade.
        const spilling = assessed
            .filter((a) => a.platformSupported === true && a.placement === PLACEMENT.SPILL)
            .sort((a, b) => a.sizeGB - b.sizeGB);

        if (spilling.length > 0) {
            return {
                chosen: null,
                bestEffort: spilling[0],
                assessed,
                reason:
                    `No build of this model fits in this machine's graphics memory. ${spilling[0].reason} ` +
                    `The smallest build is offered so the choice is yours, but it is not recommended.`,
            };
        }

        return {
            chosen: null,
            bestEffort: null,
            assessed,
            reason: `No build of this model is both a supported runtime and small enough for the ${headroomPhrase(host)} on this machine.`,
        };
    }

    // Largest that fits: quantisation loss is the cost being minimised, and
    // headroom has already been reserved by the caller.
    runnable.sort((a, b) => b.sizeGB - a.sizeGB);
    return { chosen: runnable[0], bestEffort: null, assessed, reason: null };
}

// ── PARSING HTML, AND THE ONE RULE THAT MATTERS ──────────────────────────────
// These read a rendered marketing page, so they WILL break. That is not the
// hazard. The hazard is breaking quietly: a selector that drifts returns zero
// matches, and zero matches is indistinguishable from "the library is empty" or
// "no model matched your filter" unless something refuses to report it that way.
//
// So every parser below returns `{ok, entries, reason, skipped}` and treats an
// empty result as a PARSER FAILURE, never as a finding. `publishedPrices.js`
// reached the same conclusion against the same class of page, and its bounds
// exist for the same reason: a parser on the wrong column still produces a
// number.
//
// Names and tags are taken from the `href`, never from the display text. The
// display text is truncated by CSS class on this page, so a long model name
// renders shortened while the href stays exact — and a truncated name is a
// pull command that fails.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };

function toText(html) {
    return String(html || '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e) => ENTITIES[e])
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * A library index with almost nothing in it is a broken selector, not a small
 * library. The real page carries hundreds of entries; this floor only has to be
 * high enough that a drifted selector cannot pass as a plausible answer.
 */
const MIN_PLAUSIBLE_INDEX_ENTRIES = 10;

/** Parse https://ollama.com/library into model summaries. */
export function parseLibraryIndex(html) {
    const src = String(html || '');
    // Split on the anchor that opens each card. Deliberately not a `<li>` split:
    // the list markup is layout and changes with the design, whereas the link to
    // a model page is the thing the page exists to provide.
    const blocks = src.split(/<a\s+href="\/library\//i).slice(1);

    const entries = [];
    const skipped = [];
    for (const block of blocks) {
        const nameMatch = /^([^"'/?#]+)"/.exec(block);
        // A tag link (`/library/x:y`) is a different page shape and is not an
        // index entry; excluding it here keeps the index parser honest rather
        // than silently producing half-populated rows.
        if (!nameMatch || nameMatch[1].includes(':')) continue;
        const name = nameMatch[1];

        // The whole block, not a fixed slice of it. The first version read the
        // leading 4000 characters, which was enough for llama3.1 and not enough
        // for deepseek-r1: nine size badges push its "Updated ..." line past the
        // cut, so its freshness came back null while its neighbours parsed
        // correctly. A magic offset is a silent expiry date — handover §9 — and
        // this one had already expired on the page it was written against.
        //
        // No cap is needed because the split above already ends each block at
        // the next model link, which is a real boundary rather than a guess.
        const text = toText(block);

        // ── SCOPED TO THE BADGE COMPONENT, NOT TO ANY SPAN ───────────────────
        // The first version matched every `<span>` in the card and paid for it
        // immediately against the real page: the pull counter renders as
        // `<span>118.4M</span>`, which satisfies a parameter-size pattern, so
        // llama3.1 came back with sizes `8b, 70b, 405b, 118.4m` and
        // nomic-embed-text — which publishes no parameter size at all — came
        // back claiming `82.1m`. A fabricated value in the exact shape of a real
        // one, which is the whole §1 family.
        //
        // Badges carry the component's own class signature. If that signature
        // changes, this finds nothing and the entry lands in `skipped`, where a
        // rising count is visible. That failure is recoverable; silently
        // absorbing the pull counter as a model size is not.
        const badgeText = [
            ...block.matchAll(
                /<span[^>]*class="[^"]*inline-flex[^"]*rounded-md[^"]*"[^>]*>\s*([a-z0-9.]+)\s*<\/span>/gi,
            ),
        ]
            .map((m) => m[1])
            .join(' ');
        const { capabilities, parameterSizes } = splitBadges(badgeText);
        const pulls = parsePulls(text);
        const ageDays = parseRelativeAgeDays(text);

        if (!capabilities.length && !parameterSizes.length && pulls === null) {
            // Nothing recognised at all. Recorded rather than dropped, because a
            // rising skip count is the signal that the page changed.
            skipped.push({ name, reason: 'no badges and no pull count were recognised' });
            continue;
        }

        entries.push({
            name,
            capabilities,
            parameterSizes,
            pulls,
            ageDays,
            description: (/<p[^>]*>([^<]{10,400})<\/p>/i.exec(block) || [])[1]?.trim() || null,
        });
    }

    if (entries.length < MIN_PLAUSIBLE_INDEX_ENTRIES) {
        return {
            ok: false,
            entries: [],
            skipped,
            reason: `Only ${entries.length} usable entries were found in the ${LIBRARY_SOURCE.label} page, which is far below what it carries. The page layout has almost certainly changed. Reported as a parser failure rather than as an empty library, because an empty list would be indistinguishable from a real answer.`,
        };
    }
    return { ok: true, entries, skipped, reason: null };
}

/** Parse https://ollama.com/library/<model>/tags into installable variants. */
export function parseModelTags(html, modelName) {
    const src = String(html || '');
    const name = String(modelName || '');
    const seen = new Set();
    const entries = [];
    const skipped = [];

    const anchor = new RegExp(
        `<a\\s+href="/library/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:([^"'/?#]+)"`,
        'gi',
    );
    for (const m of src.matchAll(anchor)) {
        const tag = m[1];
        if (seen.has(tag)) continue;
        seen.add(tag);

        // The card body follows its anchor. Bounded so a missing terminator
        // cannot swallow the next card's size and attribute it here.
        const text = toText(src.slice(m.index, m.index + 2500));
        const sizeGB = parseSizeToGB((/(\d[\d.]*\s*(?:TB|GB|MB))/i.exec(text) || [])[1]);
        if (sizeGB === null) {
            skipped.push({ tag, reason: 'no plausible on-disk size was found for this tag' });
            continue;
        }
        entries.push({
            tag,
            sizeGB,
            contextLength: (/\b(\d+K)\b/.exec(text) || [])[1] || null,
            modalities: /text,\s*image/i.test(text) ? ['text', 'image'] : ['text'],
            ageDays: parseRelativeAgeDays(text),
        });
    }

    if (entries.length === 0) {
        return {
            ok: false,
            entries: [],
            skipped,
            reason: `No installable tags could be read for "${name}". Every model in the library has at least one, so this is a parsing failure rather than a model with no builds. Nothing is recommended on this basis.`,
        };
    }
    return { ok: true, entries, skipped, reason: null };
}

/**
 * Fetch and parse. `fetchImpl` is injectable so the parsers can be tested
 * against captured fixtures without reaching the network — the shape
 * `fetchPublishedPrices` already uses.
 */
export async function fetchLibraryPage(url, { fetchImpl = null, timeoutMs = 15000 } = {}) {
    const doFetch = fetchImpl || globalThis.fetch;
    if (typeof doFetch !== 'function') {
        return { ok: false, reason: 'No fetch implementation is available in this runtime.', body: null };
    }
    try {
        const res = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) {
            return { ok: false, reason: `${LIBRARY_SOURCE.label} answered HTTP ${res.status}.`, body: null };
        }
        return { ok: true, reason: null, body: await res.text() };
    } catch (e) {
        // Distinguished from "no models found", which is what returning [] here
        // would have meant to every caller.
        return { ok: false, reason: `Could not reach ${LIBRARY_SOURCE.label}: ${e.message}`, body: null };
    }
}
