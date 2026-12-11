/**
 * src/trust/ssoVerifier.js
 * ------------------------
 * v3 B4 — SSO. An identity CAIRN did not have to take somebody's word for.
 *
 * ── WHAT THIS CLOSES ────────────────────────────────────────────────────────
 *
 * Every identity CAIRN has ever recorded came from the machine it runs on: the
 * OS login (`os`) or a file the operator wrote about themselves (`vault`). Both
 * are honest and neither is authentication. The consequence is sharpest in the
 * headless hub deployment, where every remote browser client shares one bearer
 * token and one cached OS identity, so the ledger attributes every user's actions
 * to the server process's owner (handover §93.2).
 *
 * An `idp`-graded attribute is the first one in this product's history that a
 * party other than the subject vouched for.
 *
 * ── WHAT IS VERIFIED, AND IN WHAT ORDER ─────────────────────────────────────
 *
 * A JWT is three base64url segments. Reading the payload is trivial and proves
 * nothing; **every check below is a way of refusing a token, and the order
 * matters because a later check must never run on unverified bytes.**
 *
 *   1. structure     three segments, decodable, `alg` present
 *   2. algorithm     against an ALLOW-LIST. `alg: none` and HMAC are refused
 *                    outright — see below, this is the classic JWT break
 *   3. key           `kid` resolved against the issuer's published JWKS
 *   4. SIGNATURE     verified before any claim is read as meaningful
 *   5. claims        `iss`, `aud`, `exp`, `nbf`
 *
 * ── THE ALGORITHM ALLOW-LIST IS THE LOAD-BEARING PART ───────────────────────
 *
 * Two decade-old JWT breaks, both still shipping in new code:
 *
 *   `alg: none`  — a token declaring it is unsigned, accepted by a verifier that
 *                  reads `alg` from the token and does what it says.
 *   `alg: HS256` — an RSA public key, which is public, used as an HMAC secret.
 *                  Anyone holding the published JWKS can mint a valid token.
 *
 * Both are refused by allow-listing asymmetric algorithms and never consulting
 * the token about which to use. `tests/sso_verifier.test.js` asserts each.
 *
 * ── WHAT THIS DELIBERATELY DOES NOT DO ──────────────────────────────────────
 *
 * **No network calls, and no token acquisition.** This verifies a token it is
 * handed against a JWKS it is handed. The redirect dance, PKCE, and refresh are
 * the host application's business, and building a half of them here would be a
 * second authorisation path — the thing ADR-0019 warns about.
 *
 * **It has never been run against a real identity provider.** The provider
 * profiles below are written from published documentation and exercised against
 * mock issuers in `tests/`. `docs/CLAIMS.md` says so in those words. A profile
 * that has not met its provider is a plausible guess, and this file will not
 * pretend otherwise.
 */

import { createPublicKey, createVerify, verify as cryptoVerify } from 'node:crypto';

/**
 * Signature algorithms CAIRN will verify.
 *
 * Asymmetric only. The token's own `alg` is checked FOR MEMBERSHIP of this set
 * and is never used to select a verification strategy — the moment a verifier
 * lets the token choose, `alg: none` and the HMAC confusion both become
 * available.
 */
export const ALLOWED_ALGORITHMS = Object.freeze(['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'PS256']);

/** Node's `crypto` names for each permitted `alg`. */
const ALG_SPEC = Object.freeze({
    RS256: { hash: 'sha256', kty: 'RSA' },
    RS384: { hash: 'sha384', kty: 'RSA' },
    RS512: { hash: 'sha512', kty: 'RSA' },
    PS256: { hash: 'sha256', kty: 'RSA', pss: true },
    ES256: { hash: 'sha256', kty: 'EC' },
    ES384: { hash: 'sha384', kty: 'EC' },
});

/** Clock skew tolerated on `exp` and `nbf`. Small, and stated rather than assumed. */
export const CLOCK_SKEW_SECONDS = 60;

function b64urlToBuffer(segment) {
    const pad = segment.length % 4 === 0 ? '' : '='.repeat(4 - (segment.length % 4));
    return Buffer.from(segment.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

function decodeSegment(segment) {
    try {
        return JSON.parse(b64urlToBuffer(segment).toString('utf8'));
    } catch {
        return null;
    }
}

/** A refusal that names the check that failed. Never a bare `false`. */
function refuse(code, message) {
    return { ok: false, code, reason: message, claims: null };
}

/**
 * Verify an OIDC ID token.
 *
 * @param {string} token          the compact JWT
 * @param {object} opts
 * @param {object[]} opts.jwks    the issuer's published keys (JWK objects)
 * @param {string} opts.issuer    the `iss` this token must carry
 * @param {string} opts.audience  the `aud` this token must carry (the client id)
 * @param {number} [opts.now]     seconds since epoch, injectable for tests
 */
export function verifyIdToken(
    token,
    { jwks = [], issuer, audience, now = Math.floor(Date.now() / 1000) } = {},
) {
    if (typeof token !== 'string' || !token) return refuse('TOKEN_ABSENT', 'No token was supplied.');

    const parts = token.split('.');
    if (parts.length !== 3) {
        return refuse('TOKEN_MALFORMED', 'A JWT has three segments; this does not.');
    }

    const header = decodeSegment(parts[0]);
    const payload = decodeSegment(parts[1]);
    if (!header || !payload) {
        return refuse('TOKEN_MALFORMED', 'The token header or payload is not decodable JSON.');
    }

    // ── ALGORITHM, BEFORE ANYTHING ELSE ──────────────────────────────────────
    // Membership of an allow-list. Note what is NOT happening: the token is not
    // being asked which algorithm to use. `alg: none` fails here, and so does an
    // HMAC algorithm being offered so that a public key can be used as a secret.
    if (!header.alg || !ALLOWED_ALGORITHMS.includes(header.alg)) {
        return refuse(
            'ALG_NOT_ALLOWED',
            `Signature algorithm "${header.alg ?? '(absent)'}" is not accepted. CAIRN verifies ` +
                `${ALLOWED_ALGORITHMS.join(', ')} only — symmetric algorithms and "none" are refused ` +
                `because both let anyone holding the published keys mint a token.`,
        );
    }

    const spec = ALG_SPEC[header.alg];

    // ── KEY ──────────────────────────────────────────────────────────────────
    const candidates = (Array.isArray(jwks) ? jwks : []).filter(
        (k) => (!header.kid || k.kid === header.kid) && (!k.kty || k.kty === spec.kty),
    );
    if (candidates.length === 0) {
        return refuse(
            'KEY_NOT_FOUND',
            `No published key matches kid "${header.kid ?? '(none)'}" for ${header.alg}. A token ` +
                `whose key cannot be found is refused, never accepted on the strength of its claims.`,
        );
    }

    // ── SIGNATURE, BEFORE ANY CLAIM IS TREATED AS MEANINGFUL ─────────────────
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
    const signature = b64urlToBuffer(parts[2]);

    let verified = false;
    for (const jwk of candidates) {
        try {
            const key = createPublicKey({ key: jwk, format: 'jwk' });
            if (spec.kty === 'EC') {
                verified = cryptoVerify(
                    spec.hash,
                    signingInput,
                    { key, dsaEncoding: 'ieee-p1363' },
                    signature,
                );
            } else if (spec.pss) {
                verified = cryptoVerify(
                    spec.hash,
                    signingInput,
                    { key, padding: 1, saltLength: 32 },
                    signature,
                );
            } else {
                const v = createVerify(spec.hash);
                v.update(signingInput);
                v.end();
                verified = v.verify(key, signature);
            }
        } catch {
            verified = false;
        }
        if (verified) break;
    }

    if (!verified) {
        return refuse('SIGNATURE_INVALID', 'The token signature did not verify against the issuer keys.');
    }

    // ── CLAIMS, only now ─────────────────────────────────────────────────────
    if (issuer && payload.iss !== issuer) {
        return refuse(
            'ISSUER_MISMATCH',
            `Token issuer "${payload.iss}" is not the configured issuer "${issuer}". A validly ` +
                `signed token from the wrong tenant is still the wrong token.`,
        );
    }

    if (audience) {
        const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
        if (!aud.includes(audience)) {
            return refuse(
                'AUDIENCE_MISMATCH',
                `Token audience ${JSON.stringify(payload.aud)} does not include "${audience}". A token ` +
                    `minted for another application is not a login to this one.`,
            );
        }
    }

    if (typeof payload.exp === 'number' && now > payload.exp + CLOCK_SKEW_SECONDS) {
        return refuse('TOKEN_EXPIRED', `The token expired at ${new Date(payload.exp * 1000).toISOString()}.`);
    }
    if (typeof payload.nbf === 'number' && now + CLOCK_SKEW_SECONDS < payload.nbf) {
        return refuse('TOKEN_NOT_YET_VALID', 'The token is not valid yet.');
    }
    // An ID token with no expiry is not a long-lived credential, it is a
    // malformed one. Accepting it would make every other check here temporary.
    if (typeof payload.exp !== 'number') {
        return refuse('TOKEN_HAS_NO_EXPIRY', 'The token declares no `exp`, so it can never become stale.');
    }

    return { ok: true, code: null, reason: null, claims: payload, algorithm: header.alg };
}
