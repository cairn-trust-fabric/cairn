/**
 * src/trust/policyManager.js
 * ---------------------------
 * Enterprise Signed Corporate Policy Engine (COMPASS / CAIRN Trust Fabric).
 * Provides offline Ed25519-signed policy distribution, verification, and fail-closed
 * enforcement for sovereign enterprise deployments.
 *
 * DESIGN INVARIANTS:
 * 1. Tamper-evident & non-repudiable: Policies are digitally signed by corporate security.
 * 2. Fail-Closed: A tampered or corrupted corporate policy file locks down execution
 *    rather than silently falling back to un-governed execution.
 * 3. Precedence: Valid corporate policy rules take absolute precedence over local user approvals.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import { ROOT_DIR, VAULT_DIR } from '../../config/index.js';

let _cachedCorporatePolicy = null;
let _corporateKeyPathOverride = null;

const CORPORATE_POLICY_PATH = () =>
    _corporateKeyPathOverride?.policy ||
    path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'corporate_policy.json');

const CORPORATE_PUBKEY_PATH = () =>
    _corporateKeyPathOverride?.pubkey || path.join(ROOT_DIR, 'config', 'corporate-policy-public.pem');

/**
 * THE SIGNED POLICY RULE SHAPE — and the only place it is declared.
 *
 * ── WHY THIS IS DATA RATHER THAN A LITERAL INSIDE `signCorporatePolicy` ─────
 *
 * Found 2026-08-19. Six rule types were declared here; two were enforced. The
 * other four — `mandatoryApprovals`, `allowedPathPrefixes`,
 * `enforceDockerIsolation`, `maxDailyCloudSpendUsd` — were never read anywhere
 * in `src/`. Two of them appeared only inside a comment.
 *
 * That alone would be a missing feature. What made it a defect is that
 * `countCorporateRules()` counted every key into `ruleCount`, and `ruleCount` is
 * written into the hash-chained ledger as part of the policy context:
 *
 *     rules an organisation signed:  mandatoryApprovals: 3, allowedPathPrefixes: 1,
 *                                    enforceDockerIsolation: true,
 *                                    maxDailyCloudSpendUsd: 50
 *     ruleCount written to ledger:   6
 *     rules actually enforced:       0
 *
 * An organisation could cryptographically sign a policy requiring approval for
 * production changes, and CAIRN would record six enforceable rules in a
 * tamper-evident ledger while enforcing none of them. **The ledger reported
 * enforcement that had not happened** — which is worse than the feature being
 * absent, because the ledger is the artefact the product asks a customer to
 * trust.
 *
 * All six are now enforced, and this table is what makes that checkable rather
 * than merely asserted. Each entry names the file that enforces the rule, and
 * `tests/corporate_policy_enforcement.test.js` fails if a key declared here has
 * no enforcement registered and no fixture demonstrating that it actually
 * changes an outcome. A key cannot exist in this schema without an enforcement
 * path, which is precisely the property that was missing.
 *
 * `count` returns how many enforceable rules a value contributes, or `null` when
 * the value is not of a shape the enforcement can apply — a string where an
 * array is expected does nothing at the gate, so counting it as a rule would
 * restate the original defect in a smaller way.
 */
export const CORPORATE_POLICY_SCHEMA = Object.freeze({
    blockedCommands: {
        type: 'an array of regular-expression patterns',
        empty: () => [],
        enforcedIn: 'src/trust/governanceGate.js',
        enforces: 'Denies an invocation whose resolved execution payload matches any pattern.',
        count: (v) => (Array.isArray(v) ? v.filter((p) => typeof p === 'string' && p.trim()).length : null),
    },
    forbiddenPaths: {
        type: 'an array of path fragments',
        empty: () => [],
        enforcedIn: 'src/trust/governanceGate.js',
        enforces: 'Denies an invocation naming a path that contains any forbidden fragment.',
        count: (v) => (Array.isArray(v) ? v.filter((p) => typeof p === 'string' && p.trim()).length : null),
    },
    mandatoryApprovals: {
        type: 'an array of tool-name patterns',
        empty: () => [],
        enforcedIn: 'src/trust/governanceGate.js',
        enforces:
            'Requires a human approval that no local whitelist can satisfy, obtained inside the gate so ' +
            'the ledger records the verdict a person actually gave.',
        count: (v) => (Array.isArray(v) ? v.filter((p) => typeof p === 'string' && p.trim()).length : null),
    },
    allowedPathPrefixes: {
        type: 'an array of path prefixes',
        empty: () => [],
        enforcedIn: 'src/trust/governanceGate.js',
        enforces:
            'When non-empty, denies an invocation naming a path that cannot be established as sitting under ' +
            'one of the prefixes.',
        count: (v) => (Array.isArray(v) ? v.filter((p) => typeof p === 'string' && p.trim()).length : null),
    },
    enforceDockerIsolation: {
        type: 'a boolean',
        empty: () => false,
        enforcedIn: 'src/trust/governanceGate.js',
        enforces: 'When true, denies every execute-capability tool that would run code on the host.',
        count: (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : null),
    },
    allowedModelBackings: {
        // ── MODEL LOCK-IN, AS AN ORGANISATIONAL CONTROL ─────────────────────
        // An enterprise that has approved two providers does not want a node
        // silently backed by a third. This is the ceiling; the operator chooses
        // freely inside it and cannot choose outside it.
        //
        // Patterns, not exact names, because a model list goes stale in weeks and
        // an org approves a PROVIDER far more often than a version:
        //   "local:*"              anything running on this machine
        //   "cloud:anthropic:*"    any Anthropic model
        //   "cloud:openai:gpt-4o"  exactly that model
        //
        // An EMPTY array is deliberately "no restriction", not "nothing allowed",
        // and this is the one rule in this schema where absence does not mean
        // deny. The reason is the difference between the two kinds of rule here:
        // `blockedCommands` adds a prohibition, so an empty list adding nothing is
        // coherent. A ceiling with an empty list would mean an org that signed a
        // policy about spend had, by omission, forbidden every model on the node —
        // and the failure would look like a broken product rather than a policy.
        type: 'an array of backing patterns, e.g. "local:*" or "cloud:anthropic:*"',
        empty: () => [],
        enforcedIn: 'src/fleet/pillarBacking.js',
        enforces:
            'When non-empty, refuses a pillar backing that matches none of the patterns. The operator ' +
            'cannot assign a model the organisation has not approved.',
        count: (v) => (Array.isArray(v) ? v.filter((p) => typeof p === 'string' && p.trim()).length : null),
    },
    maxInboundEgressDomains: {
        // ── MCP SCOPE, AS AN ORGANISATIONAL CEILING ─────────────────────────
        // `vault/mcpInboundClients.json` lets an operator declare where a served
        // agent may reach (ADR-0019 §6). This binds that choice: the effective
        // scope is the INTERSECTION of what the operator declared and what the
        // organisation permits, so a node cannot widen its own agents' reach.
        //
        // Same empty-means-unrestricted rule as above, and the same reason.
        // Note that `["*"]` here is a positive decision by the ORG to allow any
        // host, which is different from an org that never expressed an opinion.
        type: 'an array of host patterns an inbound agent may address',
        empty: () => [],
        enforcedIn: 'src/gateway/mcp/inboundEgress.js',
        enforces:
            'When non-empty, narrows every inbound client declaration of `domains` to this set. A client ' +
            'may hold fewer hosts than the organisation permits, never more.',
        count: (v) => (Array.isArray(v) ? v.filter((p) => typeof p === 'string' && p.trim()).length : null),
    },
    maxDailyCloudSpendUsd: {
        // The one rule whose chokepoint is not the tool gate. Cloud model calls do
        // not pass through `authorizeAction` — they go through `runCloudModel`, and
        // the only honest place to stop one is the budget check immediately before
        // dispatch. Enforcing it at the gate would be enforcement at a boundary the
        // spend does not cross.
        type: 'a number of US dollars, or null',
        empty: () => null,
        enforcedIn: 'src/economics/budget.js',
        enforces:
            'Binds the effective daily cloud spend ceiling. An operator cannot raise their own daily limit ' +
            'above it, and it applies when the operator has set no limit at all.',
        count: (v) =>
            v === null || v === undefined
                ? 0
                : typeof v === 'number' && Number.isFinite(v) && v >= 0
                  ? 1
                  : null,
    },
});

/** The rule block of a policy that carries no rules. Derived, never re-typed. */
export function emptyCorporateRules() {
    const rules = {};
    for (const [key, spec] of Object.entries(CORPORATE_POLICY_SCHEMA)) {
        rules[key] = spec.empty();
    }
    return rules;
}

/**
 * How many enforceable rules a signed policy actually carries, and which of its
 * keys this build cannot enforce.
 *
 * Reported into the decision record; **never** used to deny. A validly signed
 * policy with no rules is not a broken policy — an organisation may sign one to
 * assert its identity, an expiry date, or a single isolation flag, and refusing
 * to run under it would brick a correct deployment over a choice that
 * organisation deliberately made and cryptographically signed. The signature
 * establishes intent; emptiness is a fact worth surfacing, not a violation.
 *
 * ── AN UNRECOGNISED KEY IS REPORTED, NOT ENFORCED, AND NOT COUNTED ──────────
 *
 * A policy signed for a newer CAIRN can carry a rule this build has never heard
 * of. Three answers were available: ignore it silently (the defect this function
 * was rewritten to fix), count it as enforced (the same defect with a number
 * attached), or refuse to run at all.
 *
 * Refusing was rejected because it turns ordinary version skew — a fleet
 * mid-upgrade, one node a release behind — into a total outage, and because the
 * risk it guards against stops being silent once the key is named in the ledger
 * and in the audit log. What is not acceptable is the old behaviour, where the
 * organisation's rule was inert and the record said it was in force. Every
 * unenforceable key is now recorded by name on every decision, so an auditor
 * reading the record sees exactly which signed rules this node did not apply.
 */
export function summariseCorporateRules(rules) {
    if (!rules || typeof rules !== 'object') return { ruleCount: 0, unenforceable: [] };

    let ruleCount = 0;
    const unenforceable = [];

    for (const [key, value] of Object.entries(rules)) {
        const spec = CORPORATE_POLICY_SCHEMA[key];
        if (!spec) {
            unenforceable.push({
                key,
                reason: `'${key}' is not a rule this build of CAIRN knows how to enforce.`,
            });
            continue;
        }

        const n = spec.count(value);
        if (n === null) {
            unenforceable.push({
                key,
                reason: `'${key}' expects ${spec.type}; the value supplied cannot be applied, so no enforcement occurred.`,
            });
            continue;
        }

        ruleCount += n;
    }

    return { ruleCount, unenforceable };
}

/** Canonical JSON stringifier to guarantee deterministic signature verification. */
export function canonicalPolicyJson(obj) {
    if (obj === null || typeof obj !== 'object') {
        return JSON.stringify(obj);
    }
    if (Array.isArray(obj)) {
        return '[' + obj.map(canonicalPolicyJson).join(',') + ']';
    }
    const keys = Object.keys(obj)
        .filter((k) => k !== 'signature')
        .sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalPolicyJson(obj[k])).join(',') + '}';
}

/** Generate an Ed25519 keypair for corporate security administrators. */
export function generateCorporateKeypair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    return {
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    };
}

/**
 * Sign an enterprise policy payload using the corporate private key.
 * Gated by 'policy.distribution' entitlement when issued via CAIRN API.
 */
export function signCorporatePolicy(policyPayload, corporatePrivateKeyPem) {
    if (!policyPayload || typeof policyPayload !== 'object') {
        throw new Error('Invalid policy payload provided for signing.');
    }
    if (!corporatePrivateKeyPem) {
        throw new Error('Corporate private key PEM is required to sign a corporate policy.');
    }

    const payload = {
        version: policyPayload.version || 1,
        organization: String(policyPayload.organization || 'Enterprise Organisation').trim(),
        issuedAt: policyPayload.issuedAt || new Date().toISOString(),
        expiresAt: policyPayload.expiresAt || null,
        // Derived from CORPORATE_POLICY_SCHEMA rather than re-typed here. A second
        // copy of the rule shape is how the schema and its enforcement drifted
        // apart in the first place.
        rules: policyPayload.rules || emptyCorporateRules(),
    };

    const canonicalBytes = Buffer.from(canonicalPolicyJson(payload), 'utf8');
    const signature = crypto.sign(null, canonicalBytes, crypto.createPrivateKey(corporatePrivateKeyPem));

    return {
        ...payload,
        signature: signature.toString('base64'),
    };
}

/**
 * Inspect and verify a signed corporate policy against an Ed25519 public key.
 */
export function verifyCorporatePolicy(policyObj, corporatePublicKeyPem) {
    if (!policyObj || typeof policyObj !== 'object') {
        return { valid: false, reason: 'Policy object is missing or malformed.' };
    }
    if (!policyObj.signature) {
        return { valid: false, reason: 'Policy is missing an Ed25519 signature.' };
    }

    if (policyObj.expiresAt && new Date(policyObj.expiresAt) < new Date()) {
        return {
            valid: false,
            expired: true,
            reason: `Corporate policy expired on ${policyObj.expiresAt}.`,
        };
    }

    try {
        const canonicalBytes = Buffer.from(canonicalPolicyJson(policyObj), 'utf8');
        const sigBytes = Buffer.from(policyObj.signature, 'base64');
        const pubKey = crypto.createPublicKey(corporatePublicKeyPem);

        const verified = crypto.verify(null, canonicalBytes, pubKey, sigBytes);
        if (!verified) {
            return {
                valid: false,
                reason: 'Corporate policy signature is invalid — the policy has been modified or was not signed by this organisation.',
            };
        }

        return {
            valid: true,
            organization: policyObj.organization,
            rules: policyObj.rules || {},
            issuedAt: policyObj.issuedAt,
            expiresAt: policyObj.expiresAt,
        };
    } catch (err) {
        return { valid: false, reason: `Verification error: ${err.message}` };
    }
}

/**
 * Has a cached, previously-valid policy passed its expiry since it was loaded?
 *
 * ── WHY THIS EXISTS (found 2026-08-16) ──────────────────────────────────────
 * `verifyCorporatePolicy` checks `expiresAt` — but only at the moment of
 * verification. The result was then cached in a module-level variable that
 * nothing in `src/` ever cleared: `clearCorporatePolicyCache()` had no caller
 * outside the tests, and the governance gate calls `loadCorporatePolicy()`
 * without `force`.
 *
 * So expiry was evaluated exactly once per process. A CAIRN instance that
 * loaded a valid policy on Monday kept reporting `valid: true, lockdown: false`
 * for that policy for as long as the process lived — past the expiry, with no
 * attacker and no tampering involved, just time. This product runs persistent
 * daemons for weeks, so "as long as the process lived" is not a small window.
 *
 * The cache is worth keeping: this is on the path of every single tool call and
 * re-reading plus re-verifying a signature per call is real cost. What was
 * wrong was caching a verdict whose truth has an expiry date without ever
 * re-checking the one field that makes it expire.
 */
function cachedPolicyHasExpired(cached) {
    if (!cached || !cached.valid || !cached.expiresAt) return false;
    return new Date(cached.expiresAt) < new Date();
}

/**
 * Load and verify the active corporate policy.
 * Fail-Closed: If a policy file exists but is tampered/invalid, sets lockdown: true.
 */
export async function loadCorporatePolicy({ force = false } = {}) {
    if (_cachedCorporatePolicy && !force) {
        // A policy that has expired since it was cached fails closed, exactly as
        // one that arrives already expired does. The verdict is rewritten rather
        // than merely re-read, so a caller cannot observe the stale `valid: true`.
        if (cachedPolicyHasExpired(_cachedCorporatePolicy)) {
            _cachedCorporatePolicy = {
                present: true,
                valid: false,
                enforced: true,
                lockdown: true,
                expired: true,
                organization: _cachedCorporatePolicy.organization,
                expiresAt: _cachedCorporatePolicy.expiresAt,
                rules: null,
                reason:
                    `Corporate policy expired on ${_cachedCorporatePolicy.expiresAt} while this instance ` +
                    `was running — failing closed into lockdown mode. Deploy a renewed signed policy.`,
            };
        }
        return _cachedCorporatePolicy;
    }

    const policyFile = CORPORATE_POLICY_PATH();
    const pubKeyFile = CORPORATE_PUBKEY_PATH();

    let rawPolicy;
    try {
        rawPolicy = await fs.readFile(policyFile, 'utf8');
    } catch {
        _cachedCorporatePolicy = {
            present: false,
            valid: false,
            enforced: false,
            lockdown: false,
            rules: null,
            reason: 'No corporate policy deployed on this node.',
        };
        return _cachedCorporatePolicy;
    }

    let policyObj;
    try {
        policyObj = JSON.parse(rawPolicy);
    } catch (e) {
        _cachedCorporatePolicy = {
            present: true,
            valid: false,
            enforced: true,
            lockdown: true,
            rules: null,
            reason: `Corporate policy file is corrupted JSON (${e.message}) — failing closed into strict lockdown mode.`,
        };
        return _cachedCorporatePolicy;
    }

    let pubKeyPem;
    try {
        pubKeyPem = await fs.readFile(pubKeyFile, 'utf8');
    } catch (e) {
        _cachedCorporatePolicy = {
            present: true,
            valid: false,
            enforced: true,
            lockdown: true,
            rules: null,
            reason: `Corporate public key missing at ${pubKeyFile} — cannot verify corporate policy, failing closed into lockdown mode.`,
        };
        return _cachedCorporatePolicy;
    }

    const verification = verifyCorporatePolicy(policyObj, pubKeyPem);
    if (!verification.valid) {
        _cachedCorporatePolicy = {
            present: true,
            valid: false,
            enforced: true,
            lockdown: true,
            rules: null,
            reason: `Corporate policy verification failed: ${verification.reason} — failing closed into lockdown mode.`,
        };
        return _cachedCorporatePolicy;
    }

    _cachedCorporatePolicy = {
        present: true,
        valid: true,
        enforced: true,
        lockdown: false,
        organization: verification.organization,
        rules: verification.rules,
        issuedAt: verification.issuedAt,
        expiresAt: verification.expiresAt,
        reason: `Active corporate policy verified for '${verification.organization}'.`,
    };

    return _cachedCorporatePolicy;
}

/** Clear cached policy state */
export function clearCorporatePolicyCache() {
    _cachedCorporatePolicy = null;
}

/** Test helper for redirecting corporate key and policy paths. */
export function __setCorporateKeyPathsForTests(override) {
    _corporateKeyPathOverride = override;
    _cachedCorporatePolicy = null;
}
