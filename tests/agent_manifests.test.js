/**
 * tests/agent_manifests.test.js
 * ------------------------------
 * ADR-0018 §1, §2 and §5. v3 B5 T5–T7.
 *
 * ── DRIVEN AGAINST REAL CRYPTOGRAPHY ────────────────────────────────────────
 *
 * Real Ed25519 keypairs, real signatures, the shipped verifier, and the same
 * `canonicalPolicyJson` the corporate policy path uses. Nothing here is mocked,
 * because the failure this is guarding against is a signature that verifies when
 * it should not — and a mock cannot fail that way.
 *
 * ── THE THREE PROPERTIES WORTH MORE THAN THE REST ───────────────────────────
 *
 * **1. Expiry is re-checked on every read.** ADR-0016's finding cost a live
 * fail-open in the corporate policy path: the verdict was cached, so a
 * long-running node kept an expired policy valid indefinitely. The test drives
 * ONE unchanged file against TWO clocks and requires two different answers.
 *
 * **2. An unavailable revocation list is not an empty one.** `isRevoked` returns
 * `null` for unknown, and a build that collapsed that to `false` would pass every
 * test that only asked "is the revoked agent refused". So the tests assert the
 * `null` directly, in four different ways of being unavailable.
 *
 * **3. Delegation narrows and never widens.** The confused deputy is the failure
 * §2 exists to close, so the chain test gives the sub-agent a scope its caller
 * does NOT hold and requires the intersection to drop it.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `agent-manifests-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(path.join(SUITE_VAULT, 'agents', 'publishers'), { recursive: true });

const {
    loadAgentManifest,
    signAgentManifest,
    generatePublisherKeypair,
    MANIFEST_STATE,
    _clearManifestCache,
} = await import('../src/trust/agentManifest.js');
const { loadRevocations, isRevoked, signRevocationList, versionInRange, REVOCATION_STATE } =
    await import('../src/trust/agentRevocation.js');
const { resolveAgentChain } = await import('../src/trust/agentChain.js');
const { DENIAL } = await import('../src/trust/denialCodes.js');
const { AGENT_SCOPE } = await import('../src/trust/agentScopes.js');

const AGENTS = path.join(SUITE_VAULT, 'agents');
const KEYS = generatePublisherKeypair();
const OTHER = generatePublisherKeypair();

const T0 = Date.parse('2026-09-03T12:00:00.000Z');
const YEAR = 365 * 24 * 60 * 60 * 1000;

async function publish(agentId, overrides = {}, { sign = true, key = KEYS.privateKey } = {}) {
    const manifest = {
        agentId,
        publisher: 'acme',
        version: '1.4.0',
        capabilities: [AGENT_SCOPE.FS_READ, AGENT_SCOPE.EXEC_SANDBOX],
        maxDelegationDepth: 1,
        issuedAt: new Date(T0 - YEAR).toISOString(),
        expiresAt: new Date(T0 + YEAR).toISOString(),
        ...overrides,
    };
    const body = sign ? signAgentManifest(manifest, key) : manifest;
    await fs.mkdir(path.join(AGENTS, agentId), { recursive: true });
    await fs.writeFile(
        path.join(AGENTS, agentId, 'agent-manifest.json'),
        JSON.stringify(body, null, 2),
        'utf8',
    );
    _clearManifestCache();
    return body;
}

beforeAll(async () => {
    await fs.writeFile(path.join(AGENTS, 'publishers', 'acme.pem'), KEYS.publicKey, 'utf8');
});

beforeEach(() => {
    _clearManifestCache();
    delete process.env.CAIRN_AGENT_DEV_UNSIGNED;
    delete process.env.CAIRN_AGENT_REVOCATION_POSTURE;
});

// ─────────────────────────────────────────────────────────────────────────────
// §1 — signed manifests
// ─────────────────────────────────────────────────────────────────────────────

describe('§1 a manifest is what its publisher signed', () => {
    test('a genuine signature verifies, and the scopes come through', async () => {
        await publish('good-agent');
        const m = loadAgentManifest('good-agent', { now: T0 });

        expect(m.state).toBe(MANIFEST_STATE.VERIFIED);
        expect(m.verified).toBe(true);
        expect(m.scopes).toEqual([AGENT_SCOPE.FS_READ, AGENT_SCOPE.EXEC_SANDBOX]);
        expect(m.publisher).toBe('acme');
    });

    test('one edited byte and it no longer verifies', async () => {
        const signed = await publish('tampered');
        // The capability an attacker would add. The signature is untouched.
        signed.capabilities.push(AGENT_SCOPE.EXEC_HOST);
        await fs.writeFile(
            path.join(AGENTS, 'tampered', 'agent-manifest.json'),
            JSON.stringify(signed, null, 2),
            'utf8',
        );
        _clearManifestCache();

        const m = loadAgentManifest('tampered', { now: T0 });
        expect(m.state).toBe(MANIFEST_STATE.UNVERIFIED);
        expect(m.verified).toBe(false);
        expect(m.scopes).toEqual([]);
        expect(m.reason).toMatch(/modified since/i);
    });

    test('a signature by the wrong publisher key is not evidence', async () => {
        await publish('impostor', {}, { key: OTHER.privateKey });
        expect(loadAgentManifest('impostor', { now: T0 }).state).toBe(MANIFEST_STATE.UNVERIFIED);
    });

    test('no publisher key means UNVERIFIED, never "no objection"', async () => {
        await publish('unknown-publisher', { publisher: 'nobody' });
        const m = loadAgentManifest('unknown-publisher', { now: T0 });
        expect(m.state).toBe(MANIFEST_STATE.UNVERIFIED);
        expect(m.reason).toMatch(/signature nobody can check/i);
    });

    test('a manifest signed for one agent does not describe another', async () => {
        // The signature is perfectly valid. It is about somebody else.
        await publish('agent-a', { agentId: 'agent-b' });
        const m = loadAgentManifest('agent-a', { now: T0 });
        expect(m.state).toBe(MANIFEST_STATE.MALFORMED);
    });

    test('a damaged manifest is left in place and grants nothing', async () => {
        await fs.mkdir(path.join(AGENTS, 'broken'), { recursive: true });
        const file = path.join(AGENTS, 'broken', 'agent-manifest.json');
        await fs.writeFile(file, '{ not json', 'utf8');
        _clearManifestCache();

        expect(loadAgentManifest('broken', { now: T0 }).state).toBe(MANIFEST_STATE.UNREADABLE);
        expect(await fs.readFile(file, 'utf8')).toBe('{ not json');
    });

    test('EXPIRY IS RE-CHECKED ON EVERY READ — one file, two clocks, two answers', async () => {
        // ADR-0016's finding, which cost a live fail-open in the corporate policy
        // path. Nothing about the file changes when it expires; only the clock
        // moves, so a cached verdict is a permanently valid expired manifest.
        await publish('ticking', { expiresAt: new Date(T0 + 1000).toISOString() });

        const before = loadAgentManifest('ticking', { now: T0 });
        expect(before.state).toBe(MANIFEST_STATE.VERIFIED);

        // No cache clear, deliberately: the signature may be cached, the verdict
        // may not, and this line is the difference.
        const after = loadAgentManifest('ticking', { now: T0 + 2000 });
        expect(after.state).toBe(MANIFEST_STATE.EXPIRED);
        expect(after.scopes).toEqual([]);
        expect(after.reason).toMatch(/signature is still genuine/i);
    });

    test('a missing maxDelegationDepth is 0, not unlimited', async () => {
        await publish('no-depth', { maxDelegationDepth: undefined });
        expect(loadAgentManifest('no-depth', { now: T0 }).maxDelegationDepth).toBe(0);
    });
});

describe('§1 development mode marks, it does not loosen', () => {
    test('an unsigned manifest is refused when the mode is off', async () => {
        await publish('dev-agent', {}, { sign: false });
        const m = loadAgentManifest('dev-agent', { now: T0 });
        expect(m.state).toBe(MANIFEST_STATE.UNVERIFIED);
        expect(m.scopes).toEqual([]);
    });

    test('with the mode on it is USABLE and still UNVERIFIED — both, never one', async () => {
        await publish('dev-agent', {}, { sign: false });
        process.env.CAIRN_AGENT_DEV_UNSIGNED = '1';
        _clearManifestCache();

        const m = loadAgentManifest('dev-agent', { now: T0 });
        expect(m.state).toBe(MANIFEST_STATE.UNSIGNED);
        expect(m.usable).toBe(true);
        // The line the whole consequence rests on. A build that reported
        // verified: true here has ended the item.
        expect(m.verified).toBe(false);
    });
});

describe('§3 exec:host in a manifest depends on who is asking', () => {
    test('withheld from an agent arriving through the gateway', async () => {
        await publish('hosty', { capabilities: [AGENT_SCOPE.FS_READ, AGENT_SCOPE.EXEC_HOST] });
        const m = loadAgentManifest('hosty', { now: T0, inbound: true });
        expect(m.scopes).toEqual([AGENT_SCOPE.FS_READ]);
        expect(m.withheld).toEqual([AGENT_SCOPE.EXEC_HOST]);
    });

    test('kept for a first-party agent, which the ADR says is a different relationship', async () => {
        await publish('hosty', { capabilities: [AGENT_SCOPE.FS_READ, AGENT_SCOPE.EXEC_HOST] });
        _clearManifestCache();
        const m = loadAgentManifest('hosty', { now: T0, inbound: false });
        expect(m.scopes).toContain(AGENT_SCOPE.EXEC_HOST);
    });

    test('and inbound is the DEFAULT, so a caller that forgets gets the narrow answer', async () => {
        await publish('hosty', { capabilities: [AGENT_SCOPE.EXEC_HOST] });
        _clearManifestCache();
        expect(loadAgentManifest('hosty', { now: T0 }).scopes).toEqual([]);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// §5 — revocation
// ─────────────────────────────────────────────────────────────────────────────

describe('§5 an unavailable revocation list is NOT an empty one', () => {
    async function publishList(entries, { sign = true, key = KEYS.privateKey, issuedAt = null } = {}) {
        const list = {
            issuedAt: issuedAt ?? new Date(T0 - 86400000).toISOString(),
            revocations: entries,
        };
        const body = sign ? signRevocationList(list, key) : list;
        await fs.writeFile(path.join(AGENTS, 'revocations.json'), JSON.stringify(body, null, 2), 'utf8');
        await fs.writeFile(path.join(AGENTS, 'revocations.pem'), KEYS.publicKey, 'utf8');
    }

    afterEach(async () => {
        await fs.rm(path.join(AGENTS, 'revocations.json'), { force: true });
        await fs.rm(path.join(AGENTS, 'revocations.pem'), { force: true });
    });

    test('no list at all: unknown, and it says revocation is not configured', () => {
        const v = isRevoked({ agentId: 'anything', version: '1.0.0' });
        // NOT false. "Nothing is revoked" and "nobody has told me" are different
        // answers, and only one of them is evidence.
        expect(v.revoked).toBeNull();
        expect(v.known).toBe(false);
        expect(v.reason).toMatch(/not the same as nothing being revoked/i);
    });

    test('an unparseable list: unknown, and explicitly not read as empty', async () => {
        await fs.writeFile(path.join(AGENTS, 'revocations.json'), '{ broken', 'utf8');
        await fs.writeFile(path.join(AGENTS, 'revocations.pem'), KEYS.publicKey, 'utf8');
        expect(loadRevocations({ now: T0 }).state).toBe(REVOCATION_STATE.UNAVAILABLE);
        expect(isRevoked({ agentId: 'x', version: '1' }, loadRevocations({ now: T0 })).revoked).toBeNull();
    });

    test('a list whose signature does not verify is not used at all', async () => {
        // Exactly what removing a revocation would produce.
        await publishList([{ agentId: 'bad', versionRange: '*', reason: 'compromised' }]);
        const raw = JSON.parse(await fs.readFile(path.join(AGENTS, 'revocations.json'), 'utf8'));
        raw.revocations = [];
        await fs.writeFile(path.join(AGENTS, 'revocations.json'), JSON.stringify(raw), 'utf8');

        const l = loadRevocations({ now: T0 });
        expect(l.state).toBe(REVOCATION_STATE.UNAVAILABLE);
        expect(l.reason).toMatch(/does not match its signature/i);
    });

    test('a revoked agent is revoked, and the reason travels', async () => {
        await publishList([
            {
                agentId: 'bad',
                publisher: 'acme',
                versionRange: '<=1.4.0',
                reason: 'key compromise',
                revokedAt: '2026-09-01',
            },
        ]);
        const v = isRevoked(
            { agentId: 'bad', publisher: 'acme', version: '1.4.0' },
            loadRevocations({ now: T0 }),
        );

        expect(v.revoked).toBe(true);
        expect(v.reason).toMatch(/key compromise/);
        // §5: the age travels with every decision either way.
        expect(v.ageMs).toBe(86400000);
    });

    test('a later version outside the range is not revoked', async () => {
        await publishList([{ agentId: 'bad', versionRange: '<=1.4.0', reason: 'x' }]);
        const v = isRevoked({ agentId: 'bad', version: '1.4.1' }, loadRevocations({ now: T0 }));
        expect(v.revoked).toBe(false);
        expect(v.known).toBe(true);
    });

    test('a range this build cannot parse is UNKNOWN, not a pass and not a fail', async () => {
        await publishList([{ agentId: 'bad', versionRange: '^1.x || ~2', reason: 'x' }]);
        const v = isRevoked({ agentId: 'bad', version: '1.4.0' }, loadRevocations({ now: T0 }));
        // Saying "not revoked" ignores a revocation somebody published; saying
        // "revoked" disables an agent on a typo.
        expect(v.revoked).toBeNull();
        expect(v.reason).toMatch(/cannot parse/i);
    });

    test('version ranges', () => {
        expect(versionInRange('1.4.0', '*')).toEqual({ match: true, rangeUnderstood: true });
        expect(versionInRange('1.4.0', '1.4.0').match).toBe(true);
        expect(versionInRange('1.4.0', '<=1.4.0').match).toBe(true);
        expect(versionInRange('1.4.1', '<=1.4.0').match).toBe(false);
        expect(versionInRange('2.0.0', '>1.9.9').match).toBe(true);
        expect(versionInRange('1.4.0', '^1').rangeUnderstood).toBe(false);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// §2 — delegation
// ─────────────────────────────────────────────────────────────────────────────

describe('§2 delegation narrows, and never widens', () => {
    test('no chain constrains nothing, and says so', () => {
        const r = resolveAgentChain([], { now: T0 });
        expect(r.ok).toBe(true);
        expect(r.scopes).toBeNull();
    });

    test('THE CONFUSED DEPUTY: a sub-agent cannot hold what its caller does not', async () => {
        // The caller holds fs:read + exec:sandbox. The sub-agent's own manifest
        // ALSO declares fs:write:workspace — a scope its caller was never granted.
        // If the intersection were over the acting agent alone, invoking it would
        // hand back a capability the caller could not have asked for directly.
        await publish('caller', { capabilities: [AGENT_SCOPE.FS_READ, AGENT_SCOPE.EXEC_SANDBOX] });
        await publish('sub', {
            capabilities: [AGENT_SCOPE.FS_READ, AGENT_SCOPE.FS_WRITE_WORKSPACE],
            maxDelegationDepth: 3,
        });

        const r = resolveAgentChain(['caller', 'sub'], { now: T0 });
        expect(r.ok).toBe(true);
        expect(r.scopes).toEqual([AGENT_SCOPE.FS_READ]);
        expect(r.scopes).not.toContain(AGENT_SCOPE.FS_WRITE_WORKSPACE);
        expect(r.scopes).not.toContain(AGENT_SCOPE.EXEC_SANDBOX);
    });

    test('depth is the MINIMUM across the chain, so a permissive leaf cannot undo a strict root', async () => {
        await publish('strict-root', { maxDelegationDepth: 0 });
        await publish('permissive-leaf', { maxDelegationDepth: 9 });

        const r = resolveAgentChain(['strict-root', 'permissive-leaf'], { now: T0 });
        expect(r.ok).toBe(false);
        expect(r.denial.code).toBe(DENIAL.DELEGATION_DEPTH);
        expect(r.denial.reason).toMatch(/minimum across the chain/i);
    });

    test('a chain within the permitted depth is allowed', async () => {
        await publish('root', { maxDelegationDepth: 1 });
        await publish('leaf', { maxDelegationDepth: 1 });
        expect(resolveAgentChain(['root', 'leaf'], { now: T0 }).ok).toBe(true);
    });

    test('an unverifiable link refuses the whole chain, naming that link', async () => {
        await publish('root', { maxDelegationDepth: 2 });
        await publish('rotten', {}, { key: OTHER.privateKey });

        const r = resolveAgentChain(['root', 'rotten'], { now: T0 });
        expect(r.ok).toBe(false);
        expect(r.denial.code).toBe(DENIAL.AGENT_UNVERIFIED);
        expect(r.denial.principal).toBe('agent:rotten');
    });

    test('one unsigned link marks the WHOLE chain unverified', async () => {
        await publish('root', { maxDelegationDepth: 2 });
        await publish('devlink', {}, { sign: false });
        process.env.CAIRN_AGENT_DEV_UNSIGNED = '1';
        _clearManifestCache();

        const r = resolveAgentChain(['root', 'devlink'], { now: T0 });
        expect(r.ok).toBe(true);
        // A decision resting on one unverified manifest is an unverified
        // decision — the mark belongs to the chain, not to the link.
        expect(r.verified).toBe(false);
    });

    test('the strict posture refuses what it cannot establish; disclose proceeds and marks', async () => {
        await publish('lonely', { maxDelegationDepth: 1 });

        // No revocation list on disk, so status is unknown.
        const disclosed = resolveAgentChain(['lonely'], { now: T0 });
        expect(disclosed.ok).toBe(true);
        expect(disclosed.revocationKnown).toBe(false);

        process.env.CAIRN_AGENT_REVOCATION_POSTURE = 'strict';
        const strict = resolveAgentChain(['lonely'], { now: T0 });
        expect(strict.ok).toBe(false);
        expect(strict.denial.code).toBe(DENIAL.AGENT_UNVERIFIED);
        expect(strict.denial.reason).toMatch(/strict posture/i);
    });
});
