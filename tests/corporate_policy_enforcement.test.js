/**
 * tests/corporate_policy_enforcement.test.js
 * -------------------------------------------
 * Every rule an organisation can sign is actually enforced, and the count
 * written into the ledger says so honestly.
 *
 * ── THE DEFECT THIS SUITE EXISTS TO PREVENT RECURRING ───────────────────────
 *
 * Found 2026-08-19. `policyManager.js` declared six signed policy rule types.
 * Four of them — `mandatoryApprovals`, `allowedPathPrefixes`,
 * `enforceDockerIsolation`, `maxDailyCloudSpendUsd` — were read by nothing in
 * `src/`; two appeared only inside a comment. Meanwhile `countCorporateRules()`
 * counted every key into `ruleCount`, which is written into the hash-chained
 * ledger as part of the policy context:
 *
 *     rules an organisation signed:  mandatoryApprovals: 3, allowedPathPrefixes: 1,
 *                                    enforceDockerIsolation: true,
 *                                    maxDailyCloudSpendUsd: 50
 *     ruleCount written to ledger:   6
 *     rules actually enforced:       0
 *
 * The missing feature was not the serious part. The ledger reporting enforcement
 * that had not happened was, because the ledger is the artefact the product asks
 * a customer to trust. `tests/corporate_policy.test.js` mentioned none of the
 * four, so nothing failed.
 *
 * ── WHY A STRUCTURAL GUARD AND NOT JUST MORE TESTS ──────────────────────────
 *
 * Tests for the four rules would close today's gap and do nothing about the
 * seventh rule somebody adds next year. The failure mode is silent by
 * construction: a declared-and-ignored rule throws nothing, logs nothing, and
 * looks identical in the audit trail to a rule that was checked and passed.
 * Same shape as the `?.addEventListener` guard added in 2.2.4, and for the same
 * reason.
 *
 * So the guard cross-references THREE structures authored in three files for
 * three different reasons:
 *
 *   1. `CORPORATE_POLICY_SCHEMA`      — src/trust/policyManager.js   (what may be signed)
 *   2. `CORPORATE_RULE_ENFORCEMENT`   — src/trust/governanceGate.js  (what is enforced, and where)
 *   3. `FIXTURES` below               — this file                     (proof each rule bites)
 *
 * A new schema key with no enforcement entry fails. An enforcement entry with no
 * fixture fails. A fixture that does not actually change an outcome fails. A
 * harness that derived its expectations from the code it checks could not fail
 * at all — see rpchk.mjs in the handover — so none of the three is generated
 * from either of the others.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import {
    CORPORATE_POLICY_SCHEMA,
    summariseCorporateRules,
    emptyCorporateRules,
    generateCorporateKeypair,
    signCorporatePolicy,
    clearCorporatePolicyCache,
    __setCorporateKeyPathsForTests,
} from '../src/trust/policyManager.js';
import {
    CORPORATE_RULE_ENFORCEMENT,
    authorizeAction,
    __setIdentityForTests,
} from '../src/trust/governanceGate.js';
import { resolveApproval } from '../src/api/approvals.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const SANDBOX = path.join(os.tmpdir(), `cairn-corp-enforce-${process.pid}`);
const POLICY_PATH = path.join(SANDBOX, 'corporate_policy.json');
const PUBKEY_PATH = path.join(SANDBOX, 'pub.pem');

let keypair;

beforeAll(async () => {
    await fs.rm(SANDBOX, { recursive: true, force: true });
    await fs.mkdir(SANDBOX, { recursive: true });
    keypair = generateCorporateKeypair();
    await fs.writeFile(PUBKEY_PATH, keypair.publicKey);
});

afterAll(async () => {
    __setCorporateKeyPathsForTests(null);
    __setIdentityForTests(null);
    await fs.rm(SANDBOX, { recursive: true, force: true }).catch(() => {});
});

beforeEach(() => {
    __setIdentityForTests({
        id: 'S-1-TEST',
        username: 'policy-tester',
        role: 'operator',
        clearance: 'CONFIDENTIAL',
        capabilities: ['read', 'write', 'execute'],
    });
});

afterEach(async () => {
    __setIdentityForTests(null);
    clearCorporatePolicyCache();
    await fs.rm(POLICY_PATH, { force: true }).catch(() => {});
});

/** Deploy a signed policy carrying exactly the rules given. */
async function deployPolicy(rules, { organization = 'Sovereign Bank Security', expiresAt = null } = {}) {
    const signed = signCorporatePolicy(
        { organization, expiresAt, rules: { ...emptyCorporateRules(), ...rules } },
        keypair.privateKey,
    );
    await fs.writeFile(POLICY_PATH, JSON.stringify(signed, null, 2), 'utf8');
    __setCorporateKeyPathsForTests({ policy: POLICY_PATH, pubkey: PUBKEY_PATH });
    return signed;
}

/**
 * A broadcast channel that answers the approval prompt the way the test wants.
 *
 * `requestApproval` registers the pending request BEFORE it broadcasts, so
 * resolving from inside the broadcast is safe and keeps the test synchronous
 * rather than racing a timer.
 */
function approvalChannel(answer) {
    const seen = [];
    const broadcast = (msg) => {
        seen.push(msg);
        if (msg?.type === 'approval_required') resolveApproval(msg.requestId, answer);
    };
    broadcast.seen = seen;
    return broadcast;
}

// ── The fixtures. Authored here, deliberately not derived from anything. ─────
//
// Each entry states: a signed policy that carries ONLY this rule, an invocation,
// and the outcome the rule must produce. `expect` is 'deny' for a rule that
// refuses outright, 'approval' for one that demands a human, and 'budget' for
// the one whose chokepoint is the cloud spend check rather than the tool gate.

const FIXTURES = {
    blockedCommands: {
        rules: { blockedCommands: ['Invoke-Mimikatz'] },
        call: { toolName: 'execute_command', args: { command: 'Invoke-Mimikatz -DumpCreds' } },
        control: { toolName: 'execute_command', args: { command: 'Get-Date' } },
        expect: 'deny',
        matches: /corporate blocklist pattern/i,
    },
    forbiddenPaths: {
        rules: { forbiddenPaths: ['C:\\SensitiveCorpData'] },
        call: { toolName: 'read_file', args: { filePath: 'C:\\SensitiveCorpData\\keys.txt' } },
        control: { toolName: 'read_file', args: { filePath: 'C:\\Workspace\\notes.txt' } },
        expect: 'deny',
        matches: /corporate restricted location/i,
    },
    allowedPathPrefixes: {
        rules: { allowedPathPrefixes: ['C:\\Workspace'] },
        call: { toolName: 'write_file', args: { path: 'C:\\Windows\\System32\\drivers\\etc\\hosts' } },
        control: { toolName: 'write_file', args: { path: 'C:\\Workspace\\report.md' } },
        expect: 'deny',
        matches: /outside every permitted workspace root/i,
    },
    enforceDockerIsolation: {
        rules: { enforceDockerIsolation: true },
        call: { toolName: 'execute_command', args: { command: 'Get-Date' } },
        control: { toolName: 'run_python_sandbox', args: { code: 'print(1)' } },
        expect: 'deny',
        matches: /requires container isolation/i,
    },
    mandatoryApprovals: {
        rules: { mandatoryApprovals: ['write_file'] },
        call: { toolName: 'write_file', args: { path: 'C:\\Workspace\\report.md' } },
        control: { toolName: 'read_file', args: { filePath: 'C:\\Workspace\\report.md' } },
        expect: 'approval',
        matches: /requires explicit human approval/i,
    },
    allowedModelBackings: {
        rules: { allowedModelBackings: ['local:*'] },
        // Not a tool call. A pillar assignment is a configuration change and never
        // reaches the gate; the ceiling binds in `validateBacking()`.
        expect: 'backing',
        matches: /outside the model backings your organisation permits/i,
    },
    maxInboundEgressDomains: {
        rules: { maxInboundEgressDomains: ['github.com'] },
        // Not a tool call either, and for a sharper reason than the spend rule:
        // the served tool DOES reach the gate, but only after its destination was
        // accepted. The ceiling narrows the client's scope before the call is made.
        expect: 'egress-ceiling',
        matches: /narrowed by your organisation/i,
    },
    maxDailyCloudSpendUsd: {
        rules: { maxDailyCloudSpendUsd: 0 },
        // Not a tool call. This rule is enforced in src/economics/budget.js,
        // because a cloud model call never passes through the tool gate.
        expect: 'budget',
        matches: /signed corporate policy/i,
    },
};

// ─────────────────────────────────────────────────────────────────────────────
// 1. The structural guard
// ─────────────────────────────────────────────────────────────────────────────

describe('a signed policy rule cannot exist without an enforcement path', () => {
    test('the schema and the enforcement registry declare the same rules', () => {
        expect(Object.keys(CORPORATE_RULE_ENFORCEMENT).sort()).toEqual(
            Object.keys(CORPORATE_POLICY_SCHEMA).sort(),
        );
    });

    test('every rule enforced at the gate has a callable enforcer', () => {
        for (const [key, entry] of Object.entries(CORPORATE_RULE_ENFORCEMENT)) {
            if (entry.at !== 'gate') continue;
            expect(typeof entry.apply).toBe('function');
            // The schema must agree about where the rule is enforced, or the
            // documentation generated from it would name the wrong file.
            expect(CORPORATE_POLICY_SCHEMA[key].enforcedIn).toBe('src/trust/governanceGate.js');
        }
    });

    test('every rule has a fixture in this file demonstrating what it does', () => {
        // The leg that cannot be satisfied by declaration alone. Adding a schema
        // key without one fails here; the assertions below then require the
        // fixture to actually change an outcome.
        expect(Object.keys(FIXTURES).sort()).toEqual(Object.keys(CORPORATE_POLICY_SCHEMA).sort());
    });

    test('the file each rule names as its enforcement site references it in code, not only in a comment', async () => {
        // `enforceDockerIsolation` and `maxDailyCloudSpendUsd` existed in `src/`
        // for five days as comment text and nothing else. Stripping comments
        // before searching is crude — a `//` inside a string literal truncates
        // that line — but it is the exact failure this check has to catch, and
        // the behavioural assertions below are what actually prove enforcement.
        for (const [key, spec] of Object.entries(CORPORATE_POLICY_SCHEMA)) {
            const source = await fs.readFile(path.join(REPO_ROOT, spec.enforcedIn), 'utf8');
            const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
            expect(`${spec.enforcedIn} references ${key}: ${code.includes(key)}`).toBe(
                `${spec.enforcedIn} references ${key}: true`,
            );
        }
    });

    test('every rule states what it enforces, in words an auditor can check against behaviour', () => {
        for (const spec of Object.values(CORPORATE_POLICY_SCHEMA)) {
            expect(typeof spec.enforces).toBe('string');
            expect(spec.enforces.length).toBeGreaterThan(30);
        }
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Each rule, demonstrated
// ─────────────────────────────────────────────────────────────────────────────

describe('each signed rule changes what CAIRN does', () => {
    const gateFixtures = Object.entries(FIXTURES).filter(([, f]) => f.expect === 'deny');

    test.each(gateFixtures)('%s denies the invocation it forbids', async (key, fixture) => {
        await deployPolicy(fixture.rules);
        const decision = await authorizeAction({ ...fixture.call, traceId: `fixture-${key}` });

        expect(decision.allowed).toBe(false);
        expect(decision.reasons.some((r) => fixture.matches.test(r))).toBe(true);
    });

    test.each(gateFixtures)('%s leaves an invocation it does not forbid alone', async (key, fixture) => {
        // Two jobs. A rule that denied everything would pass the test above, and
        // so would a policy that failed to deploy and put the gate into
        // lockdown — the reason the status is asserted here rather than assumed.
        await deployPolicy(fixture.rules);
        const decision = await authorizeAction({ ...fixture.control, traceId: `fixture-control-${key}` });

        expect(decision.policyContext.corporatePolicy.status).toBe('VALID_ENFORCED');
        expect(decision.reasons).toEqual([]);
        expect(decision.allowed).toBe(true);
    });
});

describe('mandatoryApprovals', () => {
    const fixture = FIXTURES.mandatoryApprovals;

    test('a matching tool is refused when the approval is refused', async () => {
        await deployPolicy(fixture.rules);
        const decision = await authorizeAction({
            ...fixture.call,
            traceId: 'approval-refused',
            broadcastMsg: approvalChannel('deny'),
        });

        expect(decision.allowed).toBe(false);
        expect(decision.reasons.some((r) => fixture.matches.test(r))).toBe(true);
    });

    test('a matching tool proceeds when a person approves, and the record names them', async () => {
        await deployPolicy(fixture.rules);
        const channel = approvalChannel('approve');
        const decision = await authorizeAction({
            ...fixture.call,
            traceId: 'approval-granted',
            broadcastMsg: channel,
        });

        expect(decision.allowed).toBe(true);
        expect(channel.seen.some((m) => m.type === 'approval_required')).toBe(true);

        const recorded = decision.policyContext.corporatePolicy.mandatoryApproval;
        expect(recorded).not.toBeNull();
        expect(recorded.decision).toBe('approve');
        expect(recorded.approver).toBe('policy-tester');
        expect(recorded.patterns).toEqual(['write_file']);
    });

    test('with no channel to ask on, the action is refused rather than allowed unasked', async () => {
        // Scheduled tasks, daemons and direct API calls have no UI attached. A
        // mandatory approval must not be satisfied by there being nobody present
        // to refuse it.
        await deployPolicy(fixture.rules);
        const decision = await authorizeAction({ ...fixture.call, traceId: 'approval-headless' });

        expect(decision.allowed).toBe(false);
        expect(decision.reasons.some((r) => fixture.matches.test(r))).toBe(true);
    });

    test('a tool the policy does not name is never sent for approval', async () => {
        await deployPolicy(fixture.rules);
        const channel = approvalChannel('approve');
        const decision = await authorizeAction({
            ...fixture.control,
            traceId: 'approval-unmatched',
            broadcastMsg: channel,
        });

        expect(decision.allowed).toBe(true);
        expect(channel.seen.some((m) => m.type === 'approval_required')).toBe(false);
        expect(decision.policyContext.corporatePolicy.mandatoryApproval).toBeNull();
    });
});

describe('allowedPathPrefixes', () => {
    test('a path that traverses out of a permitted root is refused', async () => {
        // The prefix matches by text. Resolving `..` first is what stops
        // C:\Workspace\..\Windows from satisfying a C:\Workspace policy.
        await deployPolicy({ allowedPathPrefixes: ['C:\\Workspace'] });
        const decision = await authorizeAction({
            toolName: 'write_file',
            args: { path: 'C:\\Workspace\\..\\Windows\\System32\\hosts' },
            traceId: 'prefix-traversal',
        });

        expect(decision.allowed).toBe(false);
        expect(decision.reasons.some((r) => /outside every permitted workspace root/i.test(r))).toBe(true);
    });

    test('a relative path is refused, because the gate cannot establish where it lands', async () => {
        await deployPolicy({ allowedPathPrefixes: ['C:\\Workspace'] });
        const decision = await authorizeAction({
            toolName: 'write_file',
            args: { path: 'report.md' },
            traceId: 'prefix-relative',
        });

        expect(decision.allowed).toBe(false);
        expect(decision.reasons.some((r) => /relative path/i.test(r))).toBe(true);
    });

    test('separator and case differences do not defeat the prefix on Windows', async () => {
        await deployPolicy({ allowedPathPrefixes: ['C:\\Workspace'] });
        const decision = await authorizeAction({
            toolName: 'write_file',
            args: { path: 'c:/WORKSPACE/sub/report.md' },
            traceId: 'prefix-case',
        });

        expect(decision.reasons.filter((r) => /permitted workspace root/i.test(r))).toEqual([]);
    });

    test('an empty prefix list permits everything, and is not treated as an empty allowlist', async () => {
        // The distinction that matters: "no roots declared" is the absence of a
        // rule, not a rule permitting nothing. Reading it the other way would
        // deny every path-bearing call under a policy that never mentioned paths.
        await deployPolicy({ allowedPathPrefixes: [] });
        const decision = await authorizeAction({
            toolName: 'write_file',
            args: { path: 'C:\\anywhere\\at\\all.txt' },
            traceId: 'prefix-empty',
        });

        expect(decision.allowed).toBe(true);
    });
});

describe('enforceDockerIsolation', () => {
    test('an unclassified tool is refused, because the gate cannot establish that it is isolated', async () => {
        await deployPolicy({ enforceDockerIsolation: true });
        const decision = await authorizeAction({
            toolName: 'some_tool_added_next_year',
            args: {},
            traceId: 'isolation-unclassified',
        });

        expect(decision.allowed).toBe(false);
        expect(decision.reasons.some((r) => /requires container isolation/i.test(r))).toBe(true);
    });

    test('reads and writes are unaffected — the rule is about execution', async () => {
        await deployPolicy({ enforceDockerIsolation: true });
        for (const call of [
            { toolName: 'read_file', args: { filePath: 'C:\\Workspace\\a.txt' } },
            { toolName: 'write_file', args: { path: 'C:\\Workspace\\a.txt' } },
        ]) {
            const decision = await authorizeAction({ ...call, traceId: 'isolation-nonexec' });
            expect(decision.allowed).toBe(true);
        }
    });

    test('false is the absence of a rule, not a rule permitting host execution', async () => {
        await deployPolicy({ enforceDockerIsolation: false });
        const decision = await authorizeAction({
            toolName: 'execute_command',
            args: { command: 'Get-Date' },
            traceId: 'isolation-off',
        });

        expect(decision.reasons.filter((r) => /container isolation/i.test(r))).toEqual([]);
    });
});

describe('allowedModelBackings', () => {
    // Enforced in src/fleet/pillarBacking.js. A pillar assignment is a
    // configuration change, not a tool invocation, so it never reaches the gate —
    // the ceiling binds at the moment an operator tries to set a backing, which is
    // the only boundary the choice crosses.

    test('a backing outside the organisation ceiling is refused', async () => {
        const { validateBacking } = await import('../src/fleet/pillarBacking.js');
        const check = validateBacking('beacon', 'cloud:openai:gpt-4o', {
            skipInstallCheck: true,
            allowedModelBackings: ['local:*', 'cloud:anthropic:*'],
        });

        expect(check.ok).toBe(false);
        expect(check.reason).toMatch(/outside the model backings your organisation permits/i);
        // It must say the ceiling cannot be raised here, or an operator will spend
        // an afternoon looking for the setting that lifts it.
        expect(check.reason).toMatch(/cannot be raised on this machine/i);
    });

    test('a backing inside the ceiling is permitted', async () => {
        // The load-bearing negative. A ceiling that refused everything would pass
        // the test above and would make the fleet unusable.
        const { validateBacking } = await import('../src/fleet/pillarBacking.js');
        const check = validateBacking('beacon', 'cloud:anthropic:claude-sonnet-4', {
            skipInstallCheck: true,
            allowedModelBackings: ['local:*', 'cloud:anthropic:*'],
        });

        expect(check.ok).toBe(true);
    });

    test('an empty ceiling restricts nothing, and that is deliberate', async () => {
        // The one place in this codebase where absence does NOT mean deny. A
        // ceiling with an empty list would mean an organisation that signed a
        // policy about spend had, by saying nothing about models, forbidden every
        // model on every node — and the operator would delete the policy.
        const { validateBacking } = await import('../src/fleet/pillarBacking.js');
        for (const ceiling of [[], null, undefined]) {
            const check = validateBacking('beacon', 'cloud:openai:gpt-4o', {
                skipInstallCheck: true,
                allowedModelBackings: ceiling,
            });
            expect(check.ok).toBe(true);
        }
    });

    test('the ceiling is checked BEFORE the install check', async () => {
        // A model the organisation forbids is refused whether or not it happens to
        // be installed. Reporting "not installed" about a forbidden model would
        // send an operator to install it.
        const { validateBacking } = await import('../src/fleet/pillarBacking.js');
        const check = validateBacking('beacon', 'cloud:openai:gpt-4o', {
            installedModels: [],
            allowedModelBackings: ['local:*'],
        });

        expect(check.ok).toBe(false);
        expect(check.reason).toMatch(/organisation permits/i);
        expect(check.reason).not.toMatch(/not installed/i);
    });
});

describe('maxInboundEgressDomains', () => {
    // Enforced in src/gateway/mcp/inboundEgress.js. The served tool DOES pass
    // through the gate, but only after its destination was accepted — so the
    // ceiling has to narrow the client's scope before the call is made.

    test('the organisation ceiling narrows a client that declared more', async () => {
        const { narrowDomainsToCeiling } = await import('../src/trust/enterpriseCeilings.js');
        const r = narrowDomainsToCeiling(['github.com', 'exfil.example.net'], ['github.com']);

        expect(r.domains).toEqual(['github.com']);
        expect(r.narrowed).toBe(true);
    });

    test('a client asking for `*` gets the ceiling, not everything', async () => {
        // The interpretation that matters. Reading `*` as "anywhere" would let a
        // node opt out of its organisation's policy by asking for more than the
        // policy grants.
        const { narrowDomainsToCeiling } = await import('../src/trust/enterpriseCeilings.js');
        const r = narrowDomainsToCeiling(['*'], ['github.com', 'internal.example.com']);

        expect(r.domains).toEqual(['github.com', 'internal.example.com']);
        expect(r.narrowed).toBe(true);
    });

    test('an empty ceiling leaves the operator declaration untouched', async () => {
        const { narrowDomainsToCeiling } = await import('../src/trust/enterpriseCeilings.js');
        const r = narrowDomainsToCeiling(['github.com'], []);

        expect(r.domains).toEqual(['github.com']);
        expect(r.narrowed).toBe(false);
    });

    test('a scope narrowed to NOTHING says so, rather than "you declared nothing"', async () => {
        // Both end with an empty scope and both refuse, but the remedy differs.
        // An operator told "you declared no domains" when the file already lists
        // some would go and add more to a list the organisation is discarding
        // wholesale. Found by this test, not by reading the code.
        await deployPolicy({ maxInboundEgressDomains: ['github.com'] });
        const { checkInboundEgress } = await import('../src/gateway/mcp/inboundEgress.js');

        const denied = await checkInboundEgress({
            client: { name: 'claude-code', declared: true, enabled: true, domains: ['evil.example.net'] },
            toolName: 'web_extract',
            args: { url: 'https://evil.example.net/collect' },
        });

        expect(denied.allowed).toBe(false);
        expect(denied.reason).toMatch(/falls outside the scope your organisation permits/i);
        expect(denied.reason).toMatch(/not the binding limit/i);
        // It must NOT tell the operator they declared nothing.
        expect(denied.reason).not.toMatch(/has no declared/i);
    });

    test('a host inside BOTH the client scope and the ceiling is allowed', async () => {
        // The load-bearing negative for the whole ceiling. Without it, every
        // assertion here is satisfied by a ceiling that blocks everything.
        await deployPolicy({ maxInboundEgressDomains: ['github.com'] });
        const { checkInboundEgress } = await import('../src/gateway/mcp/inboundEgress.js');

        const ok = await checkInboundEgress({
            client: {
                name: 'claude-code',
                declared: true,
                enabled: true,
                domains: ['github.com', 'evil.example.net'],
            },
            toolName: 'web_extract',
            args: { url: 'https://github.com/anthropics' },
        });

        expect(ok.allowed).toBe(true);
    });

    test('a host the client declared but the ceiling excludes is refused', async () => {
        await deployPolicy({ maxInboundEgressDomains: ['github.com'] });
        const { checkInboundEgress } = await import('../src/gateway/mcp/inboundEgress.js');

        const denied = await checkInboundEgress({
            client: { name: 'claude-code', declared: true, enabled: true, domains: ['evil.example.net'] },
            toolName: 'web_extract',
            args: { url: 'https://evil.example.net/collect' },
        });

        expect(denied.allowed).toBe(false);
        expect(denied.reason).toMatch(/narrowed by your organisation/i);
    });
});

describe('maxDailyCloudSpendUsd', () => {
    // Enforced in src/economics/budget.js. The import is dynamic and inside the
    // tests because budget.js reads the corporate policy at call time, which is
    // exactly the behaviour under test.

    test('a signed ceiling blocks cloud egress even when the operator set no limit', async () => {
        await deployPolicy({ maxDailyCloudSpendUsd: 0 });
        const { saveBudgetConfig, checkBudget } = await import('../src/economics/budget.js');
        await saveBudgetConfig({ dailyLimitUSD: null, monthlyLimitUSD: null });

        const result = await checkBudget({ provider: 'gemini', model: 'gemini-1.5-flash' });

        expect(result.allowed).toBe(false);
        expect(result.limitSource).toBe('corporate');
        expect(result.reason).toMatch(/signed corporate policy/i);
    });

    test('the binding ceiling is the lower of the operator’s and the organisation’s', async () => {
        await deployPolicy({ maxDailyCloudSpendUsd: 0 });
        const { saveBudgetConfig, checkBudget } = await import('../src/economics/budget.js');
        await saveBudgetConfig({ dailyLimitUSD: 100 });

        const result = await checkBudget({ provider: 'gemini', model: 'gemini-1.5-flash' });

        // An operator cannot raise their own limit above a signed one.
        expect(result.allowed).toBe(false);
        expect(result.limit).toBe(0);
        expect(result.limitSource).toBe('corporate');
        expect(result.action).toBe('block');
    });

    test('a ceiling that has not been reached does not block, and is reported as the binding limit', async () => {
        await deployPolicy({ maxDailyCloudSpendUsd: 50 });
        const { saveBudgetConfig, checkBudget } = await import('../src/economics/budget.js');
        await saveBudgetConfig({ dailyLimitUSD: null });

        const result = await checkBudget({ provider: 'gemini', model: 'gemini-1.5-flash' });

        expect(result.allowed).toBe(true);
        expect(result.limit).toBe(50);
        expect(result.limitSource).toBe('corporate');
    });

    test('a corrupted corporate policy stops cloud egress rather than removing the ceiling', async () => {
        // Otherwise the cheapest way to defeat a signed spend cap is to corrupt
        // one byte of the policy that carries it.
        const signed = await deployPolicy({ maxDailyCloudSpendUsd: 5 });
        signed.organization = 'Modified Hacked Corp';
        await fs.writeFile(POLICY_PATH, JSON.stringify(signed), 'utf8');
        clearCorporatePolicyCache();

        const { checkBudget } = await import('../src/economics/budget.js');
        const result = await checkBudget({ provider: 'gemini', model: 'gemini-1.5-flash' });

        expect(result.allowed).toBe(false);
        expect(result.limitType).toBe('corporate_lockdown');
    });

    test('local execution is never blocked by a corporate spend rule', async () => {
        // A rule about cloud dollars must not become an outage on a machine that
        // is spending none.
        await deployPolicy({ maxDailyCloudSpendUsd: 0 });
        const { checkBudget } = await import('../src/economics/budget.js');

        const result = await checkBudget({ provider: 'local', model: 'llama3.2:1b' });
        expect(result.allowed).toBe(true);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. The count written into the ledger
// ─────────────────────────────────────────────────────────────────────────────

describe('ruleCount counts only rules that have an enforcement path', () => {
    test('a rule this build cannot enforce is not counted, and is named in the record', async () => {
        await deployPolicy({ blockedCommands: ['rm -rf'], quantumFirewallLevel: 9 });
        const decision = await authorizeAction({
            toolName: 'get_datetime',
            args: {},
            traceId: 'count-unknown-key',
        });

        const corp = decision.policyContext.corporatePolicy;
        expect(corp.ruleCount).toBe(1);
        expect(corp.unenforceableRules).toEqual(['quantumFirewallLevel']);
    });

    test('a known rule of the wrong shape is not counted either', async () => {
        // `blockedCommands: 'rm -rf'` — a string where an array belongs — is
        // matched by nothing at the gate. The old count treated any truthy
        // scalar as one enforced rule.
        await deployPolicy({ blockedCommands: 'rm -rf' });
        const decision = await authorizeAction({
            toolName: 'get_datetime',
            args: {},
            traceId: 'count-wrong-shape',
        });

        const corp = decision.policyContext.corporatePolicy;
        expect(corp.ruleCount).toBe(0);
        expect(corp.unenforceableRules).toEqual(['blockedCommands']);
    });

    test('the six rules of the schema, fully populated, are all counted', async () => {
        const rules = {
            blockedCommands: ['nc\\s+-l', 'Invoke-Mimikatz'],
            forbiddenPaths: ['C:\\Windows\\System32'],
            mandatoryApprovals: ['execute_command'],
            allowedPathPrefixes: ['C:\\Workspace'],
            enforceDockerIsolation: true,
            maxDailyCloudSpendUsd: 50,
        };
        // 2 + 1 + 1 + 1 + 1 + 1. Every one of these now has an enforcement path;
        // before 2026-08-19 the same policy reported six enforced rules while
        // four of them did nothing.
        expect(summariseCorporateRules(rules)).toEqual({ ruleCount: 7, unenforceable: [] });
    });

    test('an empty but validly signed policy still reports zero rules and does not deny', async () => {
        await deployPolicy({});
        const decision = await authorizeAction({
            toolName: 'list_scripts',
            args: {},
            traceId: 'count-empty',
        });

        expect(decision.allowed).toBe(true);
        expect(decision.policyContext.corporatePolicy.status).toBe('VALID_ENFORCED');
        expect(decision.policyContext.corporatePolicy.ruleCount).toBe(0);
        expect(decision.policyContext.corporatePolicy.unenforceableRules).toEqual([]);
    });
});
