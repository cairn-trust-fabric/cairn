/**
 * src/economics/priceDiscovery.js
 * --------------------------------
 * Find the current published rate for a model, without asking the operator.
 *
 * CAIRN already knows which provider and model are configured — the operator sets
 * them in Settings and `config/index.js` holds them. It also already has a cloud
 * model with web grounding, used the same way by `fetchWebRecommendations`. So a
 * model that is absent from the price sheet is a question CAIRN can answer for
 * itself, and interrupting the operator to type in a number the internet already
 * publishes is work the product should be doing.
 *
 * ─── THE HONESTY PROBLEM, WHICH IS THE WHOLE DESIGN ─────────────────────────
 *
 * A discovered rate is a CLAIM RETRIEVED BY A LANGUAGE MODEL. It is not a
 * measurement, and it is not something the operator has confirmed. Treating it as
 * equivalent to a rate they typed in would be the most sophisticated version yet
 * of the defect this codebase keeps removing: a number with no provenance,
 * rendered in the same type as a real one, in the surface where a wrong number is
 * most likely to be acted on.
 *
 * So every discovered rate carries `source: 'discovered'`, the date, the model
 * that produced it and a citation URL, and every display that shows a cost built
 * on one says so. The arithmetic is exact either way; what varies is how much the
 * input deserves to be trusted, and that must travel with it.
 *
 * Four rules follow, and none of them are optional:
 *
 *  1. **Operator rates always win.** A rate in `providers` — bundled or edited by
 *     the operator — is never overwritten by discovery. Discovery fills gaps; it
 *     does not correct people.
 *  2. **Implausible answers are rejected, not stored.** A model asked for a price
 *     will always produce one. Bounds checking is what separates "retrieved" from
 *     "invented", and without it this module would be a fabrication engine with a
 *     citation field.
 *  3. **Failure leaves the model unpriced.** Never a guess, never a zero, never
 *     "approximately". Unpriced is an honest state and the meter already handles
 *     it.
 *  4. **Discovery never blocks a call.** It runs out of band, once per model per
 *     TTL, with failures remembered so a bad model name does not re-query on
 *     every single request.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { VAULT_DIR } from '../../config/index.js';

const OPERATOR_SHEET = path.join(VAULT_DIR, 'pricing.json');
// fileURLToPath, never `new URL(...).pathname` — the latter yields "/C:/Users/..."
// on Windows and every path built from it is wrong. It works on Linux, which is
// exactly why it survives review.
const BUNDLED_SHEET = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pricing.json');

// Re-attempt a model no more than this often, success or failure. A wrong model
// string would otherwise fire a grounded cloud search on every metered call —
// spending real money to discover the price of spending real money.
const RETRY_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

// Nothing outside this range is accepted. Real rates in 2026 span roughly
// $0.01 to $100 per million tokens; anything beyond it is a misread table, a
// hallucinated figure, or a per-token price mistaken for a per-million one.
// Rejecting rather than clamping is deliberate: a clamped number is still a
// number, and it would be indistinguishable from a real one downstream.
const MIN_RATE = 0;
const MAX_RATE = 500;

// One in-flight attempt per model, process-wide.
const inFlight = new Set();

function rateLooksReal(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= MIN_RATE && value <= MAX_RATE;
}

async function readSheet() {
    try {
        return JSON.parse(await fs.readFile(OPERATOR_SHEET, 'utf8'));
    } catch {
        // No operator sheet yet. Start from the bundled one so discovery adds to
        // it rather than replacing it.
        try {
            return JSON.parse(await fs.readFile(BUNDLED_SHEET, 'utf8'));
        } catch {
            return { asOf: new Date().toISOString().slice(0, 10), currency: 'USD', providers: {} };
        }
    }
}

async function writeSheet(sheet) {
    await fs.mkdir(path.dirname(OPERATOR_SHEET), { recursive: true });
    await fs.writeFile(OPERATOR_SHEET, JSON.stringify(sheet, null, 2), 'utf8');
}

/** Has this model been attempted recently, successfully or not? */
export function attemptedRecently(sheet, provider, model) {
    const record =
        sheet?.discovered?.[provider]?.[model] || sheet?.discoveryFailures?.[`${provider}:${model}`];
    if (!record?.attemptedAt) return false;
    return Date.now() - Date.parse(record.attemptedAt) < RETRY_AFTER_MS;
}

/**
 * Ask the configured cloud model, with web grounding, what a model currently
 * costs.
 *
 * @returns {{found: true, inPerMTok, outPerMTok, currency, sourceUrl, viaModel}}
 *        | {found: false, reason: string}
 */
export async function queryProviderPricing(provider, model, { apiKey, cloudModel } = {}) {
    if (!apiKey)
        return { found: false, reason: 'no cloud API key is configured, so pricing cannot be looked up' };

    let genAI;
    try {
        const { GoogleGenerativeAI } = await import('@google/generative-ai');
        genAI = new GoogleGenerativeAI(apiKey);
    } catch (e) {
        return { found: false, reason: `cloud SDK unavailable: ${e.message}` };
    }

    const today = new Date().toISOString().slice(0, 10);
    const prompt = `You are a pricing analyst. Find the CURRENT official published API price for one specific model.

PROVIDER: ${provider}
MODEL: ${model}
TODAY: ${today}

INSTRUCTIONS:
1. SEARCH THE WEB for the provider's official pricing page for this exact model.
2. Report the INPUT and OUTPUT price PER MILLION TOKENS in USD. Convert if the page quotes per-1K or per-token.
3. Use only the provider's own pricing page or official documentation. Do not use blog posts, aggregators or your own recollection.
4. If you cannot find an official published price for this EXACT model, you MUST return {"found": false, "reason": "..."}. Do NOT estimate, do NOT infer from a similar model, do NOT average. An honest "not found" is required and is more useful than a guess.

Return strictly JSON, no markdown:
{"found": true, "inPerMTok": <number>, "outPerMTok": <number>, "currency": "USD", "sourceUrl": "<official pricing page>"}
or
{"found": false, "reason": "<why>"}`;

    let text;
    try {
        const gm = genAI.getGenerativeModel({ model: cloudModel, tools: [{ googleSearch: {} }] });
        const result = await Promise.race([
            gm.generateContent(prompt),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error('pricing lookup timed out')), 45000),
            ),
        ]);
        text = result.response.text().trim();
    } catch (e) {
        return { found: false, reason: `pricing lookup failed: ${e.message}` };
    }

    if (text.startsWith('```json')) text = text.slice(7, -3).trim();
    else if (text.startsWith('```')) text = text.slice(3, -3).trim();

    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { found: false, reason: 'pricing lookup returned something that was not JSON' };
    }

    if (!parsed || parsed.found !== true) {
        return {
            found: false,
            reason: parsed?.reason || 'no official published price was found for this model',
        };
    }

    // Rule 2. The model will always produce numbers when asked for numbers; this
    // is the line between a retrieved rate and an invented one.
    if (!rateLooksReal(parsed.inPerMTok) || !rateLooksReal(parsed.outPerMTok)) {
        return {
            found: false,
            reason: `returned rates outside the plausible range (in: ${parsed.inPerMTok}, out: ${parsed.outPerMTok}) and were rejected rather than stored`,
        };
    }

    return {
        found: true,
        inPerMTok: parsed.inPerMTok,
        outPerMTok: parsed.outPerMTok,
        currency: parsed.currency || 'USD',
        sourceUrl: parsed.sourceUrl || null,
        viaModel: cloudModel,
    };
}

/**
 * Discover and persist the rate for one model, if it is not already known.
 *
 * Safe to call on every unpriced metered call: it returns immediately when the
 * model is already priced, was attempted recently, or is already in flight.
 */
export async function discoverAndPersist(provider, model, { apiKey, cloudModel, broadcastMsg = null } = {}) {
    const key = `${provider}:${model}`;
    if (!provider || !model) return { attempted: false, reason: 'provider or model missing' };
    if (inFlight.has(key)) return { attempted: false, reason: 'already in flight' };

    const sheet = await readSheet();

    // Rule 1. An operator-set or bundled rate is authoritative and is never
    // replaced by a retrieved one.
    if (sheet.providers?.[provider]?.[model]) {
        return { attempted: false, reason: 'already priced by an operator or bundled rate' };
    }
    if (attemptedRecently(sheet, provider, model)) {
        return { attempted: false, reason: 'attempted recently; not retrying yet' };
    }

    inFlight.add(key);
    try {
        const result = await queryProviderPricing(provider, model, { apiKey, cloudModel });
        const attemptedAt = new Date().toISOString();

        if (!result.found) {
            // Remember the failure so the next metered call does not re-query.
            // Rule 3: the model stays unpriced, and the reason is kept so the
            // digest can say why rather than leaving a silent gap.
            sheet.discoveryFailures = sheet.discoveryFailures || {};
            sheet.discoveryFailures[key] = { attemptedAt, reason: result.reason };
            await writeSheet(sheet);
            return { attempted: true, found: false, reason: result.reason };
        }

        sheet.discovered = sheet.discovered || {};
        sheet.discovered[provider] = sheet.discovered[provider] || {};
        sheet.discovered[provider][model] = {
            inPerMTok: result.inPerMTok,
            outPerMTok: result.outPerMTok,
            currency: result.currency,
            source: 'discovered',
            attemptedAt,
            discoveredAt: attemptedAt,
            sourceUrl: result.sourceUrl,
            viaModel: result.viaModel,
        };
        if (sheet.discoveryFailures) delete sheet.discoveryFailures[key];

        await writeSheet(sheet);

        if (broadcastMsg) {
            broadcastMsg({
                type: 'log',
                message:
                    `[PRICING] Discovered rate for ${key}: ${result.inPerMTok}/${result.outPerMTok} per Mtok ` +
                    `(${result.currency}). Retrieved from the web, not operator-confirmed — verify at ${result.sourceUrl || 'the provider pricing page'}.`,
            });
        }

        return { attempted: true, found: true, ...result };
    } finally {
        inFlight.delete(key);
    }
}

/**
 * Fire discovery without waiting for it. Rule 4: metering must never slow the
 * call it is measuring, and a pricing lookup is a network round trip.
 */
export function discoverInBackground(provider, model, options = {}) {
    discoverAndPersist(provider, model, options).catch((e) =>
        console.error('[PRICING] Background discovery failed:', e.message),
    );
}
