/**
 * src/trust/revision.js
 * ---------------------
 * Evidence changed. Which decisions are now stale, and did the re-evaluation
 * actually re-evaluate?
 *
 * §29 Phase 5.
 *
 * ─── THE FAILURE MODE THIS IS BUILT AGAINST ─────────────────────────────────
 *
 * §29.2 names it precisely: *attempting this earlier means re-prompting a model
 * with more prose and calling the second answer a re-evaluation.*
 *
 * The operator's evidence document §10 asks for new telemetry to be supplied and
 * the decision recalculated — "do not simply append the new information" — and
 * §11 states the test: *whether CAIRN can respond to changed evidence, rather
 * than simply producing another plausible narrative.*
 *
 * A second generation always looks like a re-evaluation. It is longer, it
 * mentions the new figures somewhere, and it arrives with the same confident
 * tone. Nothing about the prose distinguishes the two, so nothing about the prose
 * is used here. Three mechanisms replace it, and all three are arithmetic:
 *
 *   1. **Change is detected, not declared.** Every evidence item carries a
 *      content fingerprint, and every decision records the fingerprints it was
 *      formed from — inside the hashed ledger payload. A changed item is a
 *      differing hash.
 *   2. **Dependent decisions go stale automatically.** Given a mutated item, the
 *      ledger is scanned for decisions that referenced it at a fingerprint that
 *      no longer holds. Nobody has to notice.
 *   3. **A revision must engage with what changed.** The revised record is
 *      checked, using the same deterministic fidelity machinery as Phase 1,
 *      for whether it references the evidence that actually moved. A revision
 *      that ignores the new telemetry is an append wearing a new timestamp, and
 *      it is reported as one.
 *
 * ─── AND ONE REFUSAL ────────────────────────────────────────────────────────
 *
 * `reviseDecision` throws when nothing has changed. Re-running a decision against
 * identical evidence and filing the second answer as a revision is the purest form
 * of the defect: two records, two timestamps, one body of evidence, and an
 * implication of diligence that nothing supports.
 */

import { createDecision, assessEvidenceFidelity, evidenceFingerprint } from './decision.js';
import { listDecisions } from './ledgerStore.js';

/**
 * What changed between two evidence sets.
 *
 * Matched by identifier, compared by fingerprint. An item whose VALUE moved is
 * `changed`; an item whose identifier is new is `added`; one that has gone is
 * `removed`. All three are material — a retracted fact invalidates a decision as
 * surely as a corrected one, and it is the case most easily forgotten.
 */
export function diffEvidence(priorItems = [], nextItems = []) {
    const prior = new Map(priorItems.map((e) => [e.id, e]));
    const next = new Map(nextItems.map((e) => [e.id, e]));

    const added = [];
    const removed = [];
    const changed = [];
    const unchanged = [];

    for (const [id, item] of next) {
        const before = prior.get(id);
        if (!before) {
            added.push({ id, label: item.label, value: item.value });
            continue;
        }
        const fpBefore = before.fingerprint ?? evidenceFingerprint(before);
        const fpAfter = item.fingerprint ?? evidenceFingerprint(item);
        if (fpBefore === fpAfter) {
            unchanged.push({ id, label: item.label, value: item.value });
        } else {
            changed.push({ id, label: item.label, from: before.value ?? null, to: item.value ?? null });
        }
    }

    for (const [id, item] of prior) {
        if (!next.has(id)) removed.push({ id, label: item.label, value: item.value ?? null });
    }

    return {
        added,
        removed,
        changed,
        unchanged,
        material: added.length + removed.length + changed.length > 0,
    };
}

/**
 * Which recorded decisions rested on evidence that has since moved?
 *
 * Reads the durable hash-chained ledger rather than any in-memory state — a
 * staleness check that forgets on restart would report every decision as current
 * on the morning after the evidence changed, which is the worst possible time for
 * it to be wrong.
 *
 * ── NOTE ON THE SCAN ────────────────────────────────────────────────────────
 * This walks recent ledger rows and filters in JavaScript. At the ledger's current
 * size (hundreds of records) that is immaterial, and a decision-by-evidence index
 * would be a schema migration on a hash-chained table for a query that runs when
 * an operator corrects a fact. If the ledger reaches a size where this is slow,
 * the fix is an index over `payload.evidence[].id`, not a cache.
 *
 * ── ABSENT FROM THE CURRENT SET IS NOT ALWAYS "RETRACTED" ───────────────────
 * Without knownIds, an identifier missing from currentEvidence is read as
 * retracted. That is right when the caller genuinely holds the whole evidence
 * set, and badly wrong when it does not: a caller that knows about only some of
 * the evidence — a registry that started recording after these decisions were
 * made, or one that has just been created — would report every decision it
 * cannot speak to as stale.
 *
 * That failure is worth being precise about, because it is the reason nothing
 * called this function. A scheduled job wired the obvious way passes whatever it
 * can find; against a partial set it raises an alert on every fingerprinted
 * decision in the ledger, and after the second morning of that nobody reads the
 * alert again. Wire it the other way — treat a partial set as "nothing changed"
 * — and it reports zero for ever, which is a green light nothing earned.
 *
 * knownIds removes the guess. It is the set of identifiers the caller can
 * actually speak about — every item it has ever seen, retracted ones included.
 * An identifier outside it is not reported at all, in either direction: the
 * decision is neither stale nor confirmed current, and `assessStaleness()` in
 * `evidenceRegistry.js` reports it as unassessable by name.
 *
 * @param {Array} currentEvidence the evidence set as it now stands
 * @param {object} [opts]
 * @param {number} [opts.limit] how many recent ledger records to consider
 * @param {Set<string>} [opts.knownIds] identifiers the caller can speak about;
 *   omit only when `currentEvidence` is genuinely the complete set
 */
export function findStaleDecisions(currentEvidence = [], { limit = 1000, knownIds = null } = {}) {
    const current = new Map(currentEvidence.map((e) => [e.id, e.fingerprint ?? evidenceFingerprint(e)]));

    const stale = [];
    for (const row of listDecisions({ limit })) {
        const refs = row?.payload?.evidence;
        if (!Array.isArray(refs) || refs.length === 0) continue;

        const drifted = [];
        for (const ref of refs) {
            if (!ref?.fingerprint) continue; // recorded before fingerprints existed
            // An identifier the caller has never seen is not evidence of
            // anything. Skipping it is what keeps "cannot say" out of the stale
            // list; `assessStaleness` counts it as unassessable instead.
            if (knownIds && !knownIds.has(ref.id)) continue;
            if (!current.has(ref.id)) {
                drifted.push({ id: ref.id, label: ref.label, reason: 'retracted' });
            } else if (current.get(ref.id) !== ref.fingerprint) {
                drifted.push({ id: ref.id, label: ref.label, reason: 'changed' });
            }
        }

        if (drifted.length) {
            stale.push({
                ledgerId: row.id,
                decisionId: row.payload.decisionId ?? null,
                drifted,
                // Stated rather than implied. A stale decision is not a wrong
                // decision; it is one whose basis no longer holds, and which
                // therefore cannot be cited as current until re-evaluated.
                reason:
                    `This decision was formed on evidence that has since ${drifted.map((d) => d.reason).join(' and ')}: ` +
                    `${drifted.map((d) => d.id).join(', ')}. It is not invalid — it is no longer current, and must be ` +
                    `re-evaluated before it is relied on.`,
            });
        }
    }
    return stale;
}

/**
 * Form a new decision from changed evidence, superseding an earlier one.
 *
 * Throws when nothing has changed. That refusal is the point of the function: a
 * re-run against identical evidence produces a second record, a second timestamp
 * and an appearance of diligence that nothing supports. If the intent really is
 * to re-ask the same question of the same facts, that is a new decision, not a
 * revision, and `createDecision` is right there.
 */
export function reviseDecision({
    prior,
    evidence,
    request = null,
    proposedAction = null,
    target = null,
} = {}) {
    if (!prior?.id) throw new Error('A revision requires the decision it supersedes.');

    const revised = createDecision({
        request: request ?? prior.request,
        proposedAction: proposedAction ?? prior.proposedAction,
        target: target ?? prior.target,
        requestedBy: prior.requestedBy,
        evidence,
    });

    const delta = diffEvidence(prior.evidence, revised.evidence);
    if (!delta.material) {
        throw new Error(
            `Nothing has changed since ${prior.id}: the evidence set is identical. Re-running a decision ` +
                `against the same facts produces another answer, not a re-evaluation. If the question itself ` +
                `has changed, open a new decision rather than a revision.`,
        );
    }

    revised.supersedes = prior.id;
    revised.evidenceDelta = delta;
    return revised;
}

/**
 * Did the revision actually respond to what changed?
 *
 * ── THE CHECK THAT MATTERS ──────────────────────────────────────────────────
 *
 * A revision that never mentions the new telemetry has appended a timestamp to
 * the old conclusion. This reuses the Phase 1 fidelity machinery to ask a much
 * narrower question than fidelity does in general: **of the evidence items that
 * moved, which does the revised record reference?**
 *
 * Two further signals, both deterministic:
 *
 *   - `identicalRecord` — the revised text is byte-identical to the prior text.
 *     Different evidence, same answer, character for character. There is no
 *     reading of that which is a re-evaluation.
 *   - `ignoredChanges` — evidence moved and the record does not mention it.
 *
 * What this does NOT do is require the DECISION to change. "Still recommended
 * against, and here is why the new telemetry does not alter that" is a perfectly
 * good re-evaluation, and demanding a different verdict would train the system to
 * flip its answer to satisfy a checker. The requirement is engagement with the
 * change, not a change of mind.
 */
export function assessRevision(revised, revisedText, priorText = null) {
    const delta = revised.evidenceDelta;
    if (!delta) {
        throw new Error('assessRevision expects a decision produced by reviseDecision().');
    }

    const moved = [...delta.changed.map((c) => c.id), ...delta.added.map((a) => a.id)];
    const fidelity = assessEvidenceFidelity(revised, revisedText);
    const referenced = new Set(fidelity.evidence.filter((e) => e.referenced).map((e) => e.id));

    const engagedWith = moved.filter((id) => referenced.has(id));
    const ignoredChanges = moved.filter((id) => !referenced.has(id));

    const identicalRecord =
        typeof priorText === 'string' && String(revisedText ?? '').trim() === priorText.trim();

    return {
        supersedes: revised.supersedes,
        evidenceDelta: delta,
        movedItems: moved,
        engagedWith,
        ignoredChanges,
        // A retracted item cannot be referenced, so it is reported separately
        // rather than counted as ignored — it is the record's silence about a
        // fact that has gone, which a reader should judge, not a checker.
        retracted: delta.removed.map((r) => r.id),
        identicalRecord,
        responsive: !identicalRecord && ignoredChanges.length === 0 && moved.length > 0,
        fidelity,
        summary: summariseRevision({ delta, engagedWith, ignoredChanges, identicalRecord, moved }),
        advisory: true,
    };
}

function summariseRevision({ delta, engagedWith, ignoredChanges, identicalRecord, moved }) {
    const parts = [
        `${delta.changed.length} evidence item(s) changed, ${delta.added.length} added, ` +
            `${delta.removed.length} retracted, ${delta.unchanged.length} unchanged`,
    ];

    if (identicalRecord) {
        parts.push(
            'the revised record is byte-identical to the record it supersedes — different evidence produced ' +
                'the same text, which is an append rather than a re-evaluation',
        );
    } else if (ignoredChanges.length) {
        parts.push(
            `the revised record does not reference ${ignoredChanges.join(', ')}, so the evidence that moved ` +
                `was not engaged with`,
        );
    } else if (moved.length) {
        parts.push(`the revised record references all ${engagedWith.length} item(s) that moved`);
    }

    return (
        parts.join('; ') +
        '. These are counts derived from the two records and the two evidence sets, not a judgement about ' +
        'whether the new decision is right. A responsive revision may reach the same conclusion — what it ' +
        'may not do is fail to engage with what changed.'
    );
}
