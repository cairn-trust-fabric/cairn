/**
 * tests/identity_provenance.test.js
 * ----------------------------------
 * ADR-0021 §1. Every identity attribute says what it rests on.
 *
 * ── WHAT THIS DEFENDS, AND WHAT IT DELIBERATELY DOES NOT ────────────────────
 *
 * It does NOT defend that identity is authenticated. It is not, and §3 did not
 * make it so — an operator declaring their own role in their own vault is still an
 * operator declaring their own role. What §3 changed is WHO can do it: see
 * `tests/principal_declaration.test.js`. Authentication is V3.
 *
 * What it defends is that the difference is REPRESENTABLE and cannot quietly
 * regress — because the failure mode here is not a crash, it is an unverified
 * attribute that reads exactly like a verified one, which is the shape of every
 * defect in this project's standing lessons.
 *
 * ── THE MUTATION DIRECTIONS, WHICH ARE THE POINT ────────────────────────────
 *
 * Standing lesson 5: several guards written this month passed against the very
 * defect they were written to catch. So each property below is driven in both
 * directions:
 *
 *   1. An unstated grade defaults to ASSERTED — if the default were ever
 *      loosened to OS, the "defaults to a claim" test fails.
 *   2. `identityAuthenticated` is COMPUTED — a hard-coded `false` would pass a
 *      naive test forever, so it is also driven to `true`.
 *   3. It is an AND across the four authorisation attributes — each one is
 *      degraded on its own, so a `.some()` in place of `.every()` fails four times.
 *   4. Setting `CAIRN_ROLE` changes the VALUE and must not change the GRADE.
 *      This is the one that catches a future "fix" that relabels rather than fixes.
 */

import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `identity-prov-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const {
    createIdentityContext,
    identityIsAuthenticated,
    identityBasisIsChecked,
    ATTRIBUTE_SOURCE,
    AUTHORISATION_ATTRIBUTES,
} = await import('../src/trust/schemas.js');
const { resolveIdentity, __setIdentityForTests } = await import('../src/trust/governanceGate.js');

/** All four authorisation attributes graded the same way. */
function gradedAll(grade) {
    return Object.fromEntries(AUTHORISATION_ATTRIBUTES.map((a) => [a, grade]));
}

const ENV_KEYS = ['CAIRN_ROLE', 'CAIRN_CLEARANCE'];
let savedEnv;

beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    __setIdentityForTests(null);
});

afterEach(() => {
    for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
    }
    __setIdentityForTests(null);
});

describe('the grade set is closed', () => {
    test('exactly five grades, and each is distinct', () => {
        // Was four. `idp` was added for SSO on 2026-09-01 — deliberately, because
        // this set being closed is the point: "a fifth grade is a decision". It is
        // the only grade representing a check by a party other than the subject.
        const values = Object.values(ATTRIBUTE_SOURCE);
        expect(values.sort()).toEqual(['asserted', 'builtin', 'idp', 'os', 'vault']);
        expect(new Set(values).size).toBe(5);
    });

    test('os, vault and idp are a CHECKED basis; asserted and builtin are not', () => {
        expect(identityBasisIsChecked(gradedAll(ATTRIBUTE_SOURCE.OS))).toBe(true);
        expect(identityBasisIsChecked(gradedAll(ATTRIBUTE_SOURCE.VAULT))).toBe(true);
        expect(identityBasisIsChecked(gradedAll(ATTRIBUTE_SOURCE.IDP))).toBe(true);
        expect(identityBasisIsChecked(gradedAll(ATTRIBUTE_SOURCE.ASSERTED))).toBe(false);
        expect(identityBasisIsChecked(gradedAll(ATTRIBUTE_SOURCE.BUILTIN))).toBe(false);
    });

    test('only idp is AUTHENTICATION — the rest are the subject describing themselves', () => {
        // ── THE CORRECTION, 2026-09-01 ──────────────────────────────────────
        // These four assertions used to read `identityIsAuthenticated` and expect
        // TRUE for os and vault. The behaviour was deliberate and the NAME was
        // wrong: `vault` is "the operator declared it in a file they govern", so a
        // field called `authenticated` reported true with no authentication
        // anywhere in the product. The predicate that tested "better than a claim"
        // is now `identityBasisIsChecked`, above.
        expect(identityIsAuthenticated(gradedAll(ATTRIBUTE_SOURCE.OS))).toBe(false);
        expect(identityIsAuthenticated(gradedAll(ATTRIBUTE_SOURCE.VAULT))).toBe(false);
        expect(identityIsAuthenticated(gradedAll(ATTRIBUTE_SOURCE.ASSERTED))).toBe(false);
        expect(identityIsAuthenticated(gradedAll(ATTRIBUTE_SOURCE.BUILTIN))).toBe(false);
        expect(identityIsAuthenticated(gradedAll(ATTRIBUTE_SOURCE.IDP))).toBe(true);
    });
});

describe('an unstated grade is a claim, not a courtesy', () => {
    test('an identity supplied with no provenance grades every attribute asserted', () => {
        const id = createIdentityContext({ username: 'alice', role: 'admin' });
        for (const attr of AUTHORISATION_ATTRIBUTES) {
            expect(id.provenance[attr]).toBe(ATTRIBUTE_SOURCE.ASSERTED);
        }
        expect(id.identityAuthenticated).toBe(false);
    });

    test('a grade outside the closed set is refused and falls back to asserted', () => {
        // Not merely "unknown values are tolerated": a typo, or a caller inventing
        // a flattering grade, must not become a verified one.
        const id = createIdentityContext({
            username: 'alice',
            provenance: { username: 'authenticated', role: 'OS', clearance: '', capabilities: null },
        });
        for (const attr of AUTHORISATION_ATTRIBUTES) {
            expect(id.provenance[attr]).toBe(ATTRIBUTE_SOURCE.ASSERTED);
        }
        expect(id.identityAuthenticated).toBe(false);
    });

    test('provenance cannot be edited after the identity is built', () => {
        const id = createIdentityContext({ username: 'alice' });
        expect(() => {
            'use strict';
            id.provenance.role = ATTRIBUTE_SOURCE.OS;
        }).toThrow();
        expect(id.provenance.role).toBe(ATTRIBUTE_SOURCE.ASSERTED);
    });
});

describe('identityAuthenticated is computed, not asserted', () => {
    // Driven to true so that a future hard-coded `false` — which would pass every
    // test above — fails here instead. It takes an idp grade to get there now,
    // which is the point of the grade.
    test('an idp-graded identity IS authenticated', () => {
        const id = createIdentityContext({
            username: 'alice',
            role: 'admin',
            provenance: gradedAll(ATTRIBUTE_SOURCE.IDP),
        });
        expect(id.identityAuthenticated).toBe(true);
    });

    test('an all-vault identity is CHECKED but NOT authenticated', () => {
        // The correction, in the shape a reader is most likely to hit it. An
        // operator who writes vault/principal.json has a traceable, deliberate
        // basis for their role — and nobody has verified it but them.
        const id = createIdentityContext({
            username: 'alice',
            role: 'admin',
            provenance: gradedAll(ATTRIBUTE_SOURCE.VAULT),
        });
        expect(id.identityBasisChecked).toBe(true);
        expect(id.identityAuthenticated).toBe(false);
    });

    test('a mix of os and vault is checked, and still not authenticated', () => {
        const id = createIdentityContext({
            username: 'alice',
            provenance: {
                username: ATTRIBUTE_SOURCE.OS,
                role: ATTRIBUTE_SOURCE.VAULT,
                clearance: ATTRIBUTE_SOURCE.VAULT,
                capabilities: ATTRIBUTE_SOURCE.VAULT,
            },
        });
        expect(id.identityBasisChecked).toBe(true);
        expect(id.identityAuthenticated).toBe(false);
    });

    test.each(AUTHORISATION_ATTRIBUTES)(
        'degrading %s alone is enough to make the identity unauthenticated',
        (attr) => {
            // Four separate failures, so `every` cannot be replaced by `some`.
            const id = createIdentityContext({
                username: 'alice',
                provenance: { ...gradedAll(ATTRIBUTE_SOURCE.IDP), [attr]: ATTRIBUTE_SOURCE.ASSERTED },
            });
            expect(id.identityAuthenticated).toBe(false);
        },
    );

    test('an attribute nothing on the authorisation path reads does not affect the flag', () => {
        // `projects` is graded but not consumed. Including it would make the flag
        // answer a question no decision asks.
        expect(AUTHORISATION_ATTRIBUTES).not.toContain('projects');
        const id = createIdentityContext({
            provenance: { ...gradedAll(ATTRIBUTE_SOURCE.IDP), projects: ATTRIBUTE_SOURCE.ASSERTED },
        });
        // Still true despite a degraded `projects`, because nothing on the
        // authorisation path reads it. Driven from an idp base so the assertion
        // is about `projects` being ignored rather than about the grade.
        expect(id.identityAuthenticated).toBe(true);
    });
});

describe('resolveIdentity grades the principal it actually built', () => {
    test('the OS username is graded os, and the stock node is not authenticated', async () => {
        const id = await resolveIdentity();
        expect(id.provenance.username).toBe(ATTRIBUTE_SOURCE.OS);
        expect(id.username).toBe(os.userInfo().username);

        // The honest current state, and the reason ADR-0021 exists. When §3 and §4
        // land this flips, and this expectation is the thing that must be revisited
        // deliberately rather than discovered.
        expect(id.identityAuthenticated).toBe(false);
    });

    test('with nothing declared, role and clearance are build constants', async () => {
        // Sharpened by ADR-0021 §3, which gave role three possible sources. With no
        // vault declaration and no variable, `operator` is a constant in the build:
        // nobody claimed it, so grading it `asserted` would overstate that somebody
        // had. Both grades are outside the verified set either way, so this is an
        // accuracy change and not a security one — which is the reason to get it
        // right, since the grade is what an auditor reads.
        const unset = await resolveIdentity();
        expect(unset.role).toBe('operator');
        expect(unset.provenance.role).toBe(ATTRIBUTE_SOURCE.BUILTIN);
        expect(unset.provenance.clearance).toBe(ATTRIBUTE_SOURCE.BUILTIN);
        expect(unset.identityAuthenticated).toBe(false);
    });

    test('an environment variable is a claim, and is graded as one', async () => {
        process.env.CAIRN_ROLE = 'security-admin';
        process.env.CAIRN_CLEARANCE = 'TOP_SECRET';
        const set = await resolveIdentity();

        // The VALUE moves — this is the live behaviour, recorded rather than implied.
        expect(set.role).toBe('security-admin');
        expect(set.clearance).toBe('TOP_SECRET');

        // The GRADE does not. Setting a variable is not a way to become verified,
        // and a future change that relabels the source without moving it fails here.
        expect(set.provenance.role).toBe(ATTRIBUTE_SOURCE.ASSERTED);
        expect(set.provenance.clearance).toBe(ATTRIBUTE_SOURCE.ASSERTED);
        expect(set.identityAuthenticated).toBe(false);
    });

    test('capabilities are a build constant, which is why ADR-0018 cannot bind yet', async () => {
        // ADR-0018's formula opens with `cap ∈ OperatorCapabilities`. Every principal
        // receives the same three, so that term is a tautology and its intersection
        // constrains nothing. Recorded here so the day it stops being true is visible.
        const id = await resolveIdentity();
        expect(id.capabilities.sort()).toEqual(['execute', 'read', 'write']);
        expect(id.provenance.capabilities).toBe(ATTRIBUTE_SOURCE.BUILTIN);
    });

    test('the SID lookup reports its own outcome, so a null SID is never ambiguous', async () => {
        // `sid === null` cannot distinguish "this platform has no SIDs" from "the
        // lookup broke" — and on Windows the second is what permanently binds a
        // vault by name alone. §57.9.
        const id = await resolveIdentity();
        expect(typeof id.sidLookup).toBe('string');
        if (process.platform === 'win32') {
            expect(id.sidLookup).not.toBe('not-applicable');
            // Either it worked, or it says why not. `pending` would mean the branch
            // never ran, which is the one answer that would be a defect.
            expect(id.sidLookup).not.toBe('pending');
            expect(id.sid ? id.sidLookup : 'x').toBe(id.sid ? 'resolved' : 'x');
        } else {
            expect(id.sidLookup).toBe('not-applicable');
        }
    });

    test('the id is graded no better than what it was derived from', async () => {
        const id = await resolveIdentity();
        if (id.sid) {
            expect(id.id).toBe(id.sid);
            expect(id.provenance.id).toBe(ATTRIBUTE_SOURCE.OS);
        } else {
            // Derived from the username, so it inherits the username's grade rather
            // than acquiring one of its own.
            expect(id.id).toBe(`usr-${id.username}`);
            expect(id.provenance.id).toBe(id.provenance.username);
        }
    });
});
