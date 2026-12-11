/**
 * src/licensing/seatAdmission.js
 * -------------------------------
 * The one place a seat is actually granted or refused.
 *
 * v3 B2 T3 and T4. `seatRoster.js` counts, `seatDecision.js` decides, and this
 * does the two things neither of them may: it touches the world, and it writes
 * what happened into the hash-chained record.
 *
 * ── WHY THE EFFECTS ARE HERE AND NOT IN THE DECISION ────────────────────────
 *
 * `seatDecision()` takes a clock and returns data. That is what lets an install
 * which upgrades into a licence it already exceeds be driven through its whole
 * grace window in a unit test, in milliseconds, with no mocks. The moment it
 * loaded a licence or read a file, every one of those cases would need a fixture
 * on disk and half of them would stop being written.
 *
 * ── WHY A REFUSAL IS A LEDGER RECORD ────────────────────────────────────────
 *
 * An operator who meets a limit is entitled to show an auditor when it started
 * and what it stopped, and a limit that leaves no trace is indistinguishable from
 * a bug from the outside. So the state CHANGES are recorded — the first overage,
 * the clearing of it, and every refusal — and the ordinary admissions are not,
 * because a record per login is noise that would bury the three events that
 * matter.
 *
 * ── WHAT IS DELIBERATELY NOT RECORDED AS A REFUSAL ──────────────────────────
 *
 * A damaged roster. `seatDecision` admits on an unavailable count, and this
 * reports the damage as damage rather than as a seat event, because a reader who
 * saw `SEAT_REFUSED` records stop appearing would otherwise conclude the limit
 * was being met.
 */

import { loadLicence } from './licenseManager.js';
import {
    readSeatRoster,
    recordPrincipal,
    activeSeatsIn,
    reconcile,
    seatKeyFor,
    setOverageSince,
    seatIdleDays,
    ROSTER_STATE,
} from './seatRoster.js';
import { seatDecision, SEAT_VERDICT } from './seatDecision.js';

/**
 * Ask whether this principal may hold a seat, and record the answer.
 *
 * Returns `{ ok, decision }`. `ok: false` is a refusal a caller must honour;
 * everything else — including every branch where enforcement is off, the count is
 * unknown, or the install is inside its grace window — returns `ok: true` with a
 * verdict saying which.
 *
 * @param {object} identity        as `resolveIdentity()` returns it.
 * @param {object} [options]
 * @param {number} [options.now]
 * @param {string} [options.processOwnerKey] the actor of the account running this
 *        node. Resolved lazily when absent; passed in by callers that already
 *        know it, and by every test, so the answer never depends on the host.
 */
export async function admitPrincipal(identity, { now = Date.now(), processOwnerKey, platform } = {}) {
    const derived = seatKeyFor(identity);

    // Nothing to count. Admitting is the only honest answer: refusing would make
    // an unidentifiable principal MORE restricted than a named one, which inverts
    // the whole point of counting people.
    if (!derived.key) {
        return {
            ok: true,
            decision: {
                verdict: SEAT_VERDICT.COUNT_UNAVAILABLE,
                refuse: false,
                seatsAllowed: null,
                seatsUsed: null,
                seatsExceeded: false,
                graceEndsAt: null,
                reason: 'This principal carries no identifier, so it cannot be counted against a seat limit.',
            },
        };
    }

    const read = readSeatRoster();
    const damaged = read.state === ROSTER_STATE.UNREADABLE;

    const active = damaged ? [] : activeSeatsIn(read.roster, { now, idleDays: seatIdleDays() });
    const held = damaged ? null : reconcile(active, derived, platform).entry;

    let licence = null;
    try {
        licence = await loadLicence();
    } catch {
        // A licence that cannot be read is not a licence for nobody. The decision
        // falls through with no stated limit, which admits — and the licence layer
        // reports its own failure through its own surface.
    }

    const ownerKey = processOwnerKey ?? (await resolveProcessOwnerKey());

    const decision = seatDecision({
        seatsAllowed: licence?.seats ?? null,
        seatsUsed: damaged ? null : active.length,
        holdsSeat: Boolean(held),
        isProcessOwner: Boolean(ownerKey) && ownerKey === derived.key,
        overageSince: damaged ? null : (read.roster.overageSince ?? null),
        now,
    });

    if (damaged) {
        return { ok: true, decision: { ...decision, rosterDamaged: true, rosterReason: read.reason } };
    }

    // ── THE STATE CHANGES, RECORDED ONCE EACH ───────────────────────────────
    if (decision.startGrace) {
        setOverageSince(new Date(now).toISOString());
        await record(identity, 'SEAT_LIMIT_PASSED', decision);
    } else if (!decision.seatsExceeded && read.roster.overageSince) {
        // Back under the limit — usually because a seat fell idle. Clearing the
        // marker is what makes the grace window a window rather than a one-way
        // door: an install that shrinks below its limit and grows past it again
        // gets told again, rather than being refused on a clock it was never
        // shown a second time.
        setOverageSince(null);
        await record(identity, 'SEAT_LIMIT_CLEARED', decision);
    }

    if (decision.refuse) {
        await record(identity, 'SEAT_REFUSED', decision);
        return { ok: false, decision };
    }

    // Admitted, so the seat is taken up — including when enforcement is off.
    // Metering does not wait for the flag: the roster has to be populated BEFORE
    // a limit starts applying, or the day it is switched on every existing user
    // looks new and the install refuses its own people.
    recordPrincipal(identity, { now, platform });

    return { ok: true, decision };
}

/**
 * The actor of the account this node runs as.
 *
 * Imported lazily. `governanceGate.js` imports most of the trust layer, and a
 * static import from the licensing layer into it would make the two mutually
 * dependent for one string.
 */
async function resolveProcessOwnerKey() {
    try {
        const { resolveIdentity } = await import('../trust/governanceGate.js');
        const owner = await resolveIdentity();
        return seatKeyFor(owner).key;
    } catch {
        // Unknown, and that is the safe direction: an unresolved process owner
        // means the process-owner exemption does not fire, and the principal is
        // judged on the roster like anybody else. It never means "refuse".
        return null;
    }
}

/**
 * Put a seat event in the hash-chained record.
 *
 * **Awaited, not fired and forgotten.** A refusal is told to a person, and the
 * evidence for it should exist before they are told — otherwise a crash between
 * the two leaves a user who was refused and an install with no record of
 * refusing them, which is the shape of an unfalsifiable limit.
 *
 * It is still never the reason a login fails. A ledger that cannot be written is
 * a larger problem than this event, and throwing from here would turn a
 * disclosure into an outage — `vaultOwner.recordOwnershipEvent`'s rule.
 */
async function record(identity, decisionName, verdict) {
    try {
        // Imported here rather than at module load: the ledger opens a database,
        // and the licensing layer is imported by surfaces that never write one.
        const { appendDecision } = await import('../trust/ledgerStore.js');
        const { actorForIdentity, subjectForIdentity } = await import('../trust/actorSubject.js');
        appendDecision({
            actor: actorForIdentity(identity),
            decision: decisionName,
            outcome: verdict.refuse ? 'REFUSED' : 'EXECUTED',
            reasoning: verdict.reason,
            payload: {
                seatVerdict: verdict.verdict,
                seatsAllowed: verdict.seatsAllowed,
                seatsUsed: verdict.seatsUsed,
                graceEndsAt: verdict.graceEndsAt,
                actorSubject: subjectForIdentity(identity),
            },
        });
    } catch {
        /* disclosure is best-effort; a login is not */
    }
}
