/**
 * tests/autonomy_basis.test.js
 * -----------------------------
 * ADR-0021 §2. The ladder records what each ceiling rested on.
 *
 * ── THE QUESTION AN INCIDENT REVIEW ASKS ────────────────────────────────────
 *
 * A decision record listed the ids of the rules that bound and nothing else. Two
 * rules that read identically in that list can rest on entirely different
 * evidence: `user:alice` is matched against the OS username, which cannot be
 * forged from inside CAIRN, while `role:alice` is matched against whatever
 * `principal.json` declared or `CAIRN_ROLE` claimed. Rendering them the same way
 * overstates one of them, and the audit trail is the product.
 *
 * ── WHAT THIS DELIBERATELY DOES NOT DO ──────────────────────────────────────
 *
 * **It changes no decision.** ADR-0021 §2 argues that refusing to match on an
 * unverified attribute would be unsafe, and the direction is the reason: because
 * the lowest ceiling wins, a rule that stops matching stops LOWERING. Refusing
 * would silently raise every ceiling a role-keyed rule was holding down — a
 * governance feature widening autonomy on upgrade, which is exactly what this
 * module's own header rejects when it argues against defaulting to RECOMMEND.
 *
 * So the assertions below pair every basis claim with a proof that the permitted
 * LEVEL is unchanged. If a future version starts refusing on the grade, these
 * fail, and they should.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `autonomy-basis-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { resolveAutonomy, parseAutonomyPolicy, summariseIdentityBasis } =
    await import('../src/trust/autonomy.js');
const { ATTRIBUTE_SOURCE, createIdentityContext } = await import('../src/trust/schemas.js');

/** A ladder with one rule, keyed however the caller says. */
function ladder(identity, maxLevel = 'OBSERVE') {
    return parseAutonomyPolicy(
        JSON.stringify({
            policyVersion: 1,
            default: 'EXECUTE_AUTONOMOUSLY',
            rules: [{ id: 'AL-1', actionClass: 'execute', targetClass: '*', identity, maxLevel }],
        }),
    );
}

/** An identity whose named attributes carry the given grades. */
function principal({ username = 'alice', roles = ['auditor'], grades = {} } = {}) {
    return createIdentityContext({
        username,
        roles,
        provenance: {
            username: ATTRIBUTE_SOURCE.OS,
            role: ATTRIBUTE_SOURCE.ASSERTED,
            clearance: ATTRIBUTE_SOURCE.ASSERTED,
            capabilities: ATTRIBUTE_SOURCE.BUILTIN,
            ...grades,
        },
    });
}

const resolve = (policy, identity) => resolveAutonomy({ capability: 'execute', identity, policy });
const ruleNamed = (result, id) => result.appliedRules.find((r) => r.id === id);

describe('a match names the attribute it rested on', () => {
    test('a user-keyed rule rests on the username', () => {
        const r = resolve(ladder('user:alice'), principal());
        expect(ruleNamed(r, 'AL-1').matchedOn).toBe('username');
    });

    test('a role-keyed rule rests on the role', () => {
        const r = resolve(ladder('role:auditor'), principal());
        expect(ruleNamed(r, 'AL-1').matchedOn).toBe('role');
    });

    test('a wildcard rule reads no attribute, so it names none', () => {
        // Not "username by default". It read nothing, so no attribute's grade
        // applies to it — a basis invented for a rule that consulted no identity
        // would be a number that was never computed.
        const r = resolve(ladder('*'), principal());
        expect(ruleNamed(r, 'AL-1').matchedOn).toBeNull();
        expect(ruleNamed(r, 'AL-1').identityBasis).toBeNull();
    });

    test('the default pseudo-rule reads no attribute either', () => {
        const r = resolve(ladder('user:nobody'), principal());
        expect(ruleNamed(r, 'default').matchedOn).toBeNull();
        expect(ruleNamed(r, 'default').identityBasis).toBeNull();
    });

    test('a legacy bare selector matching BOTH reports the stronger one', () => {
        // Reporting the weaker of two would understate the evidence, which is the
        // same defect as overstating it, pointed the other way.
        const r = resolve(ladder('alice'), principal({ username: 'alice', roles: ['alice'] }));
        expect(ruleNamed(r, 'AL-1').matchedOn).toBe('username');
    });

    test('a legacy bare selector matching only the role reports the role', () => {
        const r = resolve(ladder('auditor'), principal({ username: 'alice', roles: ['auditor'] }));
        expect(ruleNamed(r, 'AL-1').matchedOn).toBe('role');
    });
});

describe('the basis follows the grade of that attribute', () => {
    test('an os-graded username makes the match authenticated', () => {
        const r = resolve(ladder('user:alice'), principal({ grades: { username: ATTRIBUTE_SOURCE.OS } }));
        expect(ruleNamed(r, 'AL-1').identityBasis).toBe('authenticated');
    });

    test('a vault-graded role makes the match authenticated', () => {
        const r = resolve(ladder('role:auditor'), principal({ grades: { role: ATTRIBUTE_SOURCE.VAULT } }));
        expect(ruleNamed(r, 'AL-1').identityBasis).toBe('authenticated');
    });

    test('an asserted role makes the match a claim', () => {
        const r = resolve(ladder('role:auditor'), principal({ grades: { role: ATTRIBUTE_SOURCE.ASSERTED } }));
        expect(ruleNamed(r, 'AL-1').identityBasis).toBe('asserted');
    });

    test('a builtin role is a claim too — a constant is not a check', () => {
        const r = resolve(ladder('role:auditor'), principal({ grades: { role: ATTRIBUTE_SOURCE.BUILTIN } }));
        expect(ruleNamed(r, 'AL-1').identityBasis).toBe('asserted');
    });

    test('the basis tracks the matched attribute, not the whole identity', () => {
        // A user-keyed match on an os-graded username is authenticated EVEN IF the
        // role beside it is a claim. Grading the identity as a whole would drag
        // good evidence down to the level of an attribute the rule never read.
        const r = resolve(
            ladder('user:alice'),
            principal({ grades: { username: ATTRIBUTE_SOURCE.OS, role: ATTRIBUTE_SOURCE.ASSERTED } }),
        );
        expect(ruleNamed(r, 'AL-1').identityBasis).toBe('authenticated');
    });
});

describe('recording the basis changes no decision', () => {
    // Paired with every assertion above. If a future version starts refusing on the
    // grade, these fail — and per ADR-0021 §2 that would be a governance feature
    // silently RAISING ceilings, not lowering them.
    test.each([
        ATTRIBUTE_SOURCE.OS,
        ATTRIBUTE_SOURCE.VAULT,
        ATTRIBUTE_SOURCE.ASSERTED,
        ATTRIBUTE_SOURCE.BUILTIN,
    ])('a role graded %s still lowers the ceiling exactly the same', (grade) => {
        const r = resolve(ladder('role:auditor'), principal({ grades: { role: grade } }));
        expect(r.permittedName).toBe('OBSERVE');
        expect(r.permittedByPolicy).toBe(false);
    });

    test('an asserted match still binds — it is recorded, not discounted', () => {
        const asserted = resolve(
            ladder('role:auditor'),
            principal({ grades: { role: ATTRIBUTE_SOURCE.ASSERTED } }),
        );
        const authenticated = resolve(
            ladder('role:auditor'),
            principal({ grades: { role: ATTRIBUTE_SOURCE.VAULT } }),
        );
        expect(asserted.permitted).toBe(authenticated.permitted);
        expect(asserted.appliedRules.map((x) => x.id)).toEqual(authenticated.appliedRules.map((x) => x.id));
    });
});

describe('the decision record summarises without hiding the weak link', () => {
    test('the worst basis wins, not the best', async () => {
        // One asserted rule among authenticated ones IS the weak link. A summary
        // that reported "authenticated" because most rules were would be the exact
        // thing this field exists to prevent.
        const policy = parseAutonomyPolicy(
            JSON.stringify({
                policyVersion: 1,
                default: 'EXECUTE_AUTONOMOUSLY',
                rules: [
                    {
                        id: 'BY-USER',
                        actionClass: 'execute',
                        targetClass: '*',
                        identity: 'user:alice',
                        maxLevel: 'PREPARE',
                    },
                    {
                        id: 'BY-ROLE',
                        actionClass: 'execute',
                        targetClass: '*',
                        identity: 'role:auditor',
                        maxLevel: 'OBSERVE',
                    },
                ],
            }),
        );
        const r = resolve(
            policy,
            principal({ grades: { username: ATTRIBUTE_SOURCE.OS, role: ATTRIBUTE_SOURCE.ASSERTED } }),
        );
        expect(ruleNamed(r, 'BY-USER').identityBasis).toBe('authenticated');
        expect(ruleNamed(r, 'BY-ROLE').identityBasis).toBe('asserted');

        // The PRODUCT's summariser, not a copy of it computed here. The first
        // version of this test restated the rule inline and therefore passed
        // against a mutation that reversed it in the source — a test that
        // reimplements what it is checking cannot fail.
        expect(summariseIdentityBasis(r.appliedRules)).toBe('asserted');
    });

    test('the best basis does not win, even when most rules are authenticated', () => {
        expect(
            summariseIdentityBasis([
                { identityBasis: 'authenticated' },
                { identityBasis: 'authenticated' },
                { identityBasis: 'asserted' },
            ]),
        ).toBe('asserted');
    });

    test('a ladder that read no identity at all summarises to null, not to a grade', () => {
        const r = resolve(ladder('*'), principal());
        expect(summariseIdentityBasis(r.appliedRules)).toBeNull();
    });

    test('all-authenticated summarises to authenticated', () => {
        expect(summariseIdentityBasis([{ identityBasis: 'authenticated' }, { identityBasis: null }])).toBe(
            'authenticated',
        );
    });
});

describe('it reaches the ledger', () => {
    test('a real gate decision carries ruleBasis and identityBasis', async () => {
        const { authorizeAction, __setIdentityForTests } = await import('../src/trust/governanceGate.js');
        const { listDecisions } = await import('../src/trust/ledgerStore.js');
        const { clearAutonomyPolicyCache } = await import('../src/trust/autonomy.js');

        await fs.writeFile(
            path.join(SUITE_VAULT, 'autonomyPolicy.json'),
            JSON.stringify({
                policyVersion: 1,
                rules: [
                    {
                        id: 'AL-LEDGER',
                        actionClass: 'execute',
                        targetClass: '*',
                        identity: 'role:auditor',
                        maxLevel: 'OBSERVE',
                    },
                ],
            }),
            'utf8',
        );
        clearAutonomyPolicyCache();
        __setIdentityForTests(
            principal({ username: 'alice', roles: ['auditor'], grades: { role: ATTRIBUTE_SOURCE.ASSERTED } }),
        );

        await authorizeAction({ toolName: 'execute_command', args: { command: 'Get-Service' } });

        // Note where this lives: inside `policyContext`, not at the payload root.
        const record = listDecisions({ limit: 5 }).find((d) => d.payload?.policyContext?.autonomy);
        expect(record.payload.policyContext.autonomy.identityBasis).toBe('asserted');
        expect(record.payload.policyContext.autonomy.ruleBasis).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ id: 'AL-LEDGER', matchedOn: 'role', basis: 'asserted' }),
            ]),
        );

        __setIdentityForTests(null);
        clearAutonomyPolicyCache();
        await fs.rm(path.join(SUITE_VAULT, 'autonomyPolicy.json'), { force: true });
    });
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});
