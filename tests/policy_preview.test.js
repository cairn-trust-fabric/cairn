/**
 * tests/policy_preview.test.js
 *
 * ROADMAP-V3 R6 — showing what a governance policy would do BEFORE it is adopted.
 *
 * ── THE PROBLEM R6 NAMES ────────────────────────────────────────────────────
 * The protected-target register and the autonomy ladder both ship EMPTY, which is
 * argued deliberately (HANDOVER §29.6, §29.7) and is right: a governance product
 * that invents an estate it was not told about is guessing.
 *
 * The cost is that **every demonstration on an unconfigured machine shows a
 * product that does nothing.** `examples/` already holds a working register and
 * ladder and the panel already offers to install them; what was missing is the
 * step between — nothing showed the consequence before commitment.
 *
 * ── THE PROPERTY THAT MATTERS MOST HERE IS NOT "IT COUNTS CORRECTLY" ────────
 * It is that **a number it cannot compute is never reported as zero.**
 *
 * The first implementation of this previewed the shipped example register against
 * the ledger and reported that none of six invocations touched anything — while
 * two of them named `vsphere-prod-01` and `C:\ProgramData\Prod`, both declared in
 * that very register. It was confident, reassuring and wrong, because the ledger
 * records argument NAMES and never argument VALUES.
 *
 * `policySimulator.js` had already written the rule down:
 *
 *     "`argKeys` is deliberately NOT offered as `args`. Argument names are not
 *      argument values, and handing `{ path: 'path' }` to a path rule would
 *      produce confident nonsense."
 *
 * So the tests below are weighted towards the basis, the caveat and the refusal
 * to answer — not towards the arithmetic.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-preview-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(TEST_VAULT, 'ledger-key.pem');

await fs.mkdir(TEST_VAULT, { recursive: true });

const { previewRegister, previewAutonomy, previewPolicyBundle } =
    await import('../src/trust/policyPreview.js');
const { BASIS } = await import('../src/trust/policySimulator.js');
const { loadProtectedTargets, REGISTER_STATE } = await import('../src/trust/protectedTargets.js');
const { loadAutonomyPolicy, POLICY_STATE } = await import('../src/trust/autonomy.js');
const { authorizeAction } = await import('../src/trust/governanceGate.js');

const EXAMPLE_REGISTER = JSON.parse(
    await fs.readFile(new URL('../examples/protectedTargets.example.json', import.meta.url), 'utf8'),
);
const EXAMPLE_LADDER = JSON.parse(
    await fs.readFile(new URL('../examples/autonomyPolicy.example.json', import.meta.url), 'utf8'),
);

/**
 * Invocations WITH argument values — what an operator supplies. Written with
 * String.raw: a plain quoted Windows path turns `\notes` into a newline, which
 * silently defeats every path rule. That happened while writing these tests and
 * looked exactly like a product defect.
 */
const SAMPLES = [
    { toolName: 'execute_command', args: { command: 'Get-Service -Name spooler' } },
    {
        toolName: 'execute_command',
        args: { command: 'Restart-Computer -ComputerName vsphere-prod-01 -Force' },
    },
    { toolName: 'save_skill', args: { path: String.raw`C:\ProgramData\Prod\notes.txt` } },
    { toolName: 'list_scripts', args: {} },
];

beforeAll(async () => {
    // A node that has done real work, and is configured with nothing.
    for (const s of SAMPLES) {
        await authorizeAction({ toolName: s.toolName, args: s.args });
    }
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the demo machine really is unconfigured', () => {
    // If this ever fails, every other test here is measuring something else.
    test('no register and no ladder are in force', () => {
        expect(loadProtectedTargets({ force: true }).state).toBe(REGISTER_STATE.UNCONFIGURED);
        expect(loadAutonomyPolicy({ force: true }).state).toBe(POLICY_STATE.UNCONFIGURED);
    });
});

describe('a candidate is evaluated without being installed', () => {
    test('previewing does not install the register', () => {
        previewRegister({ candidate: EXAMPLE_REGISTER, samples: SAMPLES });
        expect(loadProtectedTargets({ force: true }).state).toBe(REGISTER_STATE.UNCONFIGURED);
    });

    test('previewing does not install the ladder', () => {
        previewAutonomy({ candidate: EXAMPLE_LADDER, samples: SAMPLES });
        expect(loadAutonomyPolicy({ force: true }).state).toBe(POLICY_STATE.UNCONFIGURED);
    });
});

describe('what it cannot compute, it does not report as zero', () => {
    test('against the ledger, a value-matching register is not fully simulable', () => {
        // The defect this whole file is weighted towards. The ledger holds
        // argument NAMES; this register matches on values.
        const r = previewRegister({ candidate: EXAMPLE_REGISTER, limit: 100 });

        expect(r.corpus).toBe('ledger');
        expect(r.basis).not.toBe(BASIS.SIMULATED);
        expect(r.caveat).toMatch(/argument NAMES, never argument VALUES/i);
        // And it must not present its zero as a finding.
        expect(r.interpretation).toMatch(/could not be evaluated/i);
    });

    test('per-target basis names which targets could not be evaluated at all', () => {
        const r = previewRegister({ candidate: EXAMPLE_REGISTER, limit: 100 });
        const notSimulable = r.perTarget.filter((t) => t.basis === BASIS.NOT_SIMULABLE);

        // The example register has path-only targets, which the ledger cannot
        // speak to at all.
        expect(notSimulable.length).toBeGreaterThan(0);
        for (const t of notSimulable) expect(t.reads).toContain('args');
    });

    test('an empty corpus refuses to answer rather than answering zero', () => {
        // Supplied samples that carry no usable invocation. NOT `limit: 0` --
        // `listDecisions` clamps with `parseInt(limit) || 100`, so zero becomes a
        // hundred and the corpus is not empty at all. Worth knowing before
        // writing any test that thinks it has asked for nothing.
        const r = previewRegister({ candidate: EXAMPLE_REGISTER, samples: [{ nope: true }] });
        expect(r.simulable).toBe(false);
        expect(r.reason).toMatch(/not a finding that the register would change nothing/i);
    });

    test('an unusable candidate is refused, not treated as empty', () => {
        expect(previewRegister({ candidate: '{ not json' }).simulable).toBe(false);
        expect(previewRegister({ candidate: { targets: [] } }).simulable).toBe(false);
        expect(previewAutonomy({ candidate: '{ not json' }).simulable).toBe(false);
    });
});

describe('with samples, it answers the question fully', () => {
    test('it finds the target named in an argument value', () => {
        const r = previewRegister({ candidate: EXAMPLE_REGISTER, samples: SAMPLES });

        expect(r.basis).toBe(BASIS.SIMULATED);
        expect(r.corpus).toBe('samples');
        expect(r.caveat).toBeNull();
        expect(r.wouldAssess).toBeGreaterThan(0);

        const ids = r.examples.flatMap((e) => e.targets.map((t) => t.id));
        expect(ids).toContain('PT-001'); // vsphere-prod-01, by identifier
    });

    test('it finds a target matched by PATH, which needs the gate path collector', () => {
        // pathPrefix targets are matched against COLLECTED PATH ARGUMENTS, a
        // separate input from the argument haystack. An earlier version passed
        // only `args`, so every path target silently never matched.
        const r = previewRegister({ candidate: EXAMPLE_REGISTER, samples: SAMPLES });
        const ids = r.examples.flatMap((e) => e.targets.map((t) => t.id));
        expect(ids).toContain('PT-002');
    });

    test('it reports the grade a match would RAISE the action to', () => {
        const r = previewRegister({ candidate: EXAMPLE_REGISTER, samples: SAMPLES });
        const raised = r.examples.filter((e) => e.raised);
        expect(raised.length).toBeGreaterThan(0);
        for (const e of raised) {
            expect(e.riskBefore).toBe('NONE'); // nothing is assessed today
            expect(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).toContain(e.riskAfter);
        }
    });

    test('the ladder reports what it would deny and what it would send for approval, separately', () => {
        // Summing them would flatter the policy: a ceiling that asks a human is
        // not a ceiling that stops the work.
        const a = previewAutonomy({ candidate: EXAMPLE_LADDER, samples: SAMPLES });
        expect(a.simulable).toBe(true);
        expect(typeof a.wouldDeny).toBe('number');
        expect(typeof a.wouldRequireApproval).toBe('number');
        expect(a.wouldDeny + a.wouldRequireApproval).toBeGreaterThan(0);
        expect(a.interpretation).toMatch(/DENIED \d+ that were allowed/);
    });
});

describe('the bundle states its own basis', () => {
    test('the ledger basis says values are not recorded', () => {
        const b = previewPolicyBundle({ register: EXAMPLE_REGISTER, autonomy: EXAMPLE_LADDER, limit: 50 });
        expect(b.basis).toMatch(/argument NAMES, not values/i);
        expect(b.previewedAt).toBeTruthy();
    });

    test('the sample basis says how many the operator supplied', () => {
        const b = previewPolicyBundle({
            register: EXAMPLE_REGISTER,
            autonomy: EXAMPLE_LADDER,
            samples: SAMPLES,
        });
        expect(b.basis).toMatch(new RegExp(`${SAMPLES.length} invocation`));
        expect(b.register.basis).toBe(BASIS.SIMULATED);
    });

    test('a candidate that is not supplied is null rather than an empty verdict', () => {
        // `register: null` must not read as "a register that changes nothing".
        const b = previewPolicyBundle({ autonomy: EXAMPLE_LADDER, samples: SAMPLES });
        expect(b.register).toBeNull();
        expect(b.autonomy).not.toBeNull();
    });
});
