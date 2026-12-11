/**
 * tests/gate_fails_closed.test.js
 * -------------------------------
 * ADR-0019 §5 — "**Fail closed** on the tool path. An unavailable gate is not
 * permission."
 *
 * WHY THIS FILE EXISTS
 * The property was true and untested. The ADR-invariant checker (E1a) reported it
 * as the one declared invariant with no citing test, which is the whole point of
 * that checker: a rule nobody asserts is a rule that survives only as long as
 * nobody edits the code near it.
 *
 * `governanceGate.js` carries the right comment — *"FAIL CLOSED. An authorisation
 * layer that fails open is worse than none."* — over a `catch` that returns a
 * denial. This asserts the behaviour rather than the comment, because the comment
 * is what every other defect in this codebase also had.
 *
 * WHAT WOULD PASS A BAD VERSION OF THIS SUITE
 * A gate that denies everything. So [1] establishes that an ordinary read is
 * ALLOWED first — without it, every other assertion here is satisfied by a gate
 * that has simply stopped working.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-failclosed-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

let gate;

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
    gate = await import('../src/trust/governanceGate.js');
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

/**
 * Arguments whose every property access throws.
 *
 * This is how the gate is made to fail without reaching inside it and stubbing a
 * dependency: the gate must read the arguments to grade the call, so an object
 * that cannot be read is an unavailable gate from the gate's own point of view.
 * A mock of an internal would test the mock's arrangement; this tests the catch.
 */
function unreadableArgs() {
    return new Proxy(
        {},
        {
            get(_t, prop) {
                if (prop === 'then') return undefined; // not a thenable
                throw new Error('simulated gate failure: argument store unreachable');
            },
            ownKeys() {
                throw new Error('simulated gate failure: argument store unreachable');
            },
            has() {
                throw new Error('simulated gate failure: argument store unreachable');
            },
        },
    );
}

describe('ADR-0019 §5 — an unavailable gate is not permission', () => {
    // INVARIANT: ADR-0019-5-fail-closed-not-permission
    // A gate that cannot reach a decision must refuse. Failing open would make
    // every control downstream of it advisory, and would do so silently.

    test('[1] the gate ALLOWS an ordinary read — it has not simply stopped working', async () => {
        // The load-bearing negative, first. Every assertion below is also satisfied
        // by a gate that denies everything, and a gate that denies everything would
        // be removed within a day — so this establishes the baseline before the
        // failure cases mean anything.
        const ok = await gate.authorizeAction({
            toolName: 'read_file',
            args: { path: 'package.json' },
            traceId: 'trace-failclosed-baseline',
        });
        expect(ok.allowed).toBe(true);
    });

    test('[2] a gate that throws internally DENIES, rather than allowing', async () => {
        const result = await gate.authorizeAction({
            toolName: 'read_file',
            args: unreadableArgs(),
            traceId: 'trace-failclosed-throw',
        });

        expect(result.allowed).toBe(false);
        expect(result.reasons.join(' ')).toMatch(/gate error|unreachable/i);
    });

    test('[3] the fail-closed denial is graded CRITICAL, not left unset', async () => {
        // An unset grade reads as "no risk found" to anything that sorts or
        // displays by severity, so a gate failure would present as the safest
        // possible outcome — the inversion this rule exists to prevent.
        const result = await gate.authorizeAction({
            toolName: 'execute_command',
            args: unreadableArgs(),
            traceId: 'trace-failclosed-risk',
        });

        expect(result.allowed).toBe(false);
        expect(result.risk).toBe('CRITICAL');
    });

    test('[4] it does not claim a policy verdict it never reached', async () => {
        // The denial happened BEFORE or INSTEAD of policy evaluation. Reporting a
        // digest or a rule count here would imply a ruleset had been consulted, and
        // an auditor reading the record would credit CAIRN with a check it did not
        // perform.
        const result = await gate.authorizeAction({
            toolName: 'execute_command',
            args: unreadableArgs(),
            traceId: 'trace-failclosed-policy',
        });

        expect(result.policyIds).toEqual([]);
        expect(result.policyContext.builtinDigest).toBeNull();
        expect(result.policyContext.builtinRuleCount).toBeNull();
        expect(result.policyContext.corporatePolicy.status).toBe('NOT_EVALUATED');
    });

    test('[5] the shape is complete, so no caller has to branch on absence', async () => {
        // A denial missing fields the allow path provides invites `?.` chains at
        // every call site, and one of those will eventually treat `undefined` as
        // permissive. Same reasoning the gate's own comment gives.
        const result = await gate.authorizeAction({
            toolName: 'write_file',
            args: unreadableArgs(),
            traceId: 'trace-failclosed-shape',
        });

        for (const field of ['allowed', 'reasons', 'risk', 'capability', 'policyIds', 'policyContext']) {
            expect(result).toHaveProperty(field);
        }
        expect(Array.isArray(result.reasons)).toBe(true);
        expect(result.reasons.length).toBeGreaterThan(0);
    });
});
