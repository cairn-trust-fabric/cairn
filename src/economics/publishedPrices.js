/**
 * src/economics/publishedPrices.js
 * ---------------------------------
 * Read the providers' own published pricing pages, and refuse to guess.
 *
 * ─── WHY THIS EXISTS ────────────────────────────────────────────────────────
 *
 * `pricing.json` is a hand-maintained sheet with an `asOf` date. It had eight
 * models on 2026-08-04 and did not include the model the operator actually runs,
 * so `costOf` correctly returned `measured: false` and the operator saw no cost
 * at all. Honest, and useless. `priceDiscovery.js` fills that gap by asking a
 * grounded cloud model — better than nothing, and still a claim retrieved by a
 * language model.
 *
 * A published page is strictly better provenance: a URL, a table, and a date.
 *
 * ─── WHY IT PROPOSES AND NEVER WRITES ───────────────────────────────────────
 *
 * The obvious build is a weekly job that refreshes the sheet automatically. That
 * would be a fabrication engine aimed at the one number an operator makes
 * financial decisions on, and the failure is not theoretical. Google's table is:
 *
 *     | Input price | Free of charge | $1.50 |
 *
 * Two columns. A parser that takes the first cell reports every cloud call as
 * FREE — and zero is a measurement. The whole reason `costOf` distinguishes
 * `cost: 0, measured: true` from `cost: null, measured: false` is to stop
 * exactly that number appearing without having been established.
 *
 * So: fetch, parse, diff, PROPOSE. A human accepts. A misparse then shows up as
 * an odd-looking proposal instead of a wrong invoice.
 *
 * ─── THREE HAZARDS, ALL OBSERVED ON THE REAL PAGES ──────────────────────────
 *
 *  1. FREE TIER COLUMN — Google prints free and paid side by side.
 *  2. BATCH TABLES — Google publishes `### Standard` and `### Batch` per model
 *     ($1.50 vs $0.75); Anthropic publishes a whole second batch table. Reading
 *     the wrong one is a silent 2x error.
 *  3. DATE-QUALIFIED ROWS — Anthropic lists Claude Sonnet 5 twice: "$2/$10
 *     through August 31, 2026" and "$3/$15 starting September 1, 2026". A parser
 *     that takes the first match is right today and wrong next month.
 *
 * And a fourth that cannot be parsed away: Google and Anthropic key their tables
 * on DISPLAY NAMES ("Gemini 3.6 Flash", "Claude Opus 5"), not API model IDs.
 * Anthropic's pricing page contains no API IDs at all. Turning a display name
 * into `claude-opus-5-20260101` is a guess, so this module does not do it — it
 * reports the display name it found and lets the operator bind it.
 */

/**
 * ─── ON EGRESS ──────────────────────────────────────────────────────────────
 *
 * This reaches the internet, so it is worth saying exactly what leaves: a GET to
 * a constant URL. No query string, no body, no operator data, no model output,
 * nothing from the vault. `src/trust/egressGate.js` governs whether CONVERSATION
 * CONTENT may cross a boundary (ADR-0010 §2) and is not the right check for a
 * request that carries none — routing this through it would be theatre, and
 * theatre in a trust control teaches people the control is decorative.
 *
 * What it does need is to be deliberate and disclosed, which is why the weekly
 * job announces itself and the operator can turn it off.
 */
export const PRICE_SOURCES = {
    gemini: {
        label: 'Google Gemini API pricing',
        url: 'https://ai.google.dev/gemini-api/docs/pricing',
    },
    anthropic: {
        label: 'Anthropic Claude pricing',
        url: 'https://platform.claude.com/docs/en/about-claude/pricing',
    },
    openai: {
        label: 'OpenAI API pricing',
        url: 'https://developers.openai.com/api/docs/pricing',
    },
};

/**
 * Plausibility bounds, per million tokens, in USD.
 *
 * Not a style check. A parser that has drifted onto the wrong column or the
 * wrong table produces numbers that are still numbers — `0` from a free-tier
 * cell, `0.01` from a per-CCU rate, `14` from a per-1000-searches line. Bounds
 * are what separate "read from the page" from "found a dollar sign".
 *
 * Zero is deliberately OUT of bounds. A genuinely free model is not something
 * this module should assert from a table cell; it is the free TIER, which is a
 * different product to the paid API the meter is costing.
 */
const MIN_PER_MTOK = 0.005;
const MAX_PER_MTOK = 2000;

export function isPlausibleRate(n) {
    return Number.isFinite(n) && n >= MIN_PER_MTOK && n <= MAX_PER_MTOK;
}

/**
 * Units that are NOT per-token. A cell carrying one of these is priced on a
 * different basis entirely and must not become a per-million-token rate.
 *
 * Found the hard way against the real page. Gemini 2.5 Flash Image publishes:
 *
 *     | Output price | Not available | $0.039 per image* |
 *
 * The first version of this parser read that as $0.039 per million output
 * tokens — a number that is plausible, well inside bounds, and wrong by orders
 * of magnitude. It passed every check because a bounds test asks "is this a
 * sensible number" when the question is "is this a number of the right KIND".
 * The unit is in the cell; ignoring it was the bug.
 */
const NON_TOKEN_UNIT =
    /\bper\s+(image|second|minute|hour|character|request|search|prompt|video|call|session|month)\b|\/\s*1,?000\b|\bper\s+1,?000\b/i;

/** `$1.50` / `$10` / `$0.075` or date-qualified "$0.75 through Dec 31, 2026. $1.50 starting Jan 1, 2027" → number. Anything else → null. */
function money(cell, { now = new Date() } = {}) {
    if (typeof cell !== 'string') return null;

    // Refuse before parsing. A per-image or per-search rate is not a token rate,
    // and silently reinterpreting one as the other is the whole failure mode.
    if (NON_TOKEN_UNIT.test(cell)) return null;

    // Date-qualified cell (e.g. Google's "$0.75 through December 31, 2026. $1.50 starting January 1, 2027.")
    const throughMatch = cell.match(
        /\$\s?([0-9]+(?:\.[0-9]+)?)\s+through\s+([A-Z][a-z]+\s+\d{1,2},?\s+\d{4})/i,
    );
    const startingMatch = cell.match(
        /\$\s?([0-9]+(?:\.[0-9]+)?)\s+starting\s+([A-Z][a-z]+\s+\d{1,2},?\s+\d{4})/i,
    );

    if (throughMatch || startingMatch) {
        const nowDate = now instanceof Date ? now : new Date(now);
        const nowMs = nowDate.getTime();

        if (throughMatch) {
            const throughMs = Date.parse(throughMatch[2]);
            // If through date is valid and we are on or before the cutoff (end of that day +24h buffer)
            if (Number.isFinite(throughMs) && nowMs <= throughMs + 86400000) {
                const n = Number(throughMatch[1]);
                return Number.isFinite(n) ? n : null;
            }
        }

        if (startingMatch) {
            const startMs = Date.parse(startingMatch[2]);
            if (Number.isFinite(startMs) && nowMs >= startMs) {
                const n = Number(startingMatch[1]);
                return Number.isFinite(n) ? n : null;
            }
        }
    }

    // Exactly one dollar amount when not date-qualified. A cell containing two
    // without date qualification (e.g. "$0.15  $1.00 / 1,000,000 tokens per hour")
    // is Google's context-caching row, which mixes a per-token rate with a storage
    // rate — ambiguous, so refused rather than halved.
    const hits = cell.match(/\$\s?([0-9]+(?:\.[0-9]+)?)/g) || [];
    if (hits.length !== 1) return null;
    const n = Number(hits[0].replace(/[$\s]/g, ''));
    return Number.isFinite(n) ? n : null;
}

function splitRow(line) {
    return line
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim());
}

/** A markdown table row? */
const isRow = (l) => /^\s*\|.*\|\s*$/.test(l) && !/^\s*\|[\s:-]+\|\s*$/.test(l);

/**
 * Google: `## <Display Name>` then `### Standard` / `### Batch`, each a table
 * whose columns are [label, Free Tier, Paid Tier].
 *
 * Only the Standard section is read, and only the paid column.
 */
/**
 * Turn a rendered pricing page into the pipe-table shape the parsers expect.
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
 * The parsers below read markdown: `## Model`, `### Standard`, `| a | b | c |`.
 * They were written against pages that served markdown to an
 * `Accept: text/markdown` request. Google's now answers `text/html` regardless:
 * 240 KB of HTML containing twelve pipe characters, so every parser found
 * nothing and the panel reported "the page was fetched but no rates could be
 * parsed — the layout has probably changed". That message was correct, honest,
 * and had been true for an unknown length of time.
 *
 * Normalising here rather than rewriting the parsers is deliberate. Their value
 * is not the table walking, it is the four hazards they encode — free-tier
 * columns, batch tables at half price, date-qualified rows, and per-image rates
 * in a per-token sheet. Rewriting them against HTML would put all four back in
 * play to fix a transport change.
 *
 * `<br>` becomes a space, not a row break: the context-caching cell carries
 * `$0.15<br>$1.00 / 1,000,000 tokens per hour`, and splitting it would offer the
 * storage price as though it were a token price.
 */
export function htmlToPriceMarkdown(html) {
    const src = String(html || '');
    if (!/<t(able|body|r)\b/i.test(src)) return src; // already markdown

    const clean = (s) =>
        s
            .replace(/<br\s*\/?>/gi, ' ')
            .replace(/<sup\b[\s\S]*?<\/sup>/gi, '') // footnote markers, not content
            .replace(/<[^>]+>/g, '')
            .replace(
                /&(nbsp|amp|lt|gt|quot|#39);/g,
                (_, e) => ({ nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e],
            )
            .replace(/\s+/g, ' ')
            .trim();

    const out = [];
    // Headings, table rows and the API id, in document order — order is what
    // tells a parser which model a table belongs to.
    const token =
        /<h2\b[^>]*>([\s\S]*?)<\/h2>|<h3\b[^>]*>([\s\S]*?)<\/h3>|<tr\b[^>]*>([\s\S]*?)<\/tr>|<(?:code|i|em|span|p)\b[^>]*>([\s\S]*?)<\/(?:code|i|em|span|p)>/gi;

    for (const m of src.matchAll(token)) {
        if (m[1] !== undefined) out.push(`## ${clean(m[1])}`);
        else if (m[2] !== undefined) out.push(`### ${clean(m[2])}`);
        else if (m[3] !== undefined) {
            const cells = [...m[3].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => clean(c[1]));
            if (cells.length) out.push(`| ${cells.join(' | ')} |`);
        } else if (m[4] !== undefined) {
            // The API id, published right beneath its display heading. Emitted as
            // a marker so a parser can attach it WITHOUT guessing — the module
            // header notes that turning "Gemini 3.6 Flash" into an id is a guess
            // this file does not make. When the page states it, that is a
            // measurement rather than a guess, and it is the difference between
            // the operator's configured model being priced or not.
            const id = clean(m[4]);
            if (/^[a-z0-9][a-z0-9._-]{4,}$/i.test(id) && id.includes('-') && !/\s/.test(id)) {
                out.push(`#id: ${id}`);
            }
        }
    }
    return out.join('\n');
}

export function parseGemini(markdown, { now = new Date() } = {}) {
    const rates = [];
    const unparsed = [];
    const lines = String(markdown || '').split('\n');

    let model = null;
    let section = null;
    // The API id as PUBLISHED beside the heading, never inferred from it.
    let modelId = null;

    let pending = {};
    const flush = () => {
        if (!model) return;
        if (isPlausibleRate(pending.in) && isPlausibleRate(pending.out)) {
            rates.push({
                displayName: model,
                // Present only when the page states it. `suggestModelId` exists
                // because turning a display name into an id is a guess; reading
                // one the page printed is not a guess, and it is the difference
                // between the operator's configured model being priced exactly
                // or matched by longest-prefix approximation.
                modelId,
                inPerMTok: pending.in,
                outPerMTok: pending.out,
                basis: 'Standard table, paid tier column',
            });
        } else if (pending.seen) {
            unparsed.push({
                displayName: model,
                reason:
                    pending.in === 0 || pending.out === 0
                        ? 'the paid column read as zero, which is almost certainly the free-tier cell'
                        : `input=${pending.in ?? 'none'} output=${pending.out ?? 'none'} — outside plausible bounds or absent`,
            });
        }
        pending = {};
    };

    for (const line of lines) {
        const h2 = line.match(/^##\s+(.+?)\s*$/);
        if (h2) {
            flush();
            // Strip trailing emoji/decoration the page uses on image models.
            model = h2[1].replace(/[\u{1F300}-\u{1FAFF}]/gu, '').trim();
            section = null;
            modelId = null;
            continue;
        }
        const idLine =
            line.match(/^#id:\s*(\S+)\s*$/) || line.match(/^[\s*`_]*([a-z0-9][a-z0-9._-]{4,})[\s*`_]*$/i);
        if (idLine && idLine[1].includes('-') && !idLine[1].startsWith('#')) {
            // Only the FIRST id after a heading.
            if (model && !modelId) modelId = idLine[1].trim();
            continue;
        }
        const h3 = line.match(/^###\s+(.+?)\s*$/);
        if (h3) {
            flush();
            section = h3[1].trim().toLowerCase();
            continue;
        }
        if (!model || section !== 'standard' || !isRow(line)) continue;

        const cells = splitRow(line);
        if (cells.length < 3) continue;
        const label = cells[0].toLowerCase();
        // Last cell is the paid tier. Never cells[1] — that is the free tier.
        const paid = cells[cells.length - 1];

        if (/^input price/.test(label)) {
            pending.seen = true;
            pending.in = money(paid, { now });
        } else if (/^output price/.test(label)) {
            pending.seen = true;
            pending.out = money(paid, { now });
        }
    }
    flush();
    return { rates, unparsed };
}

/**
 * Anthropic: one table, columns
 * [Model, Base Input, 5m Cache Writes, 1h Cache Writes, Cache Hits, Output].
 *
 * Base input and output only — the cache columns are multipliers of a different
 * thing and the meter has nowhere to put them.
 */
export function parseAnthropic(markdown, { now = new Date() } = {}) {
    const rates = [];
    const unparsed = [];
    const text = String(markdown || '');

    // Only the model-pricing table. The page also carries a batch table with the
    // same model names at half price, and reading both would produce two
    // contradictory rates per model with nothing to choose between them.
    const start = text.indexOf('## Model pricing');
    if (start === -1) {
        return {
            rates,
            unparsed: [{ displayName: null, reason: 'the "Model pricing" section was not found' }],
        };
    }
    const end = text.indexOf('\n## ', start + 4);
    const section = text.slice(start, end === -1 ? undefined : end);

    for (const line of section.split('\n')) {
        if (!isRow(line)) continue;
        const cells = splitRow(line);
        if (cells.length < 6) continue;

        let name = cells[0];
        if (/^model$/i.test(name)) continue;

        // Strip markdown links, e.g. "Claude Opus 4.1 ([retired…](url))".
        const qualifier = name;
        name = name
            .replace(/\[[^\]]*\]\([^)]*\)/g, '')
            .replace(/\(\s*\)/g, '')
            .replace(/\s+/g, ' ')
            .trim();

        // DATE-QUALIFIED ROWS. Sonnet 5 appears twice — "through August 31,
        // 2026" and "starting September 1, 2026". Both are real; which one
        // applies depends on today. Resolved rather than guessed, and refused
        // when the date cannot be read.
        const through = qualifier.match(/through\s+([A-Z][a-z]+ \d{1,2}, \d{4})/);
        const starting = qualifier.match(/starting\s+([A-Z][a-z]+ \d{1,2}, \d{4})/);
        if (through || starting) {
            const when = Date.parse((through || starting)[1]);
            if (!Number.isFinite(when)) {
                unparsed.push({
                    displayName: name,
                    reason: `a date-qualified row whose date could not be read`,
                });
                continue;
            }
            const applies = through ? now.getTime() <= when : now.getTime() >= when;
            if (!applies) continue;
            name = name.replace(/\s*(through|starting)\s+[A-Z][a-z]+ \d{1,2}, \d{4}\s*/g, ' ').trim();
        }

        const inRate = money(cells[1]);
        const outRate = money(cells[cells.length - 1]);
        if (isPlausibleRate(inRate) && isPlausibleRate(outRate)) {
            rates.push({
                displayName: name,
                inPerMTok: inRate,
                outPerMTok: outRate,
                basis: 'Model pricing table, base input and output columns',
            });
        } else {
            unparsed.push({
                displayName: name,
                reason: `input=${inRate ?? 'none'} output=${outRate ?? 'none'} — outside plausible bounds or absent`,
            });
        }
    }
    return { rates, unparsed };
}

/**
 * OpenAI: the good case. Rows are keyed on real API model IDs, so these bind to
 * the sheet without anyone having to translate a marketing name.
 */
export function parseOpenAI(markdown, { now = new Date() } = {}) {
    const rates = [];
    const unparsed = [];
    const byModel = new Map();

    for (const line of String(markdown || '').split('\n')) {
        if (!isRow(line)) continue;
        const cells = splitRow(line);
        if (cells.length < 2) continue;

        const id = cells[0].replace(/`/g, '').trim();
        if (!/^(gpt|o[0-9]|chatgpt|text-|davinci)[a-z0-9._-]*$/i.test(id)) continue;

        const nums = cells.slice(1).map(money).filter(isPlausibleRate);
        if (nums.length < 2) continue;

        // The page repeats each model across several tables (standard, then
        // batch at half price). FIRST occurrence wins and later ones are
        // ignored, because the standard table comes first — and a model that
        // appeared with two different rates and no way to choose would be
        // exactly the ambiguity this module refuses.
        if (byModel.has(id)) continue;
        byModel.set(id, true);
        rates.push({
            modelId: id,
            inPerMTok: nums[0],
            outPerMTok: nums[nums.length - 1],
            basis: 'first pricing table occurrence, input and output columns',
        });
    }
    return { rates, unparsed };
}

const PARSERS = { gemini: parseGemini, anthropic: parseAnthropic, openai: parseOpenAI };

/**
 * Fetch and parse one provider's published prices.
 *
 * Never throws. A provider that could not be read yields `ok: false` and a
 * reason — the caller reports that rather than treating an unreachable page as
 * "no changes", which would make a broken check indistinguishable from a clean one.
 */
export async function fetchPublishedPrices(provider, { now = new Date(), fetchImpl = null } = {}) {
    const source = PRICE_SOURCES[provider];
    if (!source) return { ok: false, provider, reason: `no published price source known for "${provider}"` };

    let body;
    try {
        const doFetch = fetchImpl || fetch;
        const res = await doFetch(source.url, {
            headers: { Accept: 'text/markdown, text/html;q=0.9' },
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) return { ok: false, provider, url: source.url, reason: `HTTP ${res.status}` };
        body = await res.text();
    } catch (e) {
        return { ok: false, provider, url: source.url, reason: `could not be fetched: ${e.message}` };
    }

    if (!body || body.length < 500) {
        return {
            ok: false,
            provider,
            url: source.url,
            reason: 'the page returned too little content to parse',
        };
    }

    // Normalised first, and unconditionally: the providers decide what content
    // type they serve and have changed it without notice. `htmlToPriceMarkdown`
    // returns markdown untouched, so this costs nothing on a page that still
    // serves it. Google's began answering text/html to an
    // `Accept: text/markdown` request, and every rate silently stopped parsing.
    const { rates, unparsed } = PARSERS[provider](htmlToPriceMarkdown(body), { now });
    if (!rates.length) {
        // A page that parsed to nothing is a parser that has stopped working,
        // not a provider that stopped charging. Said plainly, because the
        // alternative reads as "no changes found".
        return {
            ok: false,
            provider,
            url: source.url,
            reason: 'the page was fetched but no rates could be parsed — the layout has probably changed',
            unparsed,
        };
    }
    return { ok: true, provider, url: source.url, fetchedAt: now.toISOString(), rates, unparsed };
}
