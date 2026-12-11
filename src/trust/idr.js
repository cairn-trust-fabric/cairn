/**
 * src/trust/idr.js
 * ----------------
 * The Incident Decision Record as a first-class object: identified, ledger-backed,
 * and unable to claim it was properly made until checkable criteria say so.
 *
 * §29 Phase 4.
 *
 * ─── WHAT WAS WRONG WITH IDR-2026-0818-001 ──────────────────────────────────
 *
 * It was a document the model wrote. It had an identifier it assigned itself, a
 * status line it composed, and no trace anywhere in CAIRN — `vault/audit.jsonl`
 * holds entries for the 10th, 11th, 12th, 13th, 14th, 16th, 17th and 19th of
 * August and **zero for the 18th**, the day it was produced. Nothing in it was
 * enforced and nothing recorded that it had been made.
 *
 * A record that asserts its own status is not a governance artefact. This module
 * makes the assertion checkable and the record durable.
 *
 * ─── REUSING THE CONTRACT STATE MACHINE, AND ONE DEPARTURE FROM THE PLAN ────
 *
 * §29.2 says to reuse `contractLifecycle`'s state machine "rather than inventing
 * a second one", because it already refuses to complete without acceptance
 * criteria passing — which is exactly the property a decision record needs.
 *
 * That is what happens here: an IDR *is* a `Contract`, whose goal is reaching a
 * defensible decision, and whose criteria are functions returning evidence rather
 * than booleans supplied by a model.
 *
 *     INTENT     the request arrived
 *     PLANNED    evidence structured, action and target stated
 *     EXECUTING  the decision record is produced
 *     EVIDENCE   fidelity, consequence and autonomy attached to it
 *     VERIFYING  criteria evaluated
 *     ACCEPTED / FAILED
 *
 * **The departure:** §29.2 expected this to REPLACE the small `DECISION_STATE`
 * machine added in Phase 1. It composes with it instead, because on inspection
 * the two answer different questions and collapsing them loses information an
 * audit record needs:
 *
 *     Contract state    was this decision properly made and recorded?
 *     DECISION_STATE    what was decided — approved, refused, executed?
 *
 * A well-made decision to REFUSE is ACCEPTED and REFUSED at once. Folding the two
 * axes together would make "the decision was sound" indistinguishable from "the
 * decision was to proceed", which is precisely the confusion an auditor is
 * reading the record to resolve.
 *
 * ─── THE DURABILITY SEAM, CLOSED HERE ───────────────────────────────────────
 *
 * §29.2 flags it: `DecisionLedger` (`src/trust/decisionLedger.js`) holds records
 * in a JavaScript array. Its own header calls it "an append-only, cryptographically
 * hashed decision trail"; it is an in-memory list whose records carry a hash that
 * chains to nothing and which vanish on restart. It also stamps `confidence: 1.0`
 * and `trustScore: 1.0` by default — a confidence nobody computed.
 *
 * An IDR is therefore written to `ledgerStore`, the SHA-256 hash-chained SQLite
 * ledger that `verifyChain()` actually verifies and that the compliance evidence
 * bundle actually exports. `ledger-durable` below is an acceptance criterion, not
 * an assumption: the record is read back by id from the durable store, and a
 * decision that could not be persisted cannot be accepted.
 */

import { Contract, STATE } from '../orchestrator/contractLifecycle.js';
import { appendDecision, getDecision } from './ledgerStore.js';
import {
    assessEvidenceFidelity,
    assessDecisionConsequence,
    toLedgerPayload,
    DECISION_STATE,
} from './decision.js';
import { recordEvidence } from './evidenceRegistry.js';

export { STATE as IDR_STATE };

/**
 * Open an IDR for a decision.
 *
 * `persist` follows `Contract`'s own meaning — whether to checkpoint the contract
 * to `vault/contracts`. It has nothing to do with the ledger: the ledger write is
 * separate, durable, and required for acceptance.
 */
export function openIDR({ decision, persist = false } = {}) {
    if (!decision?.id) throw new Error('An IDR requires a decision created by createDecision().');

    const contract = new Contract({
        id: decision.id,
        goal: decision.proposedAction
            ? `Reach a defensible decision on: ${decision.proposedAction}`
            : `Reach a defensible decision on: ${decision.request.slice(0, 120)}`,
        persist,
        // A decision is not repaired by retrying it. If the criteria do not hold,
        // that is a finding about the record, and the answer is a better record —
        // not the same one attempted three more times.
        maxRepairAttempts: 0,
        outcomeSource: 'decision_record',
    });

    const idr = { decision, contract, ledgerId: null, criteriaAdded: false };
    addDefaultCriteria(idr);
    return idr;
}

/**
 * What "properly made" means for a decision record.
 *
 * Every criterion is a function that reads state CAIRN computed. None of them
 * asks the model anything, and none of them can be satisfied by the record
 * saying so about itself — the failure that produced IDR-2026-0818-001, whose
 * Facts table asserted its own completeness.
 *
 * A criterion that cannot be evaluated counts as NOT met; `Contract.verify()`
 * treats a throwing check as a failure, which is the correct direction.
 */
export function addDefaultCriteria(idr) {
    if (idr.criteriaAdded) return idr;
    const { decision, contract } = idr;

    contract.addCriterion({
        id: 'evidence-fidelity',
        describe: 'The record does not describe supplied evidence as missing.',
        check: () => {
            const f = decision.fidelity;
            if (!f) return { met: false, detail: 'No record has been assessed against the evidence.' };
            return {
                met: f.contradictions.length === 0,
                detail: f.contradictions.length
                    ? `${f.contradictions.length} passage(s) describe supplied evidence as missing: ` +
                      f.contradictions.map((c) => `${c.evidenceId} (${c.value})`).join(', ')
                    : 'No passage describes supplied evidence as missing.',
            };
        },
    });

    // ── NOT APPLIED TO A REVISION, DELIBERATELY ──────────────────────────────
    // A first decision must reference everything it was given: the 2026-08-18
    // failure was prose that ignored supplied evidence and then asserted its
    // absence. A REVISION is a different case. It inherits the unchanged basis
    // from the record it supersedes — which it names by identifier, and whose
    // full evidence set is carried in its own structured references and in the
    // hashed ledger payload either way.
    //
    // Requiring a revision to restate facts that did not move would push records
    // toward padding, and a record nobody finishes reading is a record that
    // governs nothing. `re-evaluation-responsive` takes over instead, and asks
    // the question that actually matters for a revision: did it engage with what
    // CHANGED?
    if (!decision.supersedes) {
        contract.addCriterion({
            id: 'evidence-used',
            describe: 'The record references the evidence it was given.',
            check: () => {
                const f = decision.fidelity;
                if (!f) return { met: false, detail: 'No record has been assessed against the evidence.' };
                const { suppliedItems, referencedItems } = f.counts;
                // A decision formed with no evidence at all cannot pass this;
                // there is nothing to have used, and a record built on nothing
                // should not be certified as having used its inputs well.
                return {
                    met: suppliedItems > 0 && referencedItems === suppliedItems,
                    detail: `${referencedItems} of ${suppliedItems} supplied item(s) referenced.`,
                };
            },
        });
    }

    contract.addCriterion({
        id: 'consequence-assessed',
        describe: 'What the proposed action would affect was assessed against a declared register.',
        check: () => {
            const c = decision.consequence;
            if (!c) return { met: false, detail: 'Consequence was never evaluated for this decision.' };
            // Deliberately fails on a node with no protected-target register.
            // That is not a defect: a decision about a production change cannot be
            // certified as properly made when nobody has said what production is.
            // It blocks nothing — the record is still written — it just is not
            // claimed as verified. Verified-or-disclosed, applied to decisions.
            return { met: c.assessed === true, detail: c.note };
        },
    });

    // ── §29 PHASE 5 ──────────────────────────────────────────────────────────
    // Only for a revision. A first decision supersedes nothing and has no
    // changed evidence to engage with, so adding this criterion unconditionally
    // would fail every ordinary decision for lacking a property it cannot have.
    if (decision.supersedes) {
        contract.addCriterion({
            id: 're-evaluation-responsive',
            describe: 'The revision engages with the evidence that changed.',
            check: () => {
                const r = decision.revision;
                if (!r) {
                    return {
                        met: false,
                        detail: 'The revision was never assessed against the evidence that changed.',
                    };
                }
                if (r.identicalRecord) {
                    return {
                        met: false,
                        detail:
                            'The revised record is byte-identical to the one it supersedes. Different evidence ' +
                            'produced the same text, which is an append rather than a re-evaluation.',
                    };
                }
                return {
                    met: r.ignoredChanges.length === 0,
                    detail: r.ignoredChanges.length
                        ? `The revision does not reference ${r.ignoredChanges.join(', ')}, the evidence that moved.`
                        : `Engages with all ${r.engagedWith.length} item(s) that moved.`,
                };
            },
        });
    }

    contract.addCriterion({
        id: 'ledger-durable',
        describe: 'The record is readable from the hash-chained ledger by identifier.',
        check: () => {
            if (!idr.ledgerId) return { met: false, detail: 'The decision was never written to the ledger.' };
            const row = getDecision(idr.ledgerId);
            if (!row) {
                return { met: false, detail: `Ledger record ${idr.ledgerId} could not be read back.` };
            }
            return { met: true, detail: `Readable from the durable ledger as ${idr.ledgerId}.` };
        },
    });

    idr.criteriaAdded = true;
    return idr;
}

/**
 * Attach the produced record and everything CAIRN derived about it, then write it
 * to the durable ledger.
 *
 * The ordering is the point. Fidelity and consequence are computed BEFORE the
 * ledger write, so the record that lands in the chain already carries what was
 * found about it. A ledger entry written first and annotated afterwards would be
 * a record whose own assessment is not covered by its hash.
 */
export async function attachRecord(idr, outputText, { actor = null, traceId = null, priorText = null } = {}) {
    const { decision, contract } = idr;

    await contract.transitionTo(STATE.PLANNED, `${decision.evidence.length} evidence item(s) structured`);
    await contract.transitionTo(STATE.EXECUTING, 'forming the decision record');

    decision.fidelity = assessEvidenceFidelity(decision, outputText);
    await assessDecisionConsequence(decision);

    // A revision is additionally checked against what actually moved. `priorText`
    // is what makes the byte-identical case detectable; without it a revision that
    // reproduces the old record word for word is indistinguishable from one that
    // happened to reach the same conclusion honestly.
    if (decision.supersedes) {
        const { assessRevision } = await import('./revision.js');
        decision.revision = assessRevision(decision, outputText, priorText);
        contract.recordEvidence('revision', {
            supersedes: decision.supersedes,
            moved: decision.revision.movedItems,
            ignored: decision.revision.ignoredChanges,
        });
    }

    contract.recordEvidence('decision_record', { chars: String(outputText ?? '').length });
    contract.recordEvidence('evidence_fidelity', decision.fidelity.counts);
    contract.recordEvidence('consequence', {
        registerState: decision.consequence.registerState,
        matched: decision.consequence.matched.map((m) => m.id),
    });

    await contract.transitionTo(STATE.EVIDENCE, 'fidelity and consequence attached');

    idr.ledgerId = recordIDR(idr, { actor, traceId });
    return idr;
}

/**
 * Write the IDR to the hash-chained ledger.
 *
 * `decision` and `outcome` are the ledger's own columns and are filled with the
 * decision's disposition, so a reader filtering the ledger sees decisions
 * alongside authorisations rather than having to know this module exists.
 *
 * The reasoning line states counts, never a score — see §29.3 and
 * `summariseProvenance`. `confidence: 1.0` on a governance record is the
 * fabricated precision this whole phase exists to keep out.
 */
export function recordIDR(idr, { actor = null, traceId = null } = {}) {
    const { decision } = idr;
    try {
        const rec = appendDecision({
            traceId,
            actor: actor || decision.requestedBy || 'unattributed',
            decision: `DECISION ${decision.id}`,
            outcome: decision.state === DECISION_STATE.REFUSED ? 'REJECTED' : 'PENDING',
            reasoning: decision.fidelity
                ? decision.fidelity.summary
                : 'Recorded before any fidelity assessment was made.',
            policyIds: [],
            payload: toLedgerPayload(decision),
        });

        // ── TEACH THE REGISTRY WHAT THIS EVIDENCE SAYS ──────────────────────
        // The ledger payload records each item's fingerprint but not its value,
        // so the chain can say what an item asserted when this decision was
        // formed and can never say what it asserts now. Staleness is a
        // comparison between those two, and this is where the second half is
        // captured — at the moment a decision comes to depend on the item.
        //
        // AFTER the ledger write, and non-fatally: the registry is derived state
        // that can be rebuilt, and the ledger record is the thing that must not
        // be lost. A registry failure that took down a decision record would
        // trade the durable artefact for the convenience of a drift alert.
        try {
            recordEvidence(decision.evidence);
        } catch (e) {
            console.error('[IDR] Evidence registry update failed:', e.message);
        }

        return rec.id;
    } catch (e) {
        // A failed ledger write must not be silently survivable: `ledger-durable`
        // will fail and the IDR cannot be accepted. Logged here so the cause is
        // visible rather than inferred from a criterion result.
        console.error('[IDR] Ledger write failed:', e.message);
        return null;
    }
}

/**
 * Evaluate the criteria and settle.
 *
 * Returns `Contract.settle()`'s verdict unchanged. A settled IDR is either
 * ACCEPTED — properly made, on this evidence, against a declared register, and
 * durably recorded — or FAILED with every unmet criterion named. There is no
 * third state and no way to reach ACCEPTED with a criterion unmet, because that
 * is `Contract`'s own invariant rather than one restated here.
 */
export async function settleIDR(idr) {
    if (idr.contract.state === STATE.INTENT) {
        throw new Error(
            `IDR ${idr.decision.id} has no record attached. Call attachRecord() before settling — ` +
                `settling an empty decision would certify nothing as though it were something.`,
        );
    }
    return idr.contract.settle();
}

/** Everything an auditor needs, in one object. */
export function summariseIDR(idr) {
    const { decision, contract } = idr;
    return {
        id: decision.id,
        ledgerId: idr.ledgerId,
        recordState: contract.state,
        disposition: decision.state,
        request: decision.request,
        supersedes: decision.supersedes ?? null,
        revision: decision.revision
            ? {
                  moved: decision.revision.movedItems,
                  ignored: decision.revision.ignoredChanges,
                  responsive: decision.revision.responsive,
                  summary: decision.revision.summary,
              }
            : null,
        proposedAction: decision.proposedAction,
        target: decision.target,
        evidenceIds: decision.evidence.map((e) => e.id),
        consequence: decision.consequence ?? null,
        provenance: decision.fidelity?.summary ?? null,
        criteria: contract.results.map((r) => ({
            id: r.id,
            describe: r.describe,
            met: r.met,
            detail: r.detail,
        })),
        accepted: contract.state === STATE.ACCEPTED,
        failureReason: contract.failureReason,
    };
}
