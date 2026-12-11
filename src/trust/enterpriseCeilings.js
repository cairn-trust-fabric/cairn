/**
 * src/trust/enterpriseCeilings.js
 * -------------------------------
 * The two corporate-policy rules whose enforcement is a CEILING rather than a
 * prohibition: `allowedModelBackings` and `maxInboundEgressDomains`.
 *
 * ── WHY THIS IS THE ENTERPRISE CONTROL AND RBAC IS NOT ──────────────────────
 *
 * v3's plan carried "RBAC that is enforced" as its highest-leverage item. On a
 * single-operator desktop that is close to theatre: the person who would be
 * assigned a role is the person who writes the file assigning it, and ADR-0021
 * already says so — *"an operator declaring their own role in their own vault is
 * still an operator declaring their own role."*
 *
 * The question an enterprise actually asks is not *"can Alice run this and Bob
 * not"* on one laptop. It is **"what may any CAIRN install in my organisation do
 * at all"** — how much may it spend, which models may back it, where may its
 * agents reach. Those are ceilings distributed by the organisation and binding on
 * the node, and CAIRN already had the machinery for exactly one of them
 * (`maxDailyCloudSpendUsd`). This adds the other two.
 *
 * ── THE PROPERTY THAT MAKES A CEILING A CONTROL ─────────────────────────────
 *
 * **The node cannot raise it.** An operator may choose anything inside the
 * ceiling and nothing outside it, and the corporate policy is signed
 * (`verifyCorporatePolicy`) so the ceiling cannot be edited locally without
 * breaking its signature. That is the whole difference between a policy and a
 * default.
 *
 * ── WHY AN EMPTY LIST MEANS UNRESTRICTED HERE, AND ONLY HERE ────────────────
 *
 * Everywhere else in this codebase absence is not a grant — `clientMayCall`,
 * `checkInboundEgress`, the default-deny gate. These two rules invert it, and the
 * inversion is deliberate rather than an oversight:
 *
 * A rule like `blockedCommands` ADDS prohibitions, so an empty list adding no
 * prohibitions is coherent. A CEILING with an empty list would mean an
 * organisation that signed a policy about spend had, by saying nothing about
 * models, forbidden every model on every node. The failure would present as a
 * broken product, the operator would delete the policy, and the org would lose the
 * rules it did care about.
 *
 * So: **say nothing, restrict nothing. Say `["*"]`, allow everything on purpose.**
 * Those are different statements and the policy can express both.
 */

/**
 * Does `value` match one of the patterns?
 *
 * `*` is a wildcard for a whole segment or a trailing remainder. Segments are
 * split on `:` because that is the backing format (`cloud:provider:model`), so
 * `cloud:anthropic:*` means "any Anthropic model" and cannot accidentally mean
 * "anything starting with those characters".
 */
export function matchesBackingPattern(value, pattern) {
    const v = String(value ?? '').toLowerCase();
    const p = String(pattern ?? '').toLowerCase();
    if (p === '*') return true;

    const vs = v.split(':');
    const ps = p.split(':');

    for (let i = 0; i < ps.length; i++) {
        if (ps[i] === '*') {
            // A trailing `*` absorbs the rest, so `cloud:anthropic:*` matches a
            // model name that itself contains a colon.
            if (i === ps.length - 1) return vs.length >= i;
            if (vs[i] === undefined) return false;
            continue;
        }
        if (vs[i] !== ps[i]) return false;
    }
    return vs.length === ps.length;
}

/**
 * May this pillar be backed by this value, under the organisation's ceiling?
 *
 * @returns {{allowed: boolean, reason: string|null, ceiling: string[]|null}}
 */
export function backingWithinCeiling(value, allowedModelBackings) {
    if (!Array.isArray(allowedModelBackings) || allowedModelBackings.length === 0) {
        // The organisation expressed no opinion. See the header.
        return { allowed: true, reason: null, ceiling: null };
    }
    const ok = allowedModelBackings.some((p) => matchesBackingPattern(value, p));
    if (ok) return { allowed: true, reason: null, ceiling: allowedModelBackings };

    return {
        allowed: false,
        ceiling: allowedModelBackings,
        reason:
            `"${value}" is outside the model backings your organisation permits ` +
            `(${allowedModelBackings.join(', ')}). This is a signed corporate policy, so it cannot be ` +
            `raised on this machine — ask whoever issues the policy.`,
    };
}

/**
 * Narrow a client's declared egress domains to the organisation's ceiling.
 *
 * The result is an INTERSECTION, never a replacement. A client that declared
 * `["github.com", "internal.example.com"]` under a ceiling of `["github.com"]`
 * keeps `github.com` and loses the other — it does not lose both, and it does not
 * gain the ceiling's entries it never asked for.
 *
 * @returns {{domains: string[], narrowed: boolean, ceiling: string[]|null}}
 */
export function narrowDomainsToCeiling(declared, ceiling) {
    const d = Array.isArray(declared) ? declared : [];
    if (!Array.isArray(ceiling) || ceiling.length === 0) {
        return { domains: d, narrowed: false, ceiling: null };
    }

    // An org ceiling of `*` permits anything, so the client's own declaration
    // stands unchanged — including its own `*` if it made one.
    if (ceiling.includes('*')) return { domains: d, narrowed: false, ceiling };

    // A client asking for `*` under a finite ceiling gets the ceiling, not
    // everything. Reading `*` as "whatever the org allows" is the only
    // interpretation that does not let a node opt out of the policy by asking
    // for more than the policy grants.
    if (d.includes('*')) return { domains: [...ceiling], narrowed: true, ceiling };

    const kept = d.filter((host) =>
        ceiling.some((c) => {
            const scope = String(c).toLowerCase().replace(/^\*\./, '');
            const h = String(host).toLowerCase().replace(/^\*\./, '');
            return h === scope || h.endsWith(`.${scope}`);
        }),
    );
    return { domains: kept, narrowed: kept.length !== d.length, ceiling };
}

/**
 * Read both ceilings from the loaded corporate policy.
 *
 * Fails OPEN on an unreadable policy — and that is not this module's decision to
 * make quietly, so it is stated: `loadCorporatePolicy` already classifies an
 * unreadable or unverified policy and `governanceGate` already refuses on it.
 * Duplicating that refusal here would mean an unsigned policy blocked model
 * assignment through a second, less legible path. One chokepoint decides whether
 * a policy is trustworthy; this only reads a trustworthy one.
 */
export async function loadCeilings() {
    try {
        const { loadCorporatePolicy } = await import('./policyManager.js');
        const policy = await loadCorporatePolicy();
        const rules = policy?.rules || {};
        return {
            allowedModelBackings: Array.isArray(rules.allowedModelBackings) ? rules.allowedModelBackings : [],
            maxInboundEgressDomains: Array.isArray(rules.maxInboundEgressDomains)
                ? rules.maxInboundEgressDomains
                : [],
            source: policy?.status ?? 'unknown',
        };
    } catch {
        return { allowedModelBackings: [], maxInboundEgressDomains: [], source: 'unavailable' };
    }
}
