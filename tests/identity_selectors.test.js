/**
 * tests/identity_selectors.test.js
 * ---------------------------------
 * ADR-0021, V2 readiness finding 2. A ladder rule says WHICH kind of principal
 * it means.
 *
 * ── THE DEFECT, AND WHY IT WAS TOLERABLE UNTIL NOW ──────────────────────────
 *
 * `identity` was one bare string tested against the username AND the role, so a
 * rule written for a role also matched a USER of that name. That is safe under
 * this ladder and safe only because of its direction: ceilings can only lower, so
 * a collision over-restricts — somebody is capped who was not meant to be.
 *
 * V2's RBAC can GRANT. At that moment the same collision reverses and becomes
 * privilege escalation by choosing a username. So the qualified form has to land
 * while the blast radius is still "an annoyance", which is now.
 *
 * ── WHAT IS DEFENDED IN BOTH DIRECTIONS ─────────────────────────────────────
 *
 * 1. A qualified selector matches ONLY its own kind — asserted for user: and
 *    role: separately, so a matcher that ignored the qualifier fails twice.
 * 2. A legacy bare string still matches BOTH. Narrowing it silently would drop a
 *    ceiling an operator is relying on, which is the dangerous direction.
 * 3. An unknown qualifier is REJECTED, not treated as a bare name — because as a
 *    bare name it matches nobody, so the rule reads like a restriction and
 *    imposes none. §1's pattern.
 * 4. Legacy selectors are REPORTED, and reported somewhere an operator looks.
 */

import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `identity-sel-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { resolveAutonomy, parseAutonomyPolicy, parseIdentitySelector, IDENTITY_KIND, AUTONOMY_NAME } =
    await import('../src/trust/autonomy.js');

/** A one-rule ladder capping `execute` for whatever selector is given. */
function ladder(identity, maxLevel = 'OBSERVE') {
    return parseAutonomyPolicy(
        JSON.stringify({
            policyVersion: 1,
            default: 'EXECUTE_AUTONOMOUSLY',
            rules: [{ id: 'AL-1', actionClass: 'execute', targetClass: '*', identity, maxLevel }],
        }),
    );
}

/** The ceiling this ladder permits for this principal. */
function ceilingFor(policy, identity) {
    return resolveAutonomy({ capability: 'execute', targetIds: [], identity, policy }).permittedName;
}

const CAPPED = 'OBSERVE';
const UNCAPPED = 'EXECUTE_AUTONOMOUSLY';

describe('the selector grammar', () => {
    test.each([
        ['*', IDENTITY_KIND.ANY, '*'],
        ['user:alice', IDENTITY_KIND.USER, 'alice'],
        ['role:auditor', IDENTITY_KIND.ROLE, 'auditor'],
        ['USER:Alice', IDENTITY_KIND.USER, 'Alice'],
        ['  role:auditor  ', IDENTITY_KIND.ROLE, 'auditor'],
        ['auditor', IDENTITY_KIND.LEGACY, 'auditor'],
        ['DOMAIN\\alice', IDENTITY_KIND.LEGACY, 'DOMAIN\\alice'],
    ])('%s parses as %s/%s', (raw, kind, value) => {
        expect(parseIdentitySelector(raw)).toEqual({ kind, value });
    });

    test.each(['group:admins', 'team:sre', 'sid:S-1-5-21'])('%s is an error, not a bare name', (raw) => {
        const parsed = parseIdentitySelector(raw);
        expect(parsed.error).toMatch(/unknown qualifier/i);
        expect(parsed.kind).toBeUndefined();
    });

    test.each(['user:', 'role:', 'user:   '])('%s names nobody and is an error', (raw) => {
        expect(parseIdentitySelector(raw).error).toMatch(/names no/i);
    });
});

describe('a qualified selector matches only its own kind', () => {
    // The collision, stated as two assertions that fail separately if the
    // qualifier is ever ignored.
    test('role:auditor caps a principal holding that ROLE', () => {
        expect(ceilingFor(ladder('role:auditor'), { username: 'alex', role: 'auditor' })).toBe(CAPPED);
    });

    test('role:auditor does NOT cap a USER of that name — this is the whole point', () => {
        expect(ceilingFor(ladder('role:auditor'), { username: 'auditor', role: 'operator' })).toBe(UNCAPPED);
    });

    test('user:alice caps that user', () => {
        expect(ceilingFor(ladder('user:alice'), { username: 'alice', role: 'operator' })).toBe(CAPPED);
    });

    test('user:alice does NOT cap a principal whose ROLE is alice', () => {
        expect(ceilingFor(ladder('user:alice'), { username: 'bob', role: 'alice' })).toBe(UNCAPPED);
    });

    test('matching stays case-insensitive within a kind', () => {
        expect(ceilingFor(ladder('role:AUDITOR'), { username: 'x', role: 'auditor' })).toBe(CAPPED);
    });

    test('user:* and role:* match any principal of that kind', () => {
        expect(ceilingFor(ladder('user:*'), { username: 'anyone', role: 'operator' })).toBe(CAPPED);
        expect(ceilingFor(ladder('role:*'), { username: 'anyone', role: 'whatever' })).toBe(CAPPED);
    });

    test('* still matches everyone', () => {
        expect(ceilingFor(ladder('*'), { username: 'anyone', role: 'anything' })).toBe(CAPPED);
    });
});

describe('a legacy bare selector is unchanged', () => {
    // Narrowing legacy behaviour would drop a ceiling an operator relies on, which
    // is the direction that matters. Both halves are asserted.
    test('still matches on the role', () => {
        expect(ceilingFor(ladder('auditor'), { username: 'alex', role: 'auditor' })).toBe(CAPPED);
    });

    test('still matches on the username', () => {
        expect(ceilingFor(ladder('auditor'), { username: 'auditor', role: 'operator' })).toBe(CAPPED);
    });

    test('a bare name and its qualified form agree wherever the qualified one matches', () => {
        // The migration must not change any outcome it is meant to preserve.
        const identity = { username: 'alex', role: 'auditor' };
        expect(ceilingFor(ladder('auditor'), identity)).toBe(ceilingFor(ladder('role:auditor'), identity));
    });
});

describe('legacy selectors are reported, and rejections are not silent', () => {
    test('a bare identity is listed as deprecated with the fix in the message', () => {
        const policy = ladder('auditor');
        expect(policy.deprecated).toHaveLength(1);
        expect(policy.deprecated[0]).toContain('AL-1');
        expect(policy.deprecated[0]).toContain('user:auditor');
        expect(policy.deprecated[0]).toContain('role:auditor');
    });

    test('a qualified identity produces no deprecation', () => {
        expect(ladder('role:auditor').deprecated).toHaveLength(0);
        expect(ladder('*').deprecated).toHaveLength(0);
    });

    test('an unknown qualifier rejects the rule rather than applying a ceiling to nobody', () => {
        const policy = ladder('group:admins');
        expect(policy.rules).toHaveLength(0);
        expect(policy.rejected).toHaveLength(1);
        expect(policy.rejected[0]).toContain('AL-1');
    });

    test('a rejected identity rule does not silently become an uncapped ladder without saying so', () => {
        // The rule is gone, so nothing is capped — but `reason` states that a rule
        // could not be read. An operator must not read this as "nothing matched".
        const policy = ladder('group:admins');
        expect(ceilingFor(policy, { username: 'anyone', role: 'admins' })).toBe(UNCAPPED);
        expect(policy.reason).toMatch(/could not be read and were not applied/i);
    });

    test('one bad rule does not discard the good ones', () => {
        const policy = parseAutonomyPolicy(
            JSON.stringify({
                policyVersion: 1,
                rules: [
                    {
                        id: 'BAD',
                        actionClass: 'execute',
                        targetClass: '*',
                        identity: 'group:x',
                        maxLevel: 'OBSERVE',
                    },
                    {
                        id: 'GOOD',
                        actionClass: 'execute',
                        targetClass: '*',
                        identity: 'role:auditor',
                        maxLevel: 'ANALYSE',
                    },
                ],
            }),
        );
        expect(policy.rules.map((r) => r.id)).toEqual(['GOOD']);
        expect(policy.rejected).toHaveLength(1);
        expect(ceilingFor(policy, { username: 'x', role: 'auditor' })).toBe('ANALYSE');
    });
});

describe('the deprecation reaches somewhere an operator looks', () => {
    test('previewAutonomy lifts it to the top level of its answer', async () => {
        const { previewAutonomy } = await import('../src/trust/policyPreview.js');
        const result = previewAutonomy({
            candidate: JSON.stringify({
                policyVersion: 1,
                default: 'EXECUTE_AUTONOMOUSLY',
                rules: [
                    {
                        id: 'AL-1',
                        actionClass: 'execute',
                        targetClass: '*',
                        identity: 'auditor',
                        maxLevel: 'OBSERVE',
                    },
                ],
            }),
            samples: [{ toolName: 'execute_command', args: {} }],
        });
        expect(result.simulable).toBe(true);
        expect(result.deprecated).toHaveLength(1);
        expect(result.deprecated[0]).toContain('AL-1');
    });
});

describe('the ladder still only lowers', () => {
    test('a qualified rule that does not match leaves the default in place', () => {
        // Restated here because the selector change alters WHICH rules match, and
        // the property that makes a non-match safe is that ceilings only lower.
        const policy = ladder('user:someone-else');
        expect(ceilingFor(policy, { username: 'alex', role: 'operator' })).toBe(UNCAPPED);
        expect(AUTONOMY_NAME[0]).toBe('OBSERVE');
    });
});
