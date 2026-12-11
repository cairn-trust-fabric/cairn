/**
 * tests/sso_verifier.test.js
 * --------------------------
 * v3 B4 — SSO, against MOCK issuers that mint real signatures.
 *
 * WHAT IS AND IS NOT ESTABLISHED HERE
 * The cryptography is genuinely tested: these tests generate real RSA and EC
 * keypairs, sign real tokens, and the verifier is the shipped one. What is NOT
 * tested is that Microsoft, Google and AWS emit the claim shapes
 * `ssoProviders.js` expects — **no real identity provider has ever been
 * contacted.** `docs/CLAIMS.md` says so in those words, and this header exists so
 * that a reader of the suite reaches the same conclusion without the register.
 *
 * WHAT WOULD PASS A BAD VERSION OF THIS SUITE
 * A verifier that rejected everything. So [1] establishes that a correctly signed
 * token IS accepted before any refusal means anything.
 *
 * THE TESTS THAT CARRY THE CLAIM
 *   [2] `alg: none` is refused          — the oldest JWT break
 *   [3] HMAC with the public key is refused — the second oldest, and subtler:
 *       an RSA public key is public, so if a verifier lets the token choose HMAC,
 *       anybody holding the published JWKS can mint a valid token
 *   [4] a token signed by the wrong key is refused
 *   [9] claims are only trusted AFTER the signature verifies
 */

import { generateKeyPairSync, createSign, createHmac } from 'node:crypto';
import { verifyIdToken, ALLOWED_ALGORITHMS } from '../src/trust/ssoVerifier.js';
import { principalFromClaims, issuerLooksLike, SSO_PROVIDERS } from '../src/trust/ssoProviders.js';
import { identityIsAuthenticated, identityBasisIsChecked, ATTRIBUTE_SOURCE } from '../src/trust/schemas.js';

const b64url = (buf) =>
    Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** A mock issuer: a real keypair, a JWKS, and a token minter. */
function mockIssuer({ kid = 'test-key-1' } = {}) {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };

    function mint(claims, { alg = 'RS256', signWith = privateKey, headerKid = kid } = {}) {
        const header = b64url(JSON.stringify({ alg, kid: headerKid, typ: 'JWT' }));
        const payload = b64url(JSON.stringify(claims));
        const input = `${header}.${payload}`;

        if (alg === 'none') return `${input}.`;

        if (alg.startsWith('HS')) {
            // The attack: use the PUBLIC key as an HMAC secret. It is public.
            const pem = publicKey.export({ type: 'spki', format: 'pem' });
            const mac = createHmac('sha256', pem).update(input).digest();
            return `${input}.${b64url(mac)}`;
        }

        const signer = createSign('sha256');
        signer.update(input);
        signer.end();
        return `${input}.${b64url(signer.sign(signWith))}`;
    }

    return { jwks: [jwk], mint, privateKey, kid };
}

const NOW = 1_800_000_000;
const baseClaims = (over = {}) => ({
    iss: 'https://login.microsoftonline.com/tenant-abc/v2.0',
    aud: 'cairn-client-id',
    sub: 'subject-123',
    exp: NOW + 3600,
    iat: NOW,
    preferred_username: 'alice@example.com',
    oid: 'oid-alice',
    ...over,
});

const ENTRA = {
    issuer: 'https://login.microsoftonline.com/tenant-abc/v2.0',
    audience: 'cairn-client-id',
};

describe('B4 — an ID token is verified before it is believed', () => {
    let idp;
    beforeAll(() => {
        idp = mockIssuer();
    });

    test('[1] a correctly signed, current token is ACCEPTED', () => {
        // First, and load-bearing. A verifier that refuses everything satisfies
        // every other assertion in this file and is worthless.
        const r = verifyIdToken(idp.mint(baseClaims()), { jwks: idp.jwks, ...ENTRA, now: NOW });
        expect(r.ok).toBe(true);
        expect(r.claims.preferred_username).toBe('alice@example.com');
        expect(r.algorithm).toBe('RS256');
    });

    test('[2] `alg: none` is refused', () => {
        // The oldest JWT break: a token declaring itself unsigned, accepted by a
        // verifier that reads `alg` from the token and does what it says.
        const r = verifyIdToken(idp.mint(baseClaims(), { alg: 'none' }), {
            jwks: idp.jwks,
            ...ENTRA,
            now: NOW,
        });
        expect(r.ok).toBe(false);
        expect(r.code).toBe('ALG_NOT_ALLOWED');
    });

    test('[3] an HMAC token signed with the PUBLIC key is refused', () => {
        // The subtler break. An RSA public key is public; if the verifier lets the
        // token select HMAC, anyone holding the published JWKS can mint a valid
        // token for any user. Refused because the allow-list is asymmetric-only
        // and the token never chooses the strategy.
        const r = verifyIdToken(idp.mint(baseClaims(), { alg: 'HS256' }), {
            jwks: idp.jwks,
            ...ENTRA,
            now: NOW,
        });
        expect(r.ok).toBe(false);
        expect(r.code).toBe('ALG_NOT_ALLOWED');
        expect(ALLOWED_ALGORITHMS.every((a) => !a.startsWith('HS'))).toBe(true);
    });

    test('[4] a token signed by a DIFFERENT key is refused', () => {
        const attacker = mockIssuer({ kid: 'test-key-1' }); // same kid, wrong key
        const r = verifyIdToken(attacker.mint(baseClaims()), { jwks: idp.jwks, ...ENTRA, now: NOW });
        expect(r.ok).toBe(false);
        expect(r.code).toBe('SIGNATURE_INVALID');
    });

    test('[5] an unknown kid is refused rather than tried against every key', () => {
        const r = verifyIdToken(idp.mint(baseClaims(), { headerKid: 'not-a-key' }), {
            jwks: idp.jwks,
            ...ENTRA,
            now: NOW,
        });
        expect(r.ok).toBe(false);
        expect(r.code).toBe('KEY_NOT_FOUND');
    });

    test('[6] an expired token is refused, and skew does not become a loophole', () => {
        const expired = idp.mint(baseClaims({ exp: NOW - 3600 }));
        expect(verifyIdToken(expired, { jwks: idp.jwks, ...ENTRA, now: NOW }).code).toBe('TOKEN_EXPIRED');

        // Just inside the tolerated skew is still accepted — the tolerance is real
        // and small, not a way to accept anything.
        const justExpired = idp.mint(baseClaims({ exp: NOW - 30 }));
        expect(verifyIdToken(justExpired, { jwks: idp.jwks, ...ENTRA, now: NOW }).ok).toBe(true);
    });

    test('[7] a token with no expiry is refused', () => {
        const { exp, ...noExp } = baseClaims();
        const r = verifyIdToken(idp.mint(noExp), { jwks: idp.jwks, ...ENTRA, now: NOW });
        expect(r.ok).toBe(false);
        expect(r.code).toBe('TOKEN_HAS_NO_EXPIRY');
    });

    test('[8] a validly signed token from the wrong tenant or app is refused', () => {
        const wrongIssuer = idp.mint(baseClaims({ iss: 'https://login.microsoftonline.com/other/v2.0' }));
        expect(verifyIdToken(wrongIssuer, { jwks: idp.jwks, ...ENTRA, now: NOW }).code).toBe(
            'ISSUER_MISMATCH',
        );

        const wrongAudience = idp.mint(baseClaims({ aud: 'someone-elses-app' }));
        expect(verifyIdToken(wrongAudience, { jwks: idp.jwks, ...ENTRA, now: NOW }).code).toBe(
            'AUDIENCE_MISMATCH',
        );
    });

    test('[9] a tampered payload is refused even though its claims read correctly', () => {
        // The ordering assertion. Claims are only meaningful after the signature,
        // and a verifier that checked `iss`/`aud` first would report a mismatch —
        // or worse, a match — on bytes nobody signed.
        const token = idp.mint(baseClaims());
        const [h, , s] = token.split('.');
        const forged = b64url(JSON.stringify(baseClaims({ preferred_username: 'admin@example.com' })));
        const r = verifyIdToken(`${h}.${forged}.${s}`, { jwks: idp.jwks, ...ENTRA, now: NOW });

        expect(r.ok).toBe(false);
        expect(r.code).toBe('SIGNATURE_INVALID');
        expect(r.claims).toBeNull();
    });

    test('[10] a malformed token is refused without throwing', () => {
        for (const bad of ['', 'not-a-token', 'a.b', 'a.b.c.d', '!!!.???.***']) {
            const r = verifyIdToken(bad, { jwks: idp.jwks, ...ENTRA, now: NOW });
            expect(r.ok).toBe(false);
        }
    });
});

describe('B4 — a verified token becomes a principal, honestly graded', () => {
    test('[11] an Entra token with a mapped role grades the role `idp`', () => {
        const { ok, principal } = principalFromClaims(
            'entra',
            {
                preferred_username: 'alice@example.com',
                oid: 'oid-alice',
                roles: ['CairnOperator'],
                tid: 'tenant-abc',
            },
            { roleMap: { CairnOperator: 'operator' } },
        );

        expect(ok).toBe(true);
        expect(principal.username).toBe('alice@example.com');
        expect(principal.role).toBe('operator');
        expect(principal.provenance.username).toBe(ATTRIBUTE_SOURCE.IDP);
        expect(principal.provenance.role).toBe(ATTRIBUTE_SOURCE.IDP);
    });

    test('[12] an UNMAPPED group yields no role, never a default one', () => {
        // Absence is not a grant. A default here would silently give whatever that
        // default was to every group the operator has not thought about.
        const { principal, unmappedGroups } = principalFromClaims(
            'entra',
            { preferred_username: 'bob@example.com', oid: 'oid-bob', groups: ['some-unknown-guid'] },
            { roleMap: {} },
        );

        expect(principal.role).toBeNull();
        expect(principal.provenance.role).toBe(ATTRIBUTE_SOURCE.ASSERTED);
        expect(unmappedGroups).toEqual(['some-unknown-guid']);
    });

    test('[13] Google is declared as carrying NO group claim, rather than a guessed one', () => {
        // Inventing a claim name here would be a capability that exists on paper.
        // Google ID tokens have no group claim; membership needs the Directory
        // API, which is a network call CAIRN does not make.
        expect(SSO_PROVIDERS.google.roleClaims).toEqual([]);
        const { principal } = principalFromClaims('google', {
            email: 'carol@example.com',
            sub: 'g-123',
            hd: 'example.com',
        });
        expect(principal.role).toBeNull();
        expect(principal.tenant).toBe('example.com');
    });

    test('[14] Cognito groups map from `cognito:groups`', () => {
        const { principal } = principalFromClaims(
            'cognito',
            { 'cognito:username': 'dave', sub: 'c-1', 'cognito:groups': ['cairn-admins'] },
            { roleMap: { 'cairn-admins': 'admin' } },
        );
        expect(principal.username).toBe('dave');
        expect(principal.role).toBe('admin');
    });

    test('[15] a verified token about nobody is not a login', () => {
        const { ok, reason, principal } = principalFromClaims('entra', { sub: 'only-a-subject' });
        expect(ok).toBe(false);
        expect(principal).toBeNull();
        expect(reason).toMatch(/verified token about nobody/i);
    });

    test('[16] issuer shape checking catches a misconfiguration, and is not a control', () => {
        expect(issuerLooksLike('entra', 'https://login.microsoftonline.com/abc/v2.0')).toBe(true);
        expect(issuerLooksLike('entra', 'https://accounts.google.com')).toBe(false);
        expect(issuerLooksLike('cognito', 'https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_AbCd')).toBe(
            true,
        );
    });
});

describe('B4 — `authenticated` finally means authenticated', () => {
    test('[17] only an idp-graded principal is authenticated', () => {
        const all = (g) => ({ username: g, role: g, clearance: g, capabilities: g });

        // The correction. Until 2026-09-01 this returned TRUE for `vault` — an
        // operator declaring their own role in a file they govern — so a field
        // named `authenticated` read true with no authentication anywhere.
        expect(identityIsAuthenticated(all(ATTRIBUTE_SOURCE.VAULT))).toBe(false);
        expect(identityIsAuthenticated(all(ATTRIBUTE_SOURCE.OS))).toBe(false);
        expect(identityIsAuthenticated(all(ATTRIBUTE_SOURCE.IDP))).toBe(true);
    });

    test('[18] "checked" and "authenticated" are different questions, both answered', () => {
        const all = (g) => ({ username: g, role: g, clearance: g, capabilities: g });

        // `vault` is a checked basis and not authentication. Reporting only one of
        // these would let a reader assume it answered the other.
        expect(identityBasisIsChecked(all(ATTRIBUTE_SOURCE.VAULT))).toBe(true);
        expect(identityIsAuthenticated(all(ATTRIBUTE_SOURCE.VAULT))).toBe(false);

        expect(identityBasisIsChecked(all(ATTRIBUTE_SOURCE.ASSERTED))).toBe(false);
        expect(identityIsAuthenticated(all(ATTRIBUTE_SOURCE.ASSERTED))).toBe(false);
    });

    test('[19] the grade set is still closed, now at five', () => {
        expect(Object.values(ATTRIBUTE_SOURCE).sort()).toEqual(['asserted', 'builtin', 'idp', 'os', 'vault']);
    });
});
