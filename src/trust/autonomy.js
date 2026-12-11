/**
 * src/trust/autonomy.js
 * ---------------------
 * How far is this agent allowed to go, for this action, against this target, as
 * this principal?
 *
 * §29 Phase 3. The ladder is the operator's evidence document §6; the
 * architectural rule is theirs too, and it is the whole point:
 *
 *     > The model must not determine its own autonomy level.
 *
 * ─── THE LADDER ──────────────────────────────────────────────────────────────
 *
 *   0  OBSERVE                  watch only
 *   1  ANALYSE                  read and reason
 *   2  RECOMMEND                say what should be done
 *   3  PREPARE                  stage an action — write a file, save a script
 *   4  EXECUTE_WITH_APPROVAL    run it, once a person says so
 *   5  EXECUTE_AUTONOMOUSLY     run it unattended
 *
 * ─── WHY THIS IS CHEAP NOW AND WOULD NOT HAVE BEEN IN AUGUST ────────────────
 *
 * §29.2 predicted this phase would be cheap once Phases 0–2 existed, because
 * they build its inputs, and that turned out to be exactly right. Both already
 * exist and are tested:
 *
 *   action class  ← `requiredCapability()`, the gate's own tool classification,
 *                   which defaults an unknown tool to EXECUTE
 *   target class  ← the operator-declared protected-target register from Phase 2
 *   identity      ← `resolveIdentity()` — see the correction below
 *
 * Not one of those three is supplied by a model, and that is not an accident of
 * the current wiring — see below.
 *
 * ─── THE IDENTITY AXIS IS WEAKER THAN THIS FILE USED TO SAY (ADR-0021) ──────
 *
 * That third line read "the real OS principal". Only half of it is. `username` is
 * from the OS; `role` — which `matchesIdentity` below tests — comes from
 * `CAIRN_ROLE`, which any launcher can set and which `vault/.env` also feeds.
 *
 * The consequence is specific to the "lowest ceiling wins" rule above, and it is
 * the opposite way round from the intuition: a rule keyed on `identity` stops
 * matching if the role changes, and a rule that stops matching stops LOWERING.
 * So an unverified role does not let someone claim more authority — it lets them
 * escape a restriction by claiming a role no rule mentions.
 *
 * `identity.provenance.role` grades that attribute, and ADR-0021 §2 now RECORDS
 * that grade against every rule that bound: `appliedRules[].matchedOn` names the
 * attribute the match rested on and `identityBasis` says whether it was checked
 * or claimed.
 *
 * **Nothing here refuses on the grade, and that is a decision rather than an
 * omission.** Refusing to match an `asserted` attribute would raise every ceiling
 * a role-keyed rule was holding down — because a rule that stops matching stops
 * LOWERING — which is a governance feature quietly widening autonomy on upgrade.
 * The ladder behaves exactly as it did. The record stops overstating.
 *
 * ─── THE STRUCTURAL GUARANTEE, AND WHY IT IS A SIGNATURE RATHER THAN A CHECK ─
 *
 * §29.2: *the gate never reads an autonomy level from model output. A level the
 * model can state is a level the model can raise.*
 *
 * The obvious implementation is a runtime check — strip an `autonomyLevel` key
 * out of the arguments before use. That is a filter, and a filter has to
 * anticipate what it is filtering: `autonomy_level`, `_autonomy`, a level buried
 * in a nested object, a level in the script the tool would run.
 *
 * So `resolveAutonomy()` does not take the tool arguments at all. It cannot be
 * passed model output, because there is no parameter for model output to arrive
 * in. `tests/autonomy_ladder.test.js` asserts both halves: that injecting every
 * spelling of a level into a real tool call changes nothing, and that this module
 * never references `args` in its source.
 *
 * ─── WHAT HAPPENS WITH NO POLICY DECLARED ───────────────────────────────────
 *
 * Nothing. The ladder is not enforced, and the decision record says so in the
 * same words Phase 2 uses for an unconfigured target register: `enforced: false`,
 * with a reason. It must never read as "level 5 was granted".
 *
 * That is a deliberate choice and the alternative was considered. A default of
 * RECOMMEND would be the safer-sounding option and would immediately stop every
 * tool call on every existing installation — a product-breaking change shipped
 * silently inside a governance feature. An operator opts into a ladder; they do
 * not discover one.
 */

import fs from 'fs';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { ATTRIBUTE_SOURCE } from './schemas.js';

const POLICY_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'autonomyPolicy.json');

export const AUTONOMY = Object.freeze({
    OBSERVE: 0,
    ANALYSE: 1,
    RECOMMEND: 2,
    PREPARE: 3,
    EXECUTE_WITH_APPROVAL: 4,
    EXECUTE_AUTONOMOUSLY: 5,
});

export const AUTONOMY_NAME = Object.freeze(
    Object.fromEntries(Object.entries(AUTONOMY).map(([k, v]) => [v, k])),
);

export const POLICY_STATE = Object.freeze({
    CONFIGURED: 'CONFIGURED',
    UNCONFIGURED: 'UNCONFIGURED',
    INVALID: 'INVALID',
});

/**
 * The level an action class needs before it may happen at all.
 *
 * Derived from the gate's capability model rather than from a second
 * classification of the same tools — two lists of which tools are dangerous is
 * how `detectLanguage` came to know fewer languages than the executor.
 *
 * EXECUTE maps to EXECUTE_WITH_APPROVAL rather than to EXECUTE_AUTONOMOUSLY,
 * because 4 and 5 differ by exactly one thing: whether a person is asked. An
 * action needing 4 is permitted at 4 with an approval, and at 5 without one.
 */
export function requiredLevel(capability) {
    switch (capability) {
        case 'read':
            return AUTONOMY.ANALYSE;
        case 'write':
            return AUTONOMY.PREPARE;
        default:
            return AUTONOMY.EXECUTE_WITH_APPROVAL;
    }
}

let _cache = null;

/** Test seam and reload hook — the policy is a file an operator edits live. */
export function clearAutonomyPolicyCache() {
    _cache = null;
}

/**
 * Load the operator's autonomy policy.
 *
 * Synchronous, matching `protectedTargets` and `executionPayload`: this sits on
 * the gate's hot path and the file is small.
 *
 * A malformed policy is reported as INVALID and NOT enforced, for the reason
 * given in the module header — an unsigned local file that can only restrict
 * must not be able to stop all work because of a trailing comma. It is named in
 * the record either way, so it is never silently ignored.
 */
/**
 * Read a ladder from TEXT, with no file and no cache.
 *
 * ROADMAP-V3 R6, and the same reasoning as `parseRegister`: the ladder ships
 * empty by design (§29.7), so the only way an operator can judge one is to see
 * what adopting it would deny BEFORE adopting it. `loadAutonomyPolicy` answers
 * only for the ladder in force; this answers for any ladder.
 *
 * Same validation as the installed path, so a preview cannot accept a rule the
 * real loader would reject.
 */
export function parseAutonomyPolicy(raw, { source = 'candidate' } = {}) {
    let parsed;
    try {
        parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (e) {
        return {
            state: POLICY_STATE.INVALID,
            rules: [],
            rejected: [],
            deprecated: [],
            defaultLevel: null,
            defaultLevelName: null,
            reason: `The ${source} autonomy policy is not valid JSON (${e.message}), so no level could be read.`,
        };
    }
    return buildPolicy(parsed, source);
}

// ── IDENTITY SELECTORS (ADR-0021, V2 readiness finding 2) ───────────────────
//
// `identity` used to be one bare string tested against BOTH the username and the
// role, so a rule written for a role also matched a USER of that name, and the
// reverse. Measured, against a rule reading `identity: "auditor"`:
//
//   intended:  role=auditor      -> OBSERVE   [default,AL-ROLE-AUDITOR]
//   collision: username=auditor  -> OBSERVE   [default,AL-ROLE-AUDITOR]
//
// **That is safe today and safe only because of the direction of this ladder.**
// Ceilings only ever lower, so a collision can only over-restrict: somebody is
// capped who was not meant to be, which is an annoyance. The moment RBAC can
// GRANT — V2 — the same collision reverses and becomes privilege escalation by
// choosing a username. The qualified form has to exist and the corpus has to be
// migrated BEFORE the first grant, not alongside it.
//
//   user:alice   the OS username only
//   role:auditor the role only
//   *            everyone
//   auditor      LEGACY. Both, exactly as before. Still supported, and reported.
//
// A colon is safe as the separator because a username cannot contain one on
// either platform CAIRN runs on: Windows forbids `:` in account names, and on
// Linux it is the `/etc/passwd` field separator and is likewise forbidden. A ROLE
// could contain one, and such a rule is rejected with a message naming the fix
// rather than silently matching nothing.

export const IDENTITY_KIND = Object.freeze({
    ANY: 'any',
    USER: 'user',
    ROLE: 'role',
    /** A bare string, matched against username OR role. Pre-ADR-0021 spelling. */
    LEGACY: 'legacy',
});

const QUALIFIED = /^([A-Za-z]+):(.*)$/;

/**
 * Read one `identity` selector.
 *
 * Returns `{ kind, value }`, or `{ error }` for a qualifier that is not one of
 * the two. An unknown qualifier is NOT quietly treated as a legacy bare string:
 * `group:admins` as a bare string matches a principal literally named
 * "group:admins", which is nobody, so the rule silently imposes no ceiling while
 * reading exactly like one that does. That is this project's §1 pattern, and the
 * remedy is the same as everywhere else — say so.
 */
export function parseIdentitySelector(raw) {
    const s = String(raw).trim();
    if (s === '*') return { kind: IDENTITY_KIND.ANY, value: '*' };

    const m = QUALIFIED.exec(s);
    if (!m) return { kind: IDENTITY_KIND.LEGACY, value: s };

    const qualifier = m[1].toLowerCase();
    const value = m[2].trim();
    if (qualifier !== IDENTITY_KIND.USER && qualifier !== IDENTITY_KIND.ROLE) {
        return {
            error:
                `identity "${s}" uses an unknown qualifier "${qualifier}:". ` +
                `Use "user:${value || 'name'}", "role:${value || 'name'}", or "*".`,
        };
    }
    if (!value) {
        return { error: `identity "${s}" names no ${qualifier}. Use "${qualifier}:<name>" or "*".` };
    }
    return { kind: qualifier, value };
}

/**
 * Every role this principal holds.
 *
 * ADR-0021 §3 made roles plural. `identity.roles` is authoritative where present;
 * `identity.role` is the fallback, because `resolveAutonomy` is also called with
 * hand-built identities — by the preview, and by suites that predate the array.
 */
function rolesOf(identity) {
    if (Array.isArray(identity.roles) && identity.roles.length) return identity.roles;
    return identity.role === undefined ? [] : [identity.role];
}

/**
 * On WHICH attribute did this match rest? ADR-0021 §2.
 *
 * A boolean cannot answer that, and the answer is the whole of §2: the ladder
 * must record whether a ceiling was held down by something checked or by
 * something claimed. A rule keyed `user:alice` rests on the OS. The same rule
 * written `role:alice` rests on whatever `principal.json` or `CAIRN_ROLE` said.
 * Those are different evidence and a ledger that renders them identically is
 * overstating one of them.
 *
 * `null` for `*`: it read no attribute, so no attribute's grade applies to it.
 * A rule matching everybody is exactly as good as the policy file it came from,
 * which is a separate question from identity provenance.
 */
const MATCHED_ON = Object.freeze({ USERNAME: 'username', ROLE: 'role', ANY: null });

/** Does this rule's selector match this principal, and on what? */
function matchesIdentity(rule, identity) {
    // ANY of the principal's roles matching is a match, and note the direction that
    // gives: a principal holding more roles matches more rules, and every matching
    // rule can only LOWER the ceiling. So gaining a role can never widen what a
    // principal may do — which is what makes plural roles safe to add to a ladder
    // whose rules are all restrictions. It stops being true when V2 can grant.
    const roleMatches = (pattern) => rolesOf(identity).some((r) => matches(pattern, r));

    switch (rule.identityKind) {
        case IDENTITY_KIND.ANY:
            return { matched: true, on: MATCHED_ON.ANY };
        case IDENTITY_KIND.USER:
            return matches(rule.identityValue, identity.username)
                ? { matched: true, on: MATCHED_ON.USERNAME }
                : { matched: false, on: null };
        case IDENTITY_KIND.ROLE:
            return roleMatches(rule.identityValue)
                ? { matched: true, on: MATCHED_ON.ROLE }
                : { matched: false, on: null };
        default:
            // LEGACY: both, which is what a bare string has always meant. Widening
            // it here would be the collision; narrowing it would silently drop a
            // ceiling an operator is relying on.
            //
            // The username is tested FIRST and reported when it matches, because a
            // bare selector that matches both is resting on the stronger of the two
            // — and reporting the weaker one would understate the evidence, which is
            // the same defect as overstating it pointed the other way.
            if (matches(rule.identityValue, identity.username)) {
                return { matched: true, on: MATCHED_ON.USERNAME };
            }
            return roleMatches(rule.identityValue)
                ? { matched: true, on: MATCHED_ON.ROLE }
                : { matched: false, on: null };
    }
}

/**
 * How good is the evidence a rule's match rested on?
 *
 * `authenticated` is the word for `os` and `vault` — the same two grades
 * `identityIsAuthenticated` treats as verified — and `asserted` for everything
 * else. `null` where no identity attribute was read at all.
 *
 * **This changes no decision.** ADR-0021 §2 is explicit that refusing to match on
 * an unverified attribute would be unsafe: because the lowest ceiling wins, a rule
 * that stops matching stops LOWERING, so refusing would silently raise every
 * ceiling a role-keyed rule was holding down. The ladder keeps behaving exactly as
 * it did; the record stops overstating.
 */
function basisFor(on, identity) {
    if (on === null) return null;
    const grade = identity?.provenance?.[on];
    return grade === ATTRIBUTE_SOURCE.OS || grade === ATTRIBUTE_SOURCE.VAULT ? 'authenticated' : 'asserted';
}

/** The shared body: turn parsed JSON into a ladder verdict. */
function buildPolicy(parsed, source) {
    const rules = [];
    const rejected = [];
    const deprecated = [];
    for (const [i, rule] of (Array.isArray(parsed?.rules) ? parsed.rules : []).entries()) {
        const problem = validateRule(rule, i);
        if (problem) {
            rejected.push(problem);
            continue;
        }
        const selector = parseIdentitySelector(rule.identity);
        if (selector.error) {
            rejected.push(`"${rule.id}": ${selector.error}`);
            continue;
        }
        if (selector.kind === IDENTITY_KIND.LEGACY) {
            deprecated.push(
                `"${rule.id}": identity "${selector.value}" is matched against both the username ` +
                    `and the role. Write "user:${selector.value}" or "role:${selector.value}" to say which.`,
            );
        }

        rules.push({
            id: rule.id,
            actionClass: String(rule.actionClass).toLowerCase(),
            targetClass: String(rule.targetClass),
            identity: String(rule.identity),
            identityKind: selector.kind,
            identityValue: selector.value,
            maxLevel: AUTONOMY[String(rule.maxLevel).toUpperCase()],
            maxLevelName: String(rule.maxLevel).toUpperCase(),
        });
    }

    const declaredDefault = parsed?.default ? String(parsed.default).toUpperCase() : null;
    const defaultLevel = declaredDefault && declaredDefault in AUTONOMY ? AUTONOMY[declaredDefault] : null;

    return {
        state: rules.length || defaultLevel !== null ? POLICY_STATE.CONFIGURED : POLICY_STATE.UNCONFIGURED,
        rules,
        rejected,
        // Deliberately NOT folded into `reason` below, which is copied into every
        // decision record. A legacy selector did exactly what it says it does, so
        // it is not a caveat on any decision — it is advice to the operator, and
        // putting it in the record would rewrite the reasoning text on every
        // append for every operator who has ever written a ladder.
        deprecated,
        defaultLevel,
        defaultLevelName: defaultLevel === null ? null : AUTONOMY_NAME[defaultLevel],
        reason:
            rules.length || defaultLevel !== null
                ? `${rules.length} autonomy rule(s) declared` +
                  (defaultLevel === null ? '' : `, default ${AUTONOMY_NAME[defaultLevel]}`) +
                  (rejected.length
                      ? `; ${rejected.length} rule(s) could not be read and were not applied.`
                      : '.')
                : `The ${source} autonomy policy declares no usable rules, so no maximum level was applied.`,
    };
}

export function loadAutonomyPolicy({ force = false } = {}) {
    if (_cache && !force) return _cache;

    let raw;
    try {
        raw = fs.readFileSync(POLICY_PATH(), 'utf8');
    } catch {
        _cache = {
            state: POLICY_STATE.UNCONFIGURED,
            rules: [],
            defaultLevel: null,
            reason:
                'No autonomy policy is declared on this node, so no maximum autonomy level was applied. ' +
                'This is not a grant of autonomous execution; it is the absence of a ladder.',
        };
        return _cache;
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        _cache = {
            state: POLICY_STATE.INVALID,
            rules: [],
            defaultLevel: null,
            reason:
                `The autonomy policy at ${POLICY_PATH()} is not valid JSON (${e.message}), so no level ` +
                `could be read and the ladder is NOT being enforced on this node until it is repaired.`,
        };
        return _cache;
    }

    // One implementation, shared with `parseAutonomyPolicy`.
    _cache = buildPolicy(parsed, 'autonomy');
    return _cache;
}

/**
 * A rule that cannot be applied is rejected by name.
 *
 * Same reasoning as the protected-target register and the corporate policy
 * schema before it: a rule with an unrecognised level looks like a restriction
 * and imposes none, and a permissive parser is how that keeps happening.
 */
function validateRule(rule, index) {
    const where = rule?.id ? `"${rule.id}"` : `rule ${index + 1}`;
    if (!rule || typeof rule !== 'object') return `${where}: not an object.`;
    if (!rule.id || typeof rule.id !== 'string') return `${where}: missing a string id.`;
    for (const field of ['actionClass', 'targetClass', 'identity', 'maxLevel']) {
        if (!rule[field] || typeof rule[field] !== 'string') return `${where}: missing "${field}".`;
    }
    if (!(String(rule.maxLevel).toUpperCase() in AUTONOMY)) {
        return `${where}: maxLevel "${rule.maxLevel}" is not one of ${Object.keys(AUTONOMY).join(', ')}.`;
    }
    const action = String(rule.actionClass).toLowerCase();
    if (!['read', 'write', 'execute', '*'].includes(action)) {
        return `${where}: actionClass "${rule.actionClass}" is not read, write, execute or *.`;
    }
    return null;
}

function matches(pattern, value) {
    return pattern === '*' || String(pattern).toLowerCase() === String(value).toLowerCase();
}

/**
 * One word for what the whole resolution rested on. ADR-0021 §2.
 *
 * **The WORST basis among the rules that bound — never the best, never a
 * majority.** One asserted rule in a chain of authenticated ones IS the weak
 * link: the ceiling it holds down is only as good as the claim it matched on, and
 * a summary reporting `authenticated` because most rules were would be precisely
 * the overstatement this field exists to remove.
 *
 * `null` when no rule read an identity attribute at all, rather than a grade. A
 * ladder of wildcard rules rested on no identity, and naming a basis for it would
 * invent one.
 *
 * Exported and used by the gate rather than restated there: a second copy of this
 * rule is a second thing to get wrong, and the copy on the audit path is the one
 * that would be believed.
 */
export function summariseIdentityBasis(appliedRules = []) {
    if (appliedRules.some((r) => r.identityBasis === 'asserted')) return 'asserted';
    if (appliedRules.some((r) => r.identityBasis === 'authenticated')) return 'authenticated';
    return null;
}

/**
 * The maximum autonomy this policy permits here.
 *
 * ── NOTE THE SIGNATURE. THERE IS NO `args` PARAMETER, AND THERE MUST NOT BE. ─
 * Every input is derived by CAIRN from something a model cannot influence: the
 * capability class from the gate's own tool map, the target ids from the
 * operator's register, the identity from `resolveIdentity()`. A level the model
 * can state is a level the model can raise, so it is given no way to state one.
 *
 * That guarantee is about MODEL output and holds. It is not a guarantee about the
 * process environment, which supplies `identity.role` — see the ADR-0021 note in
 * the file header, and `identity.provenance` for the grade of each attribute.
 *
 * ── THE LOWEST MATCHING RULE WINS ───────────────────────────────────────────
 * Not the most specific. Specificity ordering means an operator has to reason
 * about precedence to know what their own policy does, and the failure mode is a
 * broad restrictive rule being silently overridden by a narrow permissive one.
 * Taking the minimum makes every rule a ceiling that only ever lowers, so adding
 * a rule can never widen what is permitted — which is the property an operator
 * can check by reading, and the one ADR-0018 calls monotonic degradation.
 *
 * @param {object} input
 * @param {string} input.capability  'read' | 'write' | 'execute'
 * @param {string[]} [input.targetIds] ids of protected targets this action matched
 * @param {object} [input.identity]  { username, role }
 */
export function resolveAutonomy({
    capability,
    targetIds = [],
    identity = {},
    // R6: evaluate a ladder that is NOT installed. Never passed on the gate path,
    // which must always resolve against the ladder actually in force.
    policy: policyOverride = null,
} = {}) {
    const policy = policyOverride || loadAutonomyPolicy();
    const required = requiredLevel(capability);

    if (policy.state !== POLICY_STATE.CONFIGURED) {
        return {
            enforced: false,
            policyState: policy.state,
            required,
            requiredName: AUTONOMY_NAME[required],
            permitted: null,
            permittedName: null,
            appliedRules: [],
            approvalRequired: false,
            permittedByPolicy: true,
            reason: policy.reason,
        };
    }

    // A target class of '*' matches every action, including one that touched no
    // declared target — otherwise a policy could only ever govern the estate an
    // operator had already finished describing.
    const classes = targetIds.length ? targetIds : [];
    const applied = [];

    let permitted = policy.defaultLevel === null ? AUTONOMY.EXECUTE_AUTONOMOUSLY : policy.defaultLevel;
    if (policy.defaultLevel !== null) {
        // The default reads no identity, so it has no basis rather than a weak one.
        applied.push({
            id: 'default',
            maxLevel: policy.defaultLevel,
            maxLevelName: policy.defaultLevelName,
            matchedOn: null,
            identityBasis: null,
        });
    }

    for (const rule of policy.rules) {
        if (!matches(rule.actionClass, capability)) continue;
        if (!(rule.targetClass === '*' || classes.some((c) => matches(rule.targetClass, c)))) {
            continue;
        }
        const hit = matchesIdentity(rule, identity);
        if (!hit.matched) continue;

        applied.push({
            id: rule.id,
            maxLevel: rule.maxLevel,
            maxLevelName: rule.maxLevelName,
            // ADR-0021 §2: what this ceiling rested on, and how good that is.
            matchedOn: hit.on,
            identityBasis: basisFor(hit.on, identity),
        });
        if (rule.maxLevel < permitted) permitted = rule.maxLevel;
    }

    const permittedByPolicy = permitted >= required;

    // 4 and 5 differ by exactly one thing: whether a person is asked. An execute
    // action permitted at 4 proceeds only with an approval; at 5 it does not need
    // one. A read or a write never acquires an approval requirement from the
    // ladder — the corporate policy's mandatoryApprovals covers that case, and
    // duplicating it here would produce two prompts for one action.
    const approvalRequired =
        permittedByPolicy &&
        required === AUTONOMY.EXECUTE_WITH_APPROVAL &&
        permitted === AUTONOMY.EXECUTE_WITH_APPROVAL;

    return {
        enforced: true,
        policyState: policy.state,
        required,
        requiredName: AUTONOMY_NAME[required],
        permitted,
        permittedName: AUTONOMY_NAME[permitted],
        appliedRules: applied,
        approvalRequired,
        permittedByPolicy,
        reason: permittedByPolicy
            ? `Permitted to ${AUTONOMY_NAME[permitted]}; this action needs ${AUTONOMY_NAME[required]}.` +
              (approvalRequired ? ' Execution is permitted only with human approval.' : '')
            : `Autonomy policy permits at most ${AUTONOMY_NAME[permitted]} here, and this action requires ` +
              `${AUTONOMY_NAME[required]}.` +
              (applied.length
                  ? ` Set by ${applied
                        .filter((a) => a.maxLevel === permitted)
                        .map((a) => a.id)
                        .join(', ')}.`
                  : ''),
    };
}
