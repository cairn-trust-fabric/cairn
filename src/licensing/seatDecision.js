/**
 * src/licensing/seatDecision.js
 * ------------------------------
 * Does this principal get a seat?
 *
 * v3 B2 T3. The function `seatRoster.js` deliberately does not contain: the
 * roster counts, and this decides. Keeping them in separate files is the honesty
 * property made visible — *CAIRN meters* and *CAIRN refuses* are two claims, and
 * one of them is much bigger than the other.
 *
 * ── PURE, AND THAT IS WHAT MAKES IT TESTABLE IN BOTH DIRECTIONS ─────────────
 *
 * No filesystem, no licence load, no clock of its own. Every input arrives as an
 * argument, including `now` and including whether enforcement is on at all — so a
 * test can drive an install that upgrades into a licence it already exceeds, wait
 * out a grace window and watch the same inputs change their answer, without
 * waiting a fortnight or mocking a module.
 *
 * ── THE FIVE THINGS IT WILL NOT REFUSE, IN ORDER ────────────────────────────
 *
 * Each is a decision, not an omission, and each is here because refusing would be
 * a worse outcome than letting somebody past a limit:
 *
 *  1. **Nothing, while `SEATS_ENFORCED` is false.** The flag is the product's
 *     statement about itself. A build that refused while claiming not to enforce
 *     would be the undeclared limit `tests/licence_copy_honesty.test.js` exists to
 *     prevent — a customer meeting a rule nobody told them about.
 *
 *  2. **Nobody, when the count is unavailable.** A damaged roster makes
 *     `seatsUsed` unknown, and refusing on an unknown count is refusing on a
 *     guess. `seatRoster.js` returns `null` rather than 0 precisely so this branch
 *     can exist; a module that read the absence as zero would refuse nobody by
 *     accident and a module that read it as infinite would refuse everybody.
 *
 *  3. **The process owner, ever.** Locking an operator out of their own desktop
 *     inside a licensing feature is not enforcement — it is a regression wearing a
 *     business case. T0 measured why this is not hypothetical: one human was
 *     appearing under two identifiers, and the first person a limit of one would
 *     have refused was the operator.
 *
 *  4. **Anybody already on the roster.** A seat is held until it is idle; a
 *     person who has one does not lose it because somebody else arrived. Without
 *     this, an over-limit install would refuse everybody in turn, which is an
 *     outage rather than a limit.
 *
 *  5. **The first arrival over the limit — for the length of the grace window.**
 *     `vaultOwner.js` rule 2, applied to a second subject: a vault owned by
 *     somebody else is disclosed rather than refused, because refusing to open an
 *     existing vault on upgrade is a product-breaking change shipped inside a
 *     governance feature. An install that upgrades into a licence it already
 *     exceeds has exactly that shape, and the operator has been told nothing yet.
 *
 * ── WHAT IT IS NOT ──────────────────────────────────────────────────────────
 *
 * Not copy protection. `docs/CLAIMS.md` carries that as **Never**. A refusal here
 * stops a session binding on a node whose vault the refused party can very likely
 * write. It counts honestly and says so; it does not stop a determined operator,
 * and no surface may describe it as if it did.
 */

import { SEATS_ENFORCED } from './licenseManager.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The default grace window, in days, between the first overage and the first refusal. */
export const DEFAULT_GRACE_DAYS = 14;

/** Why a principal was admitted or refused. Reported, never inferred from a boolean. */
export const SEAT_VERDICT = Object.freeze({
    /** Enforcement is off. Nothing was compared. */
    NOT_ENFORCED: 'not-enforced',
    /** The count could not be read, so nothing was decided on it. */
    COUNT_UNAVAILABLE: 'count-unavailable',
    /** The principal running this node. Never refused. */
    PROCESS_OWNER: 'process-owner',
    /** Already holds a seat. */
    HOLDS_SEAT: 'holds-seat',
    /** A new principal, and there is room. */
    WITHIN_LIMIT: 'within-limit',
    /** Over the limit, inside the disclosed grace window. Admitted and recorded. */
    GRACE: 'grace',
    /** Over the limit and past the grace window. Refused. */
    REFUSED: 'refused',
});

/**
 * How long between the first overage and the first refusal?
 *
 * Read per call for the same reason the idle window is: an operator changing it
 * should not have to restart, and a test should not have to reload a module. A
 * value that is not a positive number is not a window, and falls back rather than
 * being interpreted cleverly. Zero is deliberately NOT honoured as "refuse
 * immediately" — that reading would turn a typo into an outage, and an operator
 * who wants no grace can say so by setting the window to something short.
 */
export function seatGraceDays(env = process.env) {
    const raw = Number(env.CAIRN_SEAT_GRACE_DAYS);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_GRACE_DAYS;
}

/**
 * The whole decision, as data.
 *
 * @param {object} input
 * @param {number|null} input.seatsAllowed   what the licence says. `null` means the
 *                                           licence carries no limit, which is not the
 *                                           same as a limit of zero.
 * @param {number|null} input.seatsUsed      active seats now, or `null` if unreadable.
 * @param {boolean} input.holdsSeat          is this principal already on the roster?
 * @param {boolean} input.isProcessOwner     is this the account running the node?
 * @param {string|null} input.overageSince   ISO time the install first went over, if it has.
 * @param {number} input.now                 epoch ms.
 * @param {number} [input.graceDays]
 * @param {boolean} [input.enforced]         defaults to the build's own flag.
 */
export function seatDecision({
    seatsAllowed,
    seatsUsed,
    holdsSeat = false,
    isProcessOwner = false,
    overageSince = null,
    now = Date.now(),
    graceDays = seatGraceDays(),
    enforced = SEATS_ENFORCED,
} = {}) {
    const base = {
        seatsAllowed: seatsAllowed ?? null,
        seatsUsed: seatsUsed ?? null,
        seatsExceeded: false,
        refuse: false,
        startGrace: false,
        graceEndsAt: null,
    };

    if (!enforced) {
        return {
            ...base,
            verdict: SEAT_VERDICT.NOT_ENFORCED,
            reason: 'Seat limits are recorded on this licence and not enforced by this build.',
        };
    }

    if (seatsUsed === null || seatsUsed === undefined) {
        return {
            ...base,
            verdict: SEAT_VERDICT.COUNT_UNAVAILABLE,
            reason:
                'The seat roster could not be read, so the number of seats in use is unknown. ' +
                'Nobody is refused on an unknown count — the roster is reported as damaged instead.',
        };
    }

    if (isProcessOwner) {
        return {
            ...base,
            verdict: SEAT_VERDICT.PROCESS_OWNER,
            reason: 'This is the principal running this node, which is never refused a seat.',
        };
    }

    if (holdsSeat) {
        return {
            ...base,
            verdict: SEAT_VERDICT.HOLDS_SEAT,
            reason: 'This principal already holds a seat on this licence.',
        };
    }

    // A licence with no stated limit is not a licence for zero people. `seats` has
    // been optional in every payload minted so far, and reading its absence as a
    // limit would refuse every user of every licence issued before B2.
    if (seatsAllowed === null || seatsAllowed === undefined) {
        return {
            ...base,
            verdict: SEAT_VERDICT.WITHIN_LIMIT,
            reason: 'This licence states no seat limit, so there is nothing to be over.',
        };
    }

    // The comparison is against the count INCLUDING this arrival: the question is
    // whether admitting them would exceed the licence, not whether it is already
    // exceeded without them.
    const wouldUse = seatsUsed + 1;
    const seatsExceeded = wouldUse > seatsAllowed;

    if (!seatsExceeded) {
        return {
            ...base,
            verdict: SEAT_VERDICT.WITHIN_LIMIT,
            reason: `Admitting this principal uses ${wouldUse} of ${seatsAllowed} seats.`,
        };
    }

    const graceMs = graceDays * DAY_MS;
    const startedMs = overageSince ? Date.parse(overageSince) : NaN;

    // First time over: disclose, start the clock, admit. Nobody has been told this
    // limit exists yet, and the first they hear of it must not be a refusal.
    if (!Number.isFinite(startedMs)) {
        return {
            ...base,
            seatsExceeded: true,
            startGrace: true,
            graceEndsAt: new Date(now + graceMs).toISOString(),
            verdict: SEAT_VERDICT.GRACE,
            reason:
                `This licence covers ${seatsAllowed} seat(s) and admitting this principal makes ${wouldUse}. ` +
                `They are admitted, and this is the first time the limit has been passed: further NEW principals ` +
                `will be refused after ${graceDays} day(s) unless the licence is extended or a seat falls idle.`,
        };
    }

    const graceEndsAt = new Date(startedMs + graceMs).toISOString();
    if (now < startedMs + graceMs) {
        return {
            ...base,
            seatsExceeded: true,
            graceEndsAt,
            verdict: SEAT_VERDICT.GRACE,
            reason:
                `This licence covers ${seatsAllowed} seat(s) and ${wouldUse} would be in use. ` +
                `The grace window that began on ${new Date(startedMs).toISOString()} ends ${graceEndsAt}; ` +
                'new principals are admitted and recorded until then.',
        };
    }

    return {
        ...base,
        seatsExceeded: true,
        refuse: true,
        graceEndsAt,
        verdict: SEAT_VERDICT.REFUSED,
        reason:
            `This licence covers ${seatsAllowed} seat(s), ${seatsUsed} are in use, and the grace window ` +
            `ended ${graceEndsAt}. This principal is not admitted. A seat is released after it has been idle, ` +
            'so this clears on its own if somebody has stopped using CAIRN; otherwise the licence needs more seats.',
    };
}
