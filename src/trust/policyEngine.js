import { createHash } from 'node:crypto';
import { scanCode } from '../security/staticScan.js';

/**
 * src/trust/policyEngine.js
 * --------------------------
 * CAIRN V2 Executable Policy Engine (COMPASS).
 * Evaluates enterprise rules (Security, Financial, Operational, Legal, Ethics)
 * prior to action execution or reasoning authorization.
 */

export class PolicyEngine {
    constructor() {
        // Policies receive the action context assembled by governanceGate.js:
        //   { toolName, capability, risk, cmd, identity, clearance, trustScore }
        //
        // Two rules that used to live here have been replaced rather than extended:
        //
        // pol-sec-01 previously matched the literal strings 'rm -rf /' and
        //   'format C:'. That is a two-entry deny-list against an infinite space of
        // destructive commands — `rm -rf ~`, `rm -rf .`, or any variable target
        // satisfied it. It now delegates to the static risk assessment, which at
        // least reasons about the SHAPE of the command rather than two spellings.
        //
        // pol-ops-01 was `rule: () => true` — a policy that cannot fail is not a
        // control, it is a comment that reports itself as passing. It now asserts
        // the property it was named for: that the action is actually traceable.
        this.policies = new Map([
            [
                'pol-sec-01',
                {
                    id: 'pol-sec-01',
                    category: 'SECURITY',
                    name: 'No High-Risk Payload on the Host',
                    // Two ways in, because callers arrive from two directions:
                    //   1. The governance gate, which has already graded the action.
                    //   2. A direct question about a raw command string.
                    //
                    // For (2) the command is put through the real static scanner
                    // rather than compared against literals. The rule this replaced
                    // matched exactly 'rm -rf /' and 'format C:' — a two-entry
                    // deny-list against an unbounded space, which `rm -rf ~` walked
                    // straight past. Scanning reasons about the SHAPE of the command,
                    // so it still catches those two while also catching the rest.
                    rule: (action) => {
                        if (['HIGH', 'CRITICAL'].includes(action.risk) && action.capability === 'execute')
                            return false;
                        if (typeof action.cmd === 'string' && action.cmd.trim()) {
                            const { risk } = scanCode(action.cmd, 'powershell');
                            if (['HIGH', 'CRITICAL'].includes(risk)) return false;
                        }
                        return true;
                    },
                    priority: 100,
                },
            ],
            [
                'pol-sec-02',
                {
                    id: 'pol-sec-02',
                    category: 'SECURITY',
                    name: 'Require Minimum Trust for Evidence-Backed Action',
                    rule: (action) => action.trustScore === undefined || action.trustScore >= 0.5,
                    priority: 90,
                },
            ],
            [
                'pol-sec-03',
                {
                    id: 'pol-sec-03',
                    category: 'SECURITY',
                    name: 'Secrets Management Requires Write Capability',
                    rule: (action) =>
                        action.toolName !== 'manage_secrets' ||
                        action.capability === 'execute' ||
                        action.capability === 'write',
                    priority: 85,
                },
            ],
            [
                'pol-ops-01',
                {
                    id: 'pol-ops-01',
                    category: 'OPERATIONAL',
                    name: 'Every Governed Action Must Be Attributable',
                    // The audit trail is only meaningful if the actor is known: an
                    // action with no resolved principal cannot be attributed later,
                    // which is the whole purpose of the ledger.
                    //
                    // Scoped to TOOL ACTIONS. The engine is also called directly to
                    // evaluate a bare policy question (e.g. "is this command shape
                    // acceptable?"), which has no actor and does not need one — the
                    // first version of this rule failed those calls and broke a
                    // legitimate caller. Requiring attribution of something that is
                    // not an action would be enforcing a property that cannot apply.
                    rule: (action) =>
                        !action.toolName || (Boolean(action.identity) && action.identity !== 'unknown'),
                    priority: 50,
                },
            ],
            [
                'pol-ops-02',
                {
                    id: 'pol-ops-02',
                    category: 'OPERATIONAL',
                    name: 'Tool Must Be Classified',
                    // Same scoping as pol-ops-01: this asserts that a tool action
                    // carries a capability class, not that every policy question must
                    // be about a tool. Demanding a classification from a context that
                    // has no tool is enforcing a property that cannot apply.
                    rule: (action) => !action.toolName || Boolean(action.capability),
                    priority: 40,
                },
            ],
        ]);
    }

    /**
     * A deterministic identity for the ruleset actually in force.
     *
     * ── WHY THE RULE SOURCE IS IN THE DIGEST ────────────────────────────────
     * The obvious digest covers rule ids, names, categories and priorities. That
     * is metadata, and metadata is exactly what an attacker weakening a control
     * would leave alone: replace
     *
     *     rule: (action) => action.trustScore === undefined || action.trustScore >= 0.5
     * with
     *     rule: () => true
     *
     * and every field of that description is unchanged. A digest built from them
     * would certify "same policy" for a policy gutted of its enforcement — the
     * failure-shaped-as-success pattern reproduced inside the control meant to
     * detect it. `pol-ops-01` was `rule: () => true` once; that is not a
     * hypothetical edit.
     *
     * So the predicate's own source text is hashed. Electron ships this file
     * unminified inside the asar, so the text is stable across builds of the
     * same source and changes exactly when someone edits a rule — which is the
     * event this digest exists to make visible.
     *
     * Computed fresh on every call rather than memoised. It costs a few
     * microseconds against a sub-30ms gate budget, and caching the value whose
     * entire purpose is to notice a change would defeat it.
     */
    getPolicyDigest() {
        const canonical = [...this.policies.values()]
            .map((p) => ({
                id: p.id,
                category: p.category,
                name: p.name,
                priority: p.priority,
                // Normalised so incidental reformatting is not reported as a
                // policy change, while any change to the logic still is.
                source: String(p.rule).replace(/\s+/g, ' ').trim(),
            }))
            .sort((a, b) => a.id.localeCompare(b.id));

        return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    }

    /**
     * Evaluates an action or reasoning context against registered policies.
     *
     * ── THE VACUOUS PASS, AND WHY IT IS REFUSED ─────────────────────────────
     * This used to return `compliant: violations.length === 0`, with no floor
     * under it. With zero registered rules that is trivially true: nothing ran,
     * nothing objected, and the caller was handed a pass indistinguishable from
     * one earned by five rules examining the action.
     *
     * It was not reachable in normal operation — the map is built in the
     * constructor — but the shape is the point. It was one refactor away from
     * being live (any move to load policy from a file), and the gate's own
     * ledger entry made the consequence plain: it writes
     * "N policy check(s) passed" as the justification for an ALLOW, so an empty
     * engine would have recorded "0 policy check(s) passed" as a reason to
     * permit the action.
     *
     * A pass now has to be positively established: rules must exist, and every
     * one of them must have been evaluated without error.
     *
     * @param {object} actionContext
     * @returns {{ compliant: boolean, passed: string[], violations: string[],
     *             ruleCount: number, rulesEvaluated: string[], policyDigest: string }}
     */
    evaluatePolicyCompliance(actionContext = {}) {
        const passed = [];
        const violations = [];
        const rulesEvaluated = [];
        const ruleCount = this.policies.size;
        const policyDigest = this.getPolicyDigest();

        if (ruleCount === 0) {
            return {
                compliant: false,
                passed,
                violations: [
                    'POLICY_EMPTY: No policy rules are registered, so compliance was never established. ' +
                        'An empty ruleset cannot authorise an action.',
                ],
                ruleCount: 0,
                rulesEvaluated,
                policyDigest,
            };
        }

        for (const [id, policy] of this.policies.entries()) {
            rulesEvaluated.push(id);
            try {
                const ok = policy.rule(actionContext);
                if (ok) {
                    passed.push(id);
                } else {
                    violations.push(`Policy Breach [${policy.category} | ${policy.name}]`);
                }
            } catch (err) {
                violations.push(`Policy Error [${policy.name}]: ${err.message}`);
            }
        }

        return {
            // Both halves are required. `violations.length === 0` alone is the
            // vacuous pass; `passed.length === ruleCount` alone would be
            // satisfiable by an empty set. Together they assert that every
            // registered rule ran and every one of them was satisfied.
            compliant: violations.length === 0 && passed.length === ruleCount,
            passed,
            violations,
            ruleCount,
            rulesEvaluated,
            policyDigest,
        };
    }
}

export const defaultPolicyEngine = new PolicyEngine();
