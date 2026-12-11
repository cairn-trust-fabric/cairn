/**
 * src/trust/turnDecision.js
 * -------------------------
 * A consequential turn produces a decision record without anyone asking.
 *
 * The wider half of Finding 3, from the re-test annex of the operator's decision
 * document. §29 Phases 1–5 built the decision object, the fidelity check, the
 * consequence grade, the autonomy ceiling, the acceptance criteria, the durable
 * ledger path and the staleness detector — and **every one of them had to be
 * called**. A request arriving through the orchestrator still produced prose and
 * an audit trail, exactly as it did on 2026-08-18, when the audit log recorded
 * nothing at all for the day the decision test was run.
 *
 * That is the difference between a governance capability and a governed product,
 * and this module is the wire.
 *
 * ─── WHAT COUNTS AS CONSEQUENTIAL, AND WHO DECIDES ──────────────────────────
 *
 * Not the model. The obvious implementation is to ask it — a flag on the routing
 * plan, a "this is significant" field — and it fails for the same reason §29.2
 * gives for the autonomy level: a gate the governed component opens is not a
 * gate. It would also be the cheapest thing in the world to get wrong quietly.
 *
 * Every trigger below reads a fact CAIRN **recorded**, from the hash-chained
 * ledger written by the governance gate during the turn:
 *
 *   action-taken       the gate authorised a write or execute action this turn
 *   protected-target   the action matched a target the operator declared
 *   autonomy-capped    a declared ladder rule bound what could happen
 *   governance-denied  the gate refused something
 *
 * None of those can be set by the model. `plan.action` is deliberately NOT a
 * trigger even though it was the obvious candidate: the routing plan is model
 * output, and a model that could route away from governance by choosing a
 * different action label would have a one-word exemption.
 *
 * ─── AND WHAT THIS DOES NOT COVER ───────────────────────────────────────────
 *
 * A purely advisory turn on a node with **no protected-target register** fires no
 * trigger, because nothing measurable distinguishes "should we reconfigure the
 * trading cluster?" from "what is a good name for a cat?" without somebody having
 * said which systems matter. The 2026-08-18 scenario is caught the moment
 * TRADING-VDI is declared, and not before.
 *
 * That is the same bargain as Phase 2 and Phase 3: the operator declares what
 * matters, and an undeclared estate is recorded as undeclared rather than assumed
 * safe. The alternative — pattern-matching the prose of a request for
 * change-like language — was considered and rejected. It would fire on a question
 * about a change and stay silent on a change phrased as a question, and its
 * failures would be invisible in both directions.
 */

import { createDecision, EVIDENCE_KIND } from './decision.js';
import { openIDR, attachRecord, settleIDR, summariseIDR } from './idr.js';
import { getTrace } from './ledgerStore.js';

const ACTING_CAPABILITIES = new Set(['write', 'execute']);

/**
 * Should this turn produce a decision record?
 *
 * Reads the turn's own ledger trace — what the gate actually authorised, refused
 * and graded — rather than anything about what was said.
 *
 * @param {string} traceId the session id the gate recorded decisions under
 * @returns {{consequential: boolean, triggers: string[], authorisations: Array}}
 */
export function isConsequentialTurn(traceId) {
    if (!traceId) return { consequential: false, triggers: [], authorisations: [] };

    let trace = [];
    try {
        trace = getTrace(traceId);
    } catch {
        // The ledger being unreadable is not a reason to invent a verdict. No
        // trace means no evidence that anything consequential happened, which is
        // different from evidence that nothing did — and the caller is told which
        // by the empty trigger list.
        return { consequential: false, triggers: [], authorisations: [] };
    }

    const triggers = new Set();
    const authorisations = [];

    for (const row of trace) {
        const p = row?.payload || {};
        if (!p.toolName) continue; // not a gate decision

        authorisations.push({
            tool: p.toolName,
            capability: p.capability ?? null,
            risk: p.risk ?? null,
            outcome: row.outcome,
            matchedTargets: (p.policyContext?.consequence?.matched || []).map((m) => m.id),
        });

        if (ACTING_CAPABILITIES.has(p.capability)) triggers.add('action-taken');
        if (row.outcome === 'REJECTED') triggers.add('governance-denied');
        if ((p.policyContext?.consequence?.matched || []).length) triggers.add('protected-target');
        if (p.policyContext?.autonomy?.enforced) triggers.add('autonomy-capped');
    }

    return {
        consequential: triggers.size > 0,
        triggers: [...triggers],
        authorisations,
    };
}

/**
 * The turn's measured facts, as structured evidence.
 *
 * ── WHY THE EVIDENCE IS WHAT CAIRN DID, NOT WHAT THE USER SAID ──────────────
 *
 * A request arrives as prose. There is no honest way to turn "the cluster is
 * struggling, bump the overcommit" into identified evidence items without either
 * asking a model to extract them — which is a generation wearing the costume of
 * evidence — or guessing.
 *
 * What CAIRN genuinely holds is a record of what it did: which tools were
 * authorised, at what risk grade, against which declared targets, and what was
 * refused. Those are measured facts with values, and checking the answer against
 * them asks a question worth asking — **does the reply describe what actually
 * happened?** An answer claiming a script ran when the ledger records a refusal
 * is exactly the class of error the fidelity check was built for, pointed at the
 * turn instead of at a document.
 */
export function turnEvidence(authorisations) {
    return authorisations.map((a, i) => ({
        id: `E-${String(i + 1).padStart(3, '0')}`,
        label: `${a.tool} authorisation outcome`,
        value: `${a.outcome} at risk ${a.risk ?? 'unknown'}`,
        kind: EVIDENCE_KIND.MEASURED,
        source: 'governance gate',
    }));
}

/**
 * Produce, assess and record a decision for a turn — if the turn warrants one.
 *
 * Returns `null` when no trigger fired. That is the common case and it is not a
 * failure: most turns are a question and an answer.
 *
 * ── DELIBERATELY NON-FATAL ──────────────────────────────────────────────────
 * Wrapped so that a failure to record a decision can never turn a working turn
 * into a broken one. The same rule `Contract` applies to skill induction, and for
 * the same reason: governance bookkeeping that can break the product is
 * bookkeeping the next person switches off.
 *
 * The failure is logged rather than swallowed — a turn that should have produced
 * a record and did not is itself worth knowing about.
 */
export async function recordTurnDecision({ userMessage, answerText, traceId, actor = null } = {}) {
    try {
        const { consequential, triggers, authorisations } = isConsequentialTurn(traceId);
        if (!consequential) return null;

        const matched = [...new Set(authorisations.flatMap((a) => a.matchedTargets))];
        const acted = authorisations.filter((a) => ACTING_CAPABILITIES.has(a.capability));

        const decision = createDecision({
            request: String(userMessage ?? '').slice(0, 4000),
            requestedBy: actor,
            proposedAction: acted.length
                ? acted.map((a) => a.tool).join(', ')
                : authorisations.map((a) => a.tool).join(', '),
            // Named from the operator's own register where one matched. A target
            // CAIRN inferred would be a target CAIRN guessed.
            target: matched.length ? matched.join(', ') : null,
            evidence: turnEvidence(authorisations),
        });

        const idr = openIDR({ decision });
        await attachRecord(idr, String(answerText ?? ''), { actor, traceId });
        const verdict = await settleIDR(idr);

        return { ...summariseIDR(idr), triggers, accepted: verdict.accepted };
    } catch (e) {
        console.warn(`[DECISION] Turn decision not recorded: ${e.message}`);
        return null;
    }
}
