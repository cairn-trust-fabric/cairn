/**
 * tests/session_store.test.js
 *
 * Durable sessions must survive a restart, and must never claim to have undone
 * something they did not.
 *
 * The second half is the one that matters. An "undo" a user believes is general,
 * which silently is not, is worse than no undo — it is the
 * failure-shaped-as-success pattern applied to the feature people reach for when
 * something has already gone wrong.
 */

import {
    startSession,
    checkpoint,
    latestCheckpoint,
    resume,
    rollback,
    describeReversibility,
    finishSession,
    listResumable,
    EFFECT,
    SESSION_STATUS,
} from '../src/agents/sessionStore.js';

describe('checkpoint and resume', () => {
    test('a session resumes from its last checkpoint', () => {
        const id = startSession({ goal: 'monitor the downloads folder' });
        checkpoint(id, { state: { turn: 1, history: ['a'] }, effects: [] });
        checkpoint(id, { state: { turn: 2, history: ['a', 'b'] }, effects: [] });

        const r = resume(id);
        expect(r.ok).toBe(true);
        expect(r.seq).toBe(2);
        expect(r.state.turn).toBe(2);
        expect(r.state.history).toEqual(['a', 'b']);
        expect(r.goal).toBe('monitor the downloads folder');
    });

    test('a session with no checkpoint says so rather than resuming empty', () => {
        // Resuming into a blank state would look like a working resume and would
        // silently restart the task from nothing.
        const id = startSession({ goal: 'a goal that never got started' });
        const r = resume(id);
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/no checkpoint/i);
    });

    test('an unknown session is refused, not invented', () => {
        const r = resume('sess-does-not-exist');
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/no session/i);
    });

    test('every checkpoint is tied to a ledger hash', () => {
        // This is what makes a checkpoint evidence rather than a cache: the state
        // is anchored to the tamper-evident chain, so "what state was the agent in
        // when it did that" has an answer a third party can check.
        const id = startSession({ goal: 'anchored' });
        const { ledgerHash } = checkpoint(id, { state: { turn: 1 }, effects: [] });
        expect(ledgerHash).toMatch(/^[0-9a-f]{64}$/);
        expect(latestCheckpoint(id).ledgerHash).toBe(ledgerHash);
    });

    test('only sessions with state are offered for resume', () => {
        const withState = startSession({ goal: 'has work to resume' });
        checkpoint(withState, { state: { turn: 1 }, effects: [] });
        const withoutState = startSession({ goal: 'nothing to resume' });

        const ids = listResumable().map((s) => s.id);
        expect(ids).toContain(withState);
        expect(ids).not.toContain(withoutState);
    });

    test('a finished session is not offered for resume', () => {
        const id = startSession({ goal: 'done' });
        checkpoint(id, { state: { turn: 1 }, effects: [] });
        finishSession(id, { status: SESSION_STATUS.COMPLETE });
        expect(listResumable().map((s) => s.id)).not.toContain(id);
    });
});

describe('rollback refuses rather than partially succeeding', () => {
    test('a fully reversible session rolls back newest-first', async () => {
        const id = startSession({ goal: 'reversible work' });
        checkpoint(id, {
            state: { turn: 1 },
            effects: [{ kind: EFFECT.FILE_WRITTEN, path: 'a.ps1' }],
        });
        checkpoint(id, {
            state: { turn: 2 },
            effects: [{ kind: EFFECT.FILE_WRITTEN, path: 'b.ps1' }],
        });

        const undone = [];
        const r = await rollback(id, async (e) => undone.push(e.path));
        expect(r.ok).toBe(true);
        expect(r.undone).toBe(2);
        // Newest first: a later step may depend on an earlier one, so undoing in
        // creation order can fail on a dependency that is still in place.
        expect(undone).toEqual(['b.ps1', 'a.ps1']);
    });

    test('an irreversible step blocks the whole rollback', async () => {
        const id = startSession({ goal: 'ran a shell command' });
        checkpoint(id, {
            state: { turn: 1 },
            effects: [{ kind: EFFECT.FILE_WRITTEN, path: 'a.ps1' }],
        });
        checkpoint(id, {
            state: { turn: 2 },
            effects: [{ kind: EFFECT.IRREVERSIBLE, detail: 'ran Remove-Item through a shell' }],
        });

        let called = 0;
        const r = await rollback(id, async () => called++);
        expect(r.ok).toBe(false);
        expect(r.undone).toBe(0);
        // Nothing attempted. Undoing the reversible half would leave a state that
        // never existed, and the operator would have no reason to check.
        expect(called).toBe(0);
        expect(r.reason).toMatch(/cannot be fully undone/i);
        expect(r.reason).toMatch(/Remove-Item/);
    });

    test('a step that recorded no effects blocks rollback too', async () => {
        // Null effects mean "not recorded", which is not the same as "changed
        // nothing". Treating an unrecorded step as safely reversible is the
        // over-claim this whole module is guarding against.
        const id = startSession({ goal: 'partially instrumented' });
        checkpoint(id, { state: { turn: 1 }, effects: null });

        const r = await rollback(id, async () => {});
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/not known/i);
    });

    test('an empty effects array is reversible, and null is not', () => {
        const clean = startSession({ goal: 'changed nothing' });
        checkpoint(clean, { state: { turn: 1 }, effects: [] });
        expect(describeReversibility(clean).reversible).toBe(true);

        const unknown = startSession({ goal: 'unrecorded' });
        checkpoint(unknown, { state: { turn: 1 }, effects: null });
        expect(describeReversibility(unknown).reversible).toBe(false);
    });

    test('the limit is disclosed before an undo is offered, not after', () => {
        const id = startSession({ goal: 'shell work' });
        checkpoint(id, {
            state: { turn: 1 },
            effects: [{ kind: EFFECT.IRREVERSIBLE, detail: 'deleted a directory' }],
        });
        const d = describeReversibility(id);
        expect(d.reversible).toBe(false);
        // The sentence the UI shows must name the boundary itself, so no caller
        // has to phrase it and none can soften it.
        expect(d.summary).toMatch(/only undo changes made through its own tools/i);
    });

    test('rollback without a handler does nothing and says so', async () => {
        const id = startSession({ goal: 'no handler' });
        checkpoint(id, { state: { turn: 1 }, effects: [] });
        const r = await rollback(id, null);
        expect(r.ok).toBe(false);
        expect(r.undone).toBe(0);
    });
});
