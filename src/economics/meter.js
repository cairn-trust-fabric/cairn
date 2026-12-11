/**
 * src/economics/meter.js
 * -----------------------
 * Phase 0 of ADR-0010: what a cloud call actually cost, measured and attributed.
 *
 * THE PRINCIPLE THIS FILE ENFORCES, and it is the whole reason it exists:
 *
 *     A cost that was not measured is reported as NOT MEASURED. Never as zero.
 *
 * Zero is a measurement. Returning it for a model that is simply missing from the
 * price sheet would put a confident, wrong number in front of the operator and
 * quietly understate every rollup built on top — the same defect as the upgrade
 * panel printing "28.2 t/s" for a model nothing had benchmarked, arriving through
 * the finance surface instead of the performance one.
 *
 * There is exactly one legitimate zero: local execution. A local model genuinely
 * costs no tokens, and that is a measured fact, flagged `measured: true`.
 *
 * PRICES ARE DATA. `pricing.json` is operator-editable and carries an `asOf` date
 * that travels with every figure derived from it, so a cost computed from a
 * six-month-old sheet says so. Hardcoding rates would make CAIRN quietly wrong
 * every time a provider changed one, with no way for the operator to tell.
 *
 * WHAT IS DELIBERATELY NOT HERE. No budgets, no blocking, no routing influence.
 * Phase 0 measures and discloses; nothing changes behaviour. Enforcement is
 * Phase 1 and depends on the observations this produces.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { VAULT_DIR } from '../../config/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_SHEET = path.join(__dirname, 'pricing.json');
const OPERATOR_SHEET = path.join(VAULT_DIR, 'pricing.json');

let sheetCache = null;
let sheetSource = null;

/**
 * Load the price sheet. The operator's copy in the vault wins over the bundled
 * one, so updating rates never means editing a file inside the install (which an
 * upgrade would overwrite).
 */
export async function loadPriceSheet({ force = false } = {}) {
    if (sheetCache && !force) return sheetCache;

    for (const [candidate, label] of [
        [OPERATOR_SHEET, 'vault'],
        [BUNDLED_SHEET, 'bundled'],
    ]) {
        try {
            const parsed = JSON.parse(await fs.readFile(candidate, 'utf8'));
            sheetCache = parsed;
            sheetSource = label;
            return sheetCache;
        } catch (e) {
            /* try the next candidate */
        }
    }

    // No sheet at all. Return a structurally valid empty sheet rather than null,
    // so callers get "not priced" for everything instead of a crash — an absent
    // price sheet must degrade to missing measurements, not to a broken app.
    sheetCache = { asOf: null, currency: 'USD', providers: {}, unavailable: true };
    sheetSource = 'none';
    return sheetCache;
}

export function priceSheetSource() {
    return sheetSource;
}

/** Days since the sheet was last dated, or null if it carries no date. */
export function priceSheetAgeDays(sheet) {
    if (!sheet || !sheet.asOf) return null;
    const t = Date.parse(sheet.asOf);
    if (Number.isNaN(t)) return null;
    return Math.floor((Date.now() - t) / 86_400_000);
}

/**
 * Cost of one call.
 *
 * @returns {{cost: number|null, currency: string, asOf: string|null, measured: boolean, reason: string|null}}
 *
 * `measured: false` means no figure could be produced and `cost` is null. Callers
 * MUST branch on `measured` and must not coerce a null cost to 0 — that is the
 * single mistake this module is written to prevent. Do not write
 * `total += result.cost` without checking; add unpriced calls to a separate
 * count and report them.
 */
export async function costOf(provider, model, usage) {
    const sheet = await loadPriceSheet();
    const currency = sheet.currency || 'USD';
    const unmeasured = (reason) => ({ cost: null, currency, asOf: sheet.asOf, measured: false, reason });

    if (!usage || typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') {
        // The provider returned no usage metadata. Common on streamed or blocked
        // responses, and it means the call happened but its size is unknown.
        return unmeasured('the provider returned no token usage for this call');
    }

    if (provider === 'local') {
        const rate = sheet.local || { inPerMTok: 0, outPerMTok: 0 };
        return {
            cost: (usage.inputTokens * rate.inPerMTok + usage.outputTokens * rate.outPerMTok) / 1_000_000,
            currency,
            asOf: sheet.asOf,
            measured: true,
            reason: null,
        };
    }

    // Operator and bundled rates first, discovered rates only as a fallback.
    // A rate the operator set is authoritative; a rate a language model retrieved
    // from the web is a claim. Both price a call correctly, but they do not
    // deserve equal trust, and the order here is what encodes that.
    const key = String(provider || '').toLowerCase();
    const authoritative = sheet.providers?.[key];
    const discovered = sheet.discovered?.[key];

    if (!authoritative && !discovered) {
        return unmeasured(`no prices on the sheet for provider "${provider}"`);
    }
    const providerRates = { ...(discovered || {}), ...(authoritative || {}) };

    // Exact match first. Providers version models behind dated suffixes
    // (`claude-sonnet-4-5-20250929`), so fall back to the longest listed key that
    // the model name starts with — longest so `gpt-4o-mini` never matches the
    // `gpt-4o` entry and gets billed at four times its real rate.
    let rate = providerRates[model];
    let matchedKey = model;
    if (!rate) {
        const candidates = Object.keys(providerRates)
            .filter((k) => String(model || '').startsWith(k))
            .sort((a, b) => b.length - a.length);
        if (candidates.length) {
            matchedKey = candidates[0];
            rate = providerRates[matchedKey];
        }
    }

    if (!rate) {
        return unmeasured(`model "${model}" is not on the price sheet dated ${sheet.asOf || 'unknown'}`);
    }

    const cost = (usage.inputTokens * rate.inPerMTok + usage.outputTokens * rate.outPerMTok) / 1_000_000;

    // Where the RATE came from, which is a different question from whether the
    // cost could be computed. `measured: true` says the arithmetic is real;
    // `rateSource` says how much the input to it deserves to be trusted. Collapsing
    // the two would let a figure retrieved by a language model render identically
    // to one the operator confirmed.
    const isDiscovered = rate.source === 'discovered';
    const notes = [];
    if (matchedKey !== model) notes.push(`priced using the "${matchedKey}" entry`);
    if (isDiscovered) {
        notes.push(
            `rate retrieved from the web on ${String(rate.discoveredAt || '').slice(0, 10)}, not operator-confirmed`,
        );
    }

    return {
        cost,
        currency: rate.currency || currency,
        asOf: isDiscovered ? String(rate.discoveredAt || '').slice(0, 10) : sheet.asOf,
        measured: true,
        rateSource: isDiscovered ? 'discovered' : 'operator',
        sourceUrl: isDiscovered ? rate.sourceUrl || null : null,
        reason: notes.length ? notes.join('; ') : null,
    };
}

/**
 * Format for display. Small costs are common; four decimals keeps them readable.
 *
 * A cost built on a discovered rate is marked with a trailing `~`. It is a single
 * character because this appears on every line of a running feed, and it has to be
 * visible without being noise — but it must be there, or a retrieved rate and a
 * confirmed one look identical at a glance, which is the whole thing this module
 * is built to avoid.
 */
export function formatCost(result) {
    if (!result || !result.measured || result.cost === null) return 'not priced';
    const c = result.cost;
    const mark = result.rateSource === 'discovered' ? '~' : '';
    if (c === 0) return `0.00 ${result.currency}${mark}`;
    if (c < 0.01) return `${c.toFixed(5)} ${result.currency}${mark}`;
    return `${c.toFixed(4)} ${result.currency}${mark}`;
}

/**
 * Record one metered call in the ledger.
 *
 * `purpose` is mandatory in spirit and defaulted defensively: routing, generation,
 * retry, repair and synthesis are all real spend, and attributing only the
 * headline generation call would produce a confidently understated cost per
 * outcome — worse than no figure, because it would be believed and acted on.
 *
 * Never throws. A metering failure must not take down the call it was measuring.
 */
export async function recordSpend({
    traceId = null,
    sessionId = null,
    pillar = 'unknown',
    provider,
    model,
    usage = null,
    purpose = 'generation',
    priced = null,
} = {}) {
    try {
        const result = priced || (await costOf(provider, model, usage));

        // An unpriced cloud call is a question CAIRN can answer for itself: it
        // knows the provider and model, and it has a grounded cloud model. Fired
        // in the background so metering never delays the call it is measuring,
        // and rate-limited inside discoverAndPersist so a wrong model string does
        // not trigger a paid lookup on every request.
        if (!result.measured && provider && provider !== 'local' && model) {
            try {
                const cfg = await import('../../config/index.js');
                if (cfg.CLOUD_API_KEY) {
                    const { discoverInBackground } = await import('./priceDiscovery.js');
                    discoverInBackground(String(provider).toLowerCase(), model, {
                        apiKey: cfg.CLOUD_API_KEY,
                        cloudModel: cfg.CLOUD_MODEL || cfg.DEFAULT_CLOUD_MODEL,
                    });
                }
            } catch (e) {
                /* discovery is best effort and must never affect metering */
            }
        }

        const { appendDecision } = await import('../trust/ledgerStore.js');
        const { subjectForPillar } = await import('../trust/actorSubject.js');

        appendDecision({
            traceId,
            // A pillar, and it stays a pillar. Resolving "the operator" from this
            // background path would return the account the server runs as, which
            // on a hub is a human who never asked for this spend — the
            // hub-attribution defect `docs/CLAIMS.md` narrows a row for. The
            // record says what acted; `payload.actorSubject` says what kind of
            // thing that is, so a reader counting people can exclude it.
            actor: pillar,
            decision: 'CLOUD_SPEND',
            outcome: result.measured ? 'MEASURED' : 'NOT_MEASURED',
            reasoning: result.measured
                ? `${purpose} via ${provider}:${model}`
                : `${purpose} via ${provider}:${model} — ${result.reason}`,
            payload: {
                sessionId,
                pillar,
                actorSubject: subjectForPillar(pillar),
                provider,
                model,
                purpose,
                inputTokens: usage?.inputTokens ?? null,
                outputTokens: usage?.outputTokens ?? null,
                cost: result.cost,
                currency: result.currency,
                priceSheetDate: result.asOf,
                measured: result.measured,
                // Recorded in the ledger, not only shown in the UI. A spend record
                // that does not say where its rate came from cannot be audited
                // later, and "we billed this against a figure a model found on the
                // web" is exactly the kind of thing an audit asks about.
                rateSource: result.rateSource || null,
                rateSourceUrl: result.sourceUrl || null,
                reason: result.reason,
            },
        });

        return result;
    } catch (e) {
        console.error('[METER] Could not record spend:', e.message);
        return {
            cost: null,
            currency: 'USD',
            asOf: null,
            measured: false,
            reason: `metering failed: ${e.message}`,
        };
    }
}

/**
 * Spend over a window, for the weekly digest.
 *
 * Returns measured totals AND an explicit count of calls that could not be
 * priced. A total presented without that count reads as complete when it is not,
 * which is how an understated figure becomes a decision.
 */
export async function spendSince(sinceMs) {
    try {
        const { listDecisions } = await import('../trust/ledgerStore.js');
        const entries = listDecisions({ limit: 5000 }).filter(
            (d) => d.decision === 'CLOUD_SPEND' && Date.parse(d.timestamp) >= sinceMs,
        );

        const byPillar = {};
        const byModel = {};
        let total = 0;
        let measuredCalls = 0;
        let unpricedCalls = 0;
        let discoveredRateCalls = 0;
        let currency = 'USD';

        for (const e of entries) {
            const p = typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload || {};
            if (!p.measured || typeof p.cost !== 'number') {
                unpricedCalls++;
                continue;
            }
            measuredCalls++;
            if (p.rateSource === 'discovered') discoveredRateCalls++;
            currency = p.currency || currency;
            total += p.cost;
            byPillar[p.pillar || 'unknown'] = (byPillar[p.pillar || 'unknown'] || 0) + p.cost;
            const key = `${p.provider}:${p.model}`;
            byModel[key] = (byModel[key] || 0) + p.cost;
        }

        return {
            found: true,
            total,
            currency,
            measuredCalls,
            unpricedCalls,
            discoveredRateCalls,
            byPillar,
            byModel,
        };
    } catch (e) {
        return { found: false, reason: e.message };
    }
}
