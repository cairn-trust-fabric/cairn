import cron from 'node-cron';
import { Orchestrator } from '../orchestrator/index.js';

let orchestratorInstance = null;

/**
 * Full ledger verification, on startup and nightly.
 *
 * ── WHY THIS EXISTS (ADR-0020) ──────────────────────────────────────────────
 * The evidence card verifies INCREMENTALLY, from the most recent signed
 * checkpoint. That is what keeps it fast at a million rows, and it has a
 * consequence that must not be left implicit: a record altered BEFORE the
 * checkpoint is never re-examined. Incremental verification would report the
 * chain intact indefinitely.
 *
 * A full pass from genesis is therefore not an optimisation to run when
 * convenient — it is the thing that makes the fast path meaningful. Its result
 * and age are recorded, and the evidence card reads "Full check overdue" rather
 * than "Chain intact" once it is stale.
 *
 * It runs at startup as well as nightly, because a machine that is only ever on
 * during working hours would never reach 03:00 and would accumulate an
 * indefinitely stale verification while displaying a green card.
 */
export function initLedgerVerification() {
    const run = async (why) => {
        try {
            const { runFullVerification } = await import('../trust/ledgerStore.js');
            const t = Date.now();
            const r = runFullVerification();
            const ms = Date.now() - t;
            if (r.valid) {
                console.log(
                    `[LEDGER] Full verification (${why}): ${r.length} chained record(s) intact in ${ms}ms.`,
                );
            } else {
                // Loud, and not only in a log nobody reads: the evidence card
                // surfaces it too. A broken chain is the single finding this
                // whole subsystem exists to produce.
                console.error(
                    `\x1b[31m[LEDGER] CHAIN VERIFICATION FAILED at record ${r.brokenAt}: ${r.reason}\x1b[0m`,
                );
            }
        } catch (e) {
            console.error('[LEDGER] Full verification could not run:', e.message);
        }
    };

    // Startup, deferred so it never delays the server becoming reachable.
    setTimeout(() => run('startup'), 15000).unref?.();

    cron.schedule('0 3 * * *', () => run('nightly'));
    console.log('[DAEMON] Registering nightly full ledger verification (03:00).');
}

/**
 * Nightly check for decisions whose evidence has since moved (§29 Phase 5).
 *
 * ── WHY THIS COULD NOT SIMPLY BE SCHEDULED ──────────────────────────────────
 * `findStaleDecisions()` was built in Phase 5 and had no production caller for
 * the whole of its existence, which read as an oversight. It was not one: the
 * function takes the evidence set as it now stands, and nothing stored it. The
 * ledger records what an item said when a decision was formed, deliberately not
 * what it says now.
 *
 * Wiring a cron job to it directly would have passed an empty set, and against an
 * empty set every referenced identifier reads as retracted — an alert on every
 * fingerprinted decision in the ledger, every night, until whoever receives it
 * stops reading. The opposite wiring reports zero for ever, which is worse: a
 * green light nothing earned.
 *
 * `assessStaleness()` in `evidenceRegistry.js` is what made this schedulable, and
 * it reports `registryEmpty` precisely so that a zero from a registry with
 * nothing in it is never rendered as a clean result.
 *
 * ── IT ALERTS, IT DOES NOT DECIDE ───────────────────────────────────────────
 * A stale decision is stated as *no longer current*, never as wrong — a decision
 * formed correctly on the facts of the day is not retrospectively a mistake, and
 * nothing here retracts, revises or re-runs anything. The operator decides what
 * to re-evaluate.
 */
export function initEvidenceStalenessWatch() {
    const run = async (why) => {
        try {
            const { assessStaleness } = await import('../trust/evidenceRegistry.js');
            const result = assessStaleness();

            if (result.registryEmpty) {
                // Said out loud rather than logged as "0 stale decisions". On a
                // node that has formed no decisions yet this is the ordinary
                // state, and it must not read as an all-clear.
                console.log(
                    `[EVIDENCE] Staleness check (${why}): the evidence registry is empty, so nothing was ` +
                        `checked. This is not a clean result — it is the absence of one.`,
                );
                return;
            }

            const parts = [
                `${result.stale.length} stale`,
                `${result.current.length} current`,
                `${result.unassessable.length} unassessable`,
                `over ${result.registrySize} tracked item(s)`,
            ];
            console.log(`[EVIDENCE] Staleness check (${why}): ${parts.join(', ')}.`);

            for (const s of result.stale) {
                console.warn(`[EVIDENCE] ${s.decisionId || s.ledgerId}: ${s.reason}`);
            }
        } catch (e) {
            console.error('[EVIDENCE] Staleness check could not run:', e.message);
        }
    };

    // Startup, deferred past the ledger verification above so a cold start does
    // two database walks in sequence rather than at once.
    setTimeout(() => run('startup'), 25000).unref?.();

    // 03:15, after the full ledger verification at 03:00. Order matters: a
    // staleness report computed over a chain that has just been found broken
    // would be describing records that cannot be relied on, and the chain result
    // is what a reader should see first.
    cron.schedule('15 3 * * *', () => run('nightly'));
    console.log('[DAEMON] Registering nightly evidence staleness check (03:15).');
}

export function initProactiveDaemon(broadcastMsg) {
    console.log('[DAEMON] Registering proactive nightly check (20:00).');

    // Run every day at 20:00 (8 PM)
    cron.schedule('0 20 * * *', async () => {
        console.log('[PROACTIVE] Triggering nightly check...');
        try {
            if (!orchestratorInstance) {
                orchestratorInstance = new Orchestrator();
            }
            const intent =
                'Check my calendar for tomorrow and my todo list. If there is anything urgent or important, notify me via desktop_notify.';

            // Empty chat history, run as a fresh interaction
            await orchestratorInstance.processIntent(intent, [], broadcastMsg, null);
            console.log('[PROACTIVE] Nightly check completed successfully.');
        } catch (e) {
            console.error('[PROACTIVE] Nightly check failed:', e);
        }
    });
}
