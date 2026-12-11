/**
 * src/agents/sessionStore.js
 * ---------------------------
 * Durable agent sessions: checkpoint, resume, and roll back.
 *
 * ─── WHY ─────────────────────────────────────────────────────────────────────
 *
 * Agent state was a `history` array inside `runAgentInner` and died with the
 * process. Close the window during a long task and the work was gone, with no
 * record of how far it had got. Every serious agent runtime shipped in 2026 keeps
 * durable state outside the worker so a crashed run resumes at the last safe
 * point; CAIRN had none of it.
 *
 * ─── WHAT MAKES THIS DIFFERENT FROM CATCHING UP ─────────────────────────────
 *
 * The ledger is already hash-chained and tamper-evident. A checkpoint that
 * records the hash of a ledger entry written beside it is not just a resume
 * point — it is provable state at the moment of an action, which is what
 * "admissible evidence" means and what CAIRN sells. No other local-first product
 * has the chain to hang it on.
 *
 * ─── THE HONEST LIMIT, STATED HERE AND SURFACED TO THE OPERATOR ─────────────
 *
 * **Rollback can only undo effects CAIRN recorded.** A tool that writes through
 * the vault helpers is reversible. A shell command that ran `Remove-Item` is not:
 * nothing observed what it deleted, so nothing can put it back.
 *
 * That limit must be disclosed rather than discovered. An "undo" a user believes
 * is general, which silently is not, is worse than having no undo at all — it is
 * the failure-shaped-as-success pattern applied to the one feature people rely on
 * when something has already gone wrong. `describeReversibility()` exists so the
 * UI never has to phrase this itself, and `rollback()` refuses rather than
 * partially succeeding.
 */

import crypto from 'node:crypto';
import { getDb } from '../memory/db.js';
import { appendDecision } from '../trust/ledgerStore.js';

export const SESSION_STATUS = {
    RUNNING: 'running',
    COMPLETE: 'complete',
    STOPPED: 'stopped',
    FAILED: 'failed',
};

/**
 * How an effect can be undone.
 *
 * `IRREVERSIBLE` is a first-class value, not an absence. A step whose effects
 * cannot be undone must say so at the moment it happens, because by the time
 * someone asks for a rollback it is too late to find out.
 */
export const EFFECT = {
    FILE_WRITTEN: 'file_written',
    FILE_DELETED: 'file_deleted',
    IRREVERSIBLE: 'irreversible',
};

function newId(prefix) {
    return `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
}

/** Start a durable session. Returns its id. */
export function startSession({ goal, id = null } = {}) {
    if (!goal || typeof goal !== 'string') {
        throw new Error('[Session] startSession requires a goal.');
    }
    const sessionId = id || newId('sess');
    const now = new Date().toISOString();
    getDb()
        .prepare(
            `INSERT INTO agent_sessions (id, goal, status, created_at, updated_at)
             VALUES (?,?,?,?,?)`,
        )
        .run(sessionId, goal, SESSION_STATUS.RUNNING, now, now);
    return sessionId;
}

/**
 * Record a checkpoint.
 *
 * @param {string} sessionId
 * @param {object} opts
 * @param {object} opts.state    everything needed to resume: history, turn, budget
 * @param {Array}  opts.effects  what this step changed, each with a `kind` from EFFECT
 *
 * The ledger entry is written FIRST and its hash stored on the checkpoint. The
 * order matters: a checkpoint referring to a ledger entry that does not exist
 * would be a broken chain reference, while a ledger entry with no checkpoint is
 * merely an unused record.
 */
export function checkpoint(sessionId, { state, effects = [] } = {}) {
    const db = getDb();
    const row = db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM agent_checkpoints WHERE session_id = ?')
        .get(sessionId);
    const seq = (row?.seq || 0) + 1;
    const now = new Date().toISOString();

    const entry = appendDecision({
        decision: `Agent checkpoint ${seq} for session ${sessionId}`,
        actor: 'agent',
        traceId: sessionId,
        outcome: 'RECORDED',
        reasoning: 'Durable state recorded so this run can be resumed or rolled back.',
        payload: {
            sessionId,
            seq,
            // The effects, not the state. State can be large and is already stored
            // beside this; what belongs in a tamper-evident record is WHAT
            // CHANGED, which is the thing a reviewer will ask about.
            effects,
        },
    });

    db.prepare(
        `INSERT INTO agent_checkpoints (id, session_id, seq, created_at, state, effects, ledger_hash)
         VALUES (?,?,?,?,?,?,?)`,
    ).run(
        newId('ckpt'),
        sessionId,
        seq,
        now,
        JSON.stringify(state ?? {}),
        // Null and `[]` mean different things: null is "not recorded", an empty
        // array is "recorded, and this step changed nothing". Collapsing them
        // would make an unrecorded step look safely reversible.
        effects === null ? null : JSON.stringify(effects),
        entry.hash,
    );

    db.prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    return { seq, ledgerHash: entry.hash };
}

/** The most recent checkpoint, or null where the session has none. */
export function latestCheckpoint(sessionId) {
    const row = getDb()
        .prepare(
            `SELECT seq, created_at, state, effects, ledger_hash
             FROM agent_checkpoints WHERE session_id = ? ORDER BY seq DESC LIMIT 1`,
        )
        .get(sessionId);
    if (!row) return null;
    return {
        seq: row.seq,
        createdAt: row.created_at,
        state: JSON.parse(row.state),
        effects: row.effects === null ? null : JSON.parse(row.effects),
        ledgerHash: row.ledger_hash,
    };
}

/**
 * Resume a session from its last checkpoint.
 *
 * @returns {{ok: true, sessionId, seq, state} | {ok: false, reason: string}}
 *
 * A shape the caller cannot mistake for success. `{ok:false}` is truthy, so a
 * caller must read `.ok` — the second-order trap from handover §1, avoided by not
 * offering a bare value.
 */
export function resume(sessionId) {
    const session = getDb().prepare('SELECT * FROM agent_sessions WHERE id = ?').get(sessionId);
    if (!session) return { ok: false, reason: `No session '${sessionId}' is recorded.` };

    const ckpt = latestCheckpoint(sessionId);
    if (!ckpt) {
        return {
            ok: false,
            reason: `Session '${sessionId}' has no checkpoint, so there is no state to resume from. It stopped before completing its first step.`,
        };
    }
    return { ok: true, sessionId, seq: ckpt.seq, state: ckpt.state, goal: session.goal };
}

/**
 * Can this session be rolled back, and how far?
 *
 * Answered separately from `rollback()` and BEFORE it, so an operator is never
 * offered an undo that will refuse. Returns the reversible prefix and names every
 * step that is not.
 */
export function describeReversibility(sessionId) {
    const rows = getDb()
        .prepare(`SELECT seq, effects FROM agent_checkpoints WHERE session_id = ? ORDER BY seq ASC`)
        .all(sessionId);

    const irreversible = [];
    let unrecorded = 0;
    for (const r of rows) {
        if (r.effects === null) {
            unrecorded++;
            continue;
        }
        for (const e of JSON.parse(r.effects)) {
            if (e.kind === EFFECT.IRREVERSIBLE) {
                irreversible.push({ seq: r.seq, detail: e.detail || 'no detail recorded' });
            }
        }
    }

    const reversible = irreversible.length === 0 && unrecorded === 0;
    return {
        checkpoints: rows.length,
        reversible,
        irreversible,
        unrecordedSteps: unrecorded,
        // The sentence the UI shows. Written here so the limit is stated once and
        // cannot be softened by whoever renders it.
        summary: reversible
            ? `All ${rows.length} recorded step(s) can be undone.`
            : `This run cannot be fully undone. ` +
              (irreversible.length
                  ? `${irreversible.length} step(s) had effects CAIRN cannot reverse (${irreversible
                        .map((i) => `step ${i.seq}: ${i.detail}`)
                        .join('; ')}). `
                  : '') +
              (unrecorded
                  ? `${unrecorded} step(s) recorded no effects, so whether they changed anything is not known. `
                  : '') +
              `CAIRN can only undo changes made through its own tools; anything a shell command did is outside what it observed.`,
    };
}

/**
 * Undo the recorded effects of a session, newest first.
 *
 * @param {function} applyUndo  async ({kind, ...}) => void. Injected so this
 *                              module stays free of filesystem concerns and can
 *                              be tested without touching a disk.
 *
 * REFUSES rather than partially succeeding. A rollback that undoes four steps of
 * six and reports success leaves the operator believing a state was restored that
 * never existed — and unlike a failed rollback, they have no reason to check.
 */
export async function rollback(sessionId, applyUndo) {
    const assessment = describeReversibility(sessionId);
    if (!assessment.reversible) {
        return { ok: false, reason: assessment.summary, undone: 0 };
    }
    if (typeof applyUndo !== 'function') {
        return { ok: false, reason: 'No undo handler was supplied, so nothing was attempted.', undone: 0 };
    }

    const rows = getDb()
        .prepare(`SELECT seq, effects FROM agent_checkpoints WHERE session_id = ? ORDER BY seq DESC`)
        .all(sessionId);

    let undone = 0;
    for (const r of rows) {
        for (const effect of JSON.parse(r.effects).reverse()) {
            await applyUndo(effect);
            undone++;
        }
    }

    const now = new Date().toISOString();
    getDb()
        .prepare('UPDATE agent_sessions SET status = ?, stop_reason = ?, updated_at = ? WHERE id = ?')
        .run(SESSION_STATUS.STOPPED, 'rolled back', now, sessionId);

    appendDecision({
        decision: `Session ${sessionId} rolled back`,
        actor: 'operator',
        traceId: sessionId,
        outcome: 'REVERSED',
        reasoning: `${undone} recorded effect(s) undone across ${rows.length} checkpoint(s).`,
        payload: { sessionId, undone, checkpoints: rows.length },
    });

    return { ok: true, undone, checkpoints: rows.length };
}

/** Mark a session finished. */
export function finishSession(sessionId, { status = SESSION_STATUS.COMPLETE, stopReason = null } = {}) {
    getDb()
        .prepare('UPDATE agent_sessions SET status = ?, stop_reason = ?, updated_at = ? WHERE id = ?')
        .run(status, stopReason, new Date().toISOString(), sessionId);
}

/** Sessions that were left running — the ones a restart should offer to resume. */
export function listResumable() {
    return getDb()
        .prepare(
            `SELECT s.id, s.goal, s.created_at, s.updated_at,
                    (SELECT COUNT(*) FROM agent_checkpoints c WHERE c.session_id = s.id) AS checkpoints
             FROM agent_sessions s
             WHERE s.status = ?
             ORDER BY s.updated_at DESC`,
        )
        .all(SESSION_STATUS.RUNNING)
        .filter((r) => r.checkpoints > 0);
}
