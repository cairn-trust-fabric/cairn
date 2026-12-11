/**
 * tests/seat_roster.test.js
 * --------------------------
 * v3 B2 T2. Who has actually used this licence?
 *
 * ── WHAT THESE TESTS ARE SHAPED AROUND ──────────────────────────────────────
 *
 * Not the arithmetic of counting. The roster is a `Map` with extra steps, and a
 * suite that only proved 1 + 1 = 2 would pass against every version of this
 * module that gets the *identity* wrong — which is the only way it can fail in a
 * way anybody notices.
 *
 * So the load-bearing assertions are the ones about who is NOT a second person:
 *
 *   - T0 measured one human on this install appearing under two identifiers,
 *     because `governanceGate.js` writes `identity.sid || identity.username` and
 *     the SID resolves through a `whoami` that fails in some launch environments.
 *     **A roster that trusted the key alone would refuse the operator for
 *     changing shell**, and that is the first refusal B2 could possibly produce.
 *   - The reconciliation has to work in BOTH directions, because which
 *     identifier arrives first depends on nothing more principled than which
 *     shortcut was clicked.
 *   - And it must not over-merge: POSIX usernames are case-sensitive, so the
 *     rule that makes `alex` and `ALEX` one person on Windows must make them
 *     two on Linux. §56.16's lesson — a platform-conditional read makes half the
 *     rule untested on any given machine — so the platform is an argument here,
 *     never `process.platform`.
 *
 * ── AND THE COUNT THAT IS NOT A NUMBER ──────────────────────────────────────
 *
 * An unreadable roster reports `used: null`. Not 0. A limit that silently stops
 * applying when a file is damaged is worse than no limit, and "a number you
 * cannot compute is never zero" is this project's most-repeated finding.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `seat-roster-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const {
    readSeatRoster,
    recordPrincipal,
    describeSeatRoster,
    activeSeatsIn,
    seatKeyFor,
    seatIdleDays,
    reconcile,
    ROSTER_STATE,
    SEAT_BASIS,
    DEFAULT_IDLE_DAYS,
    TOUCH_DEBOUNCE_MS,
} = await import('../src/licensing/seatRoster.js');

const ROSTER_FILE = path.join(SUITE_VAULT, 'seats.json');
const T0 = Date.parse('2026-09-01T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** The operator, as `resolveIdentity()` builds them when `whoami /user` answers. */
const SID = {
    id: 'S-1-5-21-999-1001',
    username: 'alex',
    sid: 'S-1-5-21-999-1001',
    ledgerActor: 'S-1-5-21-999-1001',
    provenance: { id: 'os' },
};

/**
 * The SAME human, when it does not — and note `provenance.id` is **`os`**.
 *
 * This fixture is the whole point of the case. The username genuinely came from
 * the operating system, so the identity is `os`-graded while its identifier is
 * only a name. A roster that decided "is this weak?" from the trust grade would
 * call this strong, skip reconciliation, and mint the operator a second seat.
 * The first version of `seatKeyFor` did exactly that, and this fixture is what
 * exposed it. The case difference is deliberate too: Windows does not care,
 * POSIX does.
 */
const WEAK = {
    id: 'usr-alex',
    username: 'ALEX',
    sid: null,
    ledgerActor: 'ALEX',
    provenance: { id: 'os' },
};

/** Somebody who arrived through an identity provider. */
const IDP = { id: 'sub-abc-123', username: 'ada', provenance: { id: 'idp' } };

async function clearRoster() {
    await fs.rm(ROSTER_FILE, { force: true });
}

beforeEach(clearRoster);

describe('the key a principal is counted under', () => {
    test('is identity.id, graded by the provenance of identity.id', () => {
        expect(seatKeyFor(SID)).toMatchObject({ key: SID.sid, basis: SEAT_BASIS.CHECKED_OS, weak: false });
        expect(seatKeyFor(IDP)).toMatchObject({ key: IDP.id, basis: SEAT_BASIS.CHECKED_IDP, weak: false });

        // The one that matters: `os`-graded evidence, a username-shaped
        // identifier. Both facts are reported, and they are not the same fact.
        expect(seatKeyFor(WEAK)).toMatchObject({
            key: 'ALEX',
            basis: SEAT_BASIS.CHECKED_OS,
            weak: true,
        });
    });

    test('a bare username IS an identifier — a weak one, and the roster says which', () => {
        // Under the shared rule a username is what the ledger would record, so it
        // is what the seat is keyed on. Calling it "no identifier" would put the
        // roster and the evidence trail into disagreement about the same person.
        expect(seatKeyFor({ username: 'nobody' })).toMatchObject({ key: 'nobody', weak: true });
    });

    test('a principal with nothing to identify it at all is not a seat', () => {
        expect(seatKeyFor({}).key).toBeNull();
        expect(recordPrincipal({}, { now: T0 }).recorded).toBe(false);
    });
});

describe('one human is one seat, whichever identifier arrives first', () => {
    test('a username-derived key lands on the SID seat rather than minting a second', () => {
        expect(recordPrincipal(SID, { now: T0, platform: 'win32' }).how).toBe('new');

        const second = recordPrincipal(WEAK, { now: T0 + 2 * HOUR, platform: 'win32' });
        expect(second.recorded).toBe(true);
        expect(second.how).toBe('weak-onto-strong');
        expect(second.key).toBe(SID.sid);

        const described = describeSeatRoster({ now: T0 + 3 * HOUR });
        expect(described.used).toBe(1);
        expect(described.checked).toBe(1);
    });

    test('the reverse: a strong identifier supersedes the weak entry and keeps the earlier firstSeen', () => {
        recordPrincipal(WEAK, { now: T0, platform: 'win32' });
        const upgraded = recordPrincipal(SID, { now: T0 + 2 * HOUR, platform: 'win32' });

        expect(upgraded.how).toBe('strong-supersedes-weak');

        const described = describeSeatRoster({ now: T0 + 3 * HOUR });
        expect(described.used).toBe(1);
        expect(described.seats[0].key).toBe(SID.sid);
        expect(described.seats[0].basis).toBe(SEAT_BASIS.CHECKED_OS);
        // The person did not arrive when their SID started resolving.
        expect(described.seats[0].firstSeen).toBe(new Date(T0).toISOString());
    });

    test('POSIX usernames are case-sensitive, so the same two identities are two seats there', () => {
        recordPrincipal(SID, { now: T0, platform: 'linux' });
        recordPrincipal(WEAK, { now: T0 + 2 * HOUR, platform: 'linux' });

        expect(describeSeatRoster({ now: T0 + 3 * HOUR }).used).toBe(2);
    });

    test('an os-graded identity keyed only by a username is still reconciled, not counted twice', () => {
        // The regression. `whoami` failed, `os.userInfo()` did not, so the identity
        // is `os`-graded with a username-shaped identifier. Deciding weakness from
        // the trust grade called this a second person; deciding it from the
        // identifier does not.
        recordPrincipal(SID, { now: T0, platform: 'win32' });
        const same = recordPrincipal(WEAK, { now: T0 + 2 * HOUR, platform: 'win32' });

        expect(same.how).toBe('weak-onto-strong');
        expect(describeSeatRoster({ now: T0 + 3 * HOUR }).used).toBe(1);
    });

    test('reconcile never merges two principals who share no username', () => {
        const seats = [
            {
                key: SID.sid,
                basis: SEAT_BASIS.CHECKED_OS,
                idKind: 'sid',
                usernames: ['alex'],
                lastSeen: null,
                observations: 1,
            },
        ];
        const stranger = seatKeyFor({ id: 'usr-morgan', username: 'morgan', ledgerActor: 'morgan' });
        expect(reconcile(seats, stranger, 'win32')).toMatchObject({ entry: null, how: 'none' });
    });
});

describe('the count reports what it rests on', () => {
    test('checked and declared are counted apart', () => {
        recordPrincipal(SID, { now: T0, platform: 'win32' });
        recordPrincipal(IDP, { now: T0 + HOUR, platform: 'win32' });
        recordPrincipal(
            { id: 'usr-sam', username: 'sam', ledgerActor: 'sam', provenance: { id: 'builtin' } },
            { now: T0 + 2 * HOUR },
        );

        const described = describeSeatRoster({ now: T0 + 3 * HOUR });
        expect(described.used).toBe(3);
        expect(described.checked).toBe(2);
        expect(described.declared).toBe(1);
        // A number that mixed the two would claim verified usage it does not have.
        expect(described.checked + described.declared).toBe(described.used);
    });
});

describe('a seat is released when nobody has used it', () => {
    test('an idle seat leaves the count and is reported as released', () => {
        recordPrincipal(SID, { now: T0, platform: 'win32' });
        recordPrincipal(IDP, { now: T0 + HOUR, platform: 'win32' });

        expect(describeSeatRoster({ now: T0 + 2 * HOUR }).used).toBe(2);

        const later = describeSeatRoster({ now: T0 + (DEFAULT_IDLE_DAYS + 5) * DAY });
        expect(later.used).toBe(0);
        expect(later.released).toBe(2);
        // The window has to be disclosed with the number, or an operator meeting a
        // limit cannot tell how it was reached.
        expect(later.idleDays).toBe(DEFAULT_IDLE_DAYS);
    });

    test('an unparseable lastSeen counts as IN USE, which is the safe direction', () => {
        const roster = {
            seats: [{ key: 'k', basis: SEAT_BASIS.CHECKED_OS, usernames: [], lastSeen: 'never' }],
        };
        expect(activeSeatsIn(roster, { now: T0, idleDays: 1 })).toHaveLength(1);
    });

    test('the window falls back rather than accepting a value that is not a window', () => {
        const before = process.env.CAIRN_SEAT_IDLE_DAYS;
        try {
            process.env.CAIRN_SEAT_IDLE_DAYS = '0';
            expect(seatIdleDays()).toBe(DEFAULT_IDLE_DAYS);
            process.env.CAIRN_SEAT_IDLE_DAYS = '-7';
            expect(seatIdleDays()).toBe(DEFAULT_IDLE_DAYS);
            process.env.CAIRN_SEAT_IDLE_DAYS = 'a fortnight';
            expect(seatIdleDays()).toBe(DEFAULT_IDLE_DAYS);
            process.env.CAIRN_SEAT_IDLE_DAYS = '14';
            expect(seatIdleDays()).toBe(14);
        } finally {
            if (before === undefined) delete process.env.CAIRN_SEAT_IDLE_DAYS;
            else process.env.CAIRN_SEAT_IDLE_DAYS = before;
        }
    });
});

describe('a damaged roster is evidence', () => {
    test('the count is UNAVAILABLE rather than zero, and the file is not replaced', async () => {
        const damaged = '{ this was never JSON';
        await fs.writeFile(ROSTER_FILE, damaged, 'utf8');

        expect(readSeatRoster().state).toBe(ROSTER_STATE.UNREADABLE);

        const described = describeSeatRoster({ now: T0 });
        expect(described.available).toBe(false);
        // Not 0. Every consumer has to handle the absence explicitly.
        expect(described.used).toBeNull();

        const refused = recordPrincipal(SID, { now: T0, platform: 'win32' });
        expect(refused.recorded).toBe(false);
        expect(refused.state).toBe(ROSTER_STATE.UNREADABLE);

        // Byte for byte. Replacing it would destroy the only thing that could
        // explain what happened.
        expect(await fs.readFile(ROSTER_FILE, 'utf8')).toBe(damaged);
    });

    test('a roster whose seats are not a list is unreadable, not empty', async () => {
        await fs.writeFile(ROSTER_FILE, JSON.stringify({ rosterVersion: 1, seats: 'all of them' }), 'utf8');
        expect(readSeatRoster().state).toBe(ROSTER_STATE.UNREADABLE);
        expect(describeSeatRoster({ now: T0 }).used).toBeNull();
    });

    test('an entry naming no principal is dropped, and the drop is reported', async () => {
        await fs.writeFile(
            ROSTER_FILE,
            JSON.stringify({
                rosterVersion: 1,
                seats: [
                    { key: SID.id, basis: SEAT_BASIS.CHECKED_OS, lastSeen: new Date(T0).toISOString() },
                    {},
                ],
            }),
            'utf8',
        );

        const read = readSeatRoster();
        expect(read.state).toBe(ROSTER_STATE.READ);
        expect(read.roster.seats).toHaveLength(1);
        expect(read.reason).toMatch(/named no principal/);
    });

    test('an absent roster is ABSENT and empty, which is a different answer from damaged', () => {
        const read = readSeatRoster();
        expect(read.state).toBe(ROSTER_STATE.ABSENT);
        expect(read.roster.seats).toEqual([]);
        expect(describeSeatRoster({ now: T0 }).used).toBe(0);
    });
});

describe('the roster is not rewritten for every call', () => {
    test('a second observation inside the debounce window changes nothing on disk', async () => {
        recordPrincipal(SID, { now: T0, platform: 'win32' });
        const first = await fs.readFile(ROSTER_FILE, 'utf8');

        const again = recordPrincipal(SID, { now: T0 + TOUCH_DEBOUNCE_MS / 2, platform: 'win32' });
        expect(again.recorded).toBe(false);
        expect(again.reason).toMatch(/debounce/);
        expect(await fs.readFile(ROSTER_FILE, 'utf8')).toBe(first);
    });

    test('an observation beyond it moves lastSeen', () => {
        recordPrincipal(SID, { now: T0, platform: 'win32' });
        const moved = recordPrincipal(SID, { now: T0 + TOUCH_DEBOUNCE_MS + 1, platform: 'win32' });

        expect(moved.recorded).toBe(true);
        expect(describeSeatRoster({ now: T0 + 2 * TOUCH_DEBOUNCE_MS }).seats[0].lastSeen).toBe(
            new Date(T0 + TOUCH_DEBOUNCE_MS + 1).toISOString(),
        );
    });
});

describe('what this module deliberately does not do', () => {
    test('it holds no limit and refuses nobody', async () => {
        const src = await fs.readFile(new URL('../src/licensing/seatRoster.js', import.meta.url), 'utf8');
        // The separation is the honesty property, not a filing preference: metering
        // lives here and every comparison against a licence lives beside it, so
        // that "CAIRN counts" and "CAIRN refuses" can never be read as one claim.
        expect(src).not.toMatch(/\brefuse\w*\s*[:(=]/);
        expect(src).not.toMatch(/licenceSeats|licenseSeats|loadLicence/);
    });
});
