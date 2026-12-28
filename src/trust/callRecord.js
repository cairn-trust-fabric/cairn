/**
 * src/trust/callRecord.js
 * ------------------------
 * What happened to a tool call AFTER the gate allowed it, in the hash chain.
 *
 * ── THE DEFECT THIS CLOSES (found 2026-12-28) ───────────────────────────────
 *
 * The gate writes its record before a person is asked and before the tool runs,
 * with outcome EXECUTED. If the person then declined, the tamper-evident ledger
 * still said EXECUTED, and nothing in it ever said otherwise. Their answer went
 * to `audit.jsonl`, which is not chained and can be edited without trace. So the
 * two facts an incident review asks for first, who approved it and whether it
 * ran, were the two the evidence could not support.
 *
 * Now a call is up to three linked records: the gate's, one per answer from a
 * person, and one outcome. The later ones carry `gateRecord`, the id of the
 * first.
 *
 * ── WHY THE GATE'S OWN RECORD IS LEFT AS IT IS ──────────────────────────────
 *
 * EXECUTED there means "the gate let it through". Renaming it would split every
 * reader, and every exported bundle, at a version boundary. The outcome record
 * is the one that says what happened.
 *
 * ── `tool`, NOT `toolName` ──────────────────────────────────────────────────
 *
 * Policy replay, turn decisions and cost disclosure recognise a gate decision by
 * `payload.toolName`. These records are not gate decisions, and must not be
 * replayed or counted as calls a second time.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

export const CALL_OUTCOME = Object.freeze({
    /** The tool ran to the end and returned. Not a claim that it did what was wanted. */
    RETURNED: 'RETURNED',
    /** It threw. */
    FAILED: 'FAILED',
    /** A person declined, or nobody could be asked. */
    DECLINED: 'DECLINED',
    /** Refused after the gate, by a later check. */
    NOT_RUN: 'NOT_RUN',
});

export const RECORD_KIND = Object.freeze({
    HUMAN_DECISION: 'human-decision',
    CALL_OUTCOME: 'call-outcome',
    INBOUND_REFUSAL: 'inbound-refusal',
});

const calls = new AsyncLocalStorage();

/** The call being dispatched in this async context, or null. */
export const currentCall = () => calls.getStore() ?? null;

/**
 * Append without letting the record change what it records. A ledger that cannot
 * be written is reported loudly, as the gate reports it, and not swallowed.
 */
async function append(record) {
    try {
        const { appendDecision } = await import('./ledgerStore.js');
        return appendDecision(record);
    } catch (e) {
        console.error('[LEDGER] A call record could not be written:', e.message);
        return null;
    }
}

const HOW = {
    user: null,
    timeout: 'nobody answered within five minutes',
    no_channel: 'there was no way to ask anybody',
    no_listener: 'nobody had the console open to be asked',
    unrecognised_decision: 'the answer that arrived was not one CAIRN recognises',
};

/**
 * Record what a person answered, or that there was no answer.
 *
 * The person is the account CAIRN runs as, or the signed-in one where single
 * sign-on is in use. Nothing here proves who was at the keyboard.
 */
export async function recordHumanDecision({
    toolName,
    decision,
    how = 'user',
    sessionId = null,
    requestId = null,
}) {
    const call = currentCall();
    if (call && decision === 'deny') call.declined = true;
    const byPerson = how === 'user';
    let actor = 'cairn:approvals';
    let actorSubject = null;
    if (byPerson) {
        try {
            const { resolveIdentity } = await import('./governanceGate.js');
            const { actorForIdentity, subjectForIdentity } = await import('./actorSubject.js');
            const identity = await resolveIdentity({ sessionId });
            actor = actorForIdentity(identity);
            actorSubject = subjectForIdentity(identity);
        } catch (e) {
            // The answer still has to be recorded. An unknown person is said to be unknown.
            console.error('[LEDGER] Could not establish who answered:', e.message);
            actor = 'unattributed';
        }
    }
    const allowed = decision !== 'deny';
    return append({
        traceId: sessionId,
        actor,
        decision: `${allowed ? 'APPROVED' : 'DECLINED'} ${toolName}`,
        outcome: allowed ? 'APPROVED' : 'DECLINED',
        reasoning: byPerson
            ? `A person ${allowed ? 'approved' : 'declined'} this call${decision === 'approve_always' ? ', and approved this tool from now on' : ''}.`
            : `Not run, because ${HOW[how] ?? how}.`,
        payload: {
            kind: RECORD_KIND.HUMAN_DECISION,
            tool: toolName,
            answer: decision,
            how,
            requestId,
            gateRecord: call?.gateRecord ?? null,
            actorSubject,
        },
    });
}

/** A check after the gate refused the call that is running in this context. */
export function noteNotRun(reason) {
    const call = currentCall();
    if (call) call.notRun = reason;
}

/** Where the running call was carried out, when it was not the host. */
export function noteRanIn(method) {
    const call = currentCall();
    if (call) call.ranIn = method;
}

async function recordOutcome({
    tool,
    sessionId,
    gateRecord,
    outcome,
    reasoning,
    startedAt,
    output,
    ranIn = null,
    error = null,
}) {
    const text = typeof output === 'string' ? output : output === undefined ? null : JSON.stringify(output);
    return append({
        traceId: sessionId,
        actor: 'cairn:dispatch',
        decision: `RESULT ${tool}`,
        outcome,
        reasoning,
        payload: {
            kind: RECORD_KIND.CALL_OUTCOME,
            tool,
            gateRecord,
            durationMs: startedAt === null ? null : Math.round(performance.now() - startedAt),
            // A digest and a length. The output itself may hold anything the tool read.
            outputDigest: text == null ? null : createHash('sha256').update(text, 'utf8').digest('hex'),
            outputChars: text == null ? null : text.length,
            // The sandbox it ran in. Null says only that no sandbox was reported.
            ranIn,
            errorName: error?.name ?? null,
        },
    });
}

/** Refused before dispatch, by a check that is not the gate. */
export const recordNotRun = ({ tool, sessionId, gateRecord, reason }) =>
    recordOutcome({
        tool,
        sessionId,
        gateRecord,
        outcome: CALL_OUTCOME.NOT_RUN,
        reasoning: reason,
        startedAt: null,
    });

/** Run one allowed call and record how it ended. Returns or throws exactly what `run` does. */
export async function withCallRecord({ tool, sessionId, gateRecord, client = null }, run) {
    const call = { gateRecord, client, declined: false, notRun: null, ranIn: null };
    const startedAt = performance.now();
    const base = { tool, sessionId, gateRecord, startedAt };
    let result;
    try {
        result = await calls.run(call, run);
    } catch (e) {
        await recordOutcome({
            ...base,
            outcome: CALL_OUTCOME.FAILED,
            // The type and not the message, which can quote file contents or a credential.
            reasoning: `The tool stopped with an error (${e?.name ?? 'unknown'}).`,
            error: e,
        });
        throw e;
    }
    const [outcome, reasoning] = call.notRun
        ? [CALL_OUTCOME.NOT_RUN, call.notRun]
        : call.declined
          ? [CALL_OUTCOME.DECLINED, 'Approval was not given.']
          : [
                CALL_OUTCOME.RETURNED,
                `The tool ran${call.ranIn ? ` in a sandbox (${call.ranIn})` : ''} and returned. That is not a statement that it did what was wanted.`,
            ];
    await recordOutcome({ ...base, outcome, reasoning, output: result, ranIn: call.ranIn });
    return result;
}

// ── An agent turned away at the door ────────────────────────────────────────

/**
 * Anything on this machine can reach the gateway, so a caller must not be able to
 * fill the ledger by being refused. The same refusal is recorded once a minute
 * with a count of the repeats, and at most `REFUSALS_PER_MINUTE` different ones.
 */
const REFUSALS_PER_MINUTE = 30;
let refusalWindow = { start: 0, seen: new Map(), overflow: 0 };

export function clearRefusalWindow() {
    refusalWindow = { start: 0, seen: new Map(), overflow: 0 };
}

export async function recordInboundRefusal({ clientName, tool, reason }, now = Date.now()) {
    const claimed = String(clientName ?? 'unnamed').slice(0, 80);
    const wanted = String(tool ?? '').slice(0, 80);
    let carried = null;
    if (now - refusalWindow.start >= 60_000) {
        carried = refusalWindow;
        refusalWindow = { start: now, seen: new Map(), overflow: 0 };
    }
    const key = JSON.stringify([claimed, wanted, reason]);
    const repeats = refusalWindow.seen.get(key);
    if (repeats !== undefined) {
        refusalWindow.seen.set(key, repeats + 1);
        return null;
    }
    if (refusalWindow.seen.size >= REFUSALS_PER_MINUTE) {
        refusalWindow.overflow += 1;
        return null;
    }
    refusalWindow.seen.set(key, 0);
    const unrecorded = carried ? [...carried.seen.values()].reduce((a, b) => a + b, 0) + carried.overflow : 0;
    return append({
        actor: `client:${claimed}`,
        decision: `TURNED AWAY ${wanted}`,
        outcome: 'REJECTED',
        reasoning:
            reason +
            (unrecorded
                ? ` ${unrecorded} other refused attempt(s) in the minute this last happened were counted and not recorded one by one.`
                : ''),
        payload: {
            kind: RECORD_KIND.INBOUND_REFUSAL,
            tool: wanted,
            // What the caller called itself. It was refused, so nothing vouches for the name.
            client: { name: claimed, verified: false },
            unrecordedBefore: unrecorded,
        },
    });
}
