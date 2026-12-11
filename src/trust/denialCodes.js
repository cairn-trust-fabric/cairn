/**
 * src/trust/denialCodes.js
 * -------------------------
 * Which principal failed, said in one word.
 *
 * ADR-0018 §4. v3 B5 T3.
 *
 * ── WHY A CODE AND NOT JUST THE SENTENCE ────────────────────────────────────
 *
 * The gate already explains itself well: every refusal carries prose naming the
 * tool, the capability and usually the file the operator should look in. That
 * prose is for a person and it stays.
 *
 * What it cannot do is be *matched*. The remedies behind these codes are
 * unrelated to one another — grant the human a role, reinstall the agent with a
 * wider manifest, restructure a delegation chain, change corporate policy — and a
 * caller with one undifferentiated string has to guess among four unconnected
 * actions, or parse English. Both are what §4 exists to prevent.
 *
 * ── AND WHY THEY ARE PRODUCED WHERE THE REFUSAL IS DECIDED ─────────────────
 *
 * `src/gateway/mcp/inboundResult.js` already had codes, derived by matching the
 * *wording* of a refusal against string prefixes in a second file. That works
 * until somebody improves a message, at which point the classifier silently
 * stops recognising it and an external agent starts receiving refusals that look
 * like answers — the exact defect ADR-0019 §3 records. A code decided beside the
 * decision cannot drift from it, because there is nothing to drift from.
 *
 * ── SIX FROM THE ADR, AND ONE THIS BUILD ADDED ─────────────────────────────
 *
 * `AGENT_SCOPE_WITHHELD` is not in §4. It is here because B5 T2 created a
 * refusal §4 could not name: a scope that is *never grantable* is not a scope the
 * agent *failed to declare*, and the remedies are opposite. Declaring more fixes
 * the second and cannot fix the first — an operator sent to edit
 * `mcpInboundClients.json` for an `exec:host` refusal will add `exec:host`, watch
 * it be withheld again, and conclude the product is broken. Adding a code is a
 * decision, and this is it being made rather than an existing code being stretched.
 */

/**
 * The closed set. Every value is also the string that travels on the wire.
 *
 * **Not every member is emitted by this build.** `DELEGATION_DEPTH` and
 * `AGENT_UNVERIFIED` belong to ADR-0018 §2 and §5, which are not built —
 * `EMITTED_BY_GATE` below is the honest list, and `tests/composite_principal.test.js`
 * holds the two apart so this vocabulary cannot imply a control that does not
 * exist. A denial code nobody can produce is a claim.
 */
export const DENIAL = Object.freeze({
    /** The human lacks the capability or clearance. */
    OPERATOR_CLEARANCE: 'DENIAL_OPERATOR_CLEARANCE',
    /** The agent — package or gateway client — never declared what it needs. */
    AGENT_UNDECLARED_CAPABILITY: 'DENIAL_AGENT_UNDECLARED_CAPABILITY',
    /**
     * The agent asked for something no agent of its kind may hold.
     *
     * Beyond ADR-0018 §4, deliberately — see the header. Today this is
     * `exec:host` for an agent arriving through the MCP gateway (§3).
     */
    AGENT_SCOPE_WITHHELD: 'DENIAL_AGENT_SCOPE_WITHHELD',
    /** The delegation chain is deeper than some link permits. **Not built (§2).** */
    DELEGATION_DEPTH: 'DENIAL_DELEGATION_DEPTH',
    /** Manifest signature invalid, expired or revoked. **Not built (§1, §5).** */
    AGENT_UNVERIFIED: 'DENIAL_AGENT_UNVERIFIED',
    /** An enterprise rule refused it. */
    CORPORATE_POLICY: 'DENIAL_CORPORATE_POLICY',
    /** No rules were loaded, so nothing was checked and nothing is permitted (ADR-0016). */
    POLICY_EMPTY: 'DENIAL_POLICY_EMPTY',
    /**
     * The action names CAIRN's own control files: the vault that holds the policy,
     * identity, approvals and records governing the agent. Added 2.10.11
     * (src/trust/selfProtection.js). Not in ADR-0018 §4: no principal can be
     * granted it, so no other code's remedy fits.
     */
    SELF_PROTECTION: 'DENIAL_SELF_PROTECTION',
});

/**
 * The codes `authorizeAction()` can actually produce today.
 *
 * Kept beside the vocabulary rather than in a comment, because a comment saying
 * "not built" is exactly the thing this project has twice found to be false about
 * its own subject. A test drives this list against the gate.
 */
export const EMITTED_BY_GATE = Object.freeze([
    DENIAL.OPERATOR_CLEARANCE,
    DENIAL.AGENT_UNDECLARED_CAPABILITY,
    DENIAL.AGENT_SCOPE_WITHHELD,
    DENIAL.CORPORATE_POLICY,
    DENIAL.POLICY_EMPTY,
    DENIAL.SELF_PROTECTION,
]);

/** Which principal a code is about. The question §4 asks, answered as data. */
export const DENIAL_PRINCIPAL = Object.freeze({
    [DENIAL.OPERATOR_CLEARANCE]: 'operator',
    [DENIAL.AGENT_UNDECLARED_CAPABILITY]: 'agent',
    [DENIAL.AGENT_SCOPE_WITHHELD]: 'agent',
    [DENIAL.DELEGATION_DEPTH]: 'chain',
    [DENIAL.AGENT_UNVERIFIED]: 'agent',
    [DENIAL.CORPORATE_POLICY]: 'policy',
    [DENIAL.POLICY_EMPTY]: 'policy',
    [DENIAL.SELF_PROTECTION]: 'policy',
});

/**
 * The remedy, in one sentence, for the person who has just been refused.
 *
 * Here rather than at each refusal site so that the same code cannot suggest two
 * different fixes in two places — which is how an operator ends up trying both
 * and trusting neither.
 */
export const DENIAL_REMEDY = Object.freeze({
    [DENIAL.OPERATOR_CLEARANCE]:
        'Grant the principal the capability, in vault/principal.json or by running as a principal that holds it.',
    [DENIAL.AGENT_UNDECLARED_CAPABILITY]:
        'Declare the scope for this agent — vault/mcpInboundClients.json for a gateway client, or reinstall the package with a manifest that declares it.',
    [DENIAL.AGENT_SCOPE_WITHHELD]:
        'Nothing to declare: this scope is never granted to an agent of this kind. Run the action as the operator, or use the sandboxed route.',
    [DENIAL.DELEGATION_DEPTH]:
        'Shorten the delegation chain, or raise maxDelegationDepth in the manifests along it.',
    [DENIAL.AGENT_UNVERIFIED]:
        'Reinstall the agent from a publisher whose signature verifies, and check the manifest has not expired or been revoked.',
    [DENIAL.CORPORATE_POLICY]:
        'This is an organisational rule. It is changed by the party that signs the policy, not here.',
    [DENIAL.POLICY_EMPTY]:
        'Load a policy. An engine with no rules refuses everything by construction (ADR-0016) rather than permitting by default.',
    [DENIAL.SELF_PROTECTION]:
        'Nothing an agent can be granted: these files govern the agent itself. The operator can edit them directly, outside CAIRN.',
});

/**
 * Collect refusals as data alongside the prose the gate already produces.
 *
 * Deliberately additive: `reasons` keeps its exact shape and every existing
 * caller keeps working. A rewrite of the refusal path to be code-first would have
 * touched twenty sites in the one function this product cannot afford to get
 * wrong, to gain nothing the parallel list does not.
 */
export function createDenialLog() {
    const denials = [];
    return {
        denials,
        /**
         * Record a refusal. Returns the prose, so a call site can push it into
         * `reasons` in the same expression and the two cannot drift apart.
         */
        refuse(code, reason, { principal = null } = {}) {
            denials.push({
                code,
                principal: principal ?? DENIAL_PRINCIPAL[code] ?? 'unknown',
                reason,
                remedy: DENIAL_REMEDY[code] ?? null,
            });
            return reason;
        },
    };
}

/** The single most specific code in a set of denials, for a caller that wants one. */
export function primaryDenial(denials = []) {
    if (!denials.length) return null;
    // Order matters and is not arbitrary: a caller shown one code should see the
    // one whose remedy is theirs. An agent told CORPORATE_POLICY when it also
    // failed its own declaration will go to its administrator instead of fixing
    // the manifest it controls.
    const order = [
        // First: nothing can be declared or granted to get past it, so any other
        // code's remedy would send the caller somewhere that cannot help.
        DENIAL.SELF_PROTECTION,
        DENIAL.AGENT_SCOPE_WITHHELD,
        DENIAL.AGENT_UNVERIFIED,
        DENIAL.DELEGATION_DEPTH,
        DENIAL.AGENT_UNDECLARED_CAPABILITY,
        DENIAL.OPERATOR_CLEARANCE,
        DENIAL.CORPORATE_POLICY,
        DENIAL.POLICY_EMPTY,
    ];
    for (const code of order) {
        const hit = denials.find((d) => d.code === code);
        if (hit) return hit;
    }
    return denials[0];
}
