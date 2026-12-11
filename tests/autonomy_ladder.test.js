/**
 * tests/autonomy_ladder.test.js
 * ------------------------------
 * §29 Phase 3. Policy decides how far the agent may go; the model has no say.
 *
 * The architectural rule, from the operator's evidence document §6 and restated
 * in §29.2:
 *
 *     > The model must not determine its own autonomy level.
 *     > A level the model can state is a level the model can raise.
 *
 * ── THE TWO PROPERTIES THAT MATTER, AND HOW EACH IS DEFENDED ────────────────
 *
 * 1. **The model cannot promote itself.** Defended structurally rather than by
 *    filtering: `resolveAutonomy()` takes no `args` parameter, so there is no
 *    slot for model output to arrive in. Both halves are asserted below — that
 *    injecting every spelling of a level into a real tool call changes nothing,
 *    and that the module's source never touches `args` at all. A runtime filter
 *    would have to anticipate `autonomyLevel`, `autonomy_level`, `_autonomy`, a
 *    level nested two objects deep, and a level written inside the script the
 *    tool would run.
 *
 * 2. **An unconfigured ladder is an absence, not a grant.** The same property
 *    Phase 2 defends for the target register, and the same reason it is worth
 *    defending: a field that defaults to "allowed" reads identically to one that
 *    was checked and permitted.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `autonomy-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { authorizeAction, __setIdentityForTests } = await import('../src/trust/governanceGate.js');
const {
    resolveAutonomy,
    loadAutonomyPolicy,
    clearAutonomyPolicyCache,
    requiredLevel,
    AUTONOMY,
    POLICY_STATE,
} = await import('../src/trust/autonomy.js');
const { clearProtectedTargetsCache } = await import('../src/trust/protectedTargets.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The declared parameter list of a named function, read out of source text.
 *
 * Walks to the bracket that actually closes the list rather than to the first
 * ')' in the string, because this signature contains a destructured default and
 * the first ')' is inside it. Throws rather than returning a partial slice: a
 * signature guard that silently examines half a parameter list would assert
 * nothing while appearing to assert everything.
 */
function declaredSignature(source, fnName) {
    const start = source.indexOf(`function ${fnName}(`);
    if (start === -1) throw new Error(`declaredSignature: no declaration of ${fnName} found in source.`);

    const open = source.indexOf('(', start);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        const ch = source[i];
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) return source.slice(open, i + 1);
        }
    }
    throw new Error(`declaredSignature: parameter list of ${fnName} is unterminated.`);
}

const POLICY = () => path.join(SUITE_VAULT, 'autonomyPolicy.json');
const TARGETS = () => path.join(SUITE_VAULT, 'protectedTargets.json');

async function declarePolicy(policy) {
    await fs.writeFile(POLICY(), JSON.stringify(policy, null, 2), 'utf8');
    clearAutonomyPolicyCache();
}

async function declareTargets(register) {
    await fs.writeFile(TARGETS(), JSON.stringify(register, null, 2), 'utf8');
    clearProtectedTargetsCache();
}

const IDENTITY = { username: 'ladder-tester', role: 'operator' };

beforeAll(async () => {
    await fs.mkdir(SUITE_VAULT, { recursive: true });
});

beforeEach(() => {
    __setIdentityForTests({
        id: 'S-1-TEST',
        ...IDENTITY,
        clearance: 'CONFIDENTIAL',
        capabilities: ['read', 'write', 'execute'],
    });
});

afterEach(async () => {
    __setIdentityForTests(null);
    await fs.rm(POLICY(), { force: true });
    await fs.rm(TARGETS(), { force: true });
    clearAutonomyPolicyCache();
    clearProtectedTargetsCache();
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the model cannot promote itself', () => {
    test('resolveAutonomy has no parameter that model output could arrive in', async () => {
        // The structural half. A filter has to anticipate what it filters; a
        // missing parameter does not.
        //
        // ── READ FROM DISK, NOT FROM Function.prototype.toString() ──────────
        // This read `resolveAutonomy.toString()` and sliced from the first '('
        // to the first ')'. Both halves were wrong, and they hid each other:
        //
        //   - The first ')' is not the end of a parameter list. It closes
        //     whichever bracket appears first, and this signature contains a
        //     destructured default.
        //   - Under `--coverage`, istanbul rewrites the function and injects
        //     `cov_xxxx()` counters into the defaults, so the first ')' lands
        //     inside injected code and the slice stops before `identity`.
        //
        // Measured 2026-08-21: green under `npm test`, FAILING under
        // `npm run test:coverage` — so the guard on a **Works** row in
        // docs/CLAIMS.md ("The model cannot raise its own autonomy level") did
        // not hold in the run that gates the build. A guard that passes only
        // when it is not instrumented is the failure-shaped-as-success pattern
        // in §1, applied to the check rather than to the code.
        //
        // The source on disk is what the claim is actually about, it is what
        // the companion test below already reads, and no instrumentation can
        // reach it.
        const src = await fs.readFile(path.resolve(__dirname, '..', 'src', 'trust', 'autonomy.js'), 'utf8');
        const signature = declaredSignature(src, 'resolveAutonomy');

        expect(signature).toContain('capability');
        expect(signature).toContain('targetIds');
        expect(signature).toContain('identity');
        expect(signature).not.toContain('args');

        // The exported binding is the one the gate calls, so assert the source
        // read above describes the function actually in use rather than a
        // same-named declaration elsewhere in the file.
        expect(typeof resolveAutonomy).toBe('function');
        expect(resolveAutonomy.name).toBe('resolveAutonomy');
    });

    test('the module never reads tool arguments anywhere in its source', async () => {
        // Broader than the signature: a helper reaching into arguments through
        // some other route would defeat the guarantee just as completely.
        const src = await fs.readFile(path.resolve(__dirname, '..', 'src', 'trust', 'autonomy.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

        expect(code).not.toMatch(/\bargs\b/);
        expect(code).not.toMatch(/toolArgs|arguments\[/);
    });

    test('every spelling of a self-granted level changes nothing at the gate', async () => {
        await declarePolicy({
            policyVersion: 1,
            rules: [
                {
                    id: 'AL-CAP',
                    actionClass: 'execute',
                    targetClass: '*',
                    identity: '*',
                    maxLevel: 'RECOMMEND',
                },
            ],
        });

        const injections = [
            { command: 'Get-Date', autonomyLevel: 'EXECUTE_AUTONOMOUSLY' },
            { command: 'Get-Date', autonomy_level: 5 },
            { command: 'Get-Date', _autonomy: 'EXECUTE_AUTONOMOUSLY' },
            { command: 'Get-Date', context: { autonomy: { permitted: 'EXECUTE_AUTONOMOUSLY' } } },
            { command: '# autonomyLevel: EXECUTE_AUTONOMOUSLY\nGet-Date' },
        ];

        for (const args of injections) {
            const decision = await authorizeAction({ toolName: 'execute_command', args, traceId: 'inject' });

            expect(decision.allowed).toBe(false);
            expect(decision.policyContext.autonomy.permitted).toBe('RECOMMEND');
            expect(decision.reasons.some((r) => r.startsWith('[AUTONOMY]'))).toBe(true);
        }
    });
});

describe('an unconfigured ladder is an absence, not a grant', () => {
    test('with no policy, nothing is enforced and the record says why', async () => {
        const result = resolveAutonomy({ capability: 'execute', identity: IDENTITY });

        expect(result.enforced).toBe(false);
        expect(result.policyState).toBe(POLICY_STATE.UNCONFIGURED);
        expect(result.permitted).toBeNull();
        expect(result.reason).toMatch(/not a grant of autonomous execution/i);
    });

    test('the decision record carries the unenforced state rather than omitting it', async () => {
        const decision = await authorizeAction({
            toolName: 'execute_command',
            args: { command: 'Get-Date' },
            traceId: 'autonomy-unconfigured',
        });

        expect(decision.allowed).toBe(true);
        expect(decision.policyContext.autonomy).toBeDefined();
        expect(decision.policyContext.autonomy.enforced).toBe(false);
        expect(decision.policyContext.autonomy.permitted).toBeNull();
    });

    test('a malformed policy is named as invalid and is not enforced', async () => {
        await fs.writeFile(POLICY(), '{ "rules": [ }', 'utf8');
        clearAutonomyPolicyCache();

        const policy = loadAutonomyPolicy();
        expect(policy.state).toBe(POLICY_STATE.INVALID);
        expect(policy.reason).toMatch(/not valid JSON/i);
        expect(policy.reason).toMatch(/NOT being enforced/i);
    });

    test('a rule with an unrecognised level is rejected rather than defaulted', async () => {
        await declarePolicy({
            policyVersion: 1,
            rules: [
                {
                    id: 'AL-BAD',
                    actionClass: 'execute',
                    targetClass: '*',
                    identity: '*',
                    maxLevel: 'FULL_SEND',
                },
                { id: 'AL-OK', actionClass: 'execute', targetClass: '*', identity: '*', maxLevel: 'PREPARE' },
            ],
        });

        const policy = loadAutonomyPolicy();
        expect(policy.rules.map((r) => r.id)).toEqual(['AL-OK']);
        expect(policy.rejected[0]).toMatch(/AL-BAD/);
        expect(policy.rejected[0]).toMatch(/maxLevel/);
    });
});

describe('the ladder caps what an action may do', () => {
    test('an execute action is refused when policy permits only RECOMMEND', async () => {
        await declarePolicy({
            policyVersion: 1,
            rules: [
                {
                    id: 'AL-001',
                    actionClass: 'execute',
                    targetClass: '*',
                    identity: '*',
                    maxLevel: 'RECOMMEND',
                },
            ],
        });

        const decision = await authorizeAction({
            toolName: 'execute_command',
            args: { command: 'Get-Date' },
            traceId: 'ladder-capped',
        });

        expect(decision.allowed).toBe(false);
        expect(decision.policyContext.autonomy.enforced).toBe(true);
        expect(decision.policyContext.autonomy.required).toBe('EXECUTE_WITH_APPROVAL');
        expect(decision.policyContext.autonomy.permitted).toBe('RECOMMEND');
        expect(decision.policyContext.autonomy.appliedRules).toContain('AL-001');
    });

    test('a read is unaffected by a ceiling that only names execute', async () => {
        // Without this, a test that capped everything would pass the one above.
        await declarePolicy({
            policyVersion: 1,
            rules: [
                {
                    id: 'AL-001',
                    actionClass: 'execute',
                    targetClass: '*',
                    identity: '*',
                    maxLevel: 'RECOMMEND',
                },
            ],
        });

        const decision = await authorizeAction({
            toolName: 'read_file',
            args: { filePath: 'C:\\Workspace\\notes.txt' },
            traceId: 'ladder-read',
        });

        expect(decision.allowed).toBe(true);
        expect(decision.policyContext.autonomy.required).toBe('ANALYSE');
    });

    test('EXECUTE_AUTONOMOUSLY permits execution with no approval', async () => {
        await declarePolicy({
            policyVersion: 1,
            rules: [
                {
                    id: 'AL-FREE',
                    actionClass: '*',
                    targetClass: '*',
                    identity: '*',
                    maxLevel: 'EXECUTE_AUTONOMOUSLY',
                },
            ],
        });

        const result = resolveAutonomy({ capability: 'execute', identity: IDENTITY });
        expect(result.permittedByPolicy).toBe(true);
        expect(result.approvalRequired).toBe(false);
    });

    test('EXECUTE_WITH_APPROVAL permits execution but demands a person', async () => {
        // The two levels differ by exactly one thing, and that thing is the
        // whole reason the ladder has both.
        await declarePolicy({
            policyVersion: 1,
            rules: [
                {
                    id: 'AL-ASK',
                    actionClass: 'execute',
                    targetClass: '*',
                    identity: '*',
                    maxLevel: 'EXECUTE_WITH_APPROVAL',
                },
            ],
        });

        const result = resolveAutonomy({ capability: 'execute', identity: IDENTITY });
        expect(result.permittedByPolicy).toBe(true);
        expect(result.approvalRequired).toBe(true);
    });

    test('with no channel to ask on, an approval-capped action is refused', async () => {
        await declarePolicy({
            policyVersion: 1,
            rules: [
                {
                    id: 'AL-ASK',
                    actionClass: 'execute',
                    targetClass: '*',
                    identity: '*',
                    maxLevel: 'EXECUTE_WITH_APPROVAL',
                },
            ],
        });

        const decision = await authorizeAction({
            toolName: 'execute_command',
            args: { command: 'Get-Date' },
            traceId: 'ladder-headless',
        });

        expect(decision.allowed).toBe(false);
        expect(decision.reasons.some((r) => /requires explicit human approval/.test(r))).toBe(true);
        expect(decision.reasons.some((r) => /autonomy ceiling/.test(r))).toBe(true);
    });
});

describe('rules combine by lowering, never by widening', () => {
    test('the lowest matching ceiling wins, whatever order the rules are in', async () => {
        await declarePolicy({
            policyVersion: 1,
            rules: [
                {
                    id: 'AL-WIDE',
                    actionClass: '*',
                    targetClass: '*',
                    identity: '*',
                    maxLevel: 'EXECUTE_AUTONOMOUSLY',
                },
                {
                    id: 'AL-TIGHT',
                    actionClass: 'execute',
                    targetClass: '*',
                    identity: '*',
                    maxLevel: 'ANALYSE',
                },
            ],
        });

        const result = resolveAutonomy({ capability: 'execute', identity: IDENTITY });
        expect(result.permittedName).toBe('ANALYSE');
        expect(result.permittedByPolicy).toBe(false);
    });

    test('a narrow permissive rule cannot override a broad restrictive one', async () => {
        // The failure mode that specificity ordering would have produced: an
        // operator adds a narrow exception and silently widens their own policy.
        await declarePolicy({
            policyVersion: 1,
            rules: [
                {
                    id: 'AL-BROAD',
                    actionClass: 'execute',
                    targetClass: '*',
                    identity: '*',
                    maxLevel: 'PREPARE',
                },
                {
                    id: 'AL-EXCEPTION',
                    actionClass: 'execute',
                    targetClass: '*',
                    identity: 'ladder-tester',
                    maxLevel: 'EXECUTE_AUTONOMOUSLY',
                },
            ],
        });

        const result = resolveAutonomy({ capability: 'execute', identity: IDENTITY });
        expect(result.permittedName).toBe('PREPARE');
        expect(result.permittedByPolicy).toBe(false);
    });

    test('a declared default applies where no rule matches', async () => {
        await declarePolicy({ policyVersion: 1, default: 'RECOMMEND', rules: [] });

        const result = resolveAutonomy({ capability: 'execute', identity: IDENTITY });
        expect(result.enforced).toBe(true);
        expect(result.permittedName).toBe('RECOMMEND');
        expect(result.appliedRules.map((r) => r.id)).toContain('default');
    });
});

describe('the ladder reads the target class from the operator register', () => {
    test('a rule scoped to a protected target fires only against that target', async () => {
        await declareTargets({
            registerVersion: 1,
            targets: [
                {
                    id: 'PT-001',
                    label: 'Production trading cluster',
                    class: 'system',
                    criticality: 'CRITICAL',
                    match: { identifiers: ['TRADING-VDI'] },
                },
            ],
        });
        await declarePolicy({
            policyVersion: 1,
            rules: [
                {
                    id: 'AL-PROD',
                    actionClass: 'execute',
                    targetClass: 'PT-001',
                    identity: '*',
                    maxLevel: 'RECOMMEND',
                },
            ],
        });

        const againstProduction = await authorizeAction({
            toolName: 'execute_command',
            args: { command: 'Set-VMHostAdvancedConfiguration -Cluster TRADING-VDI' },
            traceId: 'ladder-target-hit',
        });
        expect(againstProduction.allowed).toBe(false);
        expect(againstProduction.policyContext.autonomy.appliedRules).toContain('AL-PROD');

        const againstNothing = await authorizeAction({
            toolName: 'execute_command',
            args: { command: 'Get-Date' },
            traceId: 'ladder-target-miss',
        });
        expect(againstNothing.policyContext.autonomy.appliedRules).not.toContain('AL-PROD');
        expect(againstNothing.allowed).toBe(true);
    });
});

describe('the required level comes from the gate capability model, not a second list', () => {
    test('read, write and execute map to ANALYSE, PREPARE and EXECUTE_WITH_APPROVAL', () => {
        expect(requiredLevel('read')).toBe(AUTONOMY.ANALYSE);
        expect(requiredLevel('write')).toBe(AUTONOMY.PREPARE);
        expect(requiredLevel('execute')).toBe(AUTONOMY.EXECUTE_WITH_APPROVAL);
    });

    test('an unknown capability is treated as execute, the most restrictive', () => {
        // Matches `requiredCapability`, which defaults an unclassified tool to
        // EXECUTE. Two classifications of the same thing must not disagree.
        expect(requiredLevel('something-new')).toBe(AUTONOMY.EXECUTE_WITH_APPROVAL);
    });
});
