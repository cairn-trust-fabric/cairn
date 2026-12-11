/**
 * src/trust/agentRevocation.js
 * -----------------------------
 * A signature proves provenance for ever, including for a version now known to be
 * malicious.
 *
 * ADR-0018 §5. v3 B5 T7.
 *
 * ── WHY VERIFYING IS NECESSARY AND NOT SUFFICIENT ──────────────────────────
 *
 * `agentManifest.js` answers *did this publisher sign this manifest*. It cannot
 * answer *should this still be trusted*, and it never will, because the signature
 * on a compromised 1.4.0 is exactly as valid as the one on the 1.4.1 that fixed
 * it. Revocation is the only thing that can say "yes, and no longer".
 *
 * ── THE RULE THAT MATTERS MORE THAN THE MECHANISM ──────────────────────────
 *
 * **A revocation list that cannot be fetched must not be treated as empty.** §5
 * says so, and it is this project's most-repeated defect with a new subject: a
 * number you cannot compute is never zero, an unchecked claim is not a passing
 * one, and a list you could not read does not mean nothing is revoked.
 *
 * So `isRevoked()` has three answers, not two — `true`, `false`, and **`null`**
 * for *unknown* — and every caller has to handle the third. A boolean here would
 * make the safe case unrepresentable, and the direction it would collapse to is
 * the flattering one.
 *
 * ── THE POSTURE IS A DEPLOYMENT DECISION, AND THE AGE TRAVELS EITHER WAY ───
 *
 * §5 leaves the choice open — refuse unverifiable agents, or run on the last
 * known list and disclose its age — and requires the age to be on every decision
 * record whichever is chosen. `CAIRN_AGENT_REVOCATION_POSTURE` chooses; `strict`
 * refuses when the answer is unknown, `disclose` (the default) proceeds and says
 * how old the list is.
 *
 * The default is `disclose` and that is a considered choice, not a soft one. A
 * fresh install has no list at all, and defaulting to `strict` would mean CAIRN
 * refused every agent on every node until someone published one — turning an
 * unconfigured optional control into a total outage, which is the objection
 * `autonomy.js` raises to a ladder that fails closed. **What is never permitted
 * is silence:** `disclose` reports `revocationKnown: false` on the decision, so a
 * reader can tell "not revoked" from "nobody knew".
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { VAULT_DIR } from '../../config/index.js';
import { canonicalPolicyJson } from './policyManager.js';

const LIST_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'agents', 'revocations.json');
const LIST_KEY = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'agents', 'revocations.pem');

export const REVOCATION_STATE = Object.freeze({
    /** No list is configured. Revocation is not in use on this node. */
    ABSENT: 'ABSENT',
    /** A list exists and could not be read, parsed, or verified. */
    UNAVAILABLE: 'UNAVAILABLE',
    /** Read and verified. */
    AVAILABLE: 'AVAILABLE',
});

export const POSTURE = Object.freeze({
    /** Refuse an agent whose revocation status cannot be established. */
    STRICT: 'strict',
    /** Proceed, and put the list's age and known-ness on the decision record. */
    DISCLOSE: 'disclose',
});

/** Read per call, never captured — an operator changing it should not restart. */
export function revocationPosture(env = process.env) {
    return env.CAIRN_AGENT_REVOCATION_POSTURE === POSTURE.STRICT ? POSTURE.STRICT : POSTURE.DISCLOSE;
}

/**
 * Compare two dotted versions. Missing parts are zero; non-numeric parts sort
 * as zero, which is deliberate — a version string this cannot parse must not
 * silently fall OUTSIDE a revocation range and thereby escape it.
 */
export function compareVersions(a, b) {
    const pa = String(a ?? '').split('.');
    const pb = String(b ?? '').split('.');
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = parseInt(pa[i], 10) || 0;
        const y = parseInt(pb[i], 10) || 0;
        if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
}

/**
 * Does `version` fall inside this range?
 *
 * Supported: `*`, an exact version, and `<=x`, `<x`, `>=x`, `>x`. An
 * unrecognised range matches **nothing** and says so to the caller through
 * `rangeUnderstood: false` — a range this build cannot parse must not be read as
 * "matches everything" (which would revoke working agents) or quietly as
 * "matches nothing" (which would ignore a revocation somebody published).
 */
export function versionInRange(version, range) {
    const r = String(range ?? '').trim();
    if (r === '*' || r === '') return { match: true, rangeUnderstood: true };

    const m = r.match(/^(<=|>=|<|>)\s*(.+)$/);
    if (!m) {
        // An exact version is the only remaining understood form.
        if (/^[\w.+-]+$/.test(r)) return { match: compareVersions(version, r) === 0, rangeUnderstood: true };
        return { match: false, rangeUnderstood: false };
    }

    const cmp = compareVersions(version, m[2].trim());
    switch (m[1]) {
        case '<=':
            return { match: cmp <= 0, rangeUnderstood: true };
        case '<':
            return { match: cmp < 0, rangeUnderstood: true };
        case '>=':
            return { match: cmp >= 0, rangeUnderstood: true };
        case '>':
            return { match: cmp > 0, rangeUnderstood: true };
        default:
            return { match: false, rangeUnderstood: false };
    }
}

/**
 * The revocation list as it stands.
 *
 * Never throws, and never returns an empty list to mean "could not read one" —
 * the state says which, and the two are different answers to different questions.
 */
export function loadRevocations({ now = Date.now() } = {}) {
    const file = LIST_PATH();

    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch {
        return {
            state: REVOCATION_STATE.ABSENT,
            entries: [],
            issuedAt: null,
            ageMs: null,
            reason: `No revocation list at ${file}. Revocation is not configured on this node, which is not the same as nothing being revoked.`,
        };
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return {
            state: REVOCATION_STATE.UNAVAILABLE,
            entries: [],
            issuedAt: null,
            ageMs: null,
            reason: `The revocation list is not valid JSON (${e.message}). It is NOT read as empty — the status of every agent is unknown until it can be read.`,
        };
    }

    if (!parsed || !Array.isArray(parsed.revocations)) {
        return {
            state: REVOCATION_STATE.UNAVAILABLE,
            entries: [],
            issuedAt: null,
            ageMs: null,
            reason: 'The revocation list contains no "revocations" array. It is not read as empty.',
        };
    }

    // Signed on the same channel as corporate policy, and verified with the same
    // canonicalisation — an unsigned revocation list would let anyone who can
    // write the vault UN-revoke a compromised agent by deleting a line.
    let keyPem;
    try {
        keyPem = fs.readFileSync(LIST_KEY(), 'utf8');
    } catch {
        return {
            state: REVOCATION_STATE.UNAVAILABLE,
            entries: [],
            issuedAt: parsed.issuedAt ?? null,
            ageMs: null,
            reason: `No public key at ${LIST_KEY()}, so the revocation list cannot be verified. An unverified list is not read at all: it is exactly what an attacker removing a revocation would produce.`,
        };
    }

    try {
        const ok = crypto.verify(
            null,
            Buffer.from(canonicalPolicyJson(parsed), 'utf8'),
            crypto.createPublicKey(keyPem),
            Buffer.from(String(parsed.signature ?? ''), 'base64'),
        );
        if (!ok) {
            return {
                state: REVOCATION_STATE.UNAVAILABLE,
                entries: [],
                issuedAt: parsed.issuedAt ?? null,
                ageMs: null,
                reason: 'The revocation list does not match its signature. It has been modified since it was published, and is not used.',
            };
        }
    } catch (e) {
        return {
            state: REVOCATION_STATE.UNAVAILABLE,
            entries: [],
            issuedAt: parsed.issuedAt ?? null,
            ageMs: null,
            reason: `The revocation list could not be verified: ${e.message}.`,
        };
    }

    const issuedAt = typeof parsed.issuedAt === 'string' ? parsed.issuedAt : null;
    const issuedMs = issuedAt ? Date.parse(issuedAt) : NaN;

    return {
        state: REVOCATION_STATE.AVAILABLE,
        entries: parsed.revocations.filter((e) => e && typeof e.agentId === 'string'),
        issuedAt,
        // The age §5 requires on every decision record. Null when the list does
        // not say when it was issued — which is itself worth seeing, since a list
        // with no date cannot be shown to be current.
        ageMs: Number.isFinite(issuedMs) ? Math.max(0, now - issuedMs) : null,
        reason: null,
    };
}

/**
 * Is this agent revoked? `true`, `false`, or **`null` for unknown**.
 *
 * The third value is the whole point — see the header. A caller that treats
 * `null` as `false` has reintroduced the defect §5 exists to prevent, and one
 * that treats it as `true` has made an unconfigured control into an outage.
 */
export function isRevoked({ agentId, publisher, version }, list) {
    const l = list ?? loadRevocations();

    if (l.state !== REVOCATION_STATE.AVAILABLE) {
        return {
            revoked: null,
            known: false,
            ageMs: l.ageMs,
            issuedAt: l.issuedAt,
            reason: l.reason,
        };
    }

    for (const e of l.entries) {
        if (e.agentId !== agentId) continue;
        if (e.publisher && publisher && e.publisher !== publisher) continue;

        const { match, rangeUnderstood } = versionInRange(version, e.versionRange ?? '*');

        if (!rangeUnderstood) {
            // A range this build cannot parse is not evidence of anything. Saying
            // "not revoked" would ignore a revocation somebody deliberately
            // published; saying "revoked" would disable an agent on a typo.
            return {
                revoked: null,
                known: false,
                ageMs: l.ageMs,
                issuedAt: l.issuedAt,
                reason: `The revocation for '${agentId}' names a version range this build cannot parse ("${e.versionRange}"), so its status is unknown rather than assumed.`,
            };
        }

        if (match) {
            return {
                revoked: true,
                known: true,
                ageMs: l.ageMs,
                issuedAt: l.issuedAt,
                reason:
                    `'${agentId}'${e.publisher ? ` from '${e.publisher}'` : ''} version ${version ?? 'unknown'} ` +
                    `is revoked${e.revokedAt ? ` (since ${e.revokedAt})` : ''}: ${e.reason || 'no reason given'}.`,
            };
        }
    }

    return { revoked: false, known: true, ageMs: l.ageMs, issuedAt: l.issuedAt, reason: null };
}

/** Sign a revocation list. For whoever publishes one; no private key belongs on a node. */
export function signRevocationList(list, privateKeyPem) {
    const signature = crypto
        .sign(null, Buffer.from(canonicalPolicyJson(list), 'utf8'), crypto.createPrivateKey(privateKeyPem))
        .toString('base64');
    return { ...list, signature };
}
