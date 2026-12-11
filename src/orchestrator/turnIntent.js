// src/orchestrator/turnIntent.js
//
// The operator's own reading of their request, made available to tools.
//
// WHY THIS EXISTS
// `run_daemon_script` declares `persist` with "Default is false". A model that
// does not pass it gets a daemon that dies at the next restart, and nothing about
// the request is consulted. So "monitor my Downloads folder" — a standing
// instruction by any reading — produced a background process that would not
// survive CAIRN being closed, and the only trace of that was `Persist across
// restarts: false` in a tool return the operator never sees.
//
// The router and the outcome assertion already share ONE reading of the request
// (`requestIntent.js`, added after five regexes across two files had drifted).
// The tool layer was the third place that needed it and the only one still
// guessing — except it was not even guessing, it was defaulting.
//
// WHY A TURN-SCOPED SLOT RATHER THAN A PARAMETER
// Tools receive `(name, args, sessionId, broadcastMsg)`. Threading the operator's
// message through every tool to reach one of them would put the raw request in
// front of forty-three tools that have no business with it.
//
// WHY IT IS SET AND NOT CONSUMED
// The save-verification slot beside it is consumed, because a grade belongs to
// exactly one turn and leaking it forward rendered turn 1's Fibonacci output
// under turn 2's answer. This is the opposite case: it is OVERWRITTEN at the
// start of every turn, on both routes, before any tool can run. There is no
// window in which a stale value is readable, so there is nothing to drain — and
// a consume here would be worse, since the second tool call of a turn would find
// the slot empty and silently fall back to the old default.

let current = null;

/**
 * Called at turn entry, unconditionally, from the single exit point's twin.
 * Every turn overwrites, so a value can never outlive the turn that set it.
 */
export function setTurnIntent(intent) {
    current = intent || null;
}

/**
 * The current turn's intent, or null outside a turn.
 *
 * Null is meaningful and callers must treat it as "not known", never as "false".
 * A tool invoked outside a turn — from a test, the scheduler, a daemon restart —
 * genuinely has no operator request behind it, and inventing one would be worse
 * than the default it replaces.
 */
export function getTurnIntent() {
    return current;
}

/**
 * Should this daemon be registered to restart with CAIRN?
 *
 * Pure and exported so the rule is testable without spawning a process, and so
 * it reads as a decision rather than as a ternary buried in a 200-line tool
 * branch.
 *
 * @param {boolean|undefined} explicit  what the caller passed, if anything
 * @param {object|null} intent          the turn's derived intent
 * @returns {{persist: boolean, derived: boolean}}
 *
 * `derived` travels with it because "the caller asked for persistence" and
 * "CAIRN inferred it from the request" are different provenance, and the tool
 * return states which — the same reason discovered prices carry `rateSource`.
 *
 * AN EXPLICIT `false` IS HONOURED. A model deliberately asking for a one-off
 * background run has made a decision, and overriding it would make the argument
 * decorative. Only an ABSENT value is filled in, which is the conservative rule
 * the tool gate already uses for required arguments: act on absence, never
 * override a supplied value.
 */
export function resolvePersistence(explicit, intent = current) {
    if (explicit !== undefined) return { persist: !!explicit, derived: false };
    const implied = intent?.recurringIntent === true;
    return { persist: implied, derived: implied };
}
