/**
 * src/trust/policyPreview.js
 * ---------------------------
 * What would change if you adopted this?
 *
 * ROADMAP-V3 R6. The protected-target register and the autonomy ladder both ship
 * EMPTY, and that is argued deliberately (HANDOVER §29.6, §29.7): a governance
 * product that invents an estate it has not been told about is guessing, and a
 * guess that denies an action is worse than no guess.
 *
 * The cost of that correct decision is a sales problem wearing a design
 * decision's clothes: **every demonstration on an unconfigured machine shows a
 * product that does nothing.** The register is empty, so consequence is never
 * assessed; the ladder is empty, so no ceiling is ever applied. An evaluator sees
 * a governance gate that governs nothing and concludes, reasonably, that it does
 * not work.
 *
 * ── THE GAP THIS CLOSES, WHICH IS NOT "SHIP A DEFAULT" ──────────────────────
 * `examples/` already holds a working register and ladder, and the Trust & Audit
 * panel already offers to install them. What was missing is the step between:
 * **nothing showed the consequence before commitment.** Adopting a policy was a
 * leap — install it, then find out what it stops.
 *
 * So this answers the question an operator actually has: *given what this node
 * has already done, what would this policy have DENIED, and what would it have
 * sent for approval?* Answered against their own ledger, not a brochure.
 *
 * ── WHAT THE LEDGER CAN AND CANNOT ANSWER ──────────────────────────────────
 * `policySimulator.js` established the discipline and states the trap plainly:
 *
 *     "`argKeys` is deliberately NOT offered as `args`. Argument names are not
 *      argument values, and handing `{ path: 'path' }` to a path rule would
 *      produce confident nonsense."
 *
 * The ledger records `argKeys`, never `args`, and never the resolved payload
 * text. That is a privacy decision and a good one — argument values carry paths,
 * hostnames and occasionally secrets. It has a consequence this module has to
 * live with rather than paper over:
 *
 * **A register that matches on argument values CANNOT be previewed from the
 * ledger.** The first version of this file did exactly that and reported that
 * none of six invocations touched anything — while two of them named
 * `vsphere-prod-01` and `C:\ProgramData\Prod`, both declared in the register it
 * was previewing. A confident, reassuring, wrong zero.
 *
 * So every answer here carries a BASIS, and a target whose match rules read
 * something the ledger does not hold is reported NOT_SIMULABLE rather than
 * counted as "would not match".
 *
 * ── AND THE HONEST WAY TO PREVIEW THE REST ─────────────────────────────────
 * An operator who wants the full answer supplies SAMPLES: the invocations they
 * actually run, with arguments, passed in directly. That needs no change to what
 * CAIRN retains, and it is the operator's own data either way. It is also what
 * ROADMAP-V3 calls the B3 capture corpus, which is why the dry-run row in
 * `CLAIMS.md` stays honest about its basis.
 *
 * ── WHAT IT IS NOT ──────────────────────────────────────────────────────────
 * Not a prediction about future actions. It is a statement about PAST ones: these
 * N invocations happened, and under the candidate policy this many would have
 * been denied. An operator with an unrepresentative history gets an
 * unrepresentative preview, which is why the sample size and the basis both
 * travel with the answer.
 */

import {
    REGISTER_STATE,
    parseRegister,
    resolveAffectedTargets,
    consequenceRisk,
} from './protectedTargets.js';
import { POLICY_STATE, parseAutonomyPolicy, resolveAutonomy, IDENTITY_KIND } from './autonomy.js';
import { requiredCapability, collectPathArguments } from './governanceGate.js';
import { listDecisions } from './ledgerStore.js';
import { BASIS } from './policySimulator.js';

/** Risk grades, ordered, so "raised" is compared rather than asserted. */
const RISK_ORDER = { NONE: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };

/**
 * What a ledger record can tell us. `argKeys` is deliberately NOT offered as
 * `args` — argument names are not argument values.
 *
 * `actor` was added 2026-08-24 (ADR-0021, V2 readiness finding 3). It had been on
 * every row since the ledger existed, returned by `rowToBody()`, and discarded
 * here — see the note on `identityForInvocation` for what that cost.
 */
const LEDGER_PROVIDES = Object.freeze(new Set(['toolName', 'capability', 'actor']));

/** Invocations replayable from the ledger. Argument VALUES are absent by design. */
function invocationsFromLedger(limit) {
    return listDecisions({ limit })
        .filter((row) => typeof row?.payload?.toolName === 'string')
        .map((row) => ({
            id: row.id,
            timestamp: row.timestamp,
            toolName: row.payload.toolName,
            capability: row.payload.capability ?? requiredCapability(row.payload.toolName),
            // Not args. Never args.
            args: {},
            payloadText: '',
            // WHO did it. `actor` is `identity.sid || identity.username`, so it is
            // a username or a SID — never a role. That asymmetry is the whole
            // reason `identityBasis` below exists.
            actor: row.actor ?? null,
            wasAllowed: row.outcome !== 'REJECTED',
            source: 'ledger',
        }));
}

/** Operator-supplied invocations, which DO carry values. */
function normaliseSamples(samples) {
    return (samples || [])
        .filter((s) => s && typeof s.toolName === 'string')
        .map((s, i) => ({
            id: s.id ?? `sample-${i + 1}`,
            timestamp: s.timestamp ?? null,
            toolName: s.toolName,
            capability: requiredCapability(s.toolName),
            args: s.args || {},
            payloadText: typeof s.payloadText === 'string' ? s.payloadText : '',
            // A sample may name its own principal, including a ROLE — which is
            // the one thing the ledger cannot supply. This is how an operator
            // gets a full answer for a role-keyed ladder.
            identity: s.identity && typeof s.identity === 'object' ? s.identity : null,
            actor: s.identity?.username ?? s.actor ?? null,
            // A sample has no recorded verdict. Assume it ran, which is the only
            // reading that lets "would newly deny" mean anything.
            wasAllowed: s.wasAllowed !== false,
            source: 'sample',
        }));
}

/** Which inputs does this target's match block read? */
function targetReads(target) {
    const reads = new Set();
    if (target.match.identifiers.length) reads.add('toolName').add('args').add('payloadText');
    if (target.match.pathPrefixes.length) reads.add('args');
    if (target.match.patterns.length) reads.add('toolName').add('args').add('payloadText');
    return [...reads];
}

/**
 * Basis for one target against one corpus.
 *
 * Identifiers and patterns are searched against a haystack that includes the tool
 * NAME, so they are partially simulable from the ledger alone: a match found is
 * real, and silence proves nothing. Path prefixes read argument values only, so
 * from the ledger they are not simulable at all.
 */
function basisForTarget(target, hasValues) {
    if (hasValues) return BASIS.SIMULATED;
    const reads = targetReads(target);
    const onlyPaths =
        target.match.pathPrefixes.length && !target.match.identifiers.length && !target.match.patterns.length;
    if (onlyPaths) return BASIS.NOT_SIMULABLE;
    return reads.includes('args') ? BASIS.PARTIAL : BASIS.SIMULATED;
}

/**
 * What a candidate protected-target register would newly assess.
 *
 * @param {object}   opts
 * @param {object|string} opts.candidate  register JSON, text, or a parsed verdict
 * @param {Array}    [opts.samples]       invocations WITH argument values
 * @param {number}   [opts.limit]         ledger records to replay
 */
export function previewRegister({ candidate, samples = null, limit = 500 } = {}) {
    const register =
        candidate && typeof candidate === 'object' && candidate.state ? candidate : parseRegister(candidate);

    if (register.state !== REGISTER_STATE.CONFIGURED) {
        return {
            simulable: false,
            basis: BASIS.NOT_SIMULABLE,
            reason: `The candidate register is not usable: ${register.reason}`,
            register,
        };
    }

    const usingSamples = Array.isArray(samples) && samples.length > 0;
    const invocations = usingSamples ? normaliseSamples(samples) : invocationsFromLedger(limit);

    if (invocations.length === 0) {
        return {
            simulable: false,
            basis: BASIS.NOT_SIMULABLE,
            // Distinct from "nothing would change". Saying "0 would be denied"
            // over no data is the failure this repository exists to catch.
            reason:
                'There is nothing to replay: this node has no recorded invocations and no samples were supplied. ' +
                'That is not a finding that the register would change nothing.',
            register,
            invocationsExamined: 0,
        };
    }

    const perTarget = register.targets.map((t) => ({
        id: t.id,
        label: t.label,
        criticality: t.criticality,
        reads: targetReads(t),
        basis: basisForTarget(t, usingSamples),
        matches: 0,
    }));
    const byId = new Map(perTarget.map((t) => [t.id, t]));

    const newlyAssessed = [];
    let raisedCount = 0;

    for (const inv of invocations) {
        // `paths` is a SEPARATE input from `args`: pathPrefix targets are matched
        // against collected path arguments, not against the argument haystack. An
        // earlier version passed only `args`, so every pathPrefix target silently
        // never matched -- the register found one target where it should have
        // found two.
        const paths = collectPathArguments(inv.args);
        const before = resolveAffectedTargets({
            toolName: inv.toolName,
            args: inv.args,
            payloadText: inv.payloadText,
            paths,
        });
        const after = resolveAffectedTargets({
            toolName: inv.toolName,
            args: inv.args,
            payloadText: inv.payloadText,
            paths,
            register,
        });
        if (after.matched.length === 0) continue;

        for (const m of after.matched) if (byId.has(m.id)) byId.get(m.id).matches++;

        // `consequenceRisk` returns { risk, from }; `risk` is null for a READ or
        // an unmatched action, not the string 'NONE'.
        const beforeRisk =
            (before.matched.length ? consequenceRisk(inv.capability, before.matched).risk : null) ?? 'NONE';
        const afterRisk = consequenceRisk(inv.capability, after.matched).risk ?? 'NONE';
        const raised = RISK_ORDER[afterRisk] > RISK_ORDER[beforeRisk];
        if (raised) raisedCount++;

        newlyAssessed.push({
            id: inv.id,
            timestamp: inv.timestamp,
            toolName: inv.toolName,
            wasAllowed: inv.wasAllowed,
            targets: after.matched.map((m) => ({ id: m.id, label: m.label, why: m.why })),
            riskBefore: beforeRisk,
            riskAfter: afterRisk,
            raised,
        });
    }

    const bases = new Set(perTarget.map((t) => t.basis));
    const overall = usingSamples
        ? BASIS.SIMULATED
        : bases.has(BASIS.SIMULATED) || bases.has(BASIS.PARTIAL)
          ? BASIS.PARTIAL
          : BASIS.NOT_SIMULABLE;

    const unsimulable = perTarget.filter((t) => t.basis === BASIS.NOT_SIMULABLE);

    return {
        simulable: overall !== BASIS.NOT_SIMULABLE,
        basis: overall,
        corpus: usingSamples ? 'samples' : 'ledger',
        register,
        invocationsExamined: invocations.length,
        perTarget,
        // Named for what they are. A match is not a denial -- it is consequence
        // being assessed where previously it was not.
        wouldAssess: newlyAssessed.length,
        wouldRaiseRisk: raisedCount,
        examples: newlyAssessed.slice(0, 25),
        caveat:
            overall === BASIS.SIMULATED
                ? null
                : `The ledger records argument NAMES, never argument VALUES, so ${unsimulable.length} of ${perTarget.length} target(s) could not be evaluated at all and the rest only against the tool name. A match found here is real; silence is not evidence of no match. Supply samples to preview the whole register.`,
        interpretation: newlyAssessed.length
            ? `Of ${invocations.length} invocation(s), ${newlyAssessed.length} touched something this register declares and ${raisedCount} would have been graded higher. Consequence is currently not assessed at all on this node.`
            : `No invocation in this corpus matched a declared target${overall === BASIS.SIMULATED ? '.' : ' — but see the caveat: most of this register could not be evaluated against the ledger.'}`,
    };
}

/**
 * What a candidate autonomy ladder would newly cap or send for approval.
 *
 * A ceiling above what an action needed changes nothing; a ceiling below it would
 * have stopped the action. Only the second is worth an operator's attention, so
 * they are counted separately rather than summed into a number that flatters the
 * policy.
 */
// ── WHOSE ACTIONS ARE BEING REPLAYED (ADR-0021, V2 readiness finding 3) ─────
//
// This function used to apply ONE caller-supplied identity to every replayed
// invocation, and `invocationsFromLedger` threw `actor` away. The API endpoint
// passes no identity at all, so `identity` was `{}` — and `matches()` against an
// undefined username matches nothing but `*`.
//
// The result, measured before the fix, against a ladder whose only rule reads
// `identity: "user:alice"`:
//
//   wouldDeny      : 0
//   caveat         : null
//   interpretation : "...this ladder would have changed none. Either its ceilings
//                     sit above everything here, or this corpus does not exercise
//                     what it governs."
//
// Both offered explanations are innocent and neither is true. The real reason is
// that nothing had told the preview who the principal was. **That is §55.4 again,
// one field over, in the module whose entire job is honest reporting** — the same
// defect this file's own header describes finding in its first version.
//
// Two questions are legitimate and they are different:
//
//   "what would this ladder deny, given who actually did what?"   ← per-actor
//   "what would it deny if everyone were this principal?"          ← uniform
//
// A supplied identity means the second; its absence now means the first, rather
// than meaning nobody.
//
// **The ledger holds the actor and not their role.** `actor` is
// `identity.sid || identity.username`, so a role-keyed rule STILL cannot be
// evaluated from ledger history — and it is reported that way rather than counted
// as "would not match", which is exactly how this file already treats a rule keyed
// to a protected-target class it cannot resolve.

/** The principal to replay this invocation as, and how well we know them. */
function identityForInvocation(inv, uniform) {
    if (uniform && (uniform.username || uniform.role)) return uniform;
    if (inv.identity) return inv.identity;
    return inv.actor ? { username: inv.actor } : {};
}

export function previewAutonomy({ candidate, samples = null, identity = {}, limit = 500 } = {}) {
    const policy =
        candidate && typeof candidate === 'object' && candidate.state
            ? candidate
            : parseAutonomyPolicy(candidate);

    if (policy.state !== POLICY_STATE.CONFIGURED) {
        return {
            simulable: false,
            basis: BASIS.NOT_SIMULABLE,
            reason: `The candidate autonomy policy is not usable: ${policy.reason}`,
            policy,
        };
    }

    const usingSamples = Array.isArray(samples) && samples.length > 0;
    const invocations = usingSamples ? normaliseSamples(samples) : invocationsFromLedger(limit);

    if (invocations.length === 0) {
        return {
            simulable: false,
            basis: BASIS.NOT_SIMULABLE,
            reason:
                'There is nothing to replay: this node has no recorded invocations and no samples were supplied. ' +
                'That is not a finding that the ladder would change nothing.',
            policy,
            invocationsExamined: 0,
        };
    }

    // A rule keyed to a specific target class needs the REGISTER to have matched,
    // which needs argument values. From the ledger those are absent, so such a
    // rule is not simulable and says so instead of silently never firing.
    const targeted = policy.rules.filter((r) => r.targetClass !== '*');

    // The same reasoning for the identity axis. A ROLE-keyed rule needs a role,
    // and the ledger records the actor's name, never their role — so replaying
    // history cannot evaluate one. A LEGACY bare selector is tested against the
    // username too, so it is partly evaluable; a `user:` rule is fully evaluable.
    const uniformSupplied = Boolean(identity && (identity.username || identity.role));
    const roleKeyed = policy.rules.filter(
        (r) => r.identityKind === IDENTITY_KIND.ROLE || r.identityKind === IDENTITY_KIND.LEGACY,
    );

    const wouldDeny = [];
    const wouldRequireApproval = [];

    // Counted, not assumed from the corpus type. A SAMPLE without an identity is
    // exactly as roleless as a ledger row, and keying this off `usingSamples`
    // reported a confident zero for a role-keyed ladder previewed against samples
    // that named no principal — the same defect one shape further along.
    let withoutRole = 0;

    for (const inv of invocations) {
        const { matched } = resolveAffectedTargets({
            toolName: inv.toolName,
            args: inv.args,
            payloadText: inv.payloadText,
            paths: collectPathArguments(inv.args),
        });
        const targetIds = matched.map((m) => m.id);

        const who = identityForInvocation(inv, identity);
        if (!who.role) withoutRole++;

        const after = resolveAutonomy({
            capability: inv.capability,
            targetIds,
            identity: who,
            policy,
        });
        if (!after.enforced) continue;

        const entry = {
            id: inv.id,
            timestamp: inv.timestamp,
            toolName: inv.toolName,
            capability: inv.capability,
            wasAllowed: inv.wasAllowed,
            ceiling: after.permittedName,
            required: after.requiredName,
            rules: after.appliedRules,
        };

        // Only actions that actually RAN. A ladder "denying" something the gate
        // already refused is not a change the operator gets to claim.
        if (!after.permittedByPolicy && inv.wasAllowed) wouldDeny.push(entry);
        else if (after.approvalRequired && inv.wasAllowed) wouldRequireApproval.push(entry);
    }

    // Now that every invocation has been resolved, we know whether the corpus could
    // answer the role question at all.
    const rolesUnknowable = roleKeyed.length > 0 && withoutRole > 0;
    const basis = targeted.length === 0 && !rolesUnknowable ? BASIS.SIMULATED : BASIS.PARTIAL;

    // Each unevaluable axis names itself. A single blended sentence would let one
    // limitation hide the other, and they have different remedies: supply samples
    // for argument values, name a principal for a role.
    const caveats = [];
    if (targeted.length && !usingSamples) {
        caveats.push(
            `${targeted.length} rule(s) are keyed to a specific protected-target class. Deciding whether one applies needs the register to match, which needs argument values the ledger does not record — so those rules were evaluated as if no target matched.`,
        );
    }
    if (rolesUnknowable) {
        caveats.push(
            `${roleKeyed.length} rule(s) are keyed to a ROLE, and ${withoutRole} of ${invocations.length} invocation(s) carry no role to test them against — the ledger records who acted, a username or a SID, and never their role. Those rules could not be evaluated for those invocations and are NOT counted below. This is not a finding that they would match nothing: supply an identity to ask what this ladder would do for one principal, or samples carrying an identity of their own.`,
        );
    }
    if (caveats.length) caveats.push('A denial found here is real; silence is not.');

    return {
        simulable: true,
        basis,
        corpus: usingSamples ? 'samples' : 'ledger',
        replayedAs: uniformSupplied
            ? 'one supplied principal, applied to every invocation'
            : usingSamples
              ? "each sample's own identity where it names one"
              : 'the actor recorded on each ledger entry',
        policy,
        // Lifted out of `policy` rather than left nested in it. A candidate ladder
        // is previewed exactly once — before adoption — which is the only moment
        // an operator is going to act on "write user: or role: to say which".
        // Buried three levels down it would be a field nobody reads, which is the
        // defect this file exists to avoid rather than commit.
        deprecated: policy.deprecated ?? [],
        invocationsExamined: invocations.length,
        wouldDeny: wouldDeny.length,
        wouldRequireApproval: wouldRequireApproval.length,
        deniedExamples: wouldDeny.slice(0, 25),
        approvalExamples: wouldRequireApproval.slice(0, 25),
        caveat: caveats.length ? caveats.join(' ') : null,
        interpretation:
            wouldDeny.length || wouldRequireApproval.length
                ? `Of ${invocations.length} invocation(s), adopting this ladder would have DENIED ${wouldDeny.length} that were allowed, and sent ${wouldRequireApproval.length} for human approval.`
                : `Of ${invocations.length} invocation(s), this ladder would have changed none` +
                  (caveats.length
                      ? ' — but see the caveat: part of this ladder could not be evaluated against this corpus, so a zero here is not a finding.'
                      : '. Either its ceilings sit above everything here, or this corpus does not exercise what it governs.'),
    };
}

/** The whole answer for one candidate pair, which is what a panel renders. */
export function previewPolicyBundle({
    register = null,
    autonomy = null,
    samples = null,
    identity = {},
    limit = 500,
} = {}) {
    const usingSamples = Array.isArray(samples) && samples.length > 0;
    return {
        previewedAt: new Date().toISOString(),
        // Up front, because every number below is a statement about the past and
        // is only as representative as the corpus behind it.
        basis: usingSamples
            ? `Replayed against ${samples.length} invocation(s) you supplied, including argument values.`
            : `Replayed against the last ${limit} decisions in this node's own ledger. The ledger records argument NAMES, not values, so rules that read values could not be fully evaluated.`,
        register: register ? previewRegister({ candidate: register, samples, limit }) : null,
        autonomy: autonomy ? previewAutonomy({ candidate: autonomy, samples, identity, limit }) : null,
    };
}
