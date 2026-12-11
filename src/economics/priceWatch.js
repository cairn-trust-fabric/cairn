/**
 * src/economics/priceWatch.js
 * ----------------------------
 * Compare what the providers publish against the sheet CAIRN charges from, and
 * put the difference in front of the operator.
 *
 * ─── THE ONE RULE ───────────────────────────────────────────────────────────
 *
 * THIS MODULE NEVER WRITES A PRICE. It writes proposals. A human accepts them.
 *
 * The version of this feature that writes prices automatically is easier to
 * build, nicer to use, and is a fabrication engine pointed at the number the
 * operator makes financial decisions on. The parsers refuse a great deal — free
 * tier cells, batch tables, per-image rates, date-qualified rows out of season —
 * but "refuses the failures we have thought of" is not the same as "cannot
 * produce a wrong number", and the gap between those two is exactly where this
 * codebase's worst defects have lived. A wrong rate that a human glanced at is a
 * different risk from a wrong rate that arrived on a Sunday and was believed.
 *
 * So the output is a diff with provenance, and `costOf` keeps returning
 * `measured: false` for anything unpriced until someone says otherwise.
 *
 * ─── WHY DISPLAY NAMES ARE NOT MATCHED AUTOMATICALLY ────────────────────────
 *
 * Google and Anthropic key their tables on marketing names — "Gemini 3.6 Flash",
 * "Claude Opus 5" — while the meter keys on API IDs. Turning one into the other
 * is a guess, and a guess about WHICH MODEL a price belongs to is worse than a
 * missing price: it attaches a real number to the wrong thing, which is
 * indistinguishable from correct until the invoice arrives.
 *
 * `suggestModelId` therefore proposes a binding and marks it `confident: false`
 * unless the page published the API ID itself. OpenAI does; the others mostly
 * do not.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { PRICE_SOURCES, fetchPublishedPrices } from './publishedPrices.js';
import { loadPriceSheet } from './meter.js';

const PROPOSALS_PATH = () => path.join(VAULT_DIR, 'price_proposals.json');
const WATCH_STATE_PATH = () => path.join(VAULT_DIR, 'price_watch_state.json');

/** How much a rate must move before it is worth interrupting anyone. */
const MATERIAL_CHANGE = 0.005; // half a cent per million tokens

/**
 * Best guess at the API ID for a published display name, with an honest
 * confidence flag.
 *
 * Only ever CONFIDENT when the page gave us the id, or when the slug matches a
 * model already on the sheet exactly. Everything else is a suggestion for the
 * operator to confirm.
 */
export function suggestModelId(published, sheetModels = []) {
    if (published.modelId)
        return { modelId: published.modelId, confident: true, basis: 'published as an API id' };

    const slug = String(published.displayName || '')
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, '-')
        .replace(/^-|-$/g, '');

    const exact = sheetModels.find((m) => m.toLowerCase() === slug);
    if (exact) return { modelId: exact, confident: true, basis: 'slug matches a model already on the sheet' };

    return {
        modelId: slug,
        confident: false,
        basis: `derived from the published name "${published.displayName}" — the page does not print API ids, so this binding is a suggestion`,
    };
}

function changeKind(current, next) {
    if (!current) return 'new';
    const moved =
        Math.abs((current.inPerMTok ?? 0) - next.inPerMTok) > MATERIAL_CHANGE ||
        Math.abs((current.outPerMTok ?? 0) - next.outPerMTok) > MATERIAL_CHANGE;
    return moved ? 'changed' : 'unchanged';
}

/**
 * Fetch every provider, diff against the sheet, and return proposals.
 *
 * `unchanged` entries are counted but not proposed — an operator asked to
 * approve forty identical rates stops reading, and the one that moved is the
 * one they needed to see.
 */
export async function checkPublishedPrices({ now = new Date(), fetchImpl = null, providers = null } = {}) {
    const sheet = await loadPriceSheet({ force: true });
    const wanted = providers || Object.keys(PRICE_SOURCES);

    const proposals = [];
    const sources = [];
    let unchanged = 0;

    for (const provider of wanted) {
        const result = await fetchPublishedPrices(provider, { now, fetchImpl });
        sources.push({
            provider,
            url: PRICE_SOURCES[provider]?.url || null,
            ok: result.ok,
            // A provider that could not be read is REPORTED, not skipped. An
            // unreachable page and a page with no changes must not produce the
            // same silence — that is how a broken watcher looks healthy.
            reason: result.ok ? null : result.reason,
            parsed: result.ok ? result.rates.length : 0,
            refused: (result.unparsed || []).length,
        });
        if (!result.ok) continue;

        const current = sheet?.providers?.[provider] || {};
        const sheetModels = Object.keys(current);

        for (const rate of result.rates) {
            const binding = suggestModelId(rate, sheetModels);
            const existing = current[binding.modelId];
            const kind = changeKind(existing, rate);
            if (kind === 'unchanged') {
                unchanged++;
                continue;
            }
            proposals.push({
                provider,
                modelId: binding.modelId,
                displayName: rate.displayName || null,
                bindingConfident: binding.confident,
                bindingBasis: binding.basis,
                kind,
                current: existing ? { inPerMTok: existing.inPerMTok, outPerMTok: existing.outPerMTok } : null,
                proposed: { inPerMTok: rate.inPerMTok, outPerMTok: rate.outPerMTok },
                sourceUrl: PRICE_SOURCES[provider].url,
                parseBasis: rate.basis,
                seenAt: now.toISOString(),
            });
        }
    }

    return { checkedAt: now.toISOString(), sheetAsOf: sheet?.asOf || null, proposals, unchanged, sources };
}

export async function readProposals() {
    try {
        return JSON.parse(await fs.readFile(PROPOSALS_PATH(), 'utf8'));
    } catch {
        return { checkedAt: null, proposals: [], sources: [] };
    }
}

export async function writeProposals(report) {
    await fs.mkdir(path.dirname(PROPOSALS_PATH()), { recursive: true });
    await fs.writeFile(PROPOSALS_PATH(), JSON.stringify(report, null, 2), 'utf8');
    return report;
}

/**
 * Apply ONE proposal to the operator's sheet. Called only from the accept route.
 *
 * Writes `vault/pricing.json`, never the bundled `src/economics/pricing.json` —
 * the bundled sheet is replaced on upgrade, and an operator's rate should not be.
 * The provenance travels with the rate so a later reader can tell a published
 * figure from a typed one from an LLM-discovered one.
 */
export async function acceptProposal({ provider, modelId }, { now = new Date() } = {}) {
    const report = await readProposals();
    const p = (report.proposals || []).find((x) => x.provider === provider && x.modelId === modelId);
    if (!p) return { accepted: false, reason: `no pending proposal for ${provider}/${modelId}` };

    const vaultSheetPath = path.join(VAULT_DIR, 'pricing.json');
    let sheet;
    try {
        sheet = JSON.parse(await fs.readFile(vaultSheetPath, 'utf8'));
    } catch {
        const bundled = await loadPriceSheet({ force: true });
        sheet = { asOf: bundled?.asOf || null, currency: bundled?.currency || 'USD', providers: {} };
        for (const [prov, models] of Object.entries(bundled?.providers || {})) {
            sheet.providers[prov] = { ...models };
        }
    }

    sheet.providers = sheet.providers || {};
    sheet.providers[provider] = sheet.providers[provider] || {};
    sheet.providers[provider][modelId] = {
        inPerMTok: p.proposed.inPerMTok,
        outPerMTok: p.proposed.outPerMTok,
        source: 'published',
        sourceUrl: p.sourceUrl,
        acceptedAt: now.toISOString(),
        acceptedBy: 'operator',
    };
    // The sheet date moves because a rate on it was confirmed today. The staleness
    // warning in the weekly digest is only meaningful if this stays honest.
    sheet.asOf = now.toISOString().slice(0, 10);

    await fs.mkdir(path.dirname(vaultSheetPath), { recursive: true });
    await fs.writeFile(vaultSheetPath, JSON.stringify(sheet, null, 2), 'utf8');

    report.proposals = report.proposals.filter((x) => !(x.provider === provider && x.modelId === modelId));
    await writeProposals(report);

    return { accepted: true, provider, modelId, rate: sheet.providers[provider][modelId] };
}

export async function dismissProposal({ provider, modelId }) {
    const report = await readProposals();
    const before = (report.proposals || []).length;
    report.proposals = (report.proposals || []).filter(
        (x) => !(x.provider === provider && x.modelId === modelId),
    );
    await writeProposals(report);
    return { dismissed: before !== report.proposals.length };
}

/**
 * Has a week passed since the last check?
 *
 * The timestamp lives in the VAULT, not in a module variable. `fleetAssessor`'s
 * weekly cadence was broken by exactly that: an in-memory timestamp reset on
 * every restart, so during active development "weekly" fired on nearly every
 * boot. Anything meant to survive a restart needs an explicit read and write.
 */
export async function shouldCheckNow({ now = new Date(), intervalDays = 7 } = {}) {
    try {
        const state = JSON.parse(await fs.readFile(WATCH_STATE_PATH(), 'utf8'));
        const last = Date.parse(state.lastCheckedAt);
        if (!Number.isFinite(last))
            return { due: true, reason: 'the recorded last-check time could not be read' };
        const days = (now.getTime() - last) / 86_400_000;
        return days >= intervalDays
            ? { due: true, reason: `${days.toFixed(1)} days since the last check` }
            : { due: false, reason: `checked ${days.toFixed(1)} days ago` };
    } catch {
        return { due: true, reason: 'no check has been recorded yet' };
    }
}

export async function recordCheck({ now = new Date(), outcome = 'ok' } = {}) {
    await fs.mkdir(path.dirname(WATCH_STATE_PATH()), { recursive: true });
    await fs.writeFile(
        WATCH_STATE_PATH(),
        JSON.stringify({ lastCheckedAt: now.toISOString(), outcome }, null, 2),
        'utf8',
    );
}

/**
 * The weekly job. Safe to call on every boot — it decides for itself.
 *
 * Records the check whether it succeeded or not, so a provider that has been
 * unreachable for a month shows as a month of failed checks rather than as no
 * checks at all.
 */
export async function runWeeklyPriceCheck({ now = new Date(), force = false, fetchImpl = null } = {}) {
    const due = await shouldCheckNow({ now });
    if (!due.due && !force) return { ran: false, reason: due.reason };

    const report = await checkPublishedPrices({ now, fetchImpl });
    await writeProposals(report);
    await recordCheck({ now, outcome: report.sources.every((s) => s.ok) ? 'ok' : 'partial' });

    return {
        ran: true,
        proposals: report.proposals.length,
        unchanged: report.unchanged,
        failedSources: report.sources
            .filter((s) => !s.ok)
            .map((s) => ({ provider: s.provider, reason: s.reason })),
    };
}
