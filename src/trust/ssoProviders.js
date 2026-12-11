/**
 * src/trust/ssoProviders.js
 * -------------------------
 * v3 B4 — turning a verified ID token into a CAIRN principal, per provider.
 *
 * ── WHY PROVIDERS NEED PROFILES AT ALL ──────────────────────────────────────
 *
 * OIDC standardises the envelope, not the contents. Every provider spells the
 * same three facts differently, and a "generic" mapper is a mapper that is wrong
 * for everyone:
 *
 *   who              Entra: `preferred_username` / `oid`
 *                    Google: `email` / `sub`
 *                    Cognito: `cognito:username` / `sub`
 *   what groups      Entra: `groups` (object ids) or `roles` (app roles)
 *                    Google: no group claim at all without Directory API
 *                    Cognito: `cognito:groups`
 *   which tenant     Entra: `tid`, and the issuer contains it
 *                    Google: `hd` for a Workspace domain
 *                    Cognito: the user-pool id in the issuer
 *
 * ── THE HONEST STATEMENT, WHICH BELONGS AT THE TOP ──────────────────────────
 *
 * **None of these profiles has ever been run against the real provider.** They
 * are written from published documentation and exercised against mock issuers in
 * `tests/sso_verifier.test.js`, which mint tokens with the claim shapes described
 * below and real signatures.
 *
 * That makes the cryptography and the mapping genuinely tested and the CLAIM
 * SHAPES an educated guess. A provider that renames a claim, or a tenant
 * configured to omit `groups`, would break the mapping and not the verification.
 * `docs/CLAIMS.md` carries this as **Partial** in those words.
 *
 * The failure mode is also worth stating because it is the safe one: an unmapped
 * role yields NO role, which grades as absent — never as a role the token did not
 * carry.
 */

import { ATTRIBUTE_SOURCE } from './schemas.js';

/**
 * How a provider spells the facts CAIRN needs.
 *
 * `roleClaim` is deliberately a list: providers move group information between
 * claims depending on tenant configuration, and reading the first one present is
 * more honest than demanding the operator know which their tenant emits.
 */
export const SSO_PROVIDERS = Object.freeze({
    entra: {
        label: 'Microsoft Entra ID',
        issuerPattern: /^https:\/\/login\.microsoftonline\.com\/[^/]+\/v2\.0$/,
        jwksPath: '/discovery/v2.0/keys',
        usernameClaims: ['preferred_username', 'upn', 'email'],
        subjectClaims: ['oid', 'sub'],
        roleClaims: ['roles', 'groups', 'wids'],
        tenantClaims: ['tid'],
        note: 'App roles arrive in `roles`; directory groups in `groups`, and only when the app registration requests them. A tenant emitting neither is normal, not broken.',
    },
    google: {
        label: 'Google Cloud Identity / Workspace',
        issuerPattern: /^https:\/\/accounts\.google\.com$/,
        jwksPath: '/.well-known/openid-configuration',
        usernameClaims: ['email'],
        subjectClaims: ['sub'],
        // Google emits no group claim in an ID token. Listing one would invent a
        // capability; the empty list is the accurate statement.
        roleClaims: [],
        tenantClaims: ['hd'],
        note: 'No group or role claim exists in a Google ID token. Group membership requires the Admin SDK Directory API, which is a network call CAIRN does not make. Roles must come from vault/principal.json, and will grade `vault`, not `idp`.',
    },
    cognito: {
        label: 'AWS Cognito',
        issuerPattern: /^https:\/\/cognito-idp\.[a-z0-9-]+\.amazonaws\.com\/[A-Za-z0-9_-]+$/,
        jwksPath: '/.well-known/jwks.json',
        usernameClaims: ['cognito:username', 'email'],
        subjectClaims: ['sub'],
        roleClaims: ['cognito:groups'],
        tenantClaims: [],
        note: 'The user-pool id is inside the issuer rather than a claim, so `iss` matching is the tenant check.',
    },
});

function firstClaim(claims, names) {
    for (const n of names) {
        const v = claims?.[n];
        if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return null;
}

function firstListClaim(claims, names) {
    for (const n of names) {
        const v = claims?.[n];
        if (Array.isArray(v) && v.length) return v.filter((x) => typeof x === 'string');
        if (typeof v === 'string' && v.trim()) return [v.trim()];
    }
    return [];
}

/**
 * Map verified claims onto a CAIRN principal.
 *
 * **Only ever called with claims from a token that already verified.** Mapping an
 * unverified token would produce a principal graded `idp` on the strength of
 * base64 that anybody can write, which is the whole attack.
 *
 * @param {string} providerId key of SSO_PROVIDERS
 * @param {object} claims     the verified payload
 * @param {object} [opts]
 * @param {Record<string,string>} [opts.roleMap] provider group/role -> CAIRN role
 */
export function principalFromClaims(providerId, claims, { roleMap = {} } = {}) {
    const profile = SSO_PROVIDERS[providerId];
    if (!profile) {
        return { ok: false, reason: `Unknown SSO provider "${providerId}".`, principal: null };
    }

    const username = firstClaim(claims, profile.usernameClaims);
    const subject = firstClaim(claims, profile.subjectClaims);

    if (!username || !subject) {
        return {
            ok: false,
            reason:
                `The token verified but carries no usable identity: ${profile.label} was expected to ` +
                `provide one of ${profile.usernameClaims.join(', ')} and one of ` +
                `${profile.subjectClaims.join(', ')}. A verified token about nobody is not a login.`,
            principal: null,
        };
    }

    const groups = firstListClaim(claims, profile.roleClaims);
    // An unmapped group yields NO role rather than a default one. A default here
    // would silently grant whatever that default was to every group the operator
    // has not thought about — absence is not a grant, the position taken
    // everywhere else in this codebase.
    const mapped = groups.map((g) => roleMap[g]).filter(Boolean);
    const role = mapped[0] ?? null;

    // ── PROVENANCE, WHICH IS THE POINT OF ALL THIS ──────────────────────────
    // `username` is IDP-graded: the provider verified it and CAIRN checked the
    // signature. `role` is IDP-graded ONLY when it came from a mapped claim; a
    // role the operator has to supply themselves is a vault fact wearing an SSO
    // login, and grading it `idp` would be the overclaim this whole change exists
    // to remove.
    const provenance = {
        id: ATTRIBUTE_SOURCE.IDP,
        username: ATTRIBUTE_SOURCE.IDP,
        role: role ? ATTRIBUTE_SOURCE.IDP : ATTRIBUTE_SOURCE.ASSERTED,
        clearance: ATTRIBUTE_SOURCE.ASSERTED,
        capabilities: ATTRIBUTE_SOURCE.ASSERTED,
        projects: ATTRIBUTE_SOURCE.ASSERTED,
    };

    return {
        ok: true,
        reason: null,
        principal: {
            id: `${providerId}:${subject}`,
            username,
            role,
            groups,
            tenant: firstClaim(claims, profile.tenantClaims),
            provider: providerId,
            provenance,
        },
        // Stated so a caller cannot present a partial mapping as a full one.
        unmappedGroups: groups.filter((g) => !roleMap[g]),
    };
}

/**
 * Does this issuer look like the provider it claims to be?
 *
 * A cheap, honest check that catches a misconfiguration — an Entra client id
 * pointed at a Cognito issuer — before anyone spends an afternoon on it. It is
 * NOT a security control: the signature is what establishes the issuer, and this
 * runs on a string.
 */
export function issuerLooksLike(providerId, issuer) {
    const profile = SSO_PROVIDERS[providerId];
    if (!profile) return false;
    return profile.issuerPattern.test(String(issuer ?? ''));
}
