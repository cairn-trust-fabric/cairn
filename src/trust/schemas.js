/**
 * src/trust/schemas.js
 * --------------------
 * CAIRN V2 Enterprise Trust Layer — Canonical Data Model & Schema Validation.
 *
 * Defines canonical schemas for all 9 Trust Layer primitives:
 *   1. Evidence
 *   2. KnowledgeNode (ATLAS)
 *   3. Relationship
 *   4. TrustScore
 *   5. Policy (COMPASS)
 *   6. DecisionRecord (ARCHIVE)
 *   7. IdentityContext
 *   8. Action
 *   9. Finding/Risk
 */

import { createHash } from 'node:crypto';

/**
 * Validates and normalises a canonical Evidence entity.
 * @param {object} input
 * @returns {{ valid: boolean, evidence?: object, errors: string[] }}
 */
export function createCanonicalEvidence(input = {}) {
    const errors = [];

    if (!input.source || typeof input.source !== 'string') {
        errors.push('Evidence requires a valid string "source" (e.g. github, jira, workspace, manual).');
    }
    if (!input.content || (typeof input.content !== 'string' && typeof input.content !== 'object')) {
        errors.push('Evidence requires valid text or JSON "content".');
    }

    const contentStr =
        typeof input.content === 'object' ? JSON.stringify(input.content) : String(input.content);
    const hash = input.hash || createHash('sha256').update(contentStr).digest('hex');

    const evidence = {
        id:
            input.id ||
            `ev-${createHash('md5')
                .update(hash + (input.source || '') + Date.now())
                .digest('hex')
                .substring(0, 12)}`,
        source: input.source || 'workspace',
        author: input.author || 'system',
        timestamp: input.timestamp || new Date().toISOString(),
        owner: input.owner || 'enterprise-admin',
        classification: input.classification || 'INTERNAL', // PUBLIC, INTERNAL, CONFIDENTIAL, RESTRICTED
        hash,
        confidence: typeof input.confidence === 'number' ? Math.max(0, Math.min(1, input.confidence)) : 1.0,
        content: contentStr,
        metadata: input.metadata || {},
        relationships: Array.isArray(input.relationships) ? input.relationships : [],
    };

    return {
        valid: errors.length === 0,
        evidence: errors.length === 0 ? evidence : null,
        errors,
    };
}

/**
 * Validates and normalises a dynamic TrustScore object.
 * @param {object} input
 * @returns {object}
 */
export function createTrustScore(input = {}) {
    const verified = Boolean(input.verified ?? true);
    const freshness = typeof input.freshness === 'number' ? Math.max(0, Math.min(1, input.freshness)) : 1.0;
    const sourceReputation =
        typeof input.sourceReputation === 'number' ? Math.max(0, Math.min(1, input.sourceReputation)) : 0.9;
    const policyAlignment =
        typeof input.policyAlignment === 'number' ? Math.max(0, Math.min(1, input.policyAlignment)) : 1.0;
    const conflictCount = typeof input.conflictCount === 'number' ? Math.max(0, input.conflictCount) : 0;

    // Weighted Trust Score Calculation:
    // Score = 0.35*Verified + 0.25*Freshness + 0.20*SourceRep + 0.20*PolicyAlign - 0.10*Conflicts
    let baseScore =
        (verified ? 0.35 : 0.0) + 0.25 * freshness + 0.2 * sourceReputation + 0.2 * policyAlignment;
    baseScore = Math.max(0, Math.min(1, baseScore - conflictCount * 0.1));

    return {
        entityId: input.entityId || 'unknown',
        score: Math.round(baseScore * 100) / 100, // 0.00 to 1.00
        percentage: Math.round(baseScore * 100),
        verified,
        freshness,
        sourceReputation,
        policyAlignment,
        conflictCount,
        lastCalculated: new Date().toISOString(),
    };
}

/**
 * Validates and normalises an Immutable Decision Record (ARCHIVE).
 * @param {object} input
 * @returns {{ valid: boolean, record?: object, errors: string[] }}
 */
export function createDecisionRecord(input = {}) {
    const errors = [];
    if (!input.decision || typeof input.decision !== 'string') {
        errors.push('DecisionRecord requires a valid "decision" title/summary.');
    }

    const payloadStr =
        typeof input.payload === 'object' ? JSON.stringify(input.payload) : String(input.payload || '');
    const hash = createHash('sha256')
        .update(input.decision + payloadStr + Date.now())
        .digest('hex');

    const record = {
        id: input.id || `dec-${hash.substring(0, 12)}`,
        timestamp: new Date().toISOString(),
        decision: input.decision,
        reasoning: input.reasoning || '',
        evidenceIds: Array.isArray(input.evidenceIds) ? input.evidenceIds : [],
        policyIds: Array.isArray(input.policyIds) ? input.policyIds : [],
        trustScore: typeof input.trustScore === 'number' ? input.trustScore : 1.0,
        confidence: typeof input.confidence === 'number' ? input.confidence : 1.0,
        outcome: input.outcome || 'PENDING', // PENDING, EXECUTED, REJECTED, SUPERSEDED
        reviewDate: input.reviewDate || new Date(Date.now() + 180 * 84600000).toISOString(), // 6 months default
        hash,
    };

    return {
        valid: errors.length === 0,
        record: errors.length === 0 ? record : null,
        errors,
    };
}

// ── Identity provenance (ADR-0021 §1) ───────────────────────────────────────
//
// An identity context fuses attributes of four quite different grades and, until
// 2026-08-24, marked none of them. `username` comes from the operating system and
// cannot be forged from inside CAIRN; `role` and `clearance` came from
// `CAIRN_ROLE` / `CAIRN_CLEARANCE`, which any launcher — a shortcut, a shell, a
// scheduled task, or two lines in `vault/.env` — can set; `capabilities` is a
// constant in the build and says nothing about this principal at all.
//
// The autonomy ladder matches rules against `role`. So the axis the roadmap
// describes as "a stub" is in fact populated by assertion, and because the lowest
// matching ceiling wins, DECLINING to claim a role raises the ceiling rather than
// lowering it. See ADR-0021 for the measurement.
//
// This does not fix that. It makes the distinction REPRESENTABLE, which is the
// precondition for fixing it: an unverified attribute that no code can tell apart
// from a verified one cannot be disclosed in a decision record or migrated away
// from. Nothing here refuses anything new.

/** Where an identity attribute came from. Closed set — a fifth grade is a decision. */
export const ATTRIBUTE_SOURCE = Object.freeze({
    /** The operating system said so. Not forgeable from inside CAIRN. */
    OS: 'os',
    /** The operator declared it in a file they govern. Deliberate, still not authenticated. */
    VAULT: 'vault',
    /** Claimed by whatever supplied it — the process environment, or a caller. UNVERIFIED. */
    ASSERTED: 'asserted',
    /** A constant in the build. Not a statement about this principal. */
    BUILTIN: 'builtin',
    /**
     * An identity provider verified it and CAIRN checked the signature.
     *
     * THE FIFTH GRADE, added 2026-09-01 for SSO (v3 B4), and added deliberately
     * because this set being closed is the point: "a fifth grade is a decision".
     *
     * It is the only grade that represents a check by a party OTHER than the
     * person the identity describes. `os` is strong but local; `vault` is the
     * operator writing down their own role. Neither is authentication, and until
     * this grade existed there was no way to say so.
     */
    IDP: 'idp',
});

const VALID_SOURCES = new Set(Object.values(ATTRIBUTE_SOURCE));

/**
 * Grades an authorisation decision may rest on without overstating itself.
 *
 * NOT the same question as "was this authenticated". `vault` means the operator
 * wrote their own role in a file they govern — deliberate, traceable, and not a
 * check by anybody else.
 */
const CHECKED_SOURCES = new Set([ATTRIBUTE_SOURCE.OS, ATTRIBUTE_SOURCE.VAULT, ATTRIBUTE_SOURCE.IDP]);

/**
 * Grades that constitute AUTHENTICATION: a third party verified the claim.
 *
 * Only `idp`. This set exists because the predicate below used to be called
 * `identityIsAuthenticated` while testing membership of CHECKED_SOURCES — so a
 * node whose operator had written `vault/principal.json` reported
 * `identityAuthenticated: true` with no authentication anywhere in the product.
 *
 * The behaviour was deliberate and tested; the NAME was the defect, and a field
 * called `authenticated` reading true for a self-declaration is exactly the class
 * of overclaim `docs/CLAIMS.md` exists to prevent. Both questions are now asked
 * and answered separately.
 */
const AUTHENTICATED_SOURCES = new Set([ATTRIBUTE_SOURCE.IDP]);

/**
 * The attributes an authorisation decision actually consumes, and therefore the
 * ones whose provenance determines whether that decision was checked or honoured.
 *
 * `username` — matched by the autonomy ladder, and written as the ledger actor.
 * `role`     — matched by the autonomy ladder.
 * `clearance`— passed to the policy engine.
 * `capabilities` — the gate's first check, and ADR-0018's operator term.
 *
 * `projects` and `id` are deliberately absent: nothing on the authorisation path
 * reads them today, and including an unread attribute would make the flag answer
 * a question nobody asked.
 */
export const AUTHORISATION_ATTRIBUTES = Object.freeze(['username', 'role', 'clearance', 'capabilities']);

/** Every attribute that carries a grade. Superset of the authorisation ones. */
const GRADED_ATTRIBUTES = Object.freeze(['id', 'username', 'role', 'clearance', 'projects', 'capabilities']);

/**
 * Is every attribute this decision would consume backed by something better than
 * a claim? False is the honest answer for a stock node and is expected to stay
 * false until ADR-0021 §3 and §4 land — but it is COMPUTED, not hard-coded, so a
 * caller supplying vault-graded attributes can observe it flip.
 */
export function identityBasisIsChecked(provenance = {}) {
    return AUTHORISATION_ATTRIBUTES.every((attr) => CHECKED_SOURCES.has(provenance?.[attr]));
}

/**
 * Did an identity provider verify this principal?
 *
 * Requires every authorisation attribute to be `idp`-graded. `os` and `vault` are
 * not authentication however strong they feel: the first is a local fact about a
 * login session, the second is the operator describing themselves.
 *
 * False on every node without SSO configured, which is most of them, and that is
 * the honest answer rather than a disappointing one.
 */
export function identityIsAuthenticated(provenance = {}) {
    return AUTHORISATION_ATTRIBUTES.every((attr) => AUTHENTICATED_SOURCES.has(provenance?.[attr]));
}

/**
 * Grade every attribute, defaulting anything unstated to ASSERTED.
 *
 * ASSERTED rather than a fifth "unknown" grade, and that is the whole point: an
 * attribute arriving with no stated provenance IS a claim by whoever supplied it.
 * Defaulting to anything gentler would let an unmarked attribute pass for a
 * checked one, which is the defect this function exists to make impossible.
 */
function gradeAttributes(stated) {
    const provenance = {};
    for (const attr of GRADED_ATTRIBUTES) {
        const grade = stated?.[attr];
        provenance[attr] = VALID_SOURCES.has(grade) ? grade : ATTRIBUTE_SOURCE.ASSERTED;
    }
    return Object.freeze(provenance);
}

/**
 * Validates an Identity Context for Zero-Trust authorization.
 * @param {object} input
 * @param {object} [input.provenance] per-attribute {@link ATTRIBUTE_SOURCE} grades
 * @returns {object}
 */
export function createIdentityContext(input = {}) {
    const provenance = gradeAttributes(input.provenance);
    const role = input.role || 'Enterprise Architect';

    // ADR-0021 §3. A principal may hold several roles; `role` stays the first of
    // them because that is what already-written code and already-written ladders
    // read. Derived here rather than at each call site so the two can never
    // disagree — a `roles` that does not contain `role` would make a ladder match
    // depend on which field a caller happened to consult.
    const declared = Array.isArray(input.roles) ? input.roles.filter((r) => typeof r === 'string' && r) : [];
    const roles = declared.length ? declared : [role];

    return {
        id: input.id || 'usr-system',
        username: input.username || 'system',
        role: declared.length ? declared[0] : role,
        roles,
        clearance: input.clearance || 'CONFIDENTIAL', // UNCLASSIFIED, INTERNAL, CONFIDENTIAL, SECRET, TOP_SECRET
        projects: Array.isArray(input.projects) ? input.projects : ['*'],
        capabilities: Array.isArray(input.capabilities) ? input.capabilities : ['read', 'reason', 'execute'],
        provenance,
        identityAuthenticated: identityIsAuthenticated(provenance),
        // Both are reported, because they answer different questions and a reader
        // given only one will assume it answered the other.
        identityBasisChecked: identityBasisIsChecked(provenance),
    };
}
