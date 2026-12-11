/**
 * tests/policy_simulator.test.js
 * -------------------------------
 * *What breaks if I turn this on?* — and the ways of answering it that would be
 * worse than not answering at all.
 *
 * ── WHAT THIS SUITE IS FOR ──────────────────────────────────────────────────
 *
 * The simulator replays recorded invocations through the real rule
 * implementations. It cannot replay all of them: the ledger records what was
 * invoked, not the argument values or the code that would have run, so three of
 * the five gate-enforced corporate rules have no inputs to replay against.
 *
 * A number that quietly excludes those three is a failure shaped as a success,
 * arriving at the moment a customer is deciding whether to trust the product.
 * So most of what follows is about the SHAPE of the answer rather than its
 * value: `NOT_SIMULABLE` must be reachable, must never collapse into "no
 * change", and `recordsConsidered` must always accompany `recordsSimulated`.
 *
 * The one asymmetry worth stating twice: **a denial found on partial inputs is
 * real** — the rules only ever add reasons, so more information cannot un-deny
 * one — **and silence on partial inputs is not**.
 *
 * See docs/NEXT-BUILD-PLAN.md B.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `policy-sim-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { appendDecision, initLedger } = await import('../src/trust/ledgerStore.js');
const { getDb, closeDb } = await import('../src/memory/db.js');
const { CORPORATE_RULE_ENFORCEMENT } = await import('../src/trust/governanceGate.js');
const { clearProtectedTargetsCache } = await import('../src/trust/protectedTargets.js');
const { clearAutonomyPolicyCache } = await import('../src/trust/autonomy.js');
const { simulateCorporatePolicy, simulateProtectedTargets, simulateAutonomyPolicy, simulatePolicy, BASIS } =
    await import('../src/trust/policySimulator.js');

/** Put a governance decision in the ledger, exactly as `authorizeAction` writes one. */
function invocation({
    toolName,
    capability = 'execute',
    outcome = 'EXECUTED',
    argKeys = [],
    risk = 'MEDIUM',
}) {
    return appendDecision({
        decision: `${outcome === 'REJECTED' ? 'DENY' : 'ALLOW'} ${toolName}`,
        outcome,
        reasoning: 'staged by the suite',
        payload: { toolName, capability, risk, argKeys, findings: [], policyContext: {} },
    }).id;
}

async function declare(fileName, body) {
    await fs.writeFile(path.join(SUITE_VAULT, fileName), JSON.stringify(body, null, 2), 'utf8');
    clearProtectedTargetsCache();
    clearAutonomyPolicyCache();
}

beforeAll(async () => {
    await fs.mkdir(SUITE_VAULT, { recursive: true });
    initLedger();
});

beforeEach(async () => {
    getDb().exec('DELETE FROM decision_ledger');
    await fs.rm(path.join(SUITE_VAULT, 'protectedTargets.json'), { force: true });
    await fs.rm(path.join(SUITE_VAULT, 'autonomyPolicy.json'), { force: true });
    clearProtectedTargetsCache();
    clearAutonomyPolicyCache();
});

afterAll(async () => {
    closeDb();
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

// ─────────────────────────────────────────────────────────────────────────────
// The structural guard
// ─────────────────────────────────────────────────────────────────────────────

describe('every gate rule declares what it reads', () => {
    test('a rule without a `reads` list fails the build', () => {
        // The simulator decides whether a rule is replayable from this list. A
        // rule added later without one would default to "reads nothing", and a
        // rule that reads nothing is treated as always simulable — so a new rule
        // could silently be reported as fully evaluated while never having been
        // given its inputs. Declaring it beside the rule is the same discipline
        // as the structural guard on the corporate policy schema.
        for (const [key, enf] of Object.entries(CORPORATE_RULE_ENFORCEMENT)) {
            expect(Array.isArray(enf.reads)).toBe(true);
            if (enf.at === 'gate' && typeof enf.apply === 'function') {
                expect(enf.reads.length).toBeGreaterThan(0);
            }
            expect(key).toBeTruthy();
        }
    });

    test('the three rules that read argument values or the payload are known to be so', () => {
        // Pinned deliberately. If one of these ever became simulable — because
        // the inputs started being captured — this test is where somebody is
        // told to revisit the simulator rather than discovering it by a number
        // quietly getting better.
        expect(CORPORATE_RULE_ENFORCEMENT.blockedCommands.reads).toEqual(['payload']);
        expect(CORPORATE_RULE_ENFORCEMENT.forbiddenPaths.reads).toEqual(['args']);
        expect(CORPORATE_RULE_ENFORCEMENT.allowedPathPrefixes.reads).toEqual(['args']);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Corporate policy
// ─────────────────────────────────────────────────────────────────────────────

describe('a rule whose inputs were never recorded is NOT_SIMULABLE', () => {
    test('blockedCommands cannot be replayed, and says why', () => {
        invocation({ toolName: 'run_saved_script' });

        const result = simulateCorporatePolicy({ rules: { blockedCommands: ['Remove-Item'] } });
        const rule = result.perRule.find((r) => r.key === 'blockedCommands');

        expect(rule.state).toBe(BASIS.NOT_SIMULABLE);
        expect(rule.reason).toMatch(/resolved execution payload/i);
        // The load-bearing half: it must not contribute a zero that reads as
        // "this rule would deny nothing".
        expect(rule.wouldDeny).toBe(0);
        expect(result.totals.indeterminate).toBeGreaterThan(0);
    });

    test('path rules cannot be replayed, because names are not values', () => {
        // `argKeys` IS in the ledger. Handing it to a path rule as though it
        // were `args` would match a target named "path" against every call that
        // happens to carry a path argument — confident nonsense.
        invocation({ toolName: 'write_file', argKeys: ['path', 'content'] });

        const result = simulateCorporatePolicy({
            rules: { forbiddenPaths: ['C:/Windows'], allowedPathPrefixes: ['C:/work'] },
        });

        for (const key of ['forbiddenPaths', 'allowedPathPrefixes']) {
            const rule = result.perRule.find((r) => r.key === key);
            expect(rule.state).toBe(BASIS.NOT_SIMULABLE);
            expect(rule.reason).toMatch(/argument names only/i);
            expect(rule.wouldDeny).toBe(0);
        }
    });

    test('an unsimulable rule makes a quiet record INDETERMINATE, never ALLOW', () => {
        // The asymmetry. Nothing fired — but the rule that would most likely
        // have fired could not be read, so "allowed" is not established.
        invocation({ toolName: 'run_saved_script' });

        const result = simulateCorporatePolicy({ rules: { blockedCommands: ['rm'] } });

        expect(result.perRecord[0].wouldBe).toBe('INDETERMINATE');
        expect(result.totals.wouldNewlyAllow).toBe(0);
        expect(result.totals.indeterminate).toBe(1);
    });
});

describe('a rule whose inputs WERE recorded is simulated for real', () => {
    test('mandatoryApprovals matches on the tool name and is fully simulated', () => {
        invocation({ toolName: 'run_daemon_script' });
        invocation({ toolName: 'read_file', capability: 'read' });

        const result = simulateCorporatePolicy({ rules: { mandatoryApprovals: ['^run_daemon'] } });
        const rule = result.perRule.find((r) => r.key === 'mandatoryApprovals');

        expect(rule.state).toBe(BASIS.SIMULATED);
        expect(rule.wouldApprove).toBe(1);
        expect(result.totals.wouldNewlyRequireApproval).toBe(1);
    });

    test('enforceDockerIsolation denies host execution and counts it', () => {
        invocation({ toolName: 'run_saved_script', capability: 'execute' });
        invocation({ toolName: 'run_python_sandbox', capability: 'execute' });

        const result = simulateCorporatePolicy({ rules: { enforceDockerIsolation: true } });
        const rule = result.perRule.find((r) => r.key === 'enforceDockerIsolation');

        expect(rule.state).toBe(BASIS.SIMULATED);
        // The sandbox tool is exempt; the host one is not.
        expect(rule.wouldDeny).toBe(1);
        expect(result.totals.wouldNewlyDeny).toBe(1);
    });

    test('a denial found on partial inputs is still counted', () => {
        // More information cannot un-deny a call: the rules only ever add
        // reasons. So a confirmed refusal is a real finding even in a run where
        // other rules could not be read.
        invocation({ toolName: 'run_saved_script', capability: 'execute' });

        const result = simulateCorporatePolicy({
            rules: { enforceDockerIsolation: true, blockedCommands: ['whatever'] },
        });

        expect(result.totals.wouldNewlyDeny).toBe(1);
        expect(result.perRecord[0].wouldBe).toBe('DENY');
        // And the incompleteness is still reported beside it.
        expect(result.perRecord[0].unsimulableRules.map((u) => u.key)).toContain('blockedCommands');
    });

    test('a call history already denied is not counted as a NEW denial', () => {
        invocation({ toolName: 'run_saved_script', outcome: 'REJECTED' });

        const result = simulateCorporatePolicy({ rules: { enforceDockerIsolation: true } });
        expect(result.totals.wouldNewlyDeny).toBe(0);
    });

    test('a rule the candidate does not carry is not reported at all', () => {
        // An empty list or `false` is not a rule in force. Reporting it would
        // imply the candidate does something it does not.
        invocation({ toolName: 'run_saved_script' });

        const result = simulateCorporatePolicy({
            rules: { blockedCommands: [], enforceDockerIsolation: false },
        });
        expect(result.perRule).toEqual([]);
    });
});

describe('the numbers cannot be read without their denominator', () => {
    test('recordsConsidered accompanies recordsSimulated', () => {
        invocation({ toolName: 'run_saved_script' });
        invocation({ toolName: 'run_daemon_script' });

        const result = simulateCorporatePolicy({ rules: { blockedCommands: ['x'] } });

        expect(result.scope.recordsConsidered).toBe(2);
        expect(result.scope).toHaveProperty('recordsSimulated');
        expect(result.scope.recordsSimulated).toBe(0);
    });

    test('the window is dated at both ends', () => {
        invocation({ toolName: 'a' });
        invocation({ toolName: 'b' });

        const result = simulateCorporatePolicy({ rules: { mandatoryApprovals: ['a'] } });
        expect(result.scope.oldestTimestamp).toBeTruthy();
        expect(result.scope.newestTimestamp).toBeTruthy();
    });

    test('an empty ledger reports the absence of a result, not a clean one', () => {
        const result = simulateCorporatePolicy({ rules: { mandatoryApprovals: ['x'] } });

        expect(result.scope.recordsConsidered).toBe(0);
        expect(result.disclosure).toMatch(/absence of a result, not a clean one/i);
    });

    test('decision records sharing the ledger are not counted as invocations', () => {
        // §29 decision records live in the same table and carry no `toolName`.
        // Counting them would inflate every denominator with rows no policy
        // could have applied to.
        appendDecision({ decision: 'DECISION D-1', payload: { decisionId: 'D-1', evidence: [] } });
        invocation({ toolName: 'run_saved_script' });

        const result = simulateCorporatePolicy({ rules: { enforceDockerIsolation: true } });
        expect(result.scope.recordsConsidered).toBe(1);
    });

    test('the disclosure names the rules that could not be evaluated', () => {
        invocation({ toolName: 'run_saved_script' });

        const result = simulateCorporatePolicy({
            rules: { blockedCommands: ['x'], forbiddenPaths: ['y'], enforceDockerIsolation: true },
        });

        expect(result.disclosure).toContain('blockedCommands');
        expect(result.disclosure).toContain('forbiddenPaths');
        expect(result.disclosure).toMatch(/silence is not/i);
    });

    test('an unsigned candidate simulates, and the result says it was unsigned', () => {
        // Requiring a signature to ASK a question would make the tool useless
        // for the case it exists for: evaluating a policy before adopting it.
        invocation({ toolName: 'run_saved_script' });

        const result = simulateCorporatePolicy({
            rules: { enforceDockerIsolation: true },
            signed: false,
        });

        expect(result.totals.wouldNewlyDeny).toBe(1);
        expect(result.disclosure).toMatch(/unsigned/i);
        expect(result.disclosure).toMatch(/establishes nothing about whether it would be accepted/i);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// The registers
// ─────────────────────────────────────────────────────────────────────────────

describe('the protected-target register simulates to a floor, never a total', () => {
    test('with no register declared, nothing is claimed', async () => {
        invocation({ toolName: 'run_saved_script' });

        const result = simulateProtectedTargets();
        expect(result.perRule[0].state).toBe(BASIS.NOT_SIMULABLE);
        expect(result.perRule[0].reason).toMatch(/no register is in force/i);
    });

    test('a target matching the tool name is found, and reported as partial', async () => {
        await declare('protectedTargets.json', {
            version: 1,
            targets: [
                {
                    id: 'PROD-DAEMON',
                    label: 'Production daemons',
                    class: 'serviceClass',
                    criticality: 'CRITICAL',
                    match: { identifiers: ['run_daemon_script'] },
                },
            ],
        });
        invocation({ toolName: 'run_daemon_script', capability: 'execute' });

        const result = simulateProtectedTargets();

        expect(result.perRule[0].state).toBe(BASIS.PARTIAL);
        expect(result.perRule[0].reason).toMatch(/lower bound/i);
        expect(result.perRecord[0].wouldBe).toBe('CRITICAL');
    });

    test('recordsSimulated stays zero, because no record was fully evaluated', async () => {
        // The assertion that stops a floor being read as a total. Every record
        // here is missing the argument values the matcher also searches.
        await declare('protectedTargets.json', {
            version: 1,
            targets: [
                {
                    id: 'T',
                    label: 'T',
                    class: 'system',
                    criticality: 'HIGH',
                    match: { identifiers: ['run_daemon_script'] },
                },
            ],
        });
        invocation({ toolName: 'run_daemon_script' });

        const result = simulateProtectedTargets();
        expect(result.scope.recordsConsidered).toBe(1);
        expect(result.scope.recordsSimulated).toBe(0);
        expect(result.perRecord[0].unsimulableRules[0].reason).toMatch(/floor, not a total/i);
    });

    test('a read is recorded as matched but does not raise the grade', async () => {
        // The register's own rule, preserved through the simulation: reading a
        // file under a protected path does not affect the protected thing.
        await declare('protectedTargets.json', {
            version: 1,
            targets: [
                {
                    id: 'T',
                    label: 'T',
                    class: 'system',
                    criticality: 'CRITICAL',
                    match: { identifiers: ['read_file'] },
                },
            ],
        });
        invocation({ toolName: 'read_file', capability: 'read', risk: 'LOW' });

        const result = simulateProtectedTargets();
        expect(result.perRecord[0].changedBy.length).toBeGreaterThan(0);
        expect(result.perRecord[0].wouldBe).toBe('LOW');
    });
});

describe('the autonomy ladder simulates on capability, which the ledger has', () => {
    test('with no ladder declared, nothing is claimed', () => {
        invocation({ toolName: 'run_saved_script' });

        const result = simulateAutonomyPolicy();
        expect(result.perRule[0].state).toBe(BASIS.NOT_SIMULABLE);
        expect(result.perRule[0].reason).toMatch(/no ladder is in force/i);
    });

    test('a ceiling below what an execute action needs shows as a new denial', async () => {
        await declare('autonomyPolicy.json', {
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
        invocation({ toolName: 'run_saved_script', capability: 'execute' });

        const result = simulateAutonomyPolicy();
        expect(result.perRecord[0].wouldBe).toBe('DENY');
        expect(result.totals.wouldNewlyDeny).toBe(1);
        expect(result.perRecord[0].changedBy[0].reasons[0]).toMatch(/permits at most/i);
    });

    test('the target class is disclosed as a floor even when the ladder resolves', async () => {
        await declare('autonomyPolicy.json', {
            policyVersion: 1,
            rules: [
                { id: 'AL-1', actionClass: 'read', targetClass: '*', identity: '*', maxLevel: 'ANALYSE' },
            ],
        });
        invocation({ toolName: 'read_file', capability: 'read' });

        const result = simulateAutonomyPolicy();
        expect(result.perRule[0].state).toBe(BASIS.PARTIAL);
        expect(result.perRecord[0].unsimulableRules[0].key).toBe('targetClass');
    });
});

describe('simulatePolicy runs every ruleset in one call', () => {
    test('all three results come back, each with its own scope and disclosure', () => {
        invocation({ toolName: 'run_saved_script' });

        const results = simulatePolicy({ candidate: { rules: { enforceDockerIsolation: true } } });

        expect(Object.keys(results).sort()).toEqual([
            'autonomyPolicy',
            'corporatePolicy',
            'protectedTargets',
        ]);
        for (const r of Object.values(results)) {
            expect(r.scope).toHaveProperty('recordsConsidered');
            expect(r.scope).toHaveProperty('recordsSimulated');
            expect(typeof r.disclosure).toBe('string');
            expect(r.disclosure.length).toBeGreaterThan(20);
        }
    });

    test('with no candidate, the registers are still simulated', () => {
        invocation({ toolName: 'run_saved_script' });
        const results = simulatePolicy();
        expect(results.corporatePolicy).toBeUndefined();
        expect(results.protectedTargets).toBeTruthy();
        expect(results.autonomyPolicy).toBeTruthy();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Read-only
// ─────────────────────────────────────────────────────────────────────────────

describe('simulating changes nothing', () => {
    test('no ledger record is written by a simulation', () => {
        invocation({ toolName: 'run_saved_script' });
        const before = getDb().prepare('SELECT COUNT(*) n FROM decision_ledger').get().n;

        simulatePolicy({ candidate: { rules: { enforceDockerIsolation: true, mandatoryApprovals: ['.'] } } });

        expect(getDb().prepare('SELECT COUNT(*) n FROM decision_ledger').get().n).toBe(before);
    });

    test('the candidate is never written to the vault', async () => {
        invocation({ toolName: 'run_saved_script' });
        simulateCorporatePolicy({ rules: { enforceDockerIsolation: true }, organization: 'Acme' });

        const files = await fs.readdir(SUITE_VAULT);
        expect(files).not.toContain('corporate_policy.json');
    });

    test('the module imports nothing that writes to the ledger', async () => {
        // Structural, in the manner of the guard on `resolveAutonomy`. A
        // simulator that could append a decision would put hypothetical
        // verdicts in the artefact an auditor is handed.
        const src = await fs.readFile(
            path.resolve(process.cwd(), 'src', 'trust', 'policySimulator.js'),
            'utf8',
        );
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

        expect(code).not.toMatch(/\bappendDecision\b/);
        expect(code).not.toMatch(/\bwriteFile\b/);
        expect(code).not.toMatch(/\bloadCorporatePolicy\b/);
    });
});
