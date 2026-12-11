// src/orchestrator/costDisclosure.js
//
// What this turn cost, in the answer.
//
// WHY IT WAS INVISIBLE
// The metering itself is complete and correct: cloud_adapter.js calls
// recordSpend(), the ledger gets a CLOUD_SPEND entry per call, and the UI has a
// handler that renders `[COST] …`. Two things then hid it from the operator.
//
//   1. That handler writes into the LOG stream, not the answer. §7 records the
//      decision as "cost surfaces in the terminal per call and in the weekly
//      digest, not in Settings" — which is a reasonable place for a running feed
//      and the wrong place for "what did that just cost me". A5 exists to check
//      cost metering under cloud orchestration and the operator's report was
//      simply "there is never any cost, no cost line exists".
//
//   2. The operator's configured model is not on the price sheet. The ledger
//      shows `"cost": null` with `model "gemini-3.6-flash" is not on the price
//      sheet dated 2026-08-04`. So even where the line was rendered it said "not
//      priced", which is honest but reads, at a glance, indistinguishable from
//      free.
//
// The second one is the one that matters. An unpriced call must be conspicuous
// and must carry its remedy, because the failure mode is silent: a system that
// reports nothing where a number belongs is read as costing nothing, and the
// operator only discovers otherwise from a bill.
//
// WHAT THIS DOES NOT DO
// It does not estimate. There is no fallback rate, no "typical" price, no
// nearest-model guess. A cost is arithmetic on a rate the operator can point at,
// or it is absent and says so — the same rule the assurance ladder follows.

/**
 * Render the cost line for one turn from the ledger.
 *
 * Reads CLOUD_SPEND entries for this trace rather than accumulating in memory,
 * so the figure shown is the figure recorded — the two cannot drift, and a call
 * that failed to record shows up as missing rather than as zero.
 *
 * ── AND SCOPED TO THE TURN, NOT THE CONVERSATION ────────────────────────────
 * `traceId` here is the CONVERSATION id — `conv.id`, passed by server.js as
 * `sessionId` and used as the trace for every turn in the conversation. So this
 * filtered CLOUD_SPEND by conversation and printed the result under the heading
 * "Cost for this turn".
 *
 * On 2026-08-29 several turns of one run each appended "Cloud spend: 0.0114 USD~
 * across 1 call" — THE IDENTICAL FIGURE, on turns that did different work, on a
 * run whose seven pillars were all local models. §72.4 recorded it as unexplained
 * and named the two things it could be: a stale value re-rendered, or something
 * genuinely reaching the cloud on turns that should not.
 *
 * It is the first. One cloud routing call was made early in the conversation, and
 * every later turn re-reported that same call as its own. Nothing was reaching the
 * cloud on those turns — which matters, because the second reading would have been
 * an egress finding against a claim the privacy card makes.
 *
 * A cost figure that repeats exactly is not a measurement, so the window is now
 * explicit: entries are counted only if they were recorded after this turn began.
 * `since` is REQUIRED rather than defaulted, because a default of 0 would restore
 * the old behaviour silently at the first call site that forgot it — and the
 * symptom would again be a plausible number in the right place.
 *
 * @param {string|null} traceId
 * @param {number} since  epoch ms this turn started; entries older than this
 *   belong to earlier turns and are not this turn's cost
 * @returns {Promise<string>} markdown block, or '' when no cloud call was made
 */
export async function renderCostDisclosure(traceId, since) {
    if (!traceId) return '';
    if (typeof since !== 'number' || !Number.isFinite(since)) {
        // Refuse rather than fall back to "everything". A cost line is a claim
        // about this turn, and one that cannot establish its own window has no
        // honest value to print.
        console.warn('[COST] Disclosure skipped: no turn start supplied, so no turn window exists.');
        return '';
    }

    let entries;
    try {
        const { listDecisions } = await import('../trust/ledgerStore.js');
        // `traceId`, not `trace_id`. The COLUMN is snake_case; listDecisions maps
        // it to camelCase on the way out. Filtering on the column name silently
        // matched nothing and rendered an empty cost line on every turn — a
        // wrong-field bug that looks exactly like "this turn was free".
        entries = listDecisions({ limit: 500 }).filter(
            (d) =>
                d.decision === 'CLOUD_SPEND' &&
                d.traceId === traceId &&
                // The turn window. `timestamp` is an ISO string from the ledger;
                // an unparseable one is EXCLUDED rather than assumed current,
                // because including it is how a figure from an earlier turn gets
                // reported as this one's.
                Date.parse(d.timestamp) >= since,
        );
    } catch {
        // A metering read must never break the answer it is annotating.
        return '';
    }

    // No cloud call is not a cost of zero — it is no cost event at all, and a
    // "0.00" line would invite the reader to conclude the cloud was used and was
    // free. Local-only turns say nothing.
    if (!entries.length) return '';

    let total = 0;
    let currency = 'USD';
    let measuredCalls = 0;
    let discovered = 0;
    const unpriced = [];
    const byPurpose = {};

    for (const e of entries) {
        let p;
        try {
            p = typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload || {};
        } catch {
            continue;
        }
        const label = `${p.provider || '?'}:${p.model || '?'}`;
        if (!p.measured || typeof p.cost !== 'number') {
            unpriced.push({ label, reason: p.reason || 'no rate on the price sheet' });
            continue;
        }
        measuredCalls++;
        if (p.rateSource === 'discovered') discovered++;
        currency = p.currency || currency;
        total += p.cost;
        const key = p.purpose || 'unattributed';
        byPurpose[key] = (byPurpose[key] || 0) + p.cost;
    }

    const lines = ['\n\n---\n', 'Cost for this turn — from the decision ledger, not estimated.\n'];

    if (measuredCalls) {
        const fmt = (c) => (c < 0.01 ? c.toFixed(5) : c.toFixed(4));
        const mark = discovered ? '~' : '';
        lines.push(
            `- Cloud spend: ${fmt(total)} ${currency}${mark} across ${measuredCalls} call${measuredCalls === 1 ? '' : 's'}`,
        );
        const parts = Object.entries(byPurpose)
            .sort((a, b) => b[1] - a[1])
            .map(([k, v]) => `${k} ${fmt(v)}`);
        if (parts.length > 1) lines.push(`- By purpose: ${parts.join(', ')}`);
        if (discovered) {
            lines.push(
                `- ${discovered} of these used a rate CAIRN retrieved from the web rather than one you set (marked ~). Confirm it in vault/pricing.json if you intend to rely on the figure.`,
            );
        }
    }

    if (unpriced.length) {
        // Grouped, because the same unpriced model on five calls is one problem
        // with one fix, not five findings.
        const models = [...new Set(unpriced.map((u) => u.label))];
        lines.push(
            `- NOT PRICED: ${unpriced.length} call${unpriced.length === 1 ? '' : 's'} to ${models.join(', ')} could not be costed. ${unpriced[0].reason}.`,
        );
        lines.push(
            `  These calls were real and they were billed by the provider — the figure above excludes them, so treat it as a floor rather than the total. Add the rate to vault/pricing.json (per million tokens, in/out) and the next turn will price it.`,
        );
    }

    if (!measuredCalls && unpriced.length) {
        lines.push(
            '\nNothing on this turn could be priced, so no total is shown. An absent figure is not a zero.',
        );
    }

    return lines.join('\n');
}
