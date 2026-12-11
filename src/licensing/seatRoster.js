/**
 * src/licensing/seatRoster.js
 * ---------------------------
 * Who has actually used this licence?
 *
 * v3 B2, and `docs/B2-SEATS-PLAN.md` T2. ADR-0021 §6 as superseded on 2026-09-03.
 *
 * ── WHAT THIS IS, AND THE ONE THING IT IS NOT ───────────────────────────────
 *
 * This file COUNTS. It holds no limit, reads no licence, and refuses nobody —
 * every comparison against the number a licence carries lives in the decision
 * function beside it, so that this module can be driven, and read, as a plain
 * question of fact: which distinct principals has this install seen, and when.
 *
 * The separation is not tidiness. `docs/CLAIMS.md` carries copy protection as
 * **Never**, and the difference between honest metering and a thing sold as
 * enforcement is exactly the difference between this file and the one that acts
 * on it. Keeping them apart makes that visible in the directory listing.
 *
 * ── WHY THE ROSTER IS NOT DERIVED FROM THE LEDGER ───────────────────────────
 *
 * The obvious implementation is `SELECT DISTINCT actor FROM decision_ledger`, and
 * it is wrong. Measured on 2026-09-03 against 2,026 records on a single-user
 * desktop, that query returns **17**:
 *
 *   - 228 records name a PILLAR (`PATH`, `forge`, `BEACON`) — `meter.js` and
 *     `egressGate.js` write the pillar into the actor column by design;
 *   - 73 name a comma-joined LIST of pillars;
 *   - 182 are placeholders (`unassigned`, `unknown`, `unattributed`);
 *   - and 1,455 name the operator by OS SID while 46 name the SAME operator by
 *     username, because `governanceGate.js` writes `identity.sid ||
 *     identity.username` and the SID resolves through a `whoami` that fails when
 *     a shell puts Git for Windows' copy ahead of System32.
 *
 * The true number of humans is one. A count built on that column would sell an
 * operator fifty seats and then tell them they had used seventeen.
 *
 * So the roster is built from `resolveIdentity()`'s principal, recorded when a
 * principal ARRIVES rather than reconstructed afterwards, and it keys on
 * `actorForIdentity()` — the same single rule both ledger writers use, so a seat
 * and the records that seat produced carry the same string.
 *
 * ── THE RECONCILIATION RULE, AND WHY IT IS STILL LOAD-BEARING ───────────────
 *
 * The PATH fix and the per-machine anchor (`actorAnchor.js`, 2026-09-03) remove
 * the cause going forward: `whoami.exe` is resolved absolutely and the chosen
 * name is pinned. `reconcile` is therefore no longer the only thing standing
 * between the operator and a second seat — and it is kept, because it covers what
 * the anchor cannot. An install whose anchor was written before its SID ever
 * resolved holds a username; a domain account seen on a machine that has not
 * anchored it yet arrives as one. A weak key therefore lands on an existing
 * strongly-keyed entry recording the same username, and a strong key absorbs the
 * weak entry it supersedes.
 *
 * Username comparison is delegated to `principalsMatch`, which already knows that
 * Windows account names are case-insensitive and POSIX ones are not; writing that
 * rule a second time here is the two-routes-drift defect this project has hit
 * five times.
 *
 * ── A SEAT IS RELEASED, OR THE NUMBER STOPS DESCRIBING ANYTHING ─────────────
 *
 * A seat nobody has used for `seatIdleDays()` is not in use. Without release,
 * ordinary staff turnover exhausts a licence and the count becomes a record of
 * everyone who ever logged in — which is not what anybody buys, and not what the
 * word means. The window is configurable and must be disclosed wherever the count
 * is shown; an operator meeting a limit is entitled to know how it was reached.
 *
 * ── A DAMAGED ROSTER IS EVIDENCE ────────────────────────────────────────────
 *
 * `vaultOwner.js` rule 3, applied to a second subject: a roster that cannot be
 * read is never overwritten, and never degrades to "nobody has used this". A
 * flattering default is how a limit silently stops applying, and it is the exact
 * failure this project keeps finding — a number that could not be computed is
 * never zero.
 */

import fs from 'fs';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { ATTRIBUTE_SOURCE } from '../trust/schemas.js';
import { actorForIdentity, subjectForIdentity, ACTOR_ID_KIND } from '../trust/actorSubject.js';
import { principalsMatch } from '../trust/vaultOwner.js';

const ROSTER_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'seats.json');

/** How a read of the roster file ended. */
export const ROSTER_STATE = Object.freeze({
    /** No roster file. Every install before B2, and every install nobody has used. */
    ABSENT: 'ABSENT',
    /** Read and parsed. */
    READ: 'READ',
    /** A file exists and could not be understood. Never overwritten, never assumed empty. */
    UNREADABLE: 'UNREADABLE',
});

/**
 * How a recorded seat's identifier was established.
 *
 * Not a copy of `ATTRIBUTE_SOURCE` — it is derived from it, and the derivation is
 * the point: `idp` and `os` are checks, everything else is somebody's word. A
 * count that does not carry this distinction reports verified usage where it has
 * assertions, which is the class of overclaim `docs/CLAIMS.md` exists to prevent.
 */
export const SEAT_BASIS = Object.freeze({
    /** An identity provider verified it and CAIRN checked the signature. */
    CHECKED_IDP: 'checked:idp',
    /** The operating system said so. Strong, and local. */
    CHECKED_OS: 'checked:os',
    /** Derived from a username because no stronger identifier resolved. */
    DECLARED: 'declared',
});

/** The default idle window, in days, after which a seat is released. */
export const DEFAULT_IDLE_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long may a seat sit unused before it is released?
 *
 * Read per call rather than captured at import, so a test and an operator can
 * both change it without reloading the module. An unparseable or non-positive
 * value falls back to the default and says nothing clever about it: a window of
 * zero would release every seat the moment it was taken, and a negative one is
 * not a window.
 */
export function seatIdleDays() {
    const raw = Number(process.env.CAIRN_SEAT_IDLE_DAYS);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_IDLE_DAYS;
}

/**
 * Do not rewrite the file for every call on a principal already recorded.
 *
 * `lastSeen` exists to answer "is this seat still in use", and that question has
 * a resolution of days. Persisting it at the resolution of a request would put a
 * filesystem write in the authorisation path to record something no reader can
 * distinguish from the value already there.
 */
export const TOUCH_DEBOUNCE_MS = 60 * 60 * 1000;

/**
 * The identifier this principal is counted under, and what it rests on.
 *
 * ── THE KEY IS THE LEDGER'S ACTOR, NOT A SECOND DERIVATION OF IT ────────────
 *
 * `actorForIdentity()` is the single rule for "what identifies this principal",
 * shared with both ledger writers and pinned per machine by `actorAnchor.js`.
 * Calling it rather than deriving a key here means a seat and the decision
 * records that seat produced carry the SAME string — so a count can be traced to
 * the evidence behind it — and it means the two cannot drift, which is the defect
 * this project has hit in the fleet table, in `detectLanguage`, in the model
 * advisor and in the version string.
 *
 * ── WEAKNESS IS A PROPERTY OF THE IDENTIFIER, NOT OF THE TRUST GRADE ────────
 *
 * These are two questions and the first version of this function ran them
 * together, which was wrong in the one case that matters. When `whoami` failed
 * but `os.userInfo()` answered, `provenance.id` was **`os`** — the username
 * genuinely came from the operating system — while the identifier was a
 * *username*. Grading weakness off provenance therefore called that identity
 * strong, skipped reconciliation, and minted the operator a second seat: exactly
 * the failure the reconciliation exists to prevent, reached by the exact path T0
 * measured. `idKind` answers the shape question directly, so the two stay apart:
 *
 *   - `basis` — how good is the evidence for who this is (`idp`, `os`, or a
 *     claim). It is what the checked/declared split reports.
 *   - `idKind` — what SORT of identifier this is (`idp-subject`, `sid`,
 *     `username`). It is what decides whether reconciliation has to run.
 */
export function seatKeyFor(identity = {}) {
    const grade = identity?.provenance?.id ?? null;
    const username = typeof identity?.username === 'string' ? identity.username : null;
    const actor = actorForIdentity(identity);
    const key = typeof actor === 'string' && actor ? actor : null;
    const idKind = key ? subjectForIdentity(identity).idKind : null;

    let basis = SEAT_BASIS.DECLARED;
    if (grade === ATTRIBUTE_SOURCE.IDP) basis = SEAT_BASIS.CHECKED_IDP;
    else if (grade === ATTRIBUTE_SOURCE.OS) basis = SEAT_BASIS.CHECKED_OS;

    return {
        key,
        basis,
        idKind,
        username,
        /**
         * A weak key is one that is only a username. It may collide with a
         * stronger entry for the same human, and `reconcile` is what stops that
         * becoming a second seat.
         */
        weak: idKind === ACTOR_ID_KIND.USERNAME,
    };
}

/** Is this entry a check by somebody other than the subject, or the subject's own word? */
export function seatIsChecked(entry) {
    return entry?.basis === SEAT_BASIS.CHECKED_IDP || entry?.basis === SEAT_BASIS.CHECKED_OS;
}

/**
 * Is this entry keyed by something better than a name?
 *
 * The reconciliation question, and deliberately NOT `seatIsChecked`. An entry can
 * rest on `os`-graded evidence and still be keyed by a username — that is the
 * degraded Windows identity, and treating it as strong is what produced the
 * second seat this module exists to avoid.
 */
export function seatIsStronglyKeyed(entry) {
    return Boolean(entry?.idKind) && entry.idKind !== ACTOR_ID_KIND.USERNAME;
}

/**
 * The roster on disk, with no comparison and no side effects.
 *
 * Never throws. A caller deciding whether to refuse somebody must be able to tell
 * "nobody has used this" from "the answer is unavailable", and an exception makes
 * those two indistinguishable at every call site that forgets a try.
 */
export function readSeatRoster() {
    let raw;
    try {
        raw = fs.readFileSync(ROSTER_PATH(), 'utf8');
    } catch {
        return {
            state: ROSTER_STATE.ABSENT,
            roster: { rosterVersion: 1, overageSince: null, seats: [] },
            reason: 'This install has no seat roster. That is every install before v3 B2, and every install nobody has used.',
        };
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return {
            state: ROSTER_STATE.UNREADABLE,
            roster: null,
            reason:
                `The seat roster is not valid JSON (${e.message}). It is left in place rather than replaced, ` +
                'and the seat count is UNAVAILABLE rather than zero.',
        };
    }

    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.seats)) {
        return {
            state: ROSTER_STATE.UNREADABLE,
            roster: null,
            reason:
                'The seat roster does not contain a list of seats. It is left in place rather than replaced, ' +
                'and the seat count is UNAVAILABLE rather than zero.',
        };
    }

    // Entries are normalised on read rather than trusted, because this file is in
    // a directory the operator can edit and a malformed entry must not be able to
    // make the count larger. Anything without a key is dropped; a dropped entry is
    // reported so it is not silent.
    const seats = [];
    let dropped = 0;
    for (const entry of parsed.seats) {
        if (!entry || typeof entry !== 'object' || typeof entry.key !== 'string' || !entry.key) {
            dropped++;
            continue;
        }
        seats.push({
            key: entry.key,
            basis: Object.values(SEAT_BASIS).includes(entry.basis) ? entry.basis : SEAT_BASIS.DECLARED,
            idKind: Object.values(ACTOR_ID_KIND).includes(entry.idKind)
                ? entry.idKind
                : ACTOR_ID_KIND.USERNAME,
            usernames: Array.isArray(entry.usernames)
                ? entry.usernames.filter((u) => typeof u === 'string' && u)
                : [],
            firstSeen: typeof entry.firstSeen === 'string' ? entry.firstSeen : null,
            lastSeen: typeof entry.lastSeen === 'string' ? entry.lastSeen : null,
            observations: Number.isFinite(entry.observations) ? entry.observations : 0,
        });
    }

    return {
        state: ROSTER_STATE.READ,
        roster: {
            rosterVersion: 1,
            // When this install first went over its licence's limit, or null.
            // Held with the roster rather than beside it because it is a fact
            // ABOUT this set of seats, and a grace window in a second file could
            // outlive the count that started it.
            overageSince: typeof parsed.overageSince === 'string' ? parsed.overageSince : null,
            seats,
        },
        reason: dropped
            ? `${dropped} roster entr${dropped === 1 ? 'y' : 'ies'} named no principal and were ignored.`
            : null,
    };
}

/**
 * Find the entry this principal should land on, allowing for the two-key problem.
 *
 * Exported because it is the rule the tests have to be able to drive directly:
 * a bug here does not produce a wrong number, it produces a refusal aimed at the
 * wrong person.
 */
export function reconcile(seats, { key, username, weak, idKind }, platform = process.platform) {
    const exact = seats.find((s) => s.key === key);
    if (exact) return { entry: exact, how: 'key' };

    if (!username) return { entry: null, how: 'none' };

    // ── RECONCILIATION IS AN OS-NAMESPACE REPAIR, AND STOPS AT ITS EDGE ─────
    //
    // This function exists for ONE problem: `whoami` fails, and a single human
    // appears under both a SID and a username. That is an operating-system
    // problem, and the username is the only thing linking the two.
    //
    // A username from an identity provider is a different fact in a different
    // namespace. `alex` on this Windows host and `alex` from an IdP are not
    // the same person, and matching them found — in the adversarial review of
    // 2026-09-04 — that an SSO principal whose username claim collided with a
    // username-keyed seat holder SUPERSEDED that seat: it consumed no seat, and
    // the holder's entry was overwritten with the arrival's key.
    //
    // Two principals became one seat, the limit under-counted, and the
    // operator's own record was replaced by the newcomer's.
    //
    // An IdP subject needs no reconciliation. It is globally unique and
    // provider-namespaced by construction, so it is never the ambiguous case
    // this function was written for — in EITHER direction, which is why both
    // sides are checked rather than just the arrival.
    //
    // ADR-0021's own V2 readiness finding 2, in a new place: usernames and roles
    // sharing one flat namespace. Same mistake, one layer out.
    const IDP = 'idp-subject';

    if (idKind === IDP) return { entry: null, how: 'none' };
    const sameNamespace = (entry) => entry.idKind !== IDP;

    // A username-derived key lands on a strong entry that has seen the same
    // username. This is the SID-resolution failure, and without it the operator
    // becomes their own second seat.
    if (weak) {
        const strong = seats.find(
            (s) =>
                sameNamespace(s) &&
                seatIsStronglyKeyed(s) &&
                s.usernames.some((u) => principalsMatch({ username: u }, { username }, platform)),
        );
        if (strong) return { entry: strong, how: 'weak-onto-strong' };
        return { entry: null, how: 'none' };
    }

    // The other direction: a strong key arriving where only a weak entry exists
    // supersedes it. The weak entry is absorbed rather than left beside its own
    // upgrade, which would be the same double count with the halves swapped.
    const superseded = seats.find(
        (s) =>
            sameNamespace(s) &&
            !seatIsStronglyKeyed(s) &&
            s.usernames.some((u) => principalsMatch({ username: u }, { username }, platform)),
    );
    if (superseded) return { entry: superseded, how: 'strong-supersedes-weak' };

    return { entry: null, how: 'none' };
}

/**
 * Record that this principal used the licence.
 *
 * Returns what it found and what it did, so a caller can disclose it — the shape
 * `adoptVault` uses, and for the same reason: a silent write and a silent refusal
 * to write look identical from outside.
 */
export function recordPrincipal(identity = {}, { now = Date.now(), platform = process.platform } = {}) {
    const derived = seatKeyFor(identity);
    if (!derived.key) {
        return {
            recorded: false,
            state: ROSTER_STATE.ABSENT,
            key: null,
            reason: 'The acting principal has no identifier, so there is nothing to record a seat against.',
        };
    }

    const read = readSeatRoster();
    if (read.state === ROSTER_STATE.UNREADABLE) {
        // Rule 3. A damaged record is evidence, and replacing it destroys the only
        // thing that could explain what happened.
        return { recorded: false, state: read.state, key: derived.key, reason: read.reason };
    }

    const seats = read.roster.seats;
    const { entry, how } = reconcile(seats, derived, platform);
    const iso = new Date(now).toISOString();

    if (!entry) {
        seats.push({
            key: derived.key,
            basis: derived.basis,
            idKind: derived.idKind,
            usernames: derived.username ? [derived.username] : [],
            firstSeen: iso,
            lastSeen: iso,
            observations: 1,
        });
        return persist(read.roster, {
            key: derived.key,
            how: 'new',
            reason: `A principal not previously recorded on this install has been added to the seat roster (${derived.basis}).`,
        });
    }

    // An entry being superseded takes the stronger identifier and keeps the older
    // `firstSeen`: the person did not arrive when their SID started resolving.
    if (how === 'strong-supersedes-weak') {
        entry.key = derived.key;
        entry.basis = derived.basis;
        entry.idKind = derived.idKind;
    }

    if (derived.username && !entry.usernames.includes(derived.username)) {
        entry.usernames.push(derived.username);
    }
    entry.observations += 1;

    const lastSeenMs = entry.lastSeen ? Date.parse(entry.lastSeen) : NaN;
    const moved = !Number.isFinite(lastSeenMs) || now - lastSeenMs >= TOUCH_DEBOUNCE_MS;
    if (!moved && how !== 'strong-supersedes-weak') {
        // Nothing a reader could distinguish has changed. Not writing is the
        // correct outcome, and it is reported rather than returned as a failure.
        return {
            recorded: false,
            state: ROSTER_STATE.READ,
            key: entry.key,
            how,
            reason: 'This principal was already recorded within the debounce window; the roster is unchanged.',
        };
    }

    entry.lastSeen = iso;
    return persist(read.roster, {
        key: entry.key,
        how,
        reason:
            how === 'weak-onto-strong'
                ? 'This principal arrived under a username-derived identifier and was reconciled onto the seat already held by the same account.'
                : how === 'strong-supersedes-weak'
                  ? 'This principal arrived under a stronger identifier, which has replaced the username-derived one on the seat it already held.'
                  : 'An existing seat was touched.',
    });
}

/**
 * Which recorded seats are still in use?
 *
 * Pure, and takes the clock, so both sides of the window can be driven in a test
 * without waiting a month. An entry whose `lastSeen` cannot be parsed counts as
 * IN USE — the safe direction, because the alternative is a limit that stops
 * applying whenever a timestamp is damaged.
 */
export function activeSeatsIn(roster, { now = Date.now(), idleDays = seatIdleDays() } = {}) {
    const cutoff = now - idleDays * DAY_MS;
    return (roster?.seats ?? []).filter((entry) => {
        const ms = entry.lastSeen ? Date.parse(entry.lastSeen) : NaN;
        if (!Number.isFinite(ms)) return true;
        return ms >= cutoff;
    });
}

/**
 * The whole answer, in the shape a UI, an API response and a decision all need.
 *
 * `available` is the field that matters and the one it would be easiest to leave
 * out: when the roster cannot be read, `used` is **null**, not 0. Every consumer
 * has to handle that explicitly, which is the intent.
 */
export function describeSeatRoster({ now = Date.now(), idleDays = seatIdleDays() } = {}) {
    const read = readSeatRoster();

    if (read.state === ROSTER_STATE.UNREADABLE) {
        return {
            available: false,
            state: read.state,
            used: null,
            checked: null,
            declared: null,
            released: null,
            overageSince: null,
            idleDays,
            seats: [],
            reason: read.reason,
        };
    }

    const active = activeSeatsIn(read.roster, { now, idleDays });
    const checked = active.filter(seatIsChecked).length;

    return {
        available: true,
        state: read.state,
        used: active.length,
        checked,
        declared: active.length - checked,
        released: read.roster.seats.length - active.length,
        overageSince: read.roster.overageSince ?? null,
        idleDays,
        seats: active.map((entry) => ({
            key: entry.key,
            basis: entry.basis,
            idKind: entry.idKind,
            firstSeen: entry.firstSeen,
            lastSeen: entry.lastSeen,
            observations: entry.observations,
        })),
        reason: read.reason,
    };
}

/**
 * Record when this install first went over its licence's limit, or that it no
 * longer is.
 *
 * Separate from `recordPrincipal` because it is a different kind of fact and has
 * a different failure mode: a roster that cannot be read must not have a grace
 * window written onto it, since the window would then be the only thing in a file
 * whose seats were lost. Returns what it did, like everything else here.
 */
export function setOverageSince(iso) {
    const read = readSeatRoster();
    if (read.state === ROSTER_STATE.UNREADABLE) {
        return { recorded: false, state: read.state, reason: read.reason };
    }
    if ((read.roster.overageSince ?? null) === (iso ?? null)) {
        return {
            recorded: false,
            state: read.state,
            reason: 'The overage marker is already what it should be.',
        };
    }
    read.roster.overageSince = iso ?? null;
    return persist(read.roster, {
        key: null,
        how: 'overage',
        reason: iso
            ? `This install passed its licence's seat limit at ${iso}; the grace window starts there.`
            : 'This install is back within the seat limit on its licence; the grace window is cleared.',
    });
}

/**
 * Write the roster, replacing it whole.
 *
 * Temp-then-rename, because the alternative is a truncated file after a crash and
 * this module's whole contract is that an unreadable roster is never assumed to
 * be an empty one — a guarantee it should not be relying on the caller's power
 * supply to keep.
 */
function persist(roster, result) {
    const target = ROSTER_PATH();
    const body = {
        rosterVersion: 1,
        updatedAt: new Date().toISOString(),
        overageSince: roster.overageSince ?? null,
        seats: roster.seats,
        _note:
            'Written by CAIRN to record which distinct principals have used this licence. This is METERING, ' +
            'not copy protection: anyone who can write this directory can rewrite this file, and CAIRN does ' +
            'not pretend otherwise. A seat is released after an idle period. See docs/B2-SEATS-PLAN.md.',
    };

    const tmp = `${target}.tmp-${process.pid}`;
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(body, null, 2), 'utf8');
        fs.renameSync(tmp, target);
    } catch (e) {
        try {
            fs.unlinkSync(tmp);
        } catch {
            /* the temp file is not worth a second failure */
        }
        return {
            recorded: false,
            state: ROSTER_STATE.READ,
            key: result.key,
            how: result.how,
            reason: `The seat roster could not be written: ${e.message}. The count is unchanged.`,
        };
    }

    return { recorded: true, state: ROSTER_STATE.READ, ...result };
}
