/**
 * tests/sso_session_identity.test.js
 * ----------------------------------
 * v3 B4, the half that matters — SSO is WIRED IN.
 *
 * The verifier and the provider mapping were built first and, for one commit,
 * were referenced by tests and nothing else: a capability that existed as a
 * function and was described as working while being wired to nothing. That is the
 * `resolveBacking` shape (§82), and `docs/CLAIMS.md` recorded it rather than
 * letting it be discovered later.
 *
 * This file asserts the part that closes it: that binding a verified principal to
 * a session **changes who `resolveIdentity` names**, and therefore who the ledger
 * records — because `authorizeAction` writes `identity.username` as the actor.
 *
 * WHAT WOULD PASS A BAD VERSION OF THIS SUITE
 * A `resolveIdentity` that always returned the SSO principal, or one that ignored
 * sessions entirely. So the tests that carry the claim are the pair:
 *
 *   [1] with no session, the answer is unchanged — the desktop still works
 *   [2] with a bound session, the answer is the person
 *   [6] when the token expires, it reverts — and reverts VISIBLY, to a weaker
 *       grade, rather than continuing to vouch for someone the IdP has stopped
 *       vouching for
 */

import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { generateKeyPairSync, createSign } from 'node:crypto';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-sso-session-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

const { resolveIdentity } = await import('../src/trust/governanceGate.js');
const { bindSession, unbindSession, sessionPrincipal, _clearSessions, MAX_SESSIONS } =
    await import('../src/trust/ssoSession.js');
const { ATTRIBUTE_SOURCE } = await import('../src/trust/schemas.js');

const b64url = (b) =>
    Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWKS = [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }];

const NOW = 1_800_000_000;

function mint(claims) {
    const h = b64url(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
    const p = b64url(JSON.stringify(claims));
    const s = createSign('sha256');
    s.update(`${h}.${p}`);
    s.end();
    return `${h}.${p}.${b64url(s.sign(privateKey))}`;
}

const CONFIG = {
    enabled: true,
    provider: 'entra',
    issuer: 'https://login.microsoftonline.com/t/v2.0',
    audience: 'cairn',
    jwks: JWKS,
    roleMap: { CairnOperator: 'operator' },
};

const claims = (over = {}) => ({
    iss: CONFIG.issuer,
    aud: CONFIG.audience,
    sub: 'sub-alice',
    oid: 'oid-alice',
    preferred_username: 'alice@example.com',
    roles: ['CairnOperator'],
    exp: NOW + 3600,
    ...over,
});

beforeAll(async () => {
    await fs.mkdir(TEST_VAULT, { recursive: true });
});
afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});
beforeEach(() => _clearSessions());

describe('B4 — a bound session changes who the ledger will name', () => {
    test('[1] with NO session, identity is unchanged — the desktop still works', async () => {
        // Load-bearing. Every other assertion here is also satisfied by a change
        // that broke the ordinary single-operator path, which is most installs.
        const id = await resolveIdentity();
        expect(id.username).toBeTruthy();
        expect(id.identityAuthenticated).toBe(false);
        expect(id.provenance.username).toBe(ATTRIBUTE_SOURCE.OS);
    });

    test('[2] with a bound session, identity is the PERSON, graded idp', async () => {
        const r = bindSession('sess-1', mint(claims()), CONFIG, { now: NOW });
        expect(r.ok).toBe(true);

        const id = await resolveIdentity({ sessionId: 'sess-1' });
        expect(id.username).toBe('alice@example.com');
        expect(id.role).toBe('operator');
        expect(id.provenance.username).toBe(ATTRIBUTE_SOURCE.IDP);
        // The first time in this product's history that this is true.
        expect(id.identityAuthenticated).toBe(false); // clearance/capabilities are still the node's
        expect(id.provenance.role).toBe(ATTRIBUTE_SOURCE.IDP);
    });

    test('[3] two sessions on one node are two different people', async () => {
        // The defect this feature exists for. Before it, both of these resolved to
        // the account the server process runs as, and the ledger could not tell
        // them apart (§93.2).
        bindSession('sess-a', mint(claims()), CONFIG, { now: NOW });
        bindSession(
            'sess-b',
            mint(claims({ preferred_username: 'bob@example.com', oid: 'oid-bob', roles: [] })),
            CONFIG,
            { now: NOW },
        );

        const a = await resolveIdentity({ sessionId: 'sess-a' });
        const b = await resolveIdentity({ sessionId: 'sess-b' });

        expect(a.username).toBe('alice@example.com');
        expect(b.username).toBe('bob@example.com');
        expect(a.username).not.toBe(b.username);
    });

    test('[4] an unknown session falls back to the process owner, not to the last login', async () => {
        bindSession('sess-1', mint(claims()), CONFIG, { now: NOW });
        const other = await resolveIdentity({ sessionId: 'never-logged-in' });
        expect(other.username).not.toBe('alice@example.com');
        expect(other.provenance.username).toBe(ATTRIBUTE_SOURCE.OS);
    });

    test('[5] a login with no mapped role grants NO role, and says so', async () => {
        const r = bindSession('sess-norole', mint(claims({ roles: ['SomeGroupNobodyMapped'] })), CONFIG, {
            now: NOW,
        });
        expect(r.ok).toBe(true);
        expect(r.principal.role).toBeNull();

        const id = await resolveIdentity({ sessionId: 'sess-norole' });
        // It gets the SAME build default a local operator with no principal file
        // gets — no more privileged for having logged in. Passing `[]` here looked
        // right and was not: `createIdentityContext` substitutes its own default,
        // so an SSO user with no mapped group silently became "Enterprise
        // Architect" while a local one gets "operator". Found by this test.
        expect(id.roles).toEqual(['operator']);
        // And it is graded as the build constant it is. Never IDP — the provider
        // said nothing about a role — and not ASSERTED, which would imply somebody
        // claimed it.
        expect(id.provenance.role).toBe(ATTRIBUTE_SOURCE.BUILTIN);
        expect(id.identityAuthenticated).toBe(false);
    });

    test('[6] an expired token reverts to the process owner, visibly', async () => {
        bindSession('sess-exp', mint(claims({ exp: NOW + 60 })), CONFIG, { now: NOW });
        expect(sessionPrincipal('sess-exp', { now: NOW })).toBeTruthy();

        // Past the token's own expiry. CAIRN does not refresh, so it stops
        // vouching exactly when the provider did.
        expect(sessionPrincipal('sess-exp', { now: NOW + 3600 })).toBeNull();

        const id = await resolveIdentity({ sessionId: 'sess-exp' });
        expect(id.username).not.toBe('alice@example.com');
        // The downgrade is legible in the record, not silent.
        expect(id.provenance.username).toBe(ATTRIBUTE_SOURCE.OS);
    });

    test('[7] expiry comes from the token, never from a policy of ours', async () => {
        const r = bindSession('sess-exp2', mint(claims({ exp: NOW + 123 })), CONFIG, { now: NOW });
        expect(r.expiresAt).toBe(NOW + 123);
    });

    test('[8] a token that fails verification binds nothing', async () => {
        const tampered = mint(claims()).replace(/\.[^.]+$/, '.bm90LWEtc2lnbmF0dXJl');
        const r = bindSession('sess-bad', tampered, CONFIG, { now: NOW });

        expect(r.ok).toBe(false);
        expect(sessionPrincipal('sess-bad', { now: NOW })).toBeNull();
        const id = await resolveIdentity({ sessionId: 'sess-bad' });
        expect(id.username).not.toBe('alice@example.com');
    });

    test('[9] SSO disabled refuses the login rather than binding a principal', async () => {
        const r = bindSession('sess-off', mint(claims()), { ...CONFIG, enabled: false }, { now: NOW });
        expect(r.ok).toBe(false);
        expect(r.code).toBe('SSO_DISABLED');
    });

    test('[10] logout unbinds, and the next call is the process owner again', async () => {
        bindSession('sess-out', mint(claims()), CONFIG, { now: NOW });
        expect(unbindSession('sess-out')).toBe(true);
        const id = await resolveIdentity({ sessionId: 'sess-out' });
        expect(id.username).not.toBe('alice@example.com');
    });

    test('[11] session tracking is bounded, and refuses rather than displacing', async () => {
        // Evicting a live session to make room would attribute somebody else's next
        // action to the process owner without either of them being told.
        for (let i = 0; i < MAX_SESSIONS; i++) {
            bindSession(`bulk-${i}`, mint(claims()), CONFIG, { now: NOW });
        }
        const r = bindSession('one-too-many', mint(claims()), CONFIG, { now: NOW });
        expect(r.ok).toBe(false);
        expect(r.code).toBe('TOO_MANY_SESSIONS');
        // And the sessions already bound are untouched.
        expect(sessionPrincipal('bulk-0', { now: NOW })).toBeTruthy();
    });
});
