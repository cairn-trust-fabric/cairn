/**
 * tests/seat_enforcement.test.js
 * -------------------------------
 * v3 B2 T7. The acceptance the execution plan names for the seats item.
 *
 * ── WHY THE NEGATIVES ARE THE TEST ──────────────────────────────────────────
 *
 * B3's lesson, written into this plan before any of it was built: *a test that
 * only proves the grant would pass against a ladder that grants everyone
 * everything.* The inverse holds here and is worse. A suite that only proved
 * "the eleventh person is refused" would pass against a build that refused the
 * tenth, the first, and the operator — and the operator is the person most likely
 * to meet a bug in a licensing feature, because they are the only one who is
 * definitely using it.
 *
 * So each case below names somebody who must NOT be refused, and the one case
 * that refuses is fenced by four that do not.
 *
 * ── AND THE GRACE WINDOW IS DRIVEN ON BOTH SIDES ────────────────────────────
 *
 * An install that upgrades into a licence it already exceeds is the migration
 * risk, and §43.2 is this project's scar from a migration nobody drove. The
 * window is therefore tested by moving the clock across it with the same inputs,
 * which is only possible because `seatDecision` takes `now` as an argument and
 * touches nothing.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `seat-enforcement-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { seatDecision, seatGraceDays, SEAT_VERDICT, DEFAULT_GRACE_DAYS } =
    await import('../src/licensing/seatDecision.js');
const { SEATS_ENFORCED } = await import('../src/licensing/licenseManager.js');
const { admitPrincipal } = await import('../src/licensing/seatAdmission.js');
const { describeSeatRoster } = await import('../src/licensing/seatRoster.js');
const { listDecisions, initLedger } = await import('../src/trust/ledgerStore.js');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-09-01T10:00:00.000Z');

/** A licence of one, one seat taken, and somebody new at the door. */
const AT_THE_LIMIT = { seatsAllowed: 1, seatsUsed: 1, holdsSeat: false, isProcessOwner: false };

describe('the flag means what it says', () => {
    test('SEATS_ENFORCED is true, and this suite is what earns that', () => {
        expect(SEATS_ENFORCED).toBe(true);
    });

    test('with enforcement off, the same inputs refuse nobody', () => {
        const d = seatDecision({ ...AT_THE_LIMIT, now: T0, overageSince: null, enforced: false });
        expect(d.refuse).toBe(false);
        expect(d.verdict).toBe(SEAT_VERDICT.NOT_ENFORCED);
        // And it does not quietly start a grace window either — a build that is
        // not enforcing must not be accumulating state that makes the first
        // enforced day retroactive.
        expect(d.startGrace).toBe(false);
    });
});

describe('who is never refused', () => {
    test('[1] the process owner, at the limit and long past any grace', () => {
        const d = seatDecision({
            ...AT_THE_LIMIT,
            isProcessOwner: true,
            overageSince: new Date(T0 - 400 * DAY).toISOString(),
            now: T0,
        });
        expect(d.refuse).toBe(false);
        expect(d.verdict).toBe(SEAT_VERDICT.PROCESS_OWNER);
    });

    test('[2] anybody already holding a seat, at the limit and long past any grace', () => {
        const d = seatDecision({
            ...AT_THE_LIMIT,
            holdsSeat: true,
            overageSince: new Date(T0 - 400 * DAY).toISOString(),
            now: T0,
        });
        expect(d.refuse).toBe(false);
        expect(d.verdict).toBe(SEAT_VERDICT.HOLDS_SEAT);
    });

    test('[3] anybody at all, when the roster could not be read', () => {
        // `seatRoster` reports `null` rather than 0 precisely so this branch can
        // exist. Refusing on an unknown count is refusing on a guess.
        const d = seatDecision({
            ...AT_THE_LIMIT,
            seatsUsed: null,
            overageSince: new Date(T0 - 400 * DAY).toISOString(),
            now: T0,
        });
        expect(d.refuse).toBe(false);
        expect(d.verdict).toBe(SEAT_VERDICT.COUNT_UNAVAILABLE);
    });

    test('[4] anybody, on a licence that states no limit', () => {
        // Every licence minted before B2 has no `seats` field or a defaulted one.
        // Reading an absent limit as a limit of zero would refuse every user of
        // every licence already issued.
        const d = seatDecision({ ...AT_THE_LIMIT, seatsAllowed: null, now: T0 });
        expect(d.refuse).toBe(false);
        expect(d.verdict).toBe(SEAT_VERDICT.WITHIN_LIMIT);
    });

    test('[5] the first arrival over the limit — it discloses instead', () => {
        const d = seatDecision({ ...AT_THE_LIMIT, overageSince: null, now: T0 });
        expect(d.refuse).toBe(false);
        expect(d.verdict).toBe(SEAT_VERDICT.GRACE);
        expect(d.seatsExceeded).toBe(true);
        // It asks the caller to start the clock, rather than starting it itself.
        expect(d.startGrace).toBe(true);
        expect(Date.parse(d.graceEndsAt)).toBe(T0 + seatGraceDays() * DAY);
        // And it says what will happen, in the refusal's own words, before it
        // happens. A limit whose first mention is a refusal is an undeclared one.
        expect(d.reason).toMatch(/refused after/i);
    });
});

describe('who is refused, and only then', () => {
    test('[6] a NEW principal, over the limit, after the grace window has ended', () => {
        const started = new Date(T0).toISOString();
        const after = T0 + (DEFAULT_GRACE_DAYS + 1) * DAY;

        const d = seatDecision({ ...AT_THE_LIMIT, overageSince: started, now: after });
        expect(d.refuse).toBe(true);
        expect(d.verdict).toBe(SEAT_VERDICT.REFUSED);
        // The remedy is named. A refusal that says only "no" sends an operator to
        // support; this one tells them a seat is released when it goes idle.
        expect(d.reason).toMatch(/idle/i);
        expect(d.reason).toMatch(/more seats/i);
    });

    test('the same inputs one day earlier are admitted — the window is a window', () => {
        const started = new Date(T0).toISOString();
        const inside = T0 + (DEFAULT_GRACE_DAYS - 1) * DAY;

        const d = seatDecision({ ...AT_THE_LIMIT, overageSince: started, now: inside });
        expect(d.refuse).toBe(false);
        expect(d.verdict).toBe(SEAT_VERDICT.GRACE);
        expect(d.graceEndsAt).toBe(new Date(T0 + DEFAULT_GRACE_DAYS * DAY).toISOString());
    });

    test('an install that comes back under its limit is not refused, and clears', () => {
        // A seat fell idle. The marker being cleared is what makes the window a
        // window rather than a one-way door.
        const d = seatDecision({
            seatsAllowed: 5,
            seatsUsed: 1,
            overageSince: new Date(T0 - 400 * DAY).toISOString(),
            now: T0,
        });
        expect(d.refuse).toBe(false);
        expect(d.seatsExceeded).toBe(false);
        expect(d.verdict).toBe(SEAT_VERDICT.WITHIN_LIMIT);
    });

    test('the comparison counts the arrival, not the room before them', () => {
        // 1 used against a licence of 1 is AT the limit, not under it: admitting a
        // second would make two. An off-by-one here sells every licence one extra
        // seat, silently, forever.
        expect(seatDecision({ seatsAllowed: 1, seatsUsed: 0, now: T0 }).refuse).toBe(false);
        expect(
            seatDecision({ seatsAllowed: 1, seatsUsed: 1, overageSince: null, now: T0 }).seatsExceeded,
        ).toBe(true);
        expect(seatDecision({ seatsAllowed: 2, seatsUsed: 1, now: T0 }).seatsExceeded).toBe(false);
    });
});

describe('the grace window is a window, and not a clever reading of one', () => {
    test('a value that is not a window falls back rather than being interpreted', () => {
        const before = process.env.CAIRN_SEAT_GRACE_DAYS;
        try {
            // Zero is NOT honoured as "refuse immediately": that reading turns a
            // typo into an outage. An operator who wants no grace sets it short.
            process.env.CAIRN_SEAT_GRACE_DAYS = '0';
            expect(seatGraceDays(process.env)).toBe(DEFAULT_GRACE_DAYS);
            process.env.CAIRN_SEAT_GRACE_DAYS = 'soon';
            expect(seatGraceDays(process.env)).toBe(DEFAULT_GRACE_DAYS);
            process.env.CAIRN_SEAT_GRACE_DAYS = '3';
            expect(seatGraceDays(process.env)).toBe(3);
        } finally {
            if (before === undefined) delete process.env.CAIRN_SEAT_GRACE_DAYS;
            else process.env.CAIRN_SEAT_GRACE_DAYS = before;
        }
    });

    test('an unparseable overage marker starts the window again rather than refusing', () => {
        // A damaged timestamp must not be read as "long ago". The safe direction
        // is to disclose and restart, which is what an operator would be told if
        // it had never been written.
        const d = seatDecision({ ...AT_THE_LIMIT, overageSince: 'the other day', now: T0 });
        expect(d.refuse).toBe(false);
        expect(d.startGrace).toBe(true);
    });
});

describe('the wiring, not just the rule', () => {
    // ── WHY THIS BLOCK EXISTS ───────────────────────────────────────────────
    //
    // Everything above drives `seatDecision` directly, and a pure function that
    // is right proves nothing about the caller that assembles its arguments.
    // §82's finding was a function with no caller; the inverse is a caller that
    // computes an argument wrongly, and for THIS function the wrong argument is
    // `isProcessOwner` — which turns "never refuse the operator" into "refuse
    // the operator" without a single test above changing colour.

    const ROSTER = path.join(SUITE_VAULT, 'seats.json');
    const person = (n) => ({
        id: `oidc:${n}`,
        username: n,
        provenance: { id: 'idp' },
    });

    beforeEach(async () => {
        await fs.rm(ROSTER, { force: true });
    });

    test('the default licence covers one seat, and the first arrival takes it', async () => {
        const first = await admitPrincipal(person('ada'), { now: T0, processOwnerKey: 'nobody' });
        expect(first.ok).toBe(true);
        expect(first.decision.verdict).toBe(SEAT_VERDICT.WITHIN_LIMIT);
        expect(describeSeatRoster({ now: T0 }).used).toBe(1);
    });

    test('the second is admitted, discloses, and starts the window ON DISK', async () => {
        await admitPrincipal(person('ada'), { now: T0, processOwnerKey: 'nobody' });
        const second = await admitPrincipal(person('bo'), { now: T0 + DAY, processOwnerKey: 'nobody' });

        expect(second.ok).toBe(true);
        expect(second.decision.verdict).toBe(SEAT_VERDICT.GRACE);
        // Persisted, or the window restarts on every login and never ends.
        expect(describeSeatRoster({ now: T0 + DAY }).overageSince).toBe(new Date(T0 + DAY).toISOString());
    });

    test('a third, after the window, is refused — and the refusal is in the ledger', async () => {
        initLedger();
        const before = listDecisions({ limit: 500 }).filter((d) => d.decision === 'SEAT_REFUSED').length;

        await admitPrincipal(person('ada'), { now: T0, processOwnerKey: 'nobody' });
        await admitPrincipal(person('bo'), { now: T0 + DAY, processOwnerKey: 'nobody' });

        const late = T0 + DAY + (DEFAULT_GRACE_DAYS + 1) * DAY;
        const third = await admitPrincipal(person('cy'), { now: late, processOwnerKey: 'nobody' });

        expect(third.ok).toBe(false);
        expect(third.decision.verdict).toBe(SEAT_VERDICT.REFUSED);
        // Refused, so not counted: a refusal that still took a seat would make the
        // limit ratchet down every time somebody hit it.
        expect(describeSeatRoster({ now: late }).seats.map((s) => s.key)).not.toContain('oidc:cy');

        const after = listDecisions({ limit: 500 }).filter((d) => d.decision === 'SEAT_REFUSED');
        expect(after.length).toBe(before + 1);
        expect(after.at(-1).actor).toBe('oidc:cy');
    });

    test('THE OPERATOR IS NOT REFUSED, on the same inputs that refused a stranger', async () => {
        // The case the plan says would make this item wrong.
        await admitPrincipal(person('ada'), { now: T0, processOwnerKey: 'nobody' });
        await admitPrincipal(person('bo'), { now: T0 + DAY, processOwnerKey: 'nobody' });

        const late = T0 + DAY + (DEFAULT_GRACE_DAYS + 1) * DAY;
        const owner = person('root');
        const asOwner = await admitPrincipal(owner, { now: late, processOwnerKey: 'oidc:root' });

        expect(asOwner.ok).toBe(true);
        expect(asOwner.decision.verdict).toBe(SEAT_VERDICT.PROCESS_OWNER);
    });

    test('somebody who already holds a seat is not refused when the install is over', async () => {
        await admitPrincipal(person('ada'), { now: T0, processOwnerKey: 'nobody' });
        await admitPrincipal(person('bo'), { now: T0 + DAY, processOwnerKey: 'nobody' });

        const late = T0 + DAY + (DEFAULT_GRACE_DAYS + 1) * DAY;
        const returning = await admitPrincipal(person('ada'), { now: late, processOwnerKey: 'nobody' });

        expect(returning.ok).toBe(true);
        expect(returning.decision.verdict).toBe(SEAT_VERDICT.HOLDS_SEAT);
    });

    test('a damaged roster admits, and says the roster is damaged rather than counting', async () => {
        await fs.writeFile(ROSTER, 'not a roster', 'utf8');
        const anyone = await admitPrincipal(person('dee'), { now: T0, processOwnerKey: 'nobody' });

        expect(anyone.ok).toBe(true);
        expect(anyone.decision.verdict).toBe(SEAT_VERDICT.COUNT_UNAVAILABLE);
        expect(anyone.decision.rosterDamaged).toBe(true);
        // And it was not repaired by being used.
        expect(await fs.readFile(ROSTER, 'utf8')).toBe('not a roster');
    });
});

describe('what a refusal must never be described as', () => {
    test('the module says, in its own source, that it is not copy protection', async () => {
        // CLAIMS.md carries copy protection as Never. This is the assertion that
        // notices if somebody rewrites the file and quietly drops the limit —
        // §72.5's point that the defects worth finding are the ones the suite is
        // not shaped to find, applied to a claim rather than to behaviour.
        const src = await fs.readFile(new URL('../src/licensing/seatDecision.js', import.meta.url), 'utf8');
        expect(src).toMatch(/not copy protection|Not copy protection/);
        expect(src).toMatch(/does not stop a determined operator/);
    });
});
