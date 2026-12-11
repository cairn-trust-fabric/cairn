/**
 * src/trust/evidenceRegistry.js
 * ------------------------------
 * What each evidence item currently asserts — the half §29 Phase 5 was missing.
 *
 * ── WHAT WAS ACTUALLY WRONG ─────────────────────────────────────────────────
 *
 * `docs/HANDOVER.md` recorded this as "nothing watches evidence for changes —
 * `findStaleDecisions()` answers when asked; there is no scheduler and no
 * telemetry watcher." That understated it in a way worth writing down, because
 * the understatement is what made it look like a small job.
 *
 * `findStaleDecisions()` had **no production caller at all**. The only references
 * in the tree outside `revision.js` were in its own test suite. And adding the
 * missing scheduler would not have fixed it: the signature is
 * `findStaleDecisions(currentEvidence)` — the caller must supply the evidence set
 * as it now stands, and there was nowhere to get it from.
 *
 * The hashed ledger payload records each item's `id`, `label`, `kind` and
 * `fingerprint`. It deliberately does not record `value`, so the ledger can say
 * *which* evidence a decision used and *what it said at the time*, and can never
 * say what that item asserts **now**. Staleness is a comparison between those two
 * things, so one side of it did not exist.
 *
 * A cron job wired the obvious way would have passed an empty array. Against an
 * empty current set every referenced identifier reads as retracted, so the job
 * would have reported every fingerprinted decision in the ledger as stale, every
 * night. Wire it the other way — treat empty as "nothing changed" — and it
 * reports zero for ever. **A nightly job that always answers zero is a green
 * light nothing earned**, which is the §1 pattern with a scheduler attached.
 *
 * ── WHAT THIS IS, AND WHAT IT IS NOT ────────────────────────────────────────
 *
 * One row per evidence identifier in `evidence_items`, carrying what it currently
 * asserts. It is mutable current state, not evidence:
 *
 *   - **Not hash-chained.** The chained ledger is what a decision rests on.
 *   - **Not in the compliance bundle.** A mutable table inside an evidence export
 *     would be a record that can change after it has been handed to an auditor.
 *   - **Derived, and rebuildable.** Losing it loses no decision and no audit
 *     trail; it costs the ability to detect drift until it refills.
 *
 * ── THE PROPERTY THAT MAKES IT HONEST ───────────────────────────────────────
 *
 * `assessStaleness()` reports three populations, never two: decisions whose
 * evidence has moved, decisions whose evidence is intact, and decisions this
 * registry **cannot speak about** because it has never seen their identifiers.
 * The third is the one that must not be silently folded into either of the
 * others — a decision predating the registry is not current and is not stale, and
 * saying so is the difference between a check and a reassurance.
 *
 * See docs/NEXT-BUILD-PLAN.md A4.
 */

import { getDb } from '../memory/db.js';
import { evidenceFingerprint } from './decision.js';
import { findStaleDecisions } from './revision.js';
import { listDecisions } from './ledgerStore.js';

/** How a decision stands relative to the evidence it was formed from. */
export const STALENESS = Object.freeze({
    STALE: 'STALE',
    CURRENT: 'CURRENT',
    UNASSESSABLE: 'UNASSESSABLE',
});

/**
 * Record what a set of evidence items asserts right now.
 *
 * Called when a decision is formed, so the registry learns an item's current
 * value at the moment a decision comes to depend on it. An item already present
 * is updated; `first_seen` is preserved, because when a fact entered the system
 * is not changed by it being seen again.
 *
 * ── A CHANGED VALUE IS RECORDED, NOT REJECTED ───────────────────────────────
 * This is how a correction arrives. Refusing to overwrite would freeze the
 * registry at whatever it saw first and make drift undetectable — the opposite of
 * the point. The chained ledger still holds what the item said when each decision
 * was formed, which is where the immutability belongs.
 *
 * Recording an item also un-retracts it. A fact that comes back is a fact that is
 * current again, and a decision resting on it is no longer stale for that reason.
 *
 * @param {Array} items evidence items, as `createEvidenceItem` shapes them
 * @returns {{recorded: number, changed: Array<{id, from, to}>}}
 */
export function recordEvidence(items = []) {
    if (!Array.isArray(items) || items.length === 0) return { recorded: 0, changed: [] };

    const db = getDb();
    const now = new Date().toISOString();
    const changed = [];
    let recorded = 0;

    const existing = db.prepare('SELECT id, fingerprint, value FROM evidence_items WHERE id = ?');
    const insert = db.prepare(
        `INSERT INTO evidence_items (id, label, value, kind, fingerprint, first_seen, last_seen, retracted_at)
         VALUES (?,?,?,?,?,?,?,NULL)`,
    );
    const update = db.prepare(
        `UPDATE evidence_items
            SET label = ?, value = ?, kind = ?, fingerprint = ?, last_seen = ?, retracted_at = NULL
          WHERE id = ?`,
    );

    for (const item of items) {
        if (!item?.id || !item?.label) continue; // an unidentified item cannot be tracked
        const fingerprint = item.fingerprint ?? evidenceFingerprint(item);
        const value = item.value === undefined || item.value === null ? null : String(item.value);
        const prior = existing.get(item.id);

        if (!prior) {
            insert.run(item.id, item.label, value, item.kind ?? null, fingerprint, now, now);
        } else {
            if (prior.fingerprint !== fingerprint) {
                changed.push({ id: item.id, from: prior.value, to: value });
            }
            update.run(item.label, value, item.kind ?? null, fingerprint, now, item.id);
        }
        recorded++;
    }

    return { recorded, changed };
}

/**
 * Mark an evidence item as no longer holding.
 *
 * A retraction, not a deletion. The row stays so that "this fact was withdrawn"
 * remains distinguishable from "this registry has never heard of it" — the first
 * makes dependent decisions stale, the second makes them unassessable, and
 * collapsing the two would turn a real finding into noise or noise into a real
 * finding depending on which way it collapsed.
 *
 * @returns {boolean} whether anything was retracted
 */
export function retractEvidence(id) {
    if (!id) return false;
    const result = getDb()
        .prepare('UPDATE evidence_items SET retracted_at = ? WHERE id = ? AND retracted_at IS NULL')
        .run(new Date().toISOString(), id);
    return result.changes > 0;
}

/**
 * The evidence set as it now stands — what `findStaleDecisions` needs.
 *
 * Retracted items are excluded, which is what makes a decision resting on one
 * come back as stale for the reason `retracted`.
 */
export function currentEvidence() {
    return getDb()
        .prepare(
            `SELECT id, label, value, kind, fingerprint
               FROM evidence_items
              WHERE retracted_at IS NULL
              ORDER BY id`,
        )
        .all();
}

/**
 * Every identifier this registry can speak about, retracted ones included.
 *
 * The difference between this and `currentEvidence()` is the whole basis for
 * telling a retraction apart from an absence.
 */
export function knownEvidenceIds() {
    return new Set(
        getDb()
            .prepare('SELECT id FROM evidence_items')
            .all()
            .map((r) => r.id),
    );
}

/** One row per identifier, for the Trust & Audit surface. */
export function listEvidence({ includeRetracted = true } = {}) {
    const sql =
        `SELECT id, label, value, kind, fingerprint, first_seen AS firstSeen,
                last_seen AS lastSeen, retracted_at AS retractedAt
           FROM evidence_items` +
        (includeRetracted ? '' : ' WHERE retracted_at IS NULL') +
        ' ORDER BY last_seen DESC, id';
    return getDb().prepare(sql).all();
}

/**
 * Which recorded decisions no longer rest on current evidence?
 *
 * Reports three populations, and the third is the load-bearing one:
 *
 *   `stale`        — evidence this registry tracks has changed or been retracted
 *   `current`      — every tracked identifier still matches its recorded fingerprint
 *   `unassessable` — the decision references identifiers this registry has never
 *                    seen, so nothing is claimed about it in either direction
 *
 * A decision with SOME known and SOME unknown identifiers is assessed on the
 * known ones and additionally listed as partially unassessable, because a
 * confirmed drift is a real finding regardless of what else could not be checked.
 *
 * `registryEmpty` is returned separately and deliberately. A registry with no
 * rows produces zero stale decisions, and that zero means "nothing was checked",
 * not "nothing has drifted". Any caller rendering the count must render this
 * beside it.
 */
export function assessStaleness({ limit = 1000 } = {}) {
    const current = currentEvidence();
    const known = knownEvidenceIds();

    const stale = findStaleDecisions(current, { limit, knownIds: known });
    const staleIds = new Set(stale.map((s) => s.ledgerId));

    // Walk the same window to classify everything the stale scan did not report.
    const currentDecisions = [];
    const unassessable = [];

    for (const row of listDecisions({ limit })) {
        const refs = row?.payload?.evidence;
        if (!Array.isArray(refs) || refs.length === 0) continue;

        const fingerprinted = refs.filter((r) => r?.fingerprint);
        if (fingerprinted.length === 0) {
            // Recorded before fingerprints existed. Genuinely unassessable, and
            // for a reason worth stating separately from "never seen".
            unassessable.push({
                ledgerId: row.id,
                decisionId: row.payload.decisionId ?? null,
                unknownIds: [],
                reason:
                    'This decision was recorded before evidence fingerprints existed, so what its ' +
                    'evidence said at the time was never captured. Staleness cannot be established ' +
                    'for it, in either direction.',
            });
            continue;
        }

        const unknownIds = fingerprinted.filter((r) => !known.has(r.id)).map((r) => r.id);

        if (unknownIds.length === fingerprinted.length) {
            unassessable.push({
                ledgerId: row.id,
                decisionId: row.payload.decisionId ?? null,
                unknownIds,
                reason:
                    `This registry has never seen ${unknownIds.join(', ')}, so it cannot say whether ` +
                    `they still hold. The decision is neither stale nor confirmed current.`,
            });
            continue;
        }

        if (staleIds.has(row.id)) {
            if (unknownIds.length) {
                unassessable.push({
                    ledgerId: row.id,
                    decisionId: row.payload.decisionId ?? null,
                    unknownIds,
                    reason:
                        `Reported stale on the evidence this registry tracks. ${unknownIds.join(', ')} ` +
                        `could not be checked, so the finding may be incomplete rather than wrong.`,
                });
            }
            continue;
        }

        currentDecisions.push({
            ledgerId: row.id,
            decisionId: row.payload.decisionId ?? null,
            partial: unknownIds.length > 0,
            unknownIds,
        });
        if (unknownIds.length) {
            unassessable.push({
                ledgerId: row.id,
                decisionId: row.payload.decisionId ?? null,
                unknownIds,
                reason:
                    `Every identifier this registry tracks still holds, but ${unknownIds.join(', ')} ` +
                    `could not be checked. "Current" here means "nothing known has moved", not "nothing has moved".`,
            });
        }
    }

    return {
        stale,
        current: currentDecisions,
        unassessable,
        scanned: stale.length + currentDecisions.length + unassessable.length,
        registrySize: known.size,
        // Stated rather than implied. Zero stale decisions from an empty registry
        // is not a clean bill of health; it is the absence of a check.
        registryEmpty: known.size === 0,
    };
}
