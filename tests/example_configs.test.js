/**
 * tests/example_configs.test.js
 * ------------------------------
 * The files in `examples/` load, and every entry in them actually applies.
 *
 * ── WHY THIS IS WORTH A SUITE ───────────────────────────────────────────────
 *
 * An example configuration that does not load is worse than no example at all.
 * The operator copies it, edits one line, and gets a register that reports
 * INVALID or silently drops half its entries — and because both controls fail
 * *quietly* by design (they report and continue rather than stopping the node),
 * nothing tells them until they read a decision record carefully.
 *
 * That is the declared-and-ignored pattern in its purest form, arriving through
 * documentation instead of through code. The corporate policy schema spent five
 * days in that state, so the examples get the same treatment the schema now has:
 * a guard that fails the build.
 *
 * The assertions deliberately go past "it parses". Parsing proves the JSON is
 * well formed; it proves nothing about whether a target can ever match or a rule
 * can ever apply. Both loaders reject unusable entries by name, so the strong
 * assertion is that **nothing was rejected**.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `examples-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { loadProtectedTargets, clearProtectedTargetsCache, resolveAffectedTargets, REGISTER_STATE } =
    await import('../src/trust/protectedTargets.js');
const { loadAutonomyPolicy, clearAutonomyPolicyCache, resolveAutonomy, POLICY_STATE } =
    await import('../src/trust/autonomy.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES = path.resolve(__dirname, '..', 'examples');

/** Install an example where CAIRN actually reads it, exactly as an operator would. */
async function install(exampleName, vaultName) {
    const content = await fs.readFile(path.join(EXAMPLES, exampleName), 'utf8');
    await fs.writeFile(path.join(SUITE_VAULT, vaultName), content, 'utf8');
    clearProtectedTargetsCache();
    clearAutonomyPolicyCache();
}

beforeAll(async () => {
    await fs.mkdir(SUITE_VAULT, { recursive: true });
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the protected-target example', () => {
    beforeAll(() => install('protectedTargets.example.json', 'protectedTargets.json'));

    test('loads as CONFIGURED with nothing rejected', () => {
        const register = loadProtectedTargets({ force: true });

        expect(register.state).toBe(REGISTER_STATE.CONFIGURED);
        // The assertion that matters. A rejected entry is one an operator
        // believes is protecting them and is not.
        expect(register.rejected).toEqual([]);
        expect(register.targets.length).toBeGreaterThanOrEqual(5);
    });

    test('the identifier example matches the action it describes', async () => {
        await install('protectedTargets.example.json', 'protectedTargets.json');
        const { matched } = resolveAffectedTargets({
            toolName: 'execute_command',
            args: { command: 'Connect-VIServer vsphere-prod-01' },
        });

        expect(matched.map((m) => m.id)).toContain('PT-001');
    });

    test('the path-prefix example matches the path it describes', async () => {
        await install('protectedTargets.example.json', 'protectedTargets.json');
        const { matched } = resolveAffectedTargets({
            toolName: 'write_file',
            args: { path: 'C:\\ProgramData\\Prod\\cluster.conf' },
            paths: [{ key: 'path', value: 'C:\\ProgramData\\Prod\\cluster.conf' }],
        });

        expect(matched.map((m) => m.id)).toContain('PT-002');
    });

    test('every pattern in the example is a valid regular expression', async () => {
        // A pattern that will not compile is reported at match time rather than
        // at load time, so a broken one in a shipped example would reach an
        // operator's decision record before anyone noticed.
        await install('protectedTargets.example.json', 'protectedTargets.json');
        const register = loadProtectedTargets({ force: true });

        for (const target of register.targets) {
            for (const pattern of target.match.patterns) {
                expect(() => new RegExp(pattern, 'i')).not.toThrow();
            }
        }
    });

    test('an ordinary action matches nothing in it', () => {
        // An example that flagged everything would pass every assertion above
        // and would teach an operator to ignore the register.
        const { matched } = resolveAffectedTargets({
            toolName: 'get_datetime',
            args: {},
        });

        expect(matched).toEqual([]);
    });
});

describe('the autonomy-policy example', () => {
    beforeAll(() => install('autonomyPolicy.example.json', 'autonomyPolicy.json'));

    test('loads as CONFIGURED with nothing rejected', () => {
        const policy = loadAutonomyPolicy({ force: true });

        expect(policy.state).toBe(POLICY_STATE.CONFIGURED);
        expect(policy.rejected).toEqual([]);
        expect(policy.rules.length).toBeGreaterThanOrEqual(4);
        expect(policy.defaultLevelName).toBe('EXECUTE_WITH_APPROVAL');
    });

    test('its production rule does what its note says it does', async () => {
        await install('autonomyPolicy.example.json', 'autonomyPolicy.json');
        const result = resolveAutonomy({
            capability: 'execute',
            targetIds: ['PT-001'],
            identity: { username: 'anyone', role: 'operator' },
        });

        expect(result.enforced).toBe(true);
        expect(result.permittedName).toBe('RECOMMEND');
        expect(result.permittedByPolicy).toBe(false);
        expect(result.appliedRules.map((r) => r.id)).toContain('AL-001');
    });

    test('reading stays permitted for everyone, as the example states', async () => {
        await install('autonomyPolicy.example.json', 'autonomyPolicy.json');
        const result = resolveAutonomy({
            capability: 'read',
            targetIds: ['PT-001'],
            identity: { username: 'anyone', role: 'operator' },
        });

        expect(result.permittedByPolicy).toBe(true);
    });

    test('the README describes rules that lower rather than widen, and the example behaves that way', async () => {
        // AL-003 permits the build agent to EXECUTE_WITH_APPROVAL. The default is
        // the same level, and AL-001 lowers it to RECOMMEND against PT-001. If
        // precedence were most-specific-wins, the build agent would be exempt
        // from the production cap — which is exactly what the README says cannot
        // happen.
        await install('autonomyPolicy.example.json', 'autonomyPolicy.json');
        const result = resolveAutonomy({
            capability: 'execute',
            targetIds: ['PT-001'],
            identity: { username: 'cairn-build-agent', role: 'service' },
        });

        expect(result.permittedName).toBe('RECOMMEND');
        expect(result.permittedByPolicy).toBe(false);
    });
});

describe('the corporate policy example', () => {
    // The one example that is NOT the operator's own declaration. It is issued and
    // signed by an organisation, and the operator cannot edit it without breaking
    // the signature — which is what makes it a control rather than a setting.

    test('it declares every rule the schema knows about, and invents none', async () => {
        // An example that omits a rule teaches an evaluator the rule does not
        // exist; one that names a rule CAIRN does not enforce is worse. The schema
        // is the source of truth for both directions.
        const { CORPORATE_POLICY_SCHEMA } = await import('../src/trust/policyManager.js');
        const example = JSON.parse(
            await fs.readFile(path.join(EXAMPLES, 'corporatePolicy.example.json'), 'utf8'),
        );

        const declared = Object.keys(example.rules).filter((k) => !k.startsWith('_'));
        expect(declared.sort()).toEqual(Object.keys(CORPORATE_POLICY_SCHEMA).sort());
    });

    test('it ships UNSIGNED, so copying it without signing fails loudly', async () => {
        // A worked example carrying a valid-looking signature would be the worst
        // possible artefact here: it would either be forgeable by anyone holding
        // the repository, or it would fail verification in a way that looks like a
        // CAIRN defect rather than a missing step.
        const example = JSON.parse(
            await fs.readFile(path.join(EXAMPLES, 'corporatePolicy.example.json'), 'utf8'),
        );
        expect(example.signature).toBeUndefined();
        expect(example._signature).toMatch(/deliberately UNSIGNED/i);
    });

    test('an unsigned policy is refused, not silently applied', async () => {
        const { verifyCorporatePolicy, generateCorporateKeypair } =
            await import('../src/trust/policyManager.js');
        const example = JSON.parse(
            await fs.readFile(path.join(EXAMPLES, 'corporatePolicy.example.json'), 'utf8'),
        );
        const { publicKey } = generateCorporateKeypair();

        const verdict = verifyCorporatePolicy(example, publicKey);
        expect(verdict.valid).toBe(false);
    });

    test('its ceiling rules are the two an organisation actually binds from outside', async () => {
        // The reason this example exists at all. Spend, model lock-in and MCP scope
        // are what an organisation can bind on a machine it does not administer;
        // per-user roles on a single-operator desktop are not.
        const example = JSON.parse(
            await fs.readFile(path.join(EXAMPLES, 'corporatePolicy.example.json'), 'utf8'),
        );

        expect(Array.isArray(example.rules.allowedModelBackings)).toBe(true);
        expect(Array.isArray(example.rules.maxInboundEgressDomains)).toBe(true);
        expect(typeof example.rules.maxDailyCloudSpendUsd).toBe('number');

        // And every rule carries prose saying what it does, because an evaluator
        // reads this file before they can read the code.
        for (const key of Object.keys(example.rules).filter((k) => !k.startsWith('_'))) {
            expect(typeof example.rules[`_${key}`]).toBe('string');
        }
    });
});

describe('the examples directory documents what it contains', () => {
    test('every example file is named in the README', async () => {
        const readme = await fs.readFile(path.join(EXAMPLES, 'README.md'), 'utf8');
        const files = (await fs.readdir(EXAMPLES)).filter((f) => f.endsWith('.json'));

        expect(files.length).toBeGreaterThan(0);
        for (const file of files) {
            expect(readme).toContain(file);
        }
    });

    test('the README names the vault filename each example must be copied to', async () => {
        // An example nobody can work out where to put is an example nobody uses.
        const readme = await fs.readFile(path.join(EXAMPLES, 'README.md'), 'utf8');

        expect(readme).toContain('vault/protectedTargets.json');
        expect(readme).toContain('vault/autonomyPolicy.json');
    });
});

describe('the examples reach an installed CAIRN', () => {
    test('electron-builder ships the examples directory', async () => {
        // ── WHY THIS IS ASSERTED AND NOT JUST DONE ──────────────────────────
        // Both registers ship empty, deliberately: a target the operator did not
        // choose is a target they will not trust or maintain, so CAIRN does not
        // invent one. The whole compensation for that is a worked example the
        // operator can read, edit and adopt.
        //
        // `examples/**/*` was missing from the `files` list, so an installed
        // CAIRN had none of it on disk and the operator had to go and find the
        // public repository — for the one artefact that turns an unconfigured
        // control into a configured one.
        //
        // It is a one-line change, which is exactly why it needs a guard. A line
        // in a build config that nothing checks is a line that comes back out
        // during the next tidy-up, and the symptom is invisible until somebody
        // installs the product and looks for a file that is not there.
        const builder = JSON.parse(
            await fs.readFile(path.resolve(__dirname, '..', 'electron-builder.json'), 'utf8'),
        );

        expect(builder.files).toContain('examples/**/*');

        // And nothing later in the list excludes it again. electron-builder
        // applies these in order, so a negation after the include silently wins
        // and the positive assertion above would still pass.
        const negations = builder.files.filter((f) => typeof f === 'string' && f.startsWith('!'));
        for (const n of negations) {
            expect(n).not.toMatch(/^!examples\b/);
        }
    });

    test('the MCP bridge ships, and outside the asar archive', async () => {
        // ── FOUND IN THE 2.4.0 BUILD, NOT BY A TEST ─────────────────────────
        // `bin/**/*` was missing from `files` entirely, so `cairn-mcp.js` and
        // `cairn-integrate.js` were absent from the packaged application and the
        // inbound MCP gateway — a headline feature of that release — could not
        // work from an install at all. Caught by listing the asar after the
        // build, which is the step §18 added for exactly this reason.
        //
        // Shipping it is not sufficient on its own. The bridge is spawned by
        // ANOTHER program: Claude Code runs `node <path>`. Electron's `fs` sees
        // through `app.asar`; a plain `node` does not. So it must also be
        // unpacked, or the host config names a path that cannot be opened and
        // the integration fails at the first tool call.
        const builder = JSON.parse(
            await fs.readFile(path.resolve(__dirname, '..', 'electron-builder.json'), 'utf8'),
        );

        expect(builder.files).toContain('bin/**/*');
        expect(builder.asarUnpack).toContain('bin/**/*');
    });

    test('cairn-integrate writes a bridge path that exists outside the archive', async () => {
        const src = await fs.readFile(path.resolve(__dirname, '..', 'bin', 'cairn-integrate.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

        expect(code).toMatch(/app\.asar\.unpacked/);
    });

    test('the vault is still excluded, so an example is never mistaken for a live register', async () => {
        // The other half of the same property. `examples/` ships; `vault/` must
        // not. If a build ever carried a vault, an example register would arrive
        // already installed — enforcing targets the operator never declared,
        // which is the precise bargain the empty default protects.
        const builder = JSON.parse(
            await fs.readFile(path.resolve(__dirname, '..', 'electron-builder.json'), 'utf8'),
        );

        expect(builder.files).toContain('!vault/**/*');
    });
});
