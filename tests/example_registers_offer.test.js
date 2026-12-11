/**
 * tests/example_registers_offer.test.js
 * --------------------------------------
 * Offering a worked example, and the two things the offer must never do.
 *
 * ── WHAT IS BEING DEFENDED ──────────────────────────────────────────────────
 *
 * Both operator-declared controls ship declaring nothing, which is honest and
 * stays. The compensation is a worked example the operator can read and adopt,
 * and an affordance that makes adopting one easy.
 *
 * Two failures would each be worse than leaving the registers empty:
 *
 *   1. **Shipping a default register.** A register CAIRN populated is no longer
 *      operator-declared, and every grade it produced would rest on targets
 *      nobody chose. The suite asserts that installation only ever happens on an
 *      explicit call — there is no path that writes on load or on listing.
 *   2. **Overwriting a register the operator wrote.** An onboarding button that
 *      replaces hand-written governance with a demonstration is a data-loss bug
 *      with a friendly label.
 *
 * See docs/NEXT-BUILD-PLAN.md A2.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `example-offer-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { listExampleRegisters, installExampleRegister, EXAMPLE_REGISTERS } =
    await import('../src/onboarding/exampleRegisters.js');
const { loadProtectedTargets, clearProtectedTargetsCache, REGISTER_STATE } =
    await import('../src/trust/protectedTargets.js');
const { loadAutonomyPolicy, clearAutonomyPolicyCache, POLICY_STATE } =
    await import('../src/trust/autonomy.js');

beforeEach(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true });
    await fs.mkdir(SUITE_VAULT, { recursive: true });
    clearProtectedTargetsCache();
    clearAutonomyPolicyCache();
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('nothing is installed without being asked', () => {
    test('listing the offers writes nothing to the vault', async () => {
        // The assertion that keeps this an offer rather than a default. If
        // listing ever acquired a "helpfully install it" side effect, a stock
        // node would start enforcing targets nobody chose.
        await listExampleRegisters();

        const contents = await fs.readdir(SUITE_VAULT);
        expect(contents).toEqual([]);
    });

    test('an unconfigured node reports both controls as undeclared, not as passing', async () => {
        const { offers } = await listExampleRegisters();

        for (const offer of offers) {
            expect(offer.declared).toBe(false);
        }

        // And the controls themselves agree — the offer's view of "undeclared"
        // is the same one the gate acts on.
        expect(loadProtectedTargets({ force: true }).state).toBe(REGISTER_STATE.UNCONFIGURED);
        expect(loadAutonomyPolicy({ force: true }).state).toBe(POLICY_STATE.UNCONFIGURED);
    });

    test('the disclaimer travels with the offer rather than being left to each surface', async () => {
        // A surface that composed its own wording could omit the part that
        // matters. This one sentence is the whole reason adopting an example
        // unedited is not a finished act of configuration.
        const { disclaimer } = await listExampleRegisters();

        expect(disclaimer).toMatch(/illustrative/i);
        expect(disclaimer).toMatch(/edit it/i);
        expect(disclaimer).toMatch(/not yours|do not exist/i);
    });

    test('the offer carries the example content so it can be read before it is adopted', async () => {
        const { offers } = await listExampleRegisters();

        for (const offer of offers) {
            expect(offer.available).toBe(true);
            expect(typeof offer.content).toBe('string');
            expect(() => JSON.parse(offer.content)).not.toThrow();
        }
    });

    test('each offer says what happens with and without it', async () => {
        const { offers } = await listExampleRegisters();
        for (const offer of offers) {
            expect(offer.whenAbsent.length).toBeGreaterThan(20);
            expect(offer.whenPresent.length).toBeGreaterThan(20);
        }
    });

    test('the unsigned corporate policy is not offered', async () => {
        // It must be Ed25519-signed by an organisation to be enforced, so an
        // unsigned example copied into the vault would load, be found
        // unverified and be ignored — an offer whose only possible outcome is a
        // control that does not work.
        const keys = EXAMPLE_REGISTERS.map((s) => s.key);
        expect(keys).not.toContain('corporatePolicy');
        expect(EXAMPLE_REGISTERS.some((s) => s.vaultFile === 'corporate_policy.json')).toBe(false);
    });
});

describe('installing on request', () => {
    test('a protected-target example becomes a register the gate actually reads', async () => {
        // Past "the file was copied": the control must reach CONFIGURED, which
        // is what distinguishes a successful install from a file on disk that
        // the loader rejects.
        const result = await installExampleRegister('protectedTargets');
        expect(result.installed).toBe(true);

        clearProtectedTargetsCache();
        const register = loadProtectedTargets({ force: true });
        expect(register.state).toBe(REGISTER_STATE.CONFIGURED);
        expect(register.targets.length).toBeGreaterThan(0);
        expect(register.rejected ?? []).toEqual([]);
    });

    test('an autonomy example becomes a policy the gate actually enforces', async () => {
        const result = await installExampleRegister('autonomyPolicy');
        expect(result.installed).toBe(true);

        clearAutonomyPolicyCache();
        const policy = loadAutonomyPolicy({ force: true });
        expect(policy.state).toBe(POLICY_STATE.CONFIGURED);
        expect(policy.rules.length).toBeGreaterThan(0);
        expect(policy.rejected ?? []).toEqual([]);
    });

    test('the installed file is byte-identical to the offered one', async () => {
        // What the operator was shown is what they got. A transform in between —
        // reformatting, re-serialising — would make the preview a different
        // document from the one now governing their machine.
        const { offers } = await listExampleRegisters();
        const offer = offers.find((o) => o.key === 'protectedTargets');

        const result = await installExampleRegister('protectedTargets');
        expect(await fs.readFile(result.path, 'utf8')).toBe(offer.content);
    });

    test('after installing, the offer reports it as declared and as the example', async () => {
        await installExampleRegister('protectedTargets');
        const { offers } = await listExampleRegisters();
        const offer = offers.find((o) => o.key === 'protectedTargets');

        expect(offer.declared).toBe(true);
        expect(offer.matchesExample).toBe(true);
    });

    test('an edited register is reported as declared but no longer the example', async () => {
        // The state that matters most for the surface: an operator who adopted
        // an example and then made it their own must not be shown the offer as
        // though they had never acted.
        await installExampleRegister('protectedTargets');
        const target = path.join(SUITE_VAULT, 'protectedTargets.json');
        const edited = JSON.parse(await fs.readFile(target, 'utf8'));
        edited.targets = edited.targets.slice(0, 1);
        await fs.writeFile(target, JSON.stringify(edited, null, 2), 'utf8');

        const { offers } = await listExampleRegisters();
        const offer = offers.find((o) => o.key === 'protectedTargets');

        expect(offer.declared).toBe(true);
        expect(offer.matchesExample).toBe(false);
    });

    test('a register read BEFORE the install is not still cached after it', async () => {
        // ── FOUND BY THE END-TO-END CHECK, 2026-08-21 ───────────────────────
        // Both loaders cache. Installing an example while a stale cache is held
        // wrote the file and changed nothing, so the control the operator had
        // just adopted was still reported UNCONFIGURED. The HTTP route dropped
        // the caches and the module did not — the same one-job-two-places split
        // §11 records for the fleet panel and §4 for `detectLanguage`.
        //
        // The `beforeEach` here already clears the caches, which is exactly how
        // the defect hid: it only shows when something READ the register first.
        // So this test reads first, deliberately.
        expect(loadProtectedTargets({ force: true }).state).toBe(REGISTER_STATE.UNCONFIGURED);
        expect(loadAutonomyPolicy({ force: true }).state).toBe(POLICY_STATE.UNCONFIGURED);

        await installExampleRegister('protectedTargets');
        await installExampleRegister('autonomyPolicy');

        // No `force`, and no cache clear — an ordinary read, as the gate does it.
        expect(loadProtectedTargets().state).toBe(REGISTER_STATE.CONFIGURED);
        expect(loadAutonomyPolicy().state).toBe(POLICY_STATE.CONFIGURED);
    });

    test('an unknown key is refused by name rather than silently doing nothing', async () => {
        const result = await installExampleRegister('notAControl');
        expect(result.installed).toBe(false);
        expect(result.reason).toMatch(/unknown example register/i);
    });
});

describe('an existing register is never replaced by an offer', () => {
    test('installing over a hand-written register refuses and preserves it', async () => {
        // The data-loss case. The operator's own declaration is governance
        // somebody chose; a help affordance must not be able to discard it.
        const target = path.join(SUITE_VAULT, 'protectedTargets.json');
        const mine = JSON.stringify(
            {
                version: 1,
                targets: [
                    {
                        id: 'MY-ONLY-CLUSTER',
                        criticality: 'CRITICAL',
                        match: { pathPrefixes: ['C:/prod'] },
                    },
                ],
            },
            null,
            2,
        );
        await fs.writeFile(target, mine, 'utf8');

        const result = await installExampleRegister('protectedTargets');

        expect(result.installed).toBe(false);
        expect(result.reason).toMatch(/already exists/i);
        expect(await fs.readFile(target, 'utf8')).toBe(mine);
    });

    test('overwrite is possible only when explicitly asked for', async () => {
        // The escape hatch exists — "reset to the example" is a legitimate
        // operator action — but it cannot happen by default.
        const target = path.join(SUITE_VAULT, 'protectedTargets.json');
        await fs.writeFile(target, '{"version":1,"targets":[]}', 'utf8');

        await expect(installExampleRegister('protectedTargets')).resolves.toMatchObject({
            installed: false,
        });

        const forced = await installExampleRegister('protectedTargets', { overwrite: true });
        expect(forced).toMatchObject({ installed: true, replaced: true });
    });

    test('a refusal names the file it did not touch', async () => {
        const target = path.join(SUITE_VAULT, 'autonomyPolicy.json');
        await fs.writeFile(target, '{"policyVersion":1,"rules":[]}', 'utf8');

        const result = await installExampleRegister('autonomyPolicy');
        expect(result.path).toBe(target);
        expect(result.reason).toContain('autonomyPolicy.json');
    });
});
