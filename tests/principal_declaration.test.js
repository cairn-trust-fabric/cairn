/**
 * tests/principal_declaration.test.js
 * ------------------------------------
 * ADR-0021 §3. Role and clearance come from a file the operator governs.
 *
 * ── WHAT THIS DOES NOT DEFEND, STATED FIRST ─────────────────────────────────
 *
 * It does not defend that identity is authenticated. An operator declaring their
 * own role in their own vault is still an operator declaring their own role, and
 * a test suite that implied otherwise would be the exact over-claiming ADR-0021
 * exists to correct. `identityAuthenticated` stays FALSE with a declaration
 * present, and that is asserted below so nobody can quietly flip it.
 *
 * What §3 changes is the SET OF ACTORS who can set the identity axis. Before, a
 * desktop shortcut, a shell, a parent process, a scheduled task or two lines in
 * `vault/.env` all sufficed. After, it is whoever can write the vault — which is
 * already whoever can rewrite `autonomyPolicy.json`, the ladder the role is
 * matched against. Same trust class rather than a weaker one.
 *
 * ── THE TWO PROPERTIES MOST WORTH BREAKING ──────────────────────────────────
 *
 * 1. **The file may not declare a username.** That is the one `os`-graded
 *    attribute and the one the ledger records as `actor`. Accepting it would hand
 *    anyone who can write the vault a way to attribute their actions to somebody
 *    else, and would downgrade the only unforgeable field to a declared one.
 * 2. **A malformed file drops the grade rather than silently becoming a default.**
 *    There is no arrangement that makes an unreadable principal file safe — an
 *    unknown role matches fewer restrictive rules, and ceilings only lower — so
 *    the honest response is to say so rather than to pick a posture.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `principal-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { parsePrincipal, loadPrincipal, clearPrincipalCache, PRINCIPAL_STATE, CLEARANCES } =
    await import('../src/trust/principal.js');
const { resolveIdentity, __setIdentityForTests } = await import('../src/trust/governanceGate.js');
const { ATTRIBUTE_SOURCE } = await import('../src/trust/schemas.js');
const { resolveAutonomy, parseAutonomyPolicy } = await import('../src/trust/autonomy.js');

const PRINCIPAL_FILE = path.join(SUITE_VAULT, 'principal.json');

/** Write a principal file and drop every cache that could hide it. */
async function declare(body) {
    await fs.writeFile(PRINCIPAL_FILE, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    clearPrincipalCache();
    __setIdentityForTests(null);
}

async function undeclare() {
    await fs.rm(PRINCIPAL_FILE, { force: true });
    clearPrincipalCache();
    __setIdentityForTests(null);
}

const ENV_KEYS = ['CAIRN_ROLE', 'CAIRN_CLEARANCE'];
let savedEnv;

beforeEach(async () => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    await undeclare();
});

afterEach(async () => {
    for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
    }
    await undeclare();
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the file may not declare what the OS already knows', () => {
    test.each(['username', 'id', 'sid'])('declaring %s is refused, not ignored', (key) => {
        // Refused rather than stripped: an operator who wrote it believes it took
        // effect, and silently dropping it leaves them believing that.
        const p = parsePrincipal({ [key]: 'somebody-else', roles: ['dev'] });
        expect(p.state).toBe(PRINCIPAL_STATE.INVALID);
        expect(p.reason).toContain(key);
    });

    test('a file naming a username cannot change the acting principal', async () => {
        await declare({ username: 'somebody-else', roles: ['dev'] });
        const id = await resolveIdentity();
        expect(id.username).toBe(os.userInfo().username);
        expect(id.provenance.username).toBe(ATTRIBUTE_SOURCE.OS);
    });

    test.each(['provenance', 'identityAuthenticated', 'capabilities'])(
        'declaring %s is refused — it is computed, not stated',
        (key) => {
            expect(parsePrincipal({ [key]: 'anything', roles: ['dev'] }).state).toBe(PRINCIPAL_STATE.INVALID);
        },
    );
});

describe('a declaration is graded vault; the environment is not', () => {
    test('with no file, role falls back and is graded builtin', async () => {
        const id = await resolveIdentity();
        expect(id.role).toBe('operator');
        expect(id.provenance.role).toBe(ATTRIBUTE_SOURCE.BUILTIN);
    });

    test('an environment variable is graded asserted', async () => {
        process.env.CAIRN_ROLE = 'from-the-launcher';
        __setIdentityForTests(null);
        const id = await resolveIdentity();
        expect(id.role).toBe('from-the-launcher');
        expect(id.provenance.role).toBe(ATTRIBUTE_SOURCE.ASSERTED);
    });

    test('a vault declaration is graded vault and beats the environment', async () => {
        process.env.CAIRN_ROLE = 'from-the-launcher';
        process.env.CAIRN_CLEARANCE = 'TOP_SECRET';
        await declare({ roles: ['auditor'], clearance: 'INTERNAL' });
        const id = await resolveIdentity();

        // Precedence: the file wins. This is the actual point of §3 — a shortcut or
        // a scheduled task can no longer decide what the ladder matches.
        expect(id.role).toBe('auditor');
        expect(id.clearance).toBe('INTERNAL');
        expect(id.provenance.role).toBe(ATTRIBUTE_SOURCE.VAULT);
        expect(id.provenance.clearance).toBe(ATTRIBUTE_SOURCE.VAULT);
    });

    test('each attribute is graded on its own source', async () => {
        // A file declaring only roles must not launder the clearance beside it.
        process.env.CAIRN_CLEARANCE = 'SECRET';
        await declare({ roles: ['auditor'] });
        const id = await resolveIdentity();
        expect(id.provenance.role).toBe(ATTRIBUTE_SOURCE.VAULT);
        expect(id.clearance).toBe('SECRET');
        expect(id.provenance.clearance).toBe(ATTRIBUTE_SOURCE.ASSERTED);
    });

    test('a declaration does NOT make the identity authenticated', async () => {
        // The over-claim this whole ADR exists to prevent. `capabilities` is still a
        // build constant, so the flag stays false — and even when §4 lands, a
        // self-declared role is not an authenticated one.
        await declare({ roles: ['auditor'], clearance: 'SECRET' });
        const id = await resolveIdentity();
        expect(id.identityAuthenticated).toBe(false);
    });
});

describe('roles are plural from the first version', () => {
    test('several roles are carried, and role is the first', async () => {
        await declare({ roles: ['developer', 'on-call'] });
        const id = await resolveIdentity();
        expect(id.roles).toEqual(['developer', 'on-call']);
        expect(id.role).toBe('developer');
    });

    test('a scalar role is accepted and lifted, so the obvious spelling works', () => {
        const p = parsePrincipal({ role: 'developer' });
        expect(p.state).toBe(PRINCIPAL_STATE.DECLARED);
        expect(p.roles).toEqual(['developer']);
    });

    test('with no declaration, roles holds exactly the one role there has always been', async () => {
        const id = await resolveIdentity();
        expect(id.roles).toEqual(['operator']);
    });

    test('duplicates are collapsed case-insensitively', () => {
        expect(parsePrincipal({ roles: ['Dev', 'dev', 'DEV'] }).roles).toEqual(['Dev']);
    });

    test('a ladder rule matches ANY held role, not just the first', () => {
        const policy = parseAutonomyPolicy(
            JSON.stringify({
                policyVersion: 1,
                default: 'EXECUTE_AUTONOMOUSLY',
                rules: [
                    {
                        id: 'AL-1',
                        actionClass: 'execute',
                        targetClass: '*',
                        identity: 'role:on-call',
                        maxLevel: 'OBSERVE',
                    },
                ],
            }),
        );
        const held = resolveAutonomy({
            capability: 'execute',
            identity: { username: 'x', roles: ['developer', 'on-call'] },
            policy,
        });
        expect(held.permittedName).toBe('OBSERVE');
    });

    test('holding more roles can only LOWER the ceiling, never raise it', () => {
        // The property that makes plural roles safe under this ladder, asserted
        // rather than assumed. It stops holding when V2 can grant.
        const policy = parseAutonomyPolicy(
            JSON.stringify({
                policyVersion: 1,
                default: 'EXECUTE_AUTONOMOUSLY',
                rules: [
                    {
                        id: 'AL-1',
                        actionClass: 'execute',
                        targetClass: '*',
                        identity: 'role:on-call',
                        maxLevel: 'OBSERVE',
                    },
                ],
            }),
        );
        const one = resolveAutonomy({ capability: 'execute', identity: { roles: ['developer'] }, policy });
        const two = resolveAutonomy({
            capability: 'execute',
            identity: { roles: ['developer', 'on-call'] },
            policy,
        });
        expect(two.permitted).toBeLessThan(one.permitted);
    });

    test('a role containing a colon is refused, because no selector could name it', () => {
        // `role:<name>` is the selector grammar, so a colon in a role makes the role
        // unmatchable. Refused at declaration rather than becoming a role that
        // silently no rule can reach.
        const p = parsePrincipal({ roles: ['team:sre'] });
        expect(p.state).toBe(PRINCIPAL_STATE.INVALID);
        expect(p.reason).toMatch(/colon/i);
    });
});

describe('clearance is validated against the set that means something', () => {
    test.each(CLEARANCES)('%s is accepted', (c) => {
        expect(parsePrincipal({ clearance: c }).state).toBe(PRINCIPAL_STATE.DECLARED);
    });

    test('case and whitespace are normalised', () => {
        expect(parsePrincipal({ clearance: '  secret ' }).clearance).toBe('SECRET');
    });

    test('an unrecognised clearance is refused rather than scoring as INTERNAL', () => {
        // `identityEngine.js` resolves an unknown clearance through `|| 2`, which is
        // INTERNAL. A typo must not quietly become a real clearance level.
        const p = parsePrincipal({ clearance: 'TOP-SECRET' });
        expect(p.state).toBe(PRINCIPAL_STATE.INVALID);
        expect(p.reason).toContain('UNCLASSIFIED');
    });
});

describe('a malformed file drops the grade and says why', () => {
    test.each([
        ['not JSON at all', '{ not json'],
        ['a JSON array', '[]'],
        ['roles that is not an array', JSON.stringify({ roles: 'developer' })],
        ['a non-string role', JSON.stringify({ roles: [42] })],
        ['an empty role', JSON.stringify({ roles: ['  '] })],
        ['a file declaring nothing', JSON.stringify({ principalVersion: 1 })],
    ])('%s is INVALID with a reason', (_label, body) => {
        const p = parsePrincipal(body);
        expect(p.state).toBe(PRINCIPAL_STATE.INVALID);
        expect(typeof p.reason).toBe('string');
        expect(p.reason.length).toBeGreaterThan(20);
    });

    test('an invalid file leaves role graded asserted, not vault', async () => {
        // The load-bearing one. A file that could not be read must never produce a
        // vault-graded attribute, or the grade means nothing.
        process.env.CAIRN_ROLE = 'from-the-launcher';
        await declare('{ not json');
        const id = await resolveIdentity();
        expect(id.provenance.role).not.toBe(ATTRIBUTE_SOURCE.VAULT);
        expect(id.provenance.role).toBe(ATTRIBUTE_SOURCE.ASSERTED);
        expect(id.role).toBe('from-the-launcher');
    });

    test('the identity carries the parse failure, so it is not silent', async () => {
        await declare('{ not json');
        const id = await resolveIdentity();
        expect(id.principalState).toBe(PRINCIPAL_STATE.INVALID);
        expect(id.principalReason).toMatch(/not valid JSON/i);
    });

    test('an unreadable file does not stop the node working', async () => {
        // An unsigned local file that can only restrict must not be able to halt all
        // work — the same reasoning autonomy.js uses for a malformed ladder.
        await declare('{ not json');
        const id = await resolveIdentity();
        expect(id.username).toBe(os.userInfo().username);
        expect(id.role).toBe('operator');
    });
});

describe('an absent file is an absence, not a fault', () => {
    test('no file reports UNDECLARED with a reason naming what happens instead', () => {
        const p = loadPrincipal({ force: true });
        expect(p.state).toBe(PRINCIPAL_STATE.UNDECLARED);
        expect(p.reason).toMatch(/environment|build defaults/i);
        expect(p.roles).toEqual([]);
    });

    test('every existing installation keeps working unchanged', async () => {
        const id = await resolveIdentity();
        expect(id.role).toBe('operator');
        expect(id.clearance).toBe('CONFIDENTIAL');
        expect(id.capabilities.sort()).toEqual(['execute', 'read', 'write']);
    });
});
