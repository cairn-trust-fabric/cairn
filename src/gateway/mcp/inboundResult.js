// src/gateway/mcp/inboundResult.js
//
// ADR-0019 §3 — a refusal is a STRUCTURED result, not prose that looks like output.
//
// ── THE DEFECT THIS CLOSES ──────────────────────────────────────────────────
// The inbound gateway was already built and already correct about the thing that
// matters most: every served call terminates in `ToolRegistry.executeTool`, the one
// chokepoint (ADR-0019 §2). What it did not do was tell the caller APART a refusal
// from an answer.
//
// `executeTool` returns refusals as STRINGS with no exception thrown — that is
// deliberate and right for the orchestrator, which shows them to a person. But
// `/api/mcp/inbound/call` then wraps that string in `{ result }` and answers HTTP
// 200, and `bin/cairn-mcp.js` returns it as ordinary `content` with no `isError`.
//
// So an external agent that asked for a denied tool received:
//
//     content: [{ type: 'text', text: 'GOVERNANCE BLOCK: ...' }]
//
// as a SUCCESSFUL tool result. A model reading that has no structural signal at
// all — it may summarise the refusal to the user as though it were the answer, or
// treat the block as data and carry on. Only an HTTP-level failure (403 from the
// client allow-list) was ever marked as an error.
//
// ── WHY THE CLASSIFICATION LIVES SERVER-SIDE ────────────────────────────────
// The proxy could pattern-match the string itself. It must not: the gate's own
// vocabulary would then exist in two processes, and the copy in `bin/` would go on
// matching an old wording long after someone improved the message here. A refusal
// silently reclassified as success is the failure this module exists to prevent, so
// its detection cannot be the thing that drifts.
//
// The server holds the gate's output and its decision record. It classifies; the
// proxy shapes.

import { isContractViolation, isReadOnlyTurnRefusal } from '../toolRegistry.js';

/**
 * Every refusal CAIRN can return from `executeTool`, and the code an agent sees.
 *
 * Ordered, and matched in order, because the prefixes are deliberately distinct —
 * see READ_ONLY_TURN_PREFIX's note on why it is NOT the contract prefix.
 */
const DENIALS = [
    { code: 'DENIAL_ARGUMENT_CONTRACT', match: (t) => isContractViolation(t) },
    { code: 'DENIAL_READ_ONLY_TURN', match: (t) => isReadOnlyTurnRefusal(t) },
    { code: 'DENIAL_APPROVAL_REFUSED', match: (t) => t.startsWith('SECURITY BLOCK') },
    { code: 'DENIAL_EGRESS', match: (t) => t.startsWith('EGRESS BLOCKED') },
    { code: 'DENIAL_BUDGET', match: (t) => t.startsWith('CLOUD BUDGET EXCEEDED') },
    { code: 'DENIAL_NO_SUCH_TOOL', match: (t) => t.startsWith('Tool not found') },
    // Availability, not authorisation, and the ONLY denial here that time
    // clears on its own. See RETRYABLE below.
    { code: 'DENIAL_RATE_LIMIT', match: (t) => t.startsWith('RATE LIMIT EXCEEDED') },
];

/**
 * Denials an agent SHOULD retry unchanged, after waiting.
 *
 * Everything else in DENIALS is permanent for the call that earned it: the gate
 * decided, and retrying spends the operator's attention on a decision already
 * made. A rate limit is the opposite — nothing was refused on its merits and the
 * condition resolves without anyone deciding anything.
 *
 * Keeping this as a SET rather than a flag on each entry is deliberate: the
 * default must be `not retryable`, so a denial added later without thinking about
 * it inherits the safe answer rather than the convenient one.
 */
const RETRYABLE = new Set(['DENIAL_RATE_LIMIT']);

export function isRetryableDenial(code) {
    return RETRYABLE.has(code);
}

// `GATE_CODE` lived here: a regex over the code line `formatDenial` emits, used to
// refine a prose-matched GOVERNANCE BLOCK into a specific denial. It is gone with
// the prose rule it refined — the note below is the authoritative source now, and
// a matcher kept "just in case" would be a second answer to a settled question.

/**
 * Did CAIRN refuse this, and under which rule?
 *
 * ── THE PROSE RULE FOR GOVERNANCE REFUSALS IS GONE ──────────────────────────
 *
 * It matched `startsWith('GOVERNANCE BLOCK')` on the result, and TOOL OUTPUT IS
 * ATTACKER-INFLUENCED: a file whose first line is that string makes a successful
 * call report as refused. Adversarial review 2026-09-04, MEDIUM — no capability
 * gained, but the record lies in the reassuring direction.
 *
 * A governance refusal is now established by `refusal`, the note its producer
 * left out of band (`src/trust/refusalNote.js`), which cannot be forged through
 * the channel the result travels on. The remaining prose rules match refusals
 * whose text the caller cannot influence — a rate limit, a missing tool — and
 * each is a statement about the CALL rather than about its output.
 *
 * @param {unknown} result whatever `executeTool` returned
 * @param {object} [context]
 * @param {object|null} [context.refusal] the drained note, when the caller has one
 */
export function classifyToolResult(result, { refusal = null } = {}) {
    // The note wins, and is checked first: it is the only evidence here that a
    // model cannot manufacture.
    if (refusal) {
        return { denied: true, code: refusal.code || 'DENIAL_POLICY' };
    }

    if (typeof result !== 'string') return { denied: false, code: null };
    for (const d of DENIALS) {
        if (d.match(result)) return { denied: true, code: d.code };
    }
    return { denied: false, code: null };
}

/**
 * The `_meta.cairn` block ADR-0019 §3 specifies.
 *
 * `overridable: false` is stated because it is TRUE. A governance denial cannot be
 * cleared by approving it, and an agent that retries behind an approval prompt is
 * spending the operator's attention on a decision already made. Saying so in the
 * result is what stops that retry loop existing.
 *
 * The reason is the gate's own wording, verbatim. Every refusal message in this
 * codebase was written to be read by the person it affects and to name the remedy;
 * a summary composed here would be a second wording of one decision, free to drift.
 */
export function buildDenialMeta({ code, tool, reason, decisionId = null, retryAfterMs = null }) {
    const retryable = isRetryableDenial(code);
    return {
        cairn: {
            denial: code,
            tool,
            decisionId,
            reasons: [String(reason ?? '').slice(0, 800)],
            // `overridable` answers "can an operator approval clear this", and for
            // every governance denial the answer is no. It was hardcoded `false`
            // until 2026-08-31, which was true of every denial that existed then.
            //
            // A rate limit needed a SECOND question answered, not the same one:
            // an approval does not clear it either, so `overridable` stays false —
            // but TIME clears it, and an agent told only `overridable: false` would
            // abandon work that would succeed seconds later. `retryable` and
            // `retryAfterMs` are that second answer, and they are absent rather
            // than `false`/`null` guesses on denials where retrying is futile.
            overridable: false,
            retryable,
            ...(retryable && retryAfterMs != null ? { retryAfterMs } : {}),
        },
    };
}
