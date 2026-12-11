/**
 * tests/approval_decision_is_recorded.test.js
 *
 * docs/CLAIMS.md: "A human approval decision is recorded, not just the gate's
 * allow" -- Works.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
 * One of nine `Works` rows citing no test
 * (scripts/enforcement/claims-evidence.baseline.json). The row names three
 * outcomes -- an operator's answer, the five-minute timeout, and the no-channel
 * refusal -- and each is exercised here through the real requestApproval(), with
 * the audit log read back from disk.
 *
 * ── AND WHAT EVIDENCING IT FOUND ────────────────────────────────────────────
 * The socket route handed `msg.decision` to resolveApproval() unvalidated, and
 * resolveApproval() compared it only against 'deny'. So 'reject', 'no' or 'Deny'
 * resolved as an APPROVAL: the tool ran, and the audit log said "User approved".
 * The shipped UI only ever sends the three real strings, so no operator's refusal
 * was converted -- but the record of a human's decision could be false in the one
 * direction that matters, which is the exact thing this row claims cannot happen.
 * Anything unrecognised is now a denial, recorded as unrecognised rather than as
 * a person pressing deny.
 */

import { jest } from '@jest/globals';
import fs from 'fs/promises';
import path from 'path';

const { requestApproval, resolveApproval } = await import('../src/api/approvals.js');
const { _drainPendingWrites } = await import('../src/utils/audit.js');

/** Every audit record, read back from disk after pending writes land. */
async function auditRecords() {
    await _drainPendingWrites();
    let raw = '';
    try {
        raw = await fs.readFile(path.join(process.env.CAIRN_VAULT_DIR, 'audit.jsonl'), 'utf8');
    } catch {
        return [];
    }
    return raw
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
}

/** The record for one request, found by its id rather than by position. */
async function recordFor(requestId) {
    const all = await auditRecords();
    return all.filter((r) => JSON.stringify(r).includes(requestId));
}

/**
 * Ask exactly as the product does, capture the prompt the UI would render, and
 * answer it exactly as the socket route does.
 */
async function askAndAnswer(toolName, answer) {
    let prompt = null;
    const broadcast = (m) => {
        if (m.type === 'approval_required') prompt = m;
    };
    const pending = requestApproval(toolName, { path: 'x' }, 'task', 'terminal', broadcast, 'session-test');
    // The prompt is broadcast synchronously inside the promise executor.
    await Promise.resolve();
    expect(prompt).not.toBeNull();
    resolveApproval(prompt.requestId, answer);
    const verdict = await pending;
    return { verdict, requestId: prompt.requestId };
}

beforeEach(() => {
    // No socket server: hasApprovalAudience() cannot establish that nobody is
    // listening, so it lets the prompt be shown. See approval_audience.test.js.
    delete global.wss;
});

describe('an operator answer is recorded as what the operator decided', () => {
    test.each([
        ['approve', 'approve', 'GOVERNANCE_ALLOW', /User approved 'write_file'/],
        ['approve_always', 'approve_always', 'GOVERNANCE_ALLOW', /User approved \(always\) 'write_file'/],
        ['deny', 'deny', 'GOVERNANCE_DENY', /User denied 'write_file'/],
    ])('%s', async (answer, expectedVerdict, expectedKind, expectedText) => {
        const { verdict, requestId } = await askAndAnswer('write_file', answer);
        expect(verdict).toBe(expectedVerdict);

        const recs = await recordFor(requestId);
        expect(recs).toHaveLength(1);
        expect(JSON.stringify(recs[0])).toContain(expectedKind);
        expect(JSON.stringify(recs[0])).toMatch(expectedText);
    });
});

describe('THE DEFECT: an answer that is not one of the three is a denial, not consent', () => {
    test.each([['reject'], ['no'], ['Deny'], ['DENY'], ['cancel'], ['yes'], ['approve ']])(
        '%j is refused, and recorded as unrecognised -- not as "User approved"',
        async (answer) => {
            const { verdict, requestId } = await askAndAnswer('write_file', answer);
            expect(verdict).toBe('deny');

            const recs = await recordFor(requestId);
            expect(recs).toHaveLength(1);
            const text = JSON.stringify(recs[0]);
            expect(text).toContain('GOVERNANCE_DENY');
            expect(text).toContain('unrecognised_decision');
            // Nobody pressed deny either. The record must not claim a person did.
            expect(text).not.toMatch(/User (approved|denied)/);
        },
    );

    test('a non-string answer from a hand-built socket message is refused too', async () => {
        for (const answer of [{ decision: 'approve' }, ['approve'], 1, true]) {
            const { verdict } = await askAndAnswer('write_file', answer);
            expect(verdict).toBe('deny');
        }
    });

    test('the socket route reaches resolveApproval and nothing else', async () => {
        // The fix lives in resolveApproval, so it only holds if every client
        // answer arrives through it. This is the one route that receives them.
        const server = await fs.readFile(new URL('../src/api/server.js', import.meta.url), 'utf8');
        const route = server.slice(server.indexOf("msg.type === 'approval_response'"));
        expect(route.slice(0, 200)).toMatch(/resolveApproval\(msg\.requestId, msg\.decision\)/);
    });
});

describe('a decision reached without a click is recorded as one', () => {
    test('nobody answers in five minutes: denied, and the record says it timed out', async () => {
        jest.useFakeTimers();
        try {
            let prompt = null;
            const pending = requestApproval(
                'write_file',
                { path: 'x' },
                'task',
                'terminal',
                (m) => {
                    if (m.type === 'approval_required') prompt = m;
                },
                'session-test',
            );
            await Promise.resolve();
            jest.advanceTimersByTime(5 * 60 * 1000 + 1);
            expect(await pending).toBe('deny');
            jest.useRealTimers();

            const recs = await recordFor(prompt.requestId);
            expect(recs).toHaveLength(1);
            expect(JSON.stringify(recs[0])).toContain('GOVERNANCE_DENY');
            expect(JSON.stringify(recs[0])).toContain('"reason":"timeout"');
        } finally {
            jest.useRealTimers();
        }
    });

    test('no channel to ask on: denied at once, and the record says why', async () => {
        const verdict = await requestApproval(
            'write_file',
            { path: 'x' },
            'task',
            'terminal',
            null,
            'session-nochan',
        );
        expect(verdict).toBe('deny');

        const recs = (await auditRecords()).filter((r) => JSON.stringify(r).includes('session-nochan'));
        expect(recs.length).toBeGreaterThan(0);
        expect(JSON.stringify(recs[recs.length - 1])).toContain('no_channel');
    });
});
