/**
 * tests/preview_actor.test.js
 * ----------------------------
 * ADR-0021, V2 readiness finding 3. The preview replays WHO did what.
 *
 * ── THE DEFECT, MEASURED BEFORE IT WAS FIXED ────────────────────────────────
 *
 * `previewAutonomy` applied one caller-supplied identity to every replayed
 * invocation, and `invocationsFromLedger` discarded `actor` — which the ledger
 * has carried on every row since it existed. `/api/policy/preview` passes no
 * identity at all, so `identity` was `{}` and every identity-keyed rule matched
 * nothing. Against a ladder whose only rule reads `identity: "user:alice"`:
 *
 *     wouldDeny      : 0
 *     caveat         : null
 *     interpretation : "...would have changed none. Either its ceilings sit above
 *                       everything here, or this corpus does not exercise what it
 *                       governs."
 *
 * Both offered explanations are innocent and neither is true. **That is §55.4 in
 * the same module, one field along** — the file's own header describes finding
 * exactly this shape in its first version, for argument values.
 *
 * ── THE ASYMMETRY THAT MAKES THIS MORE THAN A ONE-LINE FIX ──────────────────
 *
 * The ledger's `actor` is `identity.sid || identity.username`. It is a NAME, never
 * a role. So reading it answers a `user:` rule completely and a `role:` rule not
 * at all — and the second half must be REPORTED, not counted as "would not
 * match". Reading the actor and stopping there would have replaced a silent zero
 * for every identity rule with a silent zero for every role rule, which is the
 * same defect with a smaller blast radius.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-preview-actor-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(TEST_VAULT, 'ledger-key.pem');

await fs.mkdir(TEST_VAULT, { recursive: true });

const { previewAutonomy } = await import('../src/trust/policyPreview.js');
const { BASIS } = await import('../src/trust/policySimulator.js');
const { authorizeAction, __setIdentityForTests } = await import('../src/trust/governanceGate.js');

/** A ladder with one rule, keyed however the caller says. */
function ladder(identity, maxLevel = 'RECOMMEND') {
    return JSON.stringify({
        policyVersion: 1,
        rules: [{ id: 'AL-1', actionClass: 'execute', targetClass: '*', identity, maxLevel }],
    });
}

beforeAll(async () => {
    // Two principals, each having really run something, so the ledger carries two
    // different actors rather than one repeated.
    __setIdentityForTests({ username: 'alice' });
    await authorizeAction({ toolName: 'execute_command', args: { command: 'Get-Service' } });
    __setIdentityForTests({ username: 'bob' });
    await authorizeAction({ toolName: 'execute_command', args: { command: 'Get-Process' } });
    __setIdentityForTests(null);
});

afterAll(async () => {
    __setIdentityForTests(null);
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the actor on each ledger row is used, not discarded', () => {
    test('a user-keyed rule fires against the principal who actually acted', () => {
        // The regression this file exists for. Called exactly as the API calls it:
        // no identity supplied.
        const r = previewAutonomy({ candidate: ladder('user:alice'), limit: 100 });
        expect(r.simulable).toBe(true);
        expect(r.corpus).toBe('ledger');
        expect(r.wouldDeny).toBeGreaterThan(0);
    });

    test('and does NOT fire for a principal who did not act', () => {
        // Fails if the actor is ignored and every invocation is attributed to one
        // principal, which is the pre-fix behaviour wearing a new coat.
        const r = previewAutonomy({ candidate: ladder('user:carol'), limit: 100 });
        expect(r.wouldDeny).toBe(0);
    });

    test('each actor is attributed separately rather than blended', () => {
        const forAlice = previewAutonomy({ candidate: ladder('user:alice'), limit: 100 });
        const forBob = previewAutonomy({ candidate: ladder('user:bob'), limit: 100 });
        const forEveryone = previewAutonomy({ candidate: ladder('*'), limit: 100 });
        expect(forAlice.wouldDeny).toBeGreaterThan(0);
        expect(forBob.wouldDeny).toBeGreaterThan(0);
        // Whatever the corpus size, one principal cannot account for all of it.
        expect(forEveryone.wouldDeny).toBeGreaterThan(forAlice.wouldDeny);
    });

    test('the answer says whose actions it replayed', () => {
        expect(previewAutonomy({ candidate: ladder('*'), limit: 100 }).replayedAs).toMatch(
            /actor recorded on each ledger entry/i,
        );
    });
});

describe('a supplied identity still asks the other question', () => {
    // "What would this ladder do if everyone were this principal?" is legitimate
    // and different. It must not be lost to the per-actor default.
    test('a uniform identity overrides the recorded actors', () => {
        const r = previewAutonomy({
            candidate: ladder('user:carol'),
            identity: { username: 'carol' },
            limit: 100,
        });
        // Nobody named carol ever acted, yet every invocation is replayed as her.
        expect(r.wouldDeny).toBeGreaterThan(0);
        expect(r.replayedAs).toMatch(/one supplied principal/i);
    });
});

describe('a role cannot be recovered from the ledger, and that is reported', () => {
    test('a role-keyed rule is PARTIAL, not a confident zero', () => {
        const r = previewAutonomy({ candidate: ladder('role:contractor'), limit: 100 });
        expect(r.basis).toBe(BASIS.PARTIAL);
        expect(r.wouldDeny).toBe(0);
        expect(r.caveat).toMatch(/keyed to a ROLE/i);
        expect(r.caveat).toMatch(/never their role/i);
        expect(r.caveat).toMatch(/denial found here is real; silence is not/i);
    });

    test('the interpretation refuses to read that zero as a finding', () => {
        const r = previewAutonomy({ candidate: ladder('role:contractor'), limit: 100 });
        expect(r.interpretation).toMatch(/not a finding/i);
        expect(r.interpretation).not.toMatch(/ceilings sit above everything here/i);
    });

    test('a user-keyed rule carries no role caveat, so the caveat means something', () => {
        // A caveat attached to everything is a caveat nobody reads.
        const r = previewAutonomy({ candidate: ladder('user:alice'), limit: 100 });
        expect(r.caveat ?? '').not.toMatch(/keyed to a ROLE/i);
        expect(r.basis).toBe(BASIS.SIMULATED);
    });

    test('naming the principal answers the role question', () => {
        const r = previewAutonomy({
            candidate: ladder('role:contractor'),
            identity: { username: 'alice', role: 'contractor' },
            limit: 100,
        });
        expect(r.basis).toBe(BASIS.SIMULATED);
        expect(r.wouldDeny).toBeGreaterThan(0);
        expect(r.caveat ?? '').not.toMatch(/keyed to a ROLE/i);
    });
});

describe('samples are held to the same standard as the ledger', () => {
    // A sample with no identity is exactly as roleless as a ledger row. Keying the
    // caveat off "are these samples?" rather than off what the corpus actually
    // carries reported a confident zero here, and this is that regression.
    test('a role rule against samples naming no principal is PARTIAL, not zero', () => {
        const r = previewAutonomy({
            candidate: ladder('role:contractor'),
            samples: [{ toolName: 'execute_command', args: {} }],
        });
        expect(r.basis).toBe(BASIS.PARTIAL);
        expect(r.caveat).toMatch(/keyed to a ROLE/i);
    });

    test('a sample carrying its own identity is fully simulable', () => {
        const r = previewAutonomy({
            candidate: ladder('role:contractor'),
            samples: [
                { toolName: 'execute_command', args: {}, identity: { username: 'dave', role: 'contractor' } },
            ],
        });
        expect(r.basis).toBe(BASIS.SIMULATED);
        expect(r.wouldDeny).toBe(1);
        expect(r.caveat ?? '').not.toMatch(/keyed to a ROLE/i);
    });

    test('the caveat counts how many invocations lacked a role', () => {
        const r = previewAutonomy({
            candidate: ladder('role:contractor'),
            samples: [
                { toolName: 'execute_command', args: {}, identity: { username: 'dave', role: 'contractor' } },
                { toolName: 'execute_command', args: {} },
            ],
        });
        // One of two — a blanket "could not evaluate" would overstate the gap.
        expect(r.caveat).toMatch(/1 of 2 invocation\(s\) carry no role/i);
    });
});

describe('the two limitations stay separable', () => {
    test('target-class and role caveats are reported as distinct sentences', () => {
        // They have different remedies — supply samples for argument values, name a
        // principal for a role — so one must not hide inside the other.
        const r = previewAutonomy({
            candidate: JSON.stringify({
                policyVersion: 1,
                rules: [
                    {
                        id: 'T',
                        actionClass: 'execute',
                        targetClass: 'PT-001',
                        identity: '*',
                        maxLevel: 'RECOMMEND',
                    },
                    {
                        id: 'R',
                        actionClass: 'execute',
                        targetClass: '*',
                        identity: 'role:x',
                        maxLevel: 'RECOMMEND',
                    },
                ],
            }),
            limit: 100,
        });
        expect(r.caveat).toMatch(/protected-target class/i);
        expect(r.caveat).toMatch(/keyed to a ROLE/i);
    });
});
