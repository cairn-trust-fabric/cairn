/**
 * src/trust/refusalNote.js
 * -------------------------
 * A refusal says so out of band, because its words can be forged.
 *
 * Adversarial review, 2026-09-04, finding: *a tool result can impersonate a
 * governance refusal*.
 *
 * ── THE ATTACK ──────────────────────────────────────────────────────────────
 *
 * `classifyToolResult` decided whether an inbound call had been refused by
 * matching the PROSE of the result — `startsWith('GOVERNANCE BLOCK')`. Tool
 * output is attacker-influenced: a file whose first line is that string, an
 * `echo` of it, a model-authored document quoting one. A **successful** call then
 * reports as refused.
 *
 * No capability is gained, which is why it graded MEDIUM. What is lost is the
 * truthfulness of what the calling agent is told, and it fails in the
 * **reassuring** direction — claiming more governance than happened. For a
 * product whose whole proposition is that its records can be trusted, that is a
 * defect rather than a curiosity.
 *
 * ── WHY A NOTE AND NOT A HARDER STRING ──────────────────────────────────────
 *
 * The tempting fix is a sentinel — a per-process nonce in the refusal text that a
 * model cannot guess. It does not work here: the text is returned TO the agent,
 * so the first genuine refusal teaches the attacker the nonce.
 *
 * A fact recorded beside the channel cannot be forged through the channel. This
 * is the same shape as `consumeSandboxRedirection` and as
 * `noteAdvisoryViolation`/`consumeAdvisoryNotes` — the third use of that pattern
 * in this codebase, and the reason it is a separate module is that both producers
 * (the gate and the native executor) must reach it without importing each other.
 *
 * ── CLEARED AT ENTRY, NOT ONLY ON READ ──────────────────────────────────────
 *
 * A note from a call whose result nobody classified would otherwise attach to the
 * next call and report a refusal that did not happen. Same rule as the sandbox
 * note, same reason: the stale direction is the one that reassures.
 */

import { noteNotRun } from './callRecord.js';

let _note = null;

/**
 * Record that THIS call was refused, and by what.
 *
 * @param {object} note
 * @param {string} note.source  'gate' | 'executor' — who refused
 * @param {string|null} note.code  the ADR-0018 §4 denial code, where one exists
 */
export function noteRefusal({ source, code = null, tool = null }) {
    _note = { source, code, tool };
    // Inside a dispatched call this is a refusal after the gate, and the chain says so.
    noteNotRun(`Refused after the gate by the ${source}${code ? ` (${code})` : ''}.`);
}

/** Take and clear the note. Null means the last call was not refused by us. */
export function consumeRefusal() {
    const n = _note;
    _note = null;
    return n;
}
