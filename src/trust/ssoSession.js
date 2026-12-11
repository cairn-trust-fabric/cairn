/**
 * src/trust/ssoSession.js
 * -----------------------
 * v3 B4 — binding a verified SSO principal to a session, so attribution stops
 * being a property of the server process.
 *
 * ── THE DEFECT THIS CLOSES ──────────────────────────────────────────────────
 *
 * `resolveIdentity()` takes no arguments and caches. In the headless hub
 * deployment — `src/server-entry.js`, documented as serving browser clients
 * across an enterprise network — every remote client authenticates with one
 * shared `SESSION_TOKEN`, so **every action by every user was attributed to the
 * server process's OS owner** (handover §93.2).
 *
 * A ledger whose `actor` is the same value for everybody is not an audit trail of
 * who did what. It is an audit trail of which machine it happened on.
 *
 * ── WHY A SESSION STORE AND NOT A SIGNATURE CHANGE ──────────────────────────
 *
 * The obvious fix is to thread an identity through every call. `resolveIdentity`
 * has callers across the gate, the server and the vault owner, and most have no
 * request in scope; changing them all would be a large diff in which the
 * interesting line — the one that decides whose name goes in the ledger — would
 * be invisible.
 *
 * So a login BINDS a verified principal to a session id, and `resolveIdentity`
 * gains one optional argument. A caller with a session gets the person; a caller
 * without one gets the process owner, exactly as before. Nothing that works today
 * changes behaviour.
 *
 * ── EXPIRY IS THE TOKEN'S, NOT A POLICY OF OURS ─────────────────────────────
 *
 * A bound principal expires when its token does. Inventing a longer session than
 * the identity provider granted would mean CAIRN kept vouching for someone after
 * the organisation stopped — which is the whole thing an IdP exists to control.
 * There is no refresh here, deliberately: CAIRN does not acquire tokens, so it
 * cannot renew one. An expired binding is dropped and the caller falls back to
 * the process owner, which is a visible downgrade rather than a silent one.
 */

import { verifyIdToken } from './ssoVerifier.js';
import { principalFromClaims } from './ssoProviders.js';

/**
 * sessionId -> { principal, expiresAt, provider, boundAt }
 *
 * In memory, deliberately. A binding that survived a restart would outlive the
 * process that verified it, and CAIRN would be honouring a login it could no
 * longer show any evidence for. Restart means log in again.
 */
const bindings = new Map();

/** Most sessions tracked at once, so a caller cannot exhaust memory with ids. */
export const MAX_SESSIONS = 5000;

function evictExpired(now) {
    for (const [k, v] of bindings) {
        if (v.expiresAt <= now) bindings.delete(k);
    }
}

/**
 * Verify a token and bind the principal it describes to this session.
 *
 * Returns the same shaped refusal `verifyIdToken` does, so a caller can report
 * WHY a login failed rather than that it failed.
 */
export function bindSession(sessionId, token, config, { now = Math.floor(Date.now() / 1000) } = {}) {
    if (!sessionId) return { ok: false, code: 'NO_SESSION', reason: 'A login needs a session to bind to.' };
    if (!config?.enabled) {
        return { ok: false, code: 'SSO_DISABLED', reason: 'SSO is not enabled on this node.' };
    }

    const verdict = verifyIdToken(token, {
        jwks: config.jwks ?? [],
        issuer: config.issuer,
        audience: config.audience,
        now,
    });
    if (!verdict.ok) return verdict;

    const mapped = principalFromClaims(config.provider, verdict.claims, { roleMap: config.roleMap ?? {} });
    if (!mapped.ok) return { ok: false, code: 'CLAIMS_UNUSABLE', reason: mapped.reason };

    evictExpired(now);
    if (bindings.size >= MAX_SESSIONS) {
        // Refuse rather than evict a live session at random: dropping somebody
        // else's login to make room for this one would attribute their next action
        // to the process owner without either of them being told.
        return {
            ok: false,
            code: 'TOO_MANY_SESSIONS',
            reason: `This node is holding ${MAX_SESSIONS} live sessions and will not displace one to add another.`,
        };
    }

    bindings.set(sessionId, {
        principal: mapped.principal,
        // The token's own expiry. Never ours — see the header.
        expiresAt: verdict.claims.exp,
        provider: config.provider,
        boundAt: now,
    });

    return { ok: true, code: null, reason: null, principal: mapped.principal, expiresAt: verdict.claims.exp };
}

/**
 * The principal bound to this session, or null.
 *
 * Expiry is checked on READ rather than by a timer. A timer that had not fired
 * yet would hand out a principal whose token had expired, and the window would be
 * invisible.
 */
export function sessionPrincipal(sessionId, { now = Math.floor(Date.now() / 1000) } = {}) {
    if (!sessionId) return null;
    const b = bindings.get(sessionId);
    if (!b) return null;
    if (b.expiresAt <= now) {
        bindings.delete(sessionId);
        return null;
    }
    return b.principal;
}

/** End a session's binding. Idempotent. */
export function unbindSession(sessionId) {
    return bindings.delete(sessionId);
}

/** How many live bindings, for the status surface. */
export function boundSessionCount({ now = Math.floor(Date.now() / 1000) } = {}) {
    evictExpired(now);
    return bindings.size;
}

/** Test seam. */
export function _clearSessions() {
    bindings.clear();
}
