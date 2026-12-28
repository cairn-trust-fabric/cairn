/**
 * src/trust/describeRecord.js
 * ----------------------------
 * One ledger record as a line a person can read.
 *
 * It adds nothing. Every field is taken from the record or is a plain name for a
 * value in it, and an outcome this does not know is shown as it was written: a
 * friendly guess on an audit surface is a small forgery.
 */

const RESULTS = {
    EXECUTED: ['Done', 'ok'],
    REJECTED: ['Refused', 'bad'],
    DENIED: ['Refused', 'bad'],
    PENDING: ['Awaiting a decision', 'warn'],
    FAILED: ['Failed', 'bad'],
    NOT_OBSERVED: ['Not observed', 'warn'],
    OBSERVING: ['Recording started', 'plain'],
    OBSERVED: ['Recording ended', 'plain'],
    REVERSED: ['Reversed', 'warn'],
    REFUSED: ['Refused', 'bad'],
    APPROVED: ['Approved', 'ok'],
    DECLINED: ['Declined', 'bad'],
    RETURNED: ['Ran', 'ok'],
    NOT_RUN: ['Did not run', 'warn'],
    RECORDED: ['Noted', 'plain'],
};

/**
 * A call as one line: the gate's record, and how it ended according to the
 * records that point back to it. With no outcome it stays "Allowed", because the
 * record does not say what happened next: either it is from before outcomes were
 * recorded, or CAIRN stopped before the call did.
 */
export function describeEntry({ record, after = [] }) {
    const line = describeRecord(record);
    const steps = after.map(describeRecord);
    const ended = after.findIndex((r) => r.payload?.kind === 'call-outcome');
    if (ended !== -1) {
        line.result = steps[ended].result;
        line.tone = steps[ended].tone;
        line.durationMs = steps[ended].durationMs;
    }
    line.outcomeKnown = ended !== -1 || line.result !== 'Allowed';
    line.steps = steps.map(({ id, time, what: _what, result, tone, who, why, hash }) => ({
        id,
        time,
        result,
        tone,
        who,
        why,
        hash,
    }));
    return line;
}

/**
 * "Allowed" and not "Ran": the gate writes this record BEFORE the tool runs, so
 * it is evidence that the call was let through, and not that it succeeded.
 */
export function describeRecord(record) {
    const payload = record.payload ?? {};
    const gate = /^(ALLOW|DENY) (.+)$/.exec(record.decision ?? '');
    const [named, tone] = RESULTS[record.outcome] ?? [record.outcome, 'plain'];
    const result = gate && record.outcome === 'EXECUTED' ? 'Allowed' : named;
    let what = gate ? gate[2] : record.decision;
    if (['human-decision', 'call-outcome', 'inbound-refusal'].includes(payload.kind)) what = payload.tool;
    else if (record.decision === 'VAULT_ADOPTED') what = 'Ownership of this record was set';
    if (payload.kind === 'coverage-gap') what = 'CAIRN was not running';
    else if (payload.kind === 'coverage-open') what = 'CAIRN started';
    else if (payload.kind === 'coverage-close') what = 'CAIRN stopped';
    else if (record.decision === 'SETUP_COMPLETE') what = 'Setup completed';
    return {
        id: record.id,
        time: record.timestamp,
        what,
        result,
        tone,
        who: payload.actorSubject?.username ?? record.actor ?? null,
        client: payload.client?.name ?? null,
        durationMs: payload.durationMs ?? null,
        gateRecord: payload.gateRecord ?? null,
        why: record.reasoning || null,
        risk: payload.risk ?? null,
        capability: payload.capability ?? null,
        rulesPassed: record.policyIds.length,
        conversation: record.traceId,
        build: payload.cairnBuild?.version ?? null,
        hash: record.hash,
    };
}
