/**
 * tests/policy_provenance.test.js
 * --------------------------------
 * Acceptance suite for the fail-closed policy invariant and policy provenance
 * in the decision ledger.
 *
 * THE DEFECT THIS GUARDS
 * `evaluatePolicyCompliance` returned `compliant: violations.length === 0`. With
 * zero registered rules that is trivially true: nothing ran, nothing objected,
 * and the caller received a pass indistinguishable from one earned by five rules
 * examining the action. The gate then wrote "0 policy check(s) passed" into the
 * ledger as the stated justification for permitting it.
 *
 * The invariant: a PASS must be positively established. Rules must exist, and
 * every one must have been evaluated without error.
 *
 * Three of these tests exist because of specific ways the FIX could go wrong,
 * which is the more useful half of the suite:
 *
 *   - "a weakened rule changes the digest" — a digest over rule metadata alone
 *     would certify a policy gutted of its enforcement as unchanged.
 *   - "an empty corporate policy is reported, not refused" — failing closed
 *     there would brick a legitimate signed deployment.
 *   - "the existing chain still verifies" — binding policy context as a new
 *     top-level field of the hashed body would make verifyChain() report
 *     tampering on every record written before the change.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-provenance-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

const { PolicyEngine, defaultPolicyEngine } = await import('../src/trust/policyEngine.js');
const { appendDecision, verifyChain, canonicalJson } = await import('../src/trust/ledgerStore.js');
const { authorizeAction, __setIdentityForTests } = await import('../src/trust/governanceGate.js');
const {
    generateCorporateKeypair,
    signCorporatePolicy,
    loadCorporatePolicy,
    clearCorporatePolicyCache,
    __setCorporateKeyPathsForTests,
} = await import('../src/trust/policyManager.js');

const POLICY_SANDBOX = path.join(TEST_VAULT, 'corporate');

beforeAll(async () => {
    await fs.mkdir(POLICY_SANDBOX, { recursive: true });
});

afterAll(async () => {
    __setCorporateKeyPathsForTests(null);
    __setIdentityForTests(null);
    try {
        await fs.rm(TEST_VAULT, { recursive: true, force: true });
    } catch {}
});

describe('the vacuous pass is refused', () => {
    // INVARIANT: ADR-0016-1-pass-positively-established
    // A pass must be POSITIVELY established: an absent policy is not an allow.
    test('an engine with zero rules cannot return compliant', () => {
        const engine = new PolicyEngine();
        engine.policies.clear();

        const result = engine.evaluatePolicyCompliance({ toolName: 'execute_command' });

        expect(result.ruleCount).toBe(0);
        expect(result.compliant).toBe(false);
        expect(result.violations.join(' ')).toMatch(/POLICY_EMPTY/);
    });

    test('a populated engine still passes a clean action', () => {
        const engine = new PolicyEngine();
        const result = engine.evaluatePolicyCompliance({
            toolName: 'list_scripts',
            capability: 'read',
            risk: 'LOW',
            identity: 'tester',
        });

        expect(result.compliant).toBe(true);
        expect(result.ruleCount).toBeGreaterThan(0);
        // The denominator matters as much as the numerator: this is the assertion
        // that would have caught the original defect.
        expect(result.passed).toHaveLength(result.ruleCount);
        expect(result.rulesEvaluated).toHaveLength(result.ruleCount);
    });

    test('compliance requires every rule to have run, not merely no objections', () => {
        const engine = new PolicyEngine();
        // A rule that throws is neither passed nor a clean breach. It must not be
        // possible to reach `compliant` with one of these in the set.
        engine.policies.set('pol-explode', {
            id: 'pol-explode',
            category: 'SECURITY',
            name: 'Throws On Evaluation',
            rule: () => {
                throw new Error('evaluation failed');
            },
            priority: 10,
        });

        const result = engine.evaluatePolicyCompliance({ toolName: 'list_scripts', capability: 'read' });

        expect(result.compliant).toBe(false);
        expect(result.passed.length).toBeLessThan(result.ruleCount);
    });
});

describe('the policy digest identifies the ruleset in force', () => {
    test('is stable across engines built from the same source', () => {
        expect(new PolicyEngine().getPolicyDigest()).toBe(new PolicyEngine().getPolicyDigest());
    });

    test('a rule weakened to always-pass changes the digest', () => {
        // The attack the digest exists for, and the one a metadata-only digest
        // would miss entirely: id, category, name and priority are all preserved.
        const before = new PolicyEngine();
        const after = new PolicyEngine();
        const original = after.policies.get('pol-sec-02');

        after.policies.set('pol-sec-02', {
            id: original.id,
            category: original.category,
            name: original.name,
            priority: original.priority,
            rule: () => true,
        });

        expect(after.policies.get('pol-sec-02').name).toBe(original.name);
        expect(after.getPolicyDigest()).not.toBe(before.getPolicyDigest());
    });

    test('removing a rule changes the digest', () => {
        const engine = new PolicyEngine();
        const before = engine.getPolicyDigest();
        engine.policies.delete('pol-sec-01');
        expect(engine.getPolicyDigest()).not.toBe(before);
    });
});

describe('the gate refuses to authorise under an empty ruleset', () => {
    let saved;

    beforeEach(() => {
        __setIdentityForTests({
            username: 'tester',
            sid: 'S-1-TEST',
            clearance: 'STANDARD',
            capabilities: ['read', 'write', 'execute'],
        });
        saved = new Map(defaultPolicyEngine.policies);
    });

    afterEach(() => {
        defaultPolicyEngine.policies = saved;
        __setIdentityForTests(null);
    });

    test('an emptied engine denies a tool call it would otherwise permit', async () => {
        const allowedFirst = await authorizeAction({ toolName: 'list_scripts', args: {} });
        expect(allowedFirst.allowed).toBe(true);

        defaultPolicyEngine.policies = new Map();

        const result = await authorizeAction({ toolName: 'list_scripts', args: {} });
        expect(result.allowed).toBe(false);
        expect(result.reasons.join(' ')).toMatch(/POLICY_EMPTY/);
    });
});

describe('policy provenance is bound into the ledger', () => {
    beforeEach(() => {
        __setIdentityForTests({
            username: 'tester',
            sid: 'S-1-TEST',
            clearance: 'STANDARD',
            capabilities: ['read', 'write', 'execute'],
        });
    });
    afterEach(() => __setIdentityForTests(null));

    test('an authorised action records the digest and rule count', async () => {
        const result = await authorizeAction({ toolName: 'list_scripts', args: {} });

        expect(result.allowed).toBe(true);
        expect(result.policyContext.builtinDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(result.policyContext.builtinRuleCount).toBeGreaterThan(0);
        expect(result.policyContext.verdict).toBe('PASS');
    });

    test('the digest recorded matches the engine actually consulted', async () => {
        const result = await authorizeAction({ toolName: 'list_scripts', args: {} });
        expect(result.policyContext.builtinDigest).toBe(defaultPolicyEngine.getPolicyDigest());
    });

    test('altering a recorded policy digest breaks the hash chain', () => {
        // The property the whole exercise is for: policy provenance is not merely
        // stored beside the record, it is inside the bytes the chain commits to.
        const rec = appendDecision({
            decision: 'ALLOW probe_tool',
            outcome: 'EXECUTED',
            reasoning: 'provenance binding test',
            payload: {
                toolName: 'probe_tool',
                policyContext: { engine: 'COMPASS_V2', builtinDigest: 'a'.repeat(64) },
            },
        });

        const tampered = {
            ...rec,
            payload: {
                ...rec.payload,
                policyContext: { engine: 'COMPASS_V2', builtinDigest: 'b'.repeat(64) },
            },
        };

        expect(canonicalJson(tampered)).not.toBe(canonicalJson(rec));
    });
});

describe('the existing chain survives the change', () => {
    test('verifyChain still passes over records written before policy context existed', () => {
        // Binding policyContext as a new TOP-LEVEL field of the hashed body would
        // change rowToBody() for every historical row, and this would fail with
        // "the row was modified after it was written" on records nobody touched.
        // Nesting it inside `payload` — the cairnBuild precedent — is what keeps
        // this green.
        const result = verifyChain();

        expect(result.valid).toBe(true);
        if (!result.valid) console.error(result.reason);
    });
});

describe('corporate policy: expiry is re-checked, emptiness is only reported', () => {
    let keypair;

    beforeAll(async () => {
        keypair = generateCorporateKeypair();
        await fs.writeFile(path.join(POLICY_SANDBOX, 'pub.pem'), keypair.publicKey);
    });

    beforeEach(() => clearCorporatePolicyCache());

    test('a policy that expires while cached fails closed on the next read', async () => {
        const policyPath = path.join(POLICY_SANDBOX, 'expiring_policy.json');
        // Valid for a moment, so the first load caches `valid: true`.
        const expiresAt = new Date(Date.now() + 120).toISOString();
        const signed = signCorporatePolicy(
            {
                organization: 'Expiry Test Ltd',
                expiresAt,
                rules: { blockedCommands: ['rm -rf'], forbiddenPaths: [] },
            },
            keypair.privateKey,
        );
        await fs.writeFile(policyPath, JSON.stringify(signed));
        __setCorporateKeyPathsForTests({
            policy: policyPath,
            pubkey: path.join(POLICY_SANDBOX, 'pub.pem'),
        });

        const first = await loadCorporatePolicy();
        expect(first.valid).toBe(true);
        expect(first.lockdown).toBe(false);

        await new Promise((r) => setTimeout(r, 200));

        // No force, no cache clear — exactly how the governance gate calls it.
        // Before the fix this returned the cached `valid: true` forever.
        const second = await loadCorporatePolicy();
        expect(second.valid).toBe(false);
        expect(second.lockdown).toBe(true);
        expect(second.expired).toBe(true);
        expect(second.reason).toMatch(/expired/i);
    });

    test('a validly signed policy with no rules is enforced, not refused', async () => {
        const policyPath = path.join(POLICY_SANDBOX, 'empty_policy.json');
        const signed = signCorporatePolicy(
            {
                organization: 'Minimal Corp',
                rules: {
                    blockedCommands: [],
                    forbiddenPaths: [],
                    enforceDockerIsolation: false,
                    maxDailyCloudSpendUsd: null,
                },
            },
            keypair.privateKey,
        );
        await fs.writeFile(policyPath, JSON.stringify(signed));
        __setCorporateKeyPathsForTests({
            policy: policyPath,
            pubkey: path.join(POLICY_SANDBOX, 'pub.pem'),
        });

        const loaded = await loadCorporatePolicy();
        expect(loaded.valid).toBe(true);
        expect(loaded.lockdown).toBe(false);

        __setIdentityForTests({
            username: 'tester',
            sid: 'S-1-TEST',
            clearance: 'STANDARD',
            capabilities: ['read', 'write', 'execute'],
        });
        const result = await authorizeAction({ toolName: 'list_scripts', args: {} });
        __setIdentityForTests(null);

        // Reported honestly, and it does not deny.
        expect(result.allowed).toBe(true);
        expect(result.policyContext.corporatePolicy.status).toBe('VALID_ENFORCED');
        expect(result.policyContext.corporatePolicy.ruleCount).toBe(0);
    });
});
