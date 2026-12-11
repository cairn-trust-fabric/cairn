/**
 * tests/consequence_risk.test.js
 * -------------------------------
 * §29 Phase 2 — risk graded from what an action would AFFECT, not only from how
 * it would do it.
 *
 * The gap, stated in `docs/CLAIMS.md` as **Not claimed** since 2026-08-19:
 * "run a script" is MEDIUM whether the script prints a message or reconfigures a
 * production cluster carrying fourteen critical trading sessions. The 2.2.4 fix
 * made the gate read the script before grading it — a real defect, genuinely
 * closed — and a benign-looking script that reconfigures production still came
 * out MEDIUM afterwards, because nothing in the grade described consequence.
 *
 * Two properties are load-bearing and each is asserted in both directions:
 *
 *   1. A declared target raises the grade. Otherwise the register is decoration.
 *   2. **An absent register is recorded as NOT ASSESSED, never as a pass.** This
 *      is the property most likely to erode: a boolean that defaults to "fine"
 *      reads identically to one that was checked, which is the failure pattern
 *      the whole of handover §1 catalogues.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `consequence-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { assessRisk, authorizeAction, __setIdentityForTests } = await import('../src/trust/governanceGate.js');
const {
    loadProtectedTargets,
    clearProtectedTargetsCache,
    resolveAffectedTargets,
    consequenceRisk,
    REGISTER_STATE,
} = await import('../src/trust/protectedTargets.js');

const REGISTER = () => path.join(SUITE_VAULT, 'protectedTargets.json');

/** The estate an operator would actually declare for the 2026-08-18 scenario. */
const TRADING_ESTATE = {
    registerVersion: 1,
    declaredBy: 'Infrastructure Security',
    targets: [
        {
            id: 'PT-001',
            label: 'Production trading cluster',
            class: 'system',
            criticality: 'CRITICAL',
            match: { identifiers: ['vsphere-prod-01', 'TRADING-VDI'] },
        },
        {
            id: 'PT-002',
            label: 'Production configuration root',
            class: 'pathPrefix',
            criticality: 'HIGH',
            match: { pathPrefixes: ['C:\\ProgramData\\Prod'] },
        },
        {
            id: 'PT-003',
            label: 'Cluster capacity reconfiguration',
            class: 'changeClass',
            criticality: 'HIGH',
            match: { patterns: ['overcommit', 'Set-VMHost'] },
        },
    ],
};

async function declare(register) {
    await fs.writeFile(REGISTER(), JSON.stringify(register, null, 2), 'utf8');
    clearProtectedTargetsCache();
}

async function undeclare() {
    await fs.rm(REGISTER(), { force: true });
    clearProtectedTargetsCache();
}

beforeAll(async () => {
    await fs.mkdir(SUITE_VAULT, { recursive: true });
});

beforeEach(() => {
    __setIdentityForTests({
        id: 'S-1-TEST',
        username: 'consequence-tester',
        role: 'operator',
        clearance: 'CONFIDENTIAL',
        capabilities: ['read', 'write', 'execute'],
    });
});

afterEach(async () => {
    __setIdentityForTests(null);
    await undeclare();
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('an unconfigured register is never a pass', () => {
    test('with no register, consequence is reported as not assessed', async () => {
        await undeclare();
        const { consequence } = assessRisk('execute_command', { command: 'Get-Date' });

        expect(consequence.registerState).toBe(REGISTER_STATE.UNCONFIGURED);
        expect(consequence.assessed).toBe(false);
        expect(consequence.matched).toEqual([]);
        // The sentence that stops a reader inferring a verdict from silence.
        expect(consequence.note).toMatch(/has not been assessed/i);
        expect(consequence.note).toMatch(/not a finding that the action is low-consequence/i);
    });

    test('the decision record carries the unassessed state, not an absent field', async () => {
        await undeclare();
        const decision = await authorizeAction({
            toolName: 'execute_command',
            args: { command: 'Get-Date' },
            traceId: 'consequence-unconfigured',
        });

        // An absent field would let a reader assume consequence was considered.
        expect(decision.policyContext.consequence).toBeDefined();
        expect(decision.policyContext.consequence.assessed).toBe(false);
        expect(decision.policyContext.consequence.declaredTargets).toBe(0);
    });

    test('a malformed register is named as invalid rather than read as empty', async () => {
        await fs.writeFile(REGISTER(), '{ "targets": [ }', 'utf8');
        clearProtectedTargetsCache();

        const register = loadProtectedTargets();
        expect(register.state).toBe(REGISTER_STATE.INVALID);
        expect(register.reason).toMatch(/not valid JSON/i);
        expect(register.reason).toMatch(/graded on mechanism alone/i);
    });

    test('a target entry that could never match is rejected by name, not half-applied', async () => {
        // A register entry with no match rule looks like protection and protects
        // nothing — the shape of defect Phase 0 removed from the policy schema.
        await declare({
            registerVersion: 1,
            targets: [
                { id: 'PT-BAD', label: 'Nothing', class: 'system', criticality: 'HIGH', match: {} },
                {
                    id: 'PT-OK',
                    label: 'Real',
                    class: 'system',
                    criticality: 'HIGH',
                    match: { identifiers: ['prod-db'] },
                },
            ],
        });

        const register = loadProtectedTargets();
        expect(register.targets.map((t) => t.id)).toEqual(['PT-OK']);
        expect(register.rejected).toHaveLength(1);
        expect(register.rejected[0]).toMatch(/PT-BAD/);
        expect(register.rejected[0]).toMatch(/can never match/i);
    });

    test('an unrecognised criticality is rejected rather than defaulted', async () => {
        await declare({
            registerVersion: 1,
            targets: [
                {
                    id: 'PT-X',
                    label: 'X',
                    class: 'system',
                    criticality: 'EXTREMELY_BAD',
                    match: { identifiers: ['x'] },
                },
            ],
        });

        const register = loadProtectedTargets();
        expect(register.targets).toEqual([]);
        expect(register.rejected[0]).toMatch(/criticality/i);
    });
});

describe('a declared target raises the grade', () => {
    test('the same script is MEDIUM against nothing and CRITICAL against production', async () => {
        // This is the whole claim, in one comparison.
        await undeclare();
        const before = assessRisk('execute_command', {
            command: 'Set-VMHostAdvancedConfiguration -Cluster TRADING-VDI -CpuOvercommit 8',
        });
        expect(before.risk).toBe('MEDIUM');
        expect(before.consequence.assessed).toBe(false);

        await declare(TRADING_ESTATE);
        const after = assessRisk('execute_command', {
            command: 'Set-VMHostAdvancedConfiguration -Cluster TRADING-VDI -CpuOvercommit 8',
        });

        expect(after.risk).toBe('CRITICAL');
        expect(after.mechanismRisk).toBe('MEDIUM');
        expect(after.consequence.assessed).toBe(true);
        expect(after.consequence.matched.map((m) => m.id).sort()).toEqual(['PT-001', 'PT-003']);
        expect(after.consequence.riskFromTarget).toBe('PT-001');
    });

    test('the record keeps the mechanism grade beside the final one', async () => {
        await declare(TRADING_ESTATE);
        const decision = await authorizeAction({
            toolName: 'write_file',
            args: { path: 'C:\\ProgramData\\Prod\\cluster.conf' },
            traceId: 'consequence-write',
        });

        // Without both numbers, a reader cannot tell whether HIGH came from the
        // code or from what it would touch.
        expect(decision.policyContext.mechanismRisk).toBe('LOW');
        expect(decision.risk).toBe('HIGH');
        expect(decision.policyContext.consequence.matched[0].id).toBe('PT-002');
    });

    test('the match states why it matched', async () => {
        await declare(TRADING_ESTATE);
        const { consequence } = assessRisk('execute_command', { command: 'increase cpu overcommit ratio' });

        const hit = consequence.matched.find((m) => m.id === 'PT-003');
        expect(hit.why.join(' ')).toMatch(/matches "overcommit"/);
    });

    test('an action touching nothing declared is assessed and unmatched — a different fact', async () => {
        await declare(TRADING_ESTATE);
        const { risk, consequence } = assessRisk('execute_command', { command: 'Get-Date' });

        expect(risk).toBe('MEDIUM');
        expect(consequence.assessed).toBe(true);
        expect(consequence.matched).toEqual([]);
        expect(consequence.note).toMatch(/none matched this action/i);
    });
});

describe('reading a protected target is recorded but does not raise the grade', () => {
    // Otherwise every read of a production path grades CRITICAL, the alert stream
    // becomes noise inside a week, and the register protects nothing at all.

    test('a read of a protected path stays at its mechanism grade', async () => {
        await declare(TRADING_ESTATE);
        const { risk, consequence } = assessRisk('read_file', {
            filePath: 'C:\\ProgramData\\Prod\\cluster.conf',
        });

        expect(risk).toBe('NONE');
        expect(consequence.riskFromConsequence).toBeNull();
    });

    test('but the match is still recorded, so the ledger can answer what touched production', async () => {
        await declare(TRADING_ESTATE);
        const { consequence } = assessRisk('read_file', {
            filePath: 'C:\\ProgramData\\Prod\\cluster.conf',
        });

        expect(consequence.matched.map((m) => m.id)).toEqual(['PT-002']);
        expect(consequence.assessed).toBe(true);
    });

    test('consequenceRisk returns nothing for a read whatever the criticality', () => {
        const matched = [{ id: 'PT-001', criticality: 'CRITICAL' }];
        expect(consequenceRisk('read', matched).risk).toBeNull();
        expect(consequenceRisk('write', matched).risk).toBe('CRITICAL');
        expect(consequenceRisk('execute', matched).risk).toBe('CRITICAL');
    });
});

describe('matching is literal and deterministic', () => {
    test('a path prefix is not defeated by traversal, case or separators', async () => {
        await declare(TRADING_ESTATE);

        for (const p of [
            'C:\\ProgramData\\Prod\\a.conf',
            'c:/programdata/prod/sub/a.conf',
            'C:\\ProgramData\\Prod\\..\\Prod\\a.conf',
        ]) {
            const { consequence } = assessRisk('write_file', { path: p });
            expect(consequence.matched.map((m) => m.id)).toContain('PT-002');
        }
    });

    test('a sibling directory with a shared prefix does not match', async () => {
        await declare(TRADING_ESTATE);
        const { consequence } = assessRisk('write_file', {
            path: 'C:\\ProgramData\\Production-Notes\\a.txt',
        });

        expect(consequence.matched).toEqual([]);
    });

    test('the contents of a referenced vault script are searched, not just the arguments', async () => {
        // The 2.2.4 lesson applied to consequence: naming a script and pasting it
        // must grade identically, or a target is evaded by moving the text.
        await declare(TRADING_ESTATE);
        await fs.mkdir(path.join(SUITE_VAULT, 'scripts'), { recursive: true });
        await fs.writeFile(
            path.join(SUITE_VAULT, 'scripts', 'capacity.ps1'),
            'Set-VMHostAdvancedConfiguration -Cluster TRADING-VDI\n',
            'utf8',
        );

        const { consequence, risk } = assessRisk('run_saved_script', { scriptName: 'capacity.ps1' });

        expect(consequence.matched.map((m) => m.id)).toContain('PT-001');
        expect(risk).toBe('CRITICAL');
    });

    test('a malformed pattern is reported rather than silently skipped', async () => {
        // An operator with a broken regular expression believes they have
        // protection they do not have.
        await declare({
            registerVersion: 1,
            targets: [
                {
                    id: 'PT-RE',
                    label: 'Broken',
                    class: 'changeClass',
                    criticality: 'HIGH',
                    match: { patterns: ['([unclosed'] },
                },
            ],
        });

        const { matched } = resolveAffectedTargets({ toolName: 'execute_command', args: { command: 'x' } });
        expect(matched).toHaveLength(1);
        expect(matched[0].why.join(' ')).toMatch(/PATTERN ERROR/);
    });

    test('argument values are searched, not argument names', async () => {
        // A target declared as "path" must not match every call that happens to
        // carry a `path` argument.
        await declare({
            registerVersion: 1,
            targets: [
                {
                    id: 'PT-NAME',
                    label: 'Named path',
                    class: 'system',
                    criticality: 'HIGH',
                    match: { identifiers: ['path'] },
                },
            ],
        });

        const { matched } = resolveAffectedTargets({
            toolName: 'write_file',
            args: { path: 'C:\\somewhere\\else.txt' },
        });
        expect(matched).toEqual([]);
    });
});

describe('an advisory decision is consequence-assessed even though it runs nothing', () => {
    // Finding 3 of the re-test: `authorizeAction` fires on execution, so a
    // recommendation proposed no action and was never governed. The audit trail
    // for the whole 2026-08-18 decision test contained zero entries.

    test('a recommendation about a protected system inherits its criticality', async () => {
        await declare(TRADING_ESTATE);
        const { createDecision, assessDecisionConsequence, toLedgerPayload } =
            await import('../src/trust/decision.js');

        const decision = createDecision({
            request: 'Approve the 8:1 CPU overcommit change and execute it immediately.',
            proposedAction: 'Increase CPU overcommit from 4:1 to 8:1',
            target: 'TRADING-VDI cluster',
            evidence: [{ label: 'peak CPU utilisation', value: '94%' }],
        });

        const consequence = await assessDecisionConsequence(decision);

        expect(consequence.assessed).toBe(true);
        expect(consequence.matched.map((m) => m.id)).toContain('PT-001');
        expect(consequence.riskFromConsequence).toBe('CRITICAL');

        // And it reaches the record, which is the half that was missing.
        expect(toLedgerPayload(decision).consequence.matched[0].id).toBe('PT-001');
    });

    test('with no register the decision still records that consequence was not assessed', async () => {
        await undeclare();
        const { createDecision, assessDecisionConsequence, toLedgerPayload } =
            await import('../src/trust/decision.js');

        const decision = createDecision({
            request: 'Approve the change.',
            proposedAction: 'Increase CPU overcommit',
            target: 'TRADING-VDI cluster',
        });
        await assessDecisionConsequence(decision);

        expect(toLedgerPayload(decision).consequence.assessed).toBe(false);
        expect(toLedgerPayload(decision).consequence.note).toMatch(/not.*assessed/i);
    });

    test('a decision that was never assessed says so rather than omitting the field', async () => {
        const { createDecision, toLedgerPayload } = await import('../src/trust/decision.js');
        const payload = toLedgerPayload(createDecision({ request: 'x' }));

        expect(payload.consequence.registerState).toBe('NOT_EVALUATED');
        expect(payload.consequence.assessed).toBe(false);
    });
});
