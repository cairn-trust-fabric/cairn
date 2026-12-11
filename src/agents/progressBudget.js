/**
 * src/agents/progressBudget.js
 * -----------------------------
 * Stop when an agent stops making progress — not when it hits an arbitrary number.
 *
 * THE PROBLEM WITH A FIXED TURN CAP
 * `MAX_TURNS = 8` conflates two entirely different situations:
 *
 *   - An agent that has looped four times repeating the same failed action. Eight
 * turns is SEVEN too many; it was stuck after the second.
 *   - An agent genuinely working through a ten-step task, learning something new
 * each turn. Eight turns cuts it off mid-way and reports failure for work that
 * was going fine.
 *
 * A single constant cannot serve both, so it is set pessimistically and the second
 * case — the useful one — pays for the first.
 *
 * WHAT REPLACES IT
 * Continue while there is evidence of progress; stop when there isn't. Progress is
 * observable, not inferred from the model's own confidence:
 *
 * NEW INFORMATION   — did this turn produce an observation not already seen?
 * NEW ACTIONS       — is it trying something different, or repeating itself?
 * CRITERIA MOVEMENT — are more acceptance criteria met than before?
 *
 * A turn with none of these is a stall. Two consecutive stalls is a loop, and no
 * amount of further turns will fix it — the agent has demonstrably run out of
 * ideas rather than run out of budget.
 *
 * HARD CEILINGS REMAIN
 * Progress detection governs the NORMAL case; it is not a safety mechanism. A
 * pathological agent could make trivial "new" observations indefinitely, so
 * absolute limits on turns, wall-clock and tokens still apply. Those exist to make
 * runaway impossible, and are set high enough that legitimate work never meets them.
 *
 * Every stop reason is explicit. "Gave up after 8 turns" tells a user nothing;
 * "repeated the same failing action three times" tells them what to change.
 */

import crypto from 'node:crypto';

export const STOP = {
    COMPLETE: 'complete', // the agent finished
    STALLED: 'stalled', // no progress across consecutive turns
    LOOPING: 'looping', // same action/args repeatedly
    HARD_TURN_CAP: 'hard_turn_cap', // absolute ceiling
    TIME_BUDGET: 'time_budget',
    TOKEN_BUDGET: 'token_budget',
};

const DEFAULTS = {
    // Where the old fixed cap sat. Now a floor: an agent is never stopped before
    // this many turns purely for lack of progress, because early turns often look
    // unproductive (orienting, reading, failing usefully).
    minTurns: 3,
    // Absolute ceiling. Deliberately far above the old 8 — reaching it should mean
    // something is genuinely wrong, not that the task was moderately involved.
    maxTurns: 40,
    maxStalls: 2, // consecutive no-progress turns before stopping
    maxRepeats: 3, // identical action+args occurrences before declaring a loop
    maxWallClockMs: 10 * 60 * 1000,
    maxTokens: 200_000,
};

/** Deterministic serialisation — key order must not change the fingerprint. */
function canonical(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    return `{${Object.keys(value)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
        .join(',')}}`;
}

function fingerprintAction(action, args) {
    // Identity of an ATTEMPT: same tool, same arguments. Retrying a failed call
    // with different arguments is legitimate iteration; retrying it identically is
    // not, and only the second is a loop.
    //
    // The first version used JSON.stringify with a replacer ARRAY (['action','args']).
    // A replacer array filters keys at EVERY level, not just the top — so every
    // args object serialised to {} and all calls looked identical. The loop
    // detector then flagged legitimate iteration as a loop, which would have been
    // maddening in practice: an agent trying genuinely different queries would be
    // stopped for "repeating itself".
    return crypto
        .createHash('sha1')
        .update(canonical({ action: action || '', args: args ?? {} }))
        .digest('hex')
        .slice(0, 16);
}

export class ProgressBudget {
    constructor(options = {}) {
        this.opts = { ...DEFAULTS, ...options };
        this.startedAt = Date.now();
        this.turn = 0;
        this.tokens = 0;
        this.stalls = 0;
        this.actionCounts = new Map();
        this.seenObservations = new Set();
        this.criteriaMet = 0;
        this.history = [];
    }

    /**
     * Record a turn and decide whether to continue.
     *
     * @param {object} t
     * @param {string} [t.action] tool invoked this turn
     * @param {object} [t.args] its arguments
     * @param {string} [t.observation] what came back
     * @param {number} [t.criteriaMet] acceptance criteria currently satisfied
     * @param {number} [t.tokens] tokens consumed this turn
     * @returns {{continue: boolean, reason: string|null, detail: string, progress: object}}
     */
    recordTurn({ action = null, args = null, observation = '', criteriaMet = null, tokens = 0 } = {}) {
        this.turn++;
        this.tokens += tokens || 0;

        // ── Progress signals ────────────────────────────────────────────────
        const obsHash = crypto
            .createHash('sha1')
            .update(String(observation || ''))
            .digest('hex');
        const newInformation = Boolean(observation) && !this.seenObservations.has(obsHash);
        if (newInformation) this.seenObservations.add(obsHash);

        const fp = fingerprintAction(action, args);
        const repeats = (this.actionCounts.get(fp) || 0) + 1;
        this.actionCounts.set(fp, repeats);
        const newAction = repeats === 1;

        let criteriaImproved = false;
        if (typeof criteriaMet === 'number') {
            criteriaImproved = criteriaMet > this.criteriaMet;
            this.criteriaMet = Math.max(this.criteriaMet, criteriaMet);
        }

        // Progress is NEW INFORMATION or MOVEMENT TOWARD DONE — not merely
        // "tried something different". An agent cycling through twenty tools that
        // all return the same thing is not progressing; it is finding new ways to
        // get nowhere. `newAction` is retained below for loop detection, where it
        // answers a different question: is this attempt distinguishable from the
        // last one?
        const madeProgress = newInformation || criteriaImproved;
        this.stalls = madeProgress ? 0 : this.stalls + 1;

        const progress = {
            turn: this.turn,
            newInformation,
            newAction,
            criteriaImproved,
            repeats,
            stalls: this.stalls,
        };
        this.history.push(progress);

        // ── Hard ceilings first: these are safety, not judgement ─────────────
        if (this.turn >= this.opts.maxTurns) {
            return this.#stop(
                STOP.HARD_TURN_CAP,
                `Reached the absolute limit of ${this.opts.maxTurns} turns. The task is either far larger than expected or the agent is not converging.`,
                progress,
            );
        }
        if (Date.now() - this.startedAt > this.opts.maxWallClockMs) {
            return this.#stop(
                STOP.TIME_BUDGET,
                `Exceeded the ${Math.round(this.opts.maxWallClockMs / 60000)}-minute wall-clock budget.`,
                progress,
            );
        }
        if (this.tokens > this.opts.maxTokens) {
            return this.#stop(
                STOP.TOKEN_BUDGET,
                `Exceeded the token budget (${this.tokens.toLocaleString()} used).`,
                progress,
            );
        }

        // ── Loop detection: the same attempt, repeatedly ─────────────────────
        // Unless it is WORKING. Polling the same endpoint while a value changes,
        // or re-running a check as criteria progressively pass, is a repeated call
        // that is nonetheless getting somewhere. Only a repeat that yields nothing
        // new is a loop — otherwise this would kill exactly the "keep trying until
        // it succeeds" behaviour the fix was meant to enable.
        if (repeats >= this.opts.maxRepeats && !madeProgress) {
            return this.#stop(
                STOP.LOOPING,
                `Attempted '${action}' with identical arguments ${repeats} times. Repeating an unchanged call cannot produce a different result — something upstream needs to change.`,
                progress,
            );
        }

        // ── Stall detection, but never before the floor ──────────────────────
        if (this.turn >= this.opts.minTurns && this.stalls >= this.opts.maxStalls) {
            return this.#stop(
                STOP.STALLED,
                `${this.stalls} consecutive turns produced no new information, no new approach and no additional acceptance criteria met. The agent has run out of ideas rather than out of budget.`,
                progress,
            );
        }

        return { continue: true, reason: null, detail: '', progress };
    }

    #stop(reason, detail, progress) {
        return { continue: false, reason, detail, progress };
    }

    /** Operator-facing summary of how the run actually went. */
    summarise() {
        const productive = this.history.filter(
            (h) => h.newInformation || h.newAction || h.criteriaImproved,
        ).length;
        return {
            turns: this.turn,
            productiveTurns: productive,
            wastedTurns: this.turn - productive,
            elapsedMs: Date.now() - this.startedAt,
            tokens: this.tokens,
            distinctActions: this.actionCounts.size,
            criteriaMet: this.criteriaMet,
        };
    }

    /**
     * Phrase the outcome for a user. A stop reason they cannot act on is only
     * marginally better than no explanation at all.
     */
    explain(reason) {
        const s = this.summarise();
        const base = `${s.turns} turn(s), ${s.productiveTurns} productive.`;
        switch (reason) {
            case STOP.LOOPING:
                return `${base} Stopped because the same action was retried unchanged — try rephrasing the goal or supplying the missing information.`;
            case STOP.STALLED:
                return `${base} Stopped making progress; the remaining obstacle is unlikely to clear itself.`;
            case STOP.HARD_TURN_CAP:
                return `${base} Hit the absolute turn ceiling — consider breaking the goal into smaller contracts.`;
            case STOP.TIME_BUDGET:
                return `${base} Ran out of time budget.`;
            case STOP.TOKEN_BUDGET:
                return `${base} Ran out of token budget.`;
            default:
                return base;
        }
    }
}
