/**
 * src/trust/policySimulator.js
 * -----------------------------
 * *What breaks if I turn this on?* — answered against real history, and honest
 * about the part of the answer it does not have.
 *
 * ── THE FINDING THAT SHAPES THIS WHOLE MODULE ───────────────────────────────
 *
 * `docs/HANDOVER.md` §30.3 S3 proposed replaying historical ledger invocations
 * through `evaluateCorporateRules()` and counting what would newly deny. The
 * premise holds: that function is a pure function of (rules, invocation), and so
 * are `resolveAffectedTargets()` and `resolveAutonomy()`.
 *
 * **The ledger does not hold the inputs.** `authorizeAction` writes
 * `payload: { toolName, capability, risk, argKeys, findings, policyContext }` —
 * `argKeys` is the argument NAMES, never their values, and the resolved
 * execution payload is not recorded at all. Checked rule by rule:
 *
 *   blockedCommands        reads the resolved script text     — not recorded
 *   forbiddenPaths         reads path argument VALUES          — not recorded
 *   allowedPathPrefixes    reads path argument VALUES          — not recorded
 *   enforceDockerIsolation reads toolName and capability        — recorded
 *   mandatoryApprovals     reads toolName                       — recorded
 *
 * Two of five. The same blindness applies to the protected-target register,
 * whose matcher searches `toolName + argument values + payload text`: from the
 * ledger only the tool name is available, so a target named in an argument
 * cannot be found.
 *
 * A simulator reporting "3 of 200 invocations would newly deny" while three of
 * its five rules could not be evaluated is a failure shaped as a success — §1,
 * at the exact moment a customer is deciding whether to trust the product. So
 * the incompleteness is structural here, not a caveat in the UI copy:
 * `NOT_SIMULABLE` is a first-class outcome, it feeds `indeterminate`, and
 * `recordsConsidered` is always reported beside `recordsSimulated`.
 *
 * ── THE ASYMMETRY THAT MAKES A PARTIAL ANSWER USEFUL ────────────────────────
 *
 * A DENIAL found on partial inputs is real. If a rule denies on the tool name
 * alone, adding the arguments back cannot un-deny it — the rules only ever add
 * reasons. So a partial deny is counted.
 *
 * An ALLOW found on partial inputs is NOT established. The missing arguments are
 * exactly where a further denial would have come from, so "nothing fired" means
 * "nothing fired on what I could see". Those records are `indeterminate`, never
 * `wouldNewlyAllow`.
 *
 * That asymmetry is the same rule the gate applies to an unreadable execution
 * payload: an unestablished value is not a safe one.
 *
 * ── READ ONLY, AND THE CANDIDATE IS ALWAYS SUPPLIED ─────────────────────────
 *
 * Nothing here writes: no ledger append, no cache load, no vault read of the
 * live policy. Simulating the policy already in force is a legitimate question,
 * but it must be asked explicitly rather than happening because a parameter was
 * omitted. An unsigned candidate simulates — requiring a signature to ASK a
 * question would make the tool useless for the case it exists for, which is
 * evaluating a policy before adopting it — and the result says it was unsigned.
 *
 * See docs/NEXT-BUILD-PLAN.md B.
 */

import { listDecisions } from './ledgerStore.js';
import { CORPORATE_RULE_ENFORCEMENT, evaluateCorporateRules, CAPABILITY } from './governanceGate.js';
import { resolveAffectedTargets, consequenceRisk, REGISTER_STATE } from './protectedTargets.js';
import { resolveAutonomy, requiredLevel, POLICY_STATE, AUTONOMY_NAME } from './autonomy.js';

/** How completely a rule or ruleset could be evaluated against recorded history. */
export const BASIS = Object.freeze({
    /** Every input the rule reads was available for every record. */
    SIMULATED: 'SIMULATED',
    /** Some inputs were available. Denials found are real; silence is not. */
    PARTIAL: 'PARTIAL',
    /** None of the inputs this rule reads were recorded. Nothing is claimed. */
    NOT_SIMULABLE: 'NOT_SIMULABLE',
});

/**
 * What a ledger record can tell us about the invocation it describes.
 *
 * `argKeys` is deliberately NOT offered as `args`. Argument names are not
 * argument values, and handing `{ path: 'path' }` to a path rule would produce
 * confident nonsense — a rule matching on the literal string "path" rather than
 * on where the call actually pointed.
 */
const LEDGER_PROVIDES = Object.freeze(new Set(['toolName', 'capability']));

/** Which declared inputs of a rule are available for this record. */
function basisFor(reads, available) {
    const needed = reads ?? [];
    if (needed.length === 0) return BASIS.SIMULATED; // reads nothing; always evaluable
    const have = needed.filter((r) => available.has(r));
    if (have.length === needed.length) return BASIS.SIMULATED;
    return have.length === 0 ? BASIS.NOT_SIMULABLE : BASIS.PARTIAL;
}

/** Combine per-record bases into one verdict for a rule across the whole window. */
function worstBasis(seen) {
    if (seen.has(BASIS.NOT_SIMULABLE) && seen.size === 1) return BASIS.NOT_SIMULABLE;
    if (seen.has(BASIS.NOT_SIMULABLE) || seen.has(BASIS.PARTIAL)) return BASIS.PARTIAL;
    return BASIS.SIMULATED;
}

/**
 * The invocations to replay, drawn from the hash-chained ledger.
 *
 * Only records that describe a tool invocation are candidates. Decision records
 * (§29) share the table and carry no `toolName`; counting them would inflate
 * every denominator with rows no policy could ever have applied to.
 */
function invocationsFromLedger(limit) {
    return listDecisions({ limit })
        .filter((row) => typeof row?.payload?.toolName === 'string')
        .map((row) => ({
            ledgerId: row.id,
            timestamp: row.timestamp,
            toolName: row.payload.toolName,
            capability: row.payload.capability ?? null,
            argKeys: row.payload.argKeys ?? [],
            recordedRisk: row.payload.risk ?? null,
            recordedVerdict: row.outcome === 'REJECTED' ? 'DENY' : 'ALLOW',
        }));
}

/**
 * Replay recorded invocations against a candidate corporate policy.
 *
 * @param {object} opts
 * @param {object} opts.rules      the candidate policy's `rules` object
 * @param {string} [opts.organization]
 * @param {number} [opts.limit]    how many recent ledger records to consider
 * @param {boolean} [opts.signed]  whether the candidate carried a valid signature
 */
export function simulateCorporatePolicy({ rules, organization = null, limit = 1000, signed = false } = {}) {
    const invocations = invocationsFromLedger(limit);

    // Only rules the gate applies AND the candidate actually carries. A rule set
    // to `false` or `[]` is not in force, so reporting it would imply the
    // candidate does something it does not.
    const activeRules = Object.entries(CORPORATE_RULE_ENFORCEMENT).filter(([key, enf]) => {
        if (enf.at !== 'gate' || typeof enf.apply !== 'function') return false;
        const value = rules?.[key];
        return Array.isArray(value) ? value.length > 0 : value === true;
    });

    const perRuleSeen = new Map(activeRules.map(([key]) => [key, new Set()]));
    const perRuleDenies = new Map(activeRules.map(([key]) => [key, 0]));
    const perRuleApprovals = new Map(activeRules.map(([key]) => [key, 0]));

    const perRecord = [];
    let recordsSimulated = 0;

    for (const inv of invocations) {
        const available = new Set(
            [...LEDGER_PROVIDES].filter((k) => inv[k] !== null && inv[k] !== undefined),
        );

        const ctx = {
            toolName: inv.toolName,
            capability: inv.capability,
            organization,
            // Neither was recorded. Passed as empty rather than omitted so a
            // rule reading them behaves as it would on an empty invocation
            // instead of throwing — the basis, not the value, is what says the
            // result cannot be trusted.
            args: {},
            payload: null,
        };

        const changedBy = [];
        const unsimulable = [];
        let anyEvaluable = false;

        for (const [key, enf] of activeRules) {
            const basis = basisFor(enf.reads, available);
            perRuleSeen.get(key).add(basis);

            if (basis === BASIS.NOT_SIMULABLE) {
                unsimulable.push({ key, reads: enf.reads ?? [], reason: missingReason(enf.reads) });
                continue;
            }
            anyEvaluable = true;

            const outcome = enf.apply(rules[key], ctx) || {};
            if (outcome.reasons?.length) {
                perRuleDenies.set(key, perRuleDenies.get(key) + 1);
                changedBy.push({ key, basis, reasons: outcome.reasons });
            }
            if (outcome.approvals?.length) {
                perRuleApprovals.set(key, perRuleApprovals.get(key) + 1);
                changedBy.push({ key, basis, approvals: outcome.approvals });
            }
        }

        if (anyEvaluable) recordsSimulated++;

        const denied = changedBy.some((c) => c.reasons?.length);
        const approvalRequired = changedBy.some((c) => c.approvals?.length);

        perRecord.push({
            ledgerId: inv.ledgerId,
            timestamp: inv.timestamp,
            toolName: inv.toolName,
            was: inv.recordedVerdict,
            wouldBe: denied ? 'DENY' : approvalRequired ? 'APPROVAL_REQUIRED' : classifyQuiet(unsimulable),
            changedBy,
            unsimulableRules: unsimulable,
        });
    }

    const perRule = activeRules.map(([key, enf]) => {
        const state = invocations.length === 0 ? BASIS.NOT_SIMULABLE : worstBasis(perRuleSeen.get(key));
        return {
            key,
            state,
            reads: enf.reads ?? [],
            reason:
                state === BASIS.SIMULATED
                    ? 'Every input this rule reads was recorded.'
                    : missingReason(enf.reads),
            wouldDeny: perRuleDenies.get(key),
            wouldApprove: perRuleApprovals.get(key),
        };
    });

    return finalise({
        kind: 'corporatePolicy',
        signed,
        organization,
        invocations,
        recordsSimulated,
        perRule,
        perRecord,
    });
}

/** A record that fired nothing: established only if nothing was unsimulable. */
function classifyQuiet(unsimulable) {
    return unsimulable.length ? 'INDETERMINATE' : 'ALLOW';
}

function missingReason(reads) {
    const missing = (reads ?? []).filter((r) => !LEDGER_PROVIDES.has(r));
    if (!missing.length) return 'Every input this rule reads was recorded.';
    const what = {
        args: 'argument VALUES (the ledger records argument names only)',
        payload: 'the resolved execution payload (never written to the ledger)',
    };
    return (
        `Cannot be replayed from recorded history: it reads ${missing
            .map((m) => what[m] ?? m)
            .join(' and ')}. ` +
        `A denial it would have produced is therefore NOT counted, and its silence here means nothing.`
    );
}

/**
 * Replay recorded invocations against a candidate protected-target register.
 *
 * Always PARTIAL at best. The matcher searches the tool name, the argument
 * values and the resolved payload as one haystack, and only the first of those
 * is in the ledger — so a target named in an argument cannot be found here, and
 * the match count is a floor rather than a total.
 */
export function simulateProtectedTargets({ limit = 1000 } = {}) {
    const invocations = invocationsFromLedger(limit);
    const perRecord = [];
    let matchedRecords = 0;
    let raisedRecords = 0;

    for (const inv of invocations) {
        const { register, matched } = resolveAffectedTargets({ toolName: inv.toolName });

        if (register.state !== REGISTER_STATE.CONFIGURED) {
            return finalise({
                kind: 'protectedTargets',
                invocations,
                recordsSimulated: 0,
                perRule: [
                    {
                        key: 'protectedTargets',
                        state: BASIS.NOT_SIMULABLE,
                        reads: ['toolName', 'args', 'payload'],
                        reason: `No register is in force to simulate (state ${register.state}).`,
                        wouldDeny: 0,
                        wouldApprove: 0,
                    },
                ],
                perRecord: [],
            });
        }

        const consequence = consequenceRisk(inv.capability, matched);
        if (matched.length) matchedRecords++;
        if (consequence.risk) raisedRecords++;

        perRecord.push({
            ledgerId: inv.ledgerId,
            timestamp: inv.timestamp,
            toolName: inv.toolName,
            was: inv.recordedRisk,
            wouldBe: consequence.risk ?? inv.recordedRisk,
            changedBy: matched.map((m) => ({ key: m.id, basis: BASIS.PARTIAL, reasons: m.why })),
            unsimulableRules: [
                {
                    key: 'argumentsAndPayload',
                    reads: ['args', 'payload'],
                    reason:
                        'Targets are matched against the tool name, the argument values and the ' +
                        'resolved payload together. Only the tool name is in the ledger, so a target ' +
                        'named in an argument cannot be found here. Matches below are a floor, not a total.',
                },
            ],
        });
    }

    return finalise({
        kind: 'protectedTargets',
        invocations,
        // Every record is partial, so none is fully simulated. Saying otherwise
        // would let a floor be read as a total.
        recordsSimulated: 0,
        perRule: [
            {
                key: 'protectedTargets',
                state: BASIS.PARTIAL,
                reads: ['toolName', 'args', 'payload'],
                reason:
                    'Matched on the tool name only. Argument values and the resolved payload are not ' +
                    'in the ledger, so this is a lower bound on what the register would match.',
                wouldDeny: raisedRecords,
                wouldApprove: 0,
                matchedRecords,
            },
        ],
        perRecord,
    });
}

/**
 * Replay recorded invocations against a candidate autonomy ladder.
 *
 * The most simulable of the three: the ladder resolves on (capability, target
 * class, identity), and capability IS recorded. Target class is not — it comes
 * from the register, which is itself only partially simulable — so a rule scoped
 * to a target class is reported as partial.
 */
export function simulateAutonomyPolicy({ identity = {}, limit = 1000 } = {}) {
    const invocations = invocationsFromLedger(limit);
    const perRecord = [];
    let cappedRecords = 0;
    let approvalRecords = 0;
    let recordsSimulated = 0;

    for (const inv of invocations) {
        if (!inv.capability) continue;

        // Target ids come from the register, which cannot be fully resolved from
        // the ledger. Tool-name matches are the floor.
        const { register, matched } = resolveAffectedTargets({ toolName: inv.toolName });
        const targetIds = register.state === REGISTER_STATE.CONFIGURED ? matched.map((m) => m.id) : [];

        const resolved = resolveAutonomy({ capability: inv.capability, targetIds, identity });

        if (resolved.policyState !== POLICY_STATE.CONFIGURED) {
            return finalise({
                kind: 'autonomyPolicy',
                invocations,
                recordsSimulated: 0,
                perRule: [
                    {
                        key: 'autonomyPolicy',
                        state: BASIS.NOT_SIMULABLE,
                        reads: ['capability', 'targetIds', 'identity'],
                        reason: `No ladder is in force to simulate (state ${resolved.policyState}).`,
                        wouldDeny: 0,
                        wouldApprove: 0,
                    },
                ],
                perRecord: [],
            });
        }

        recordsSimulated++;
        const required = requiredLevel(inv.capability);
        // `permittedByPolicy` is the resolver's own answer to "is this allowed
        // through". Recomputing the comparison here would be a second model of
        // the same question, and the two would eventually disagree.
        const capped = !resolved.permittedByPolicy;
        if (capped) cappedRecords++;
        if (resolved.approvalRequired) approvalRecords++;

        perRecord.push({
            ledgerId: inv.ledgerId,
            timestamp: inv.timestamp,
            toolName: inv.toolName,
            was: inv.recordedVerdict,
            wouldBe: capped ? 'DENY' : resolved.approvalRequired ? 'APPROVAL_REQUIRED' : 'ALLOW',
            changedBy: capped
                ? [
                      {
                          key: 'autonomyCeiling',
                          basis: BASIS.PARTIAL,
                          reasons: [
                              `Requires ${AUTONOMY_NAME[required]}; this policy permits at most ` +
                                  `${AUTONOMY_NAME[resolved.permitted]}.`,
                          ],
                      },
                  ]
                : [],
            unsimulableRules: [
                {
                    key: 'targetClass',
                    reads: ['args', 'payload'],
                    reason:
                        'The target class comes from the protected-target register, which matches on ' +
                        'argument values and the resolved payload as well as the tool name. A rule ' +
                        'scoped to a target class may therefore apply more widely than shown here.',
                },
            ],
        });
    }

    return finalise({
        kind: 'autonomyPolicy',
        invocations,
        recordsSimulated,
        perRule: [
            {
                key: 'autonomyPolicy',
                state: BASIS.PARTIAL,
                reads: ['capability', 'targetIds', 'identity'],
                reason:
                    'Capability and identity are established; the target class is a floor, because the ' +
                    'register it comes from cannot be fully resolved from recorded history.',
                wouldDeny: cappedRecords,
                wouldApprove: approvalRecords,
            },
        ],
        perRecord,
    });
}

/**
 * Assemble the result, and compute the totals under the asymmetry rule.
 *
 * `wouldNewlyDeny` counts records the candidate would refuse that history did
 * not — including denials found on partial inputs, because a denial found on
 * less information cannot be reversed by more of it.
 *
 * `wouldNewlyAllow` counts nothing that rests on absent inputs. A record that
 * fired no rule while some rule could not be evaluated is `indeterminate`.
 */
function finalise({
    kind,
    signed = null,
    organization = null,
    invocations,
    recordsSimulated,
    perRule,
    perRecord,
}) {
    let wouldNewlyDeny = 0;
    let wouldNewlyRequireApproval = 0;
    let wouldNewlyAllow = 0;
    let indeterminate = 0;

    for (const r of perRecord) {
        if (r.wouldBe === 'DENY') {
            if (r.was !== 'DENY') wouldNewlyDeny++;
        } else if (r.wouldBe === 'APPROVAL_REQUIRED') {
            wouldNewlyRequireApproval++;
        } else if (r.wouldBe === 'INDETERMINATE') {
            indeterminate++;
        } else if (r.was === 'DENY') {
            wouldNewlyAllow++;
        }
    }

    const timestamps = invocations
        .map((i) => i.timestamp)
        .filter(Boolean)
        .sort();

    return {
        kind,
        signed,
        organization,
        scope: {
            recordsConsidered: invocations.length,
            recordsSimulated,
            oldestTimestamp: timestamps[0] ?? null,
            newestTimestamp: timestamps[timestamps.length - 1] ?? null,
        },
        perRule,
        perRecord,
        totals: {
            wouldNewlyDeny,
            wouldNewlyRequireApproval,
            wouldNewlyAllow,
            indeterminate,
        },
        disclosure: buildDisclosure({ kind, signed, invocations, recordsSimulated, perRule, indeterminate }),
    };
}

/**
 * The sentence a surface must show beside the numbers.
 *
 * Composed here rather than in each caller so no surface can render the totals
 * without it, and so a new surface cannot omit it by not knowing it exists.
 */
function buildDisclosure({ kind, signed, invocations, recordsSimulated, perRule, indeterminate }) {
    const parts = [];

    if (invocations.length === 0) {
        return (
            'No recorded invocations were found to replay, so nothing was simulated. This is the ' +
            'absence of a result, not a clean one.'
        );
    }

    const blind = perRule.filter((r) => r.state !== BASIS.SIMULATED);
    if (blind.length) {
        parts.push(
            `${blind.length} of ${perRule.length} rule(s) could not be fully evaluated against recorded ` +
                `history (${blind.map((r) => r.key).join(', ')}), because the ledger records what was ` +
                `invoked but not the argument values or the code that would have run.`,
        );
        parts.push(
            'A denial shown below is real — the rules only add reasons, so more information cannot ' +
                'un-deny one. Silence is not: where a rule could not be read, nothing fired here means ' +
                'nothing fired on what could be seen.',
        );
    }

    parts.push(
        `${recordsSimulated} of ${invocations.length} recorded invocation(s) were fully simulated` +
            (indeterminate ? `; ${indeterminate} outcome(s) are indeterminate.` : '.'),
    );

    if (kind === 'corporatePolicy' && signed === false) {
        parts.push(
            'This candidate is unsigned. Simulating it establishes nothing about whether it would be ' +
                'accepted for enforcement, which requires a valid organisation signature.',
        );
    }

    return parts.join(' ');
}

/**
 * Run every ruleset a candidate touches, in one call.
 *
 * `candidate.rules` drives the corporate simulation; the two registers are read
 * from whatever is currently declared, because "what would change if I adopt
 * this register" is answered by installing it and re-running rather than by
 * passing a second candidate through a different door.
 */
export function simulatePolicy({ candidate = null, limit = 1000, identity = {} } = {}) {
    const results = {};

    if (candidate?.rules) {
        results.corporatePolicy = simulateCorporatePolicy({
            rules: candidate.rules,
            organization: candidate.organization ?? null,
            signed: candidate.signed === true,
            limit,
        });
    }

    results.protectedTargets = simulateProtectedTargets({ limit });
    results.autonomyPolicy = simulateAutonomyPolicy({ identity, limit });

    return results;
}

export const __simulatorInternals = { basisFor, worstBasis, LEDGER_PROVIDES, CAPABILITY };
