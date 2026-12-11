/**
 * tests/vault_owner.test.js
 * --------------------------
 * ADR-0021 §4. A vault knows whose it is.
 *
 * ── WHAT THIS IS AND IS NOT ─────────────────────────────────────────────────
 *
 * **Attribution, not access control**, and the tests are shaped around holding
 * that line rather than around the arithmetic of comparing two names. Anyone who
 * can write the vault can rewrite the owner record, so it cannot keep anybody out
 * and nothing here should ever start behaving as though it could. The assertions
 * that matter most are therefore the ones about what does NOT happen: a vault
 * owned by somebody else is not refused, and an existing record is never
 * overwritten.
 *
 * ── THE MIGRATION IS THE RISK ───────────────────────────────────────────────
 *
 * Every existing vault has no owner. §43.2 is this project's scar from a
 * migration that would have encrypted and then discarded the operator's settings,
 * so the adoption path is driven in all four states: unowned, mine, someone
 * else's, and damaged.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `vault-owner-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { readVaultOwner, describeVaultOwnership, adoptVault, principalsMatch, OWNERSHIP_STATE } =
    await import('../src/trust/vaultOwner.js');
const { listDecisions, initLedger } = await import('../src/trust/ledgerStore.js');

const OWNER_FILE = path.join(SUITE_VAULT, 'owner.json');

const ALICE = { username: 'alice', sid: 'S-1-5-21-1111' };
const BOB = { username: 'bob', sid: 'S-1-5-21-2222' };

async function clearOwner() {
    await fs.rm(OWNER_FILE, { force: true });
}

async function writeOwner(body) {
    await fs.writeFile(OWNER_FILE, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
}

beforeAll(() => initLedger());
beforeEach(clearOwner);
afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('an unowned vault is an absence, not a fault', () => {
    test('no record reports UNOWNED and says what happens next', () => {
        const r = readVaultOwner();
        expect(r.state).toBe(OWNERSHIP_STATE.UNOWNED);
        expect(r.owner).toBeNull();
        expect(r.reason).toMatch(/adopted by the first principal/i);
    });

    test('adoption writes the record and names the principal', async () => {
        const result = adoptVault(ALICE);
        expect(result.adopted).toBe(true);
        expect(result.state).toBe(OWNERSHIP_STATE.OWNED_BY_CALLER);

        const onDisk = JSON.parse(await fs.readFile(OWNER_FILE, 'utf8'));
        expect(onDisk.username).toBe('alice');
        expect(onDisk.sid).toBe(ALICE.sid);
        expect(onDisk.platform).toBe(process.platform);
        expect(onDisk.adoptedAt).toEqual(expect.any(String));
    });

    test('the adoption says the vault was previously unowned, so it is not mistaken for always-owned', () => {
        const result = adoptVault(ALICE);
        expect(result.reason).toMatch(/had no owner/i);
    });

    test('the adoption is written to the ledger', () => {
        adoptVault(ALICE);
        const adopted = listDecisions({ limit: 50 }).filter((d) => d.decision === 'VAULT_ADOPTED');
        expect(adopted.length).toBeGreaterThan(0);
        expect(adopted[0].actor).toBe(ALICE.sid);
        expect(adopted[0].reasoning).toMatch(/had no owner/i);
    });

    test('a principal with no username is not recorded as an owner', () => {
        // Better no record than a record naming nobody, which would read as an
        // adoption and match nothing thereafter.
        const result = adoptVault({});
        expect(result.adopted).toBe(false);
        expect(result.state).toBe(OWNERSHIP_STATE.UNOWNED);
    });
});

describe('adoption never overwrites', () => {
    test('adopting twice leaves the first record untouched', async () => {
        adoptVault(ALICE);
        const first = await fs.readFile(OWNER_FILE, 'utf8');
        const second = adoptVault(ALICE);
        expect(second.adopted).toBe(false);
        expect(second.state).toBe(OWNERSHIP_STATE.OWNED_BY_CALLER);
        expect(await fs.readFile(OWNER_FILE, 'utf8')).toBe(first);
    });

    test("another principal does not take over somebody else's vault", async () => {
        adoptVault(ALICE);
        const result = adoptVault(BOB);
        expect(result.adopted).toBe(false);
        expect(result.state).toBe(OWNERSHIP_STATE.OWNED_BY_ANOTHER);
        expect(JSON.parse(await fs.readFile(OWNER_FILE, 'utf8')).username).toBe('alice');
    });

    test('a damaged record is left in place, because it is evidence', async () => {
        await writeOwner('{ not json');
        const result = adoptVault(ALICE);
        expect(result.adopted).toBe(false);
        expect(result.state).toBe(OWNERSHIP_STATE.UNREADABLE);
        expect(await fs.readFile(OWNER_FILE, 'utf8')).toBe('{ not json');
    });

    test('a record naming no username is unreadable rather than empty-owner', async () => {
        await writeOwner({ ownerVersion: 1, sid: 'S-1-5-21-9999' });
        expect(readVaultOwner().state).toBe(OWNERSHIP_STATE.UNREADABLE);
    });
});

describe('a vault opened by someone else is disclosed, never refused', () => {
    test('the state says so and the reason explains the consequence', async () => {
        adoptVault(ALICE);
        const d = describeVaultOwnership(BOB);
        expect(d.state).toBe(OWNERSHIP_STATE.OWNED_BY_ANOTHER);
        expect(d.owner.username).toBe('alice');
        expect(d.reason).toMatch(/does not refuse/i);
        expect(d.reason).toMatch(/attribution, not access control/i);
    });

    test('opening as a non-owner is recorded in the ledger', () => {
        adoptVault(ALICE);
        adoptVault(BOB);
        const events = listDecisions({ limit: 50 }).filter((d) => d.decision === 'VAULT_OPENED_BY_NON_OWNER');
        expect(events.length).toBeGreaterThan(0);
        expect(events[0].actor).toBe(BOB.sid);
    });

    test('a vault carried between platforms says so', async () => {
        await writeOwner({
            ownerVersion: 1,
            username: 'alice',
            sid: null,
            platform: process.platform === 'win32' ? 'linux' : 'win32',
        });
        const d = describeVaultOwnership(BOB);
        expect(d.reason).toMatch(/was adopted on .* and is being opened on/i);
    });
});

describe('matching prefers the SID, then the name, per platform', () => {
    test('a rename does not lose the vault when both sides have a SID', async () => {
        // The reason SID comes first: a Windows SID survives a rename, a username
        // does not survive the account being recreated.
        await writeOwner({ ownerVersion: 1, username: 'alice-old-name', sid: ALICE.sid });
        expect(describeVaultOwnership(ALICE).state).toBe(OWNERSHIP_STATE.OWNED_BY_CALLER);
    });

    test('a different SID is a different principal even under the same name', async () => {
        await writeOwner({ ownerVersion: 1, username: 'alice', sid: 'S-1-5-21-9999' });
        expect(describeVaultOwnership({ username: 'alice', sid: ALICE.sid }).state).toBe(
            OWNERSHIP_STATE.OWNED_BY_ANOTHER,
        );
    });

    test('names are compared when a SID is absent on either side', async () => {
        await writeOwner({ ownerVersion: 1, username: 'alice', sid: null });
        expect(describeVaultOwnership({ username: 'alice' }).state).toBe(OWNERSHIP_STATE.OWNED_BY_CALLER);
        expect(describeVaultOwnership({ username: 'bob' }).state).toBe(OWNERSHIP_STATE.OWNED_BY_ANOTHER);
    });

    // ── BOTH PLATFORM BRANCHES RUN ON EVERY HOST ────────────────────────────
    //
    // These took the platform from `process.platform` at first, so exactly half of
    // the rule was exercised on any given machine and a mutation making the
    // comparison case-insensitive everywhere passed on Windows. That is §56.16's
    // finding — a Windows-only assumption that only Linux could catch — in a test
    // written the same week it was recorded. `principalsMatch` now takes the
    // platform, so both halves are driven regardless of the host.
    test('Windows account names are case-insensitive', () => {
        expect(principalsMatch({ username: 'alice' }, { username: 'ALICE' }, 'win32')).toBe(true);
    });

    test('POSIX usernames are not, and a false match is the dangerous direction', () => {
        expect(principalsMatch({ username: 'alice' }, { username: 'ALICE' }, 'linux')).toBe(false);
    });

    test('the host platform is what the live path uses', async () => {
        await writeOwner({ ownerVersion: 1, username: 'alice', sid: null });
        const expected = principalsMatch({ username: 'alice' }, { username: 'ALICE' }, process.platform)
            ? OWNERSHIP_STATE.OWNED_BY_CALLER
            : OWNERSHIP_STATE.OWNED_BY_ANOTHER;
        expect(describeVaultOwnership({ username: 'ALICE' }).state).toBe(expected);
    });

    test('a caller with no username never matches an owner', async () => {
        await writeOwner({ ownerVersion: 1, username: 'alice', sid: null });
        expect(describeVaultOwnership({}).state).toBe(OWNERSHIP_STATE.OWNED_BY_ANOTHER);
    });
});

describe('a degraded SID resolution is recorded, not papered over', () => {
    // ADR-0021 §57.9. On Windows a missing SID is not normal, and the owner record
    // is PERMANENT: the vault is bound by name alone from then on, and §4's
    // SID-first matching never applies to it. Adoption still proceeds — a shell
    // with an unusual PATH must not be able to stop a node working — but the
    // record must say what it could not establish.
    test('a Windows adoption with no SID is marked as bound by name only', async () => {
        const result = adoptVault({
            username: 'alice',
            sid: null,
            sidLookup: 'failed: whoami not found on PATH',
        });
        expect(result.adopted).toBe(true);
        const onDisk = JSON.parse(await fs.readFile(OWNER_FILE, 'utf8'));
        expect(onDisk.sidLookup).toMatch(/whoami not found/i);
        if (process.platform === 'win32') {
            expect(onDisk.boundByNameOnly).toBe(true);
            expect(result.reason).toMatch(/bound by username alone/i);
            // A disclosure an operator cannot act on is a disclosure they ignore.
            expect(result.reason).toMatch(/delete vault\/owner\.json/i);
        }
    });

    test('a resolved SID carries no degradation marker, so the marker means something', async () => {
        adoptVault({ username: 'alice', sid: 'S-1-5-21-1111', sidLookup: 'resolved' });
        const onDisk = JSON.parse(await fs.readFile(OWNER_FILE, 'utf8'));
        expect(onDisk.boundByNameOnly).toBeUndefined();
        expect(onDisk.sidLookup).toBe('resolved');
    });

    test('the lookup outcome is carried even when it is not applicable', async () => {
        // On a platform with no SIDs, `sid: null` is correct rather than degraded.
        // `sidLookup` is what tells the two apart; `sid === null` alone cannot.
        adoptVault({ username: 'alice', sid: null, sidLookup: 'not-applicable' });
        const onDisk = JSON.parse(await fs.readFile(OWNER_FILE, 'utf8'));
        expect(onDisk.sidLookup).toBe('not-applicable');
    });
});

describe('the record says what it is', () => {
    test('the written file states that it is not access control', async () => {
        // The one thing a reader of this file must not conclude. Asserted because a
        // future tidy-up that drops the note would leave a security-looking record
        // with nothing saying it is not one.
        adoptVault(ALICE);
        const onDisk = JSON.parse(await fs.readFile(OWNER_FILE, 'utf8'));
        expect(onDisk._note).toMatch(/not access control/i);
        expect(onDisk._note).toMatch(/anyone who can write this directory/i);
    });
});
