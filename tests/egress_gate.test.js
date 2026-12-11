/**
 * tests/egress_gate.test.js
 * --------------------------
 * Acceptance suite for ADR-0010 §2: what leaves this machine is classified,
 * policed and recorded.
 *
 * THE DEFECT THIS REPLACES. `generateCloudCompletion` already had an egress
 * control — an `egressScope` parameter, a size heuristic, a CAIRN contract log,
 * an approval prompt. It governed nothing: no caller anywhere passed the scope
 * (grep confirmed zero call sites), only `export_vault` prompted, and
 * classification was by caller declaration rather than by content.
 *
 * That is assessment finding C-1 in a new place: real code, imported, never on
 * the path requests take. It looks finished from the inside. So the FIRST test
 * here is structural — that the gate is on the path — because a cleverer
 * classifier that nothing calls is worth nothing.
 *
 * Runs fully offline. No provider is contacted.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-egress-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// A realistic-shaped token. Not a real credential.
const FAKE_TOKEN = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';

let gate;

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
    gate = await import('../src/trust/egressGate.js');
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the gate is on the path, not beside it', () => {
    test('generateCloudCompletion consults the egress gate before dispatching', async () => {
        // The C-1 lesson. This asserts placement, which is the property the old
        // control lacked — it was well-formed and unreachable.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/cloud_adapter.js'), 'utf8');

        const gateAt = src.indexOf('checkEgress');
        const dispatchAt = src.indexOf('switch (provider.toLowerCase())');

        expect(gateAt).toBeGreaterThan(-1);
        expect(dispatchAt).toBeGreaterThan(-1);
        expect(gateAt).toBeLessThan(dispatchAt);
    });

    test('the caller-declared risk level no longer decides anything', async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/cloud_adapter.js'), 'utf8');
        const body = src
            .split('\n')
            .filter((l) => !/^\s*(\/\/|\*)/.test(l))
            .join('\n');

        // The old shape: a scope string driving the decision directly.
        expect(body).not.toMatch(/isSensitiveScope|isLargeEgress/);
    });
});

describe('secrets never leave, at any boundary', () => {
    test.each([['local'], ['lan'], ['cloud']])('a token is denied at %s', async (boundary) => {
        const r = await gate.checkEgress({ payload: `my key is ${FAKE_TOKEN}`, boundary, ledger: false });

        expect(r.allowed).toBe(false);
        expect(r.tags).toContain('secret_like');
        // Denial at `local` is not about the destination. It is about never moving
        // a credential through a path that classifies, logs and records it.
        expect(r.reason).toMatch(/may never be sent/i);
        // Since 2.10.11 by the built-in floor, not by the default policy's list:
        // no egress_policy.json can lower it.
        expect(r.deniedBy).toBe('built-in floor');
    });

    test('detection names what it found, so the operator can remove it', () => {
        const c = gate.classify(`token: ${FAKE_TOKEN}`);
        expect(c.tags).toContain('secret_like');
        expect(c.evidence.secret_like.length).toBeGreaterThan(0);
        expect(c.evidence.secret_like[0]).toMatch(/GitHub token/i);
    });

    test('high-entropy strings are caught even with no matching pattern', () => {
        // The pass that catches the key shape nobody enumerated.
        const c = gate.classify('value = Xq7Lm2Rt9Zw4Bn6Vc8Kd3Hs5Jf1Pg0Ay2Ue4Ti6Oo');
        expect(c.tags).toContain('secret_like');
    });

    test('ordinary prose is not flagged', () => {
        const c = gate.classify('Please summarise the meeting notes from yesterday afternoon.');
        expect(c.tags).not.toContain('secret_like');
        expect(c.tags).toContain('conversation');
    });
});

describe('boundaries carry the operator decisions', () => {
    test('conversation reaches cloud without a prompt', async () => {
        const r = await gate.checkEgress({
            payload: 'what is the weather',
            boundary: 'cloud',
            ledger: false,
        });
        expect(r.allowed).toBe(true);
    });

    test('vault content is denied to cloud but allowed on the LAN', async () => {
        const hints = { includesVaultContext: true };
        const toCloud = await gate.checkEgress({ payload: 'x', boundary: 'cloud', hints, ledger: false });
        const toLan = await gate.checkEgress({ payload: 'x', boundary: 'lan', hints, ledger: false });

        expect(toCloud.allowed).toBe(false);
        // LAN counts as local: the operator's own hardware on their own network.
        expect(toLan.allowed).toBe(true);
    });

    test('file content asks before going to cloud', async () => {
        const r = await gate.checkEgress({
            payload: 'x',
            boundary: 'cloud',
            hints: { includesFileContent: true },
            ledger: false,
        });
        // Not true and not false. Callers must branch on `=== true`, because
        // 'ask' is truthy and a lazy check would approve everything needing consent.
        expect(r.allowed).toBe('ask');
    });

    test('the vault INDEX is separated from vault CONTENT, and routing still works', async () => {
        // The routing prompt has always carried script names and descriptions to
        // the cloud. Tagging that as vault_content would deny it and break routing
        // entirely; leaving it untagged would mean the gate reports "conversation"
        // for a payload containing vault metadata — a classification that lies.
        const r = await gate.checkEgress({
            payload: 'route this',
            boundary: 'cloud',
            hints: { includesVaultIndex: true },
            ledger: false,
        });
        expect(r.allowed).toBe(true);
        expect(r.tags).toContain('vault_index');
    });
});

describe('failure is closed, never open', () => {
    test('an unknown boundary sends nothing', async () => {
        const r = await gate.checkEgress({ payload: 'x', boundary: 'somewhere-new', ledger: false });
        expect(r.allowed).toBe(false);
        expect(r.deniedBy).toBe('policy');
    });

    test('an endpoint with no declared boundary is treated as cloud', async () => {
        // The most restrictive reading. An unlabelled endpoint silently inheriting
        // local-class policy would be an undetectable leak.
        expect(await gate.boundaryOf('not-configured')).toBe('cloud');
        expect(await gate.boundaryOf(null)).toBe('cloud');
    });

    test('a tag in no policy list is denied by default', async () => {
        const policy = JSON.parse(JSON.stringify(gate.DEFAULT_POLICY));
        policy.boundaries.cloud.allow = [];
        policy.boundaries.cloud.ask = [];
        policy.boundaries.cloud.deny = [];
        await fs.writeFile(path.join(TEST_VAULT, 'egress_policy.json'), JSON.stringify(policy), 'utf8');

        const r = await gate.checkEgress({ payload: 'plain text', boundary: 'cloud', ledger: false });
        expect(r.allowed).toBe(false);
        expect(r.deniedBy).toMatch(/default-deny/);

        await fs.rm(path.join(TEST_VAULT, 'egress_policy.json'), { force: true });
    });

    test('the operator can tighten the policy and the gate obeys', async () => {
        const policy = JSON.parse(JSON.stringify(gate.DEFAULT_POLICY));
        policy.boundaries.cloud.allow = policy.boundaries.cloud.allow.filter((t) => t !== 'vault_index');
        policy.boundaries.cloud.ask.push('vault_index');
        await fs.writeFile(path.join(TEST_VAULT, 'egress_policy.json'), JSON.stringify(policy), 'utf8');

        const r = await gate.checkEgress({
            payload: 'route this',
            boundary: 'cloud',
            hints: { includesVaultIndex: true },
            ledger: false,
        });
        expect(r.allowed).toBe('ask');

        await fs.rm(path.join(TEST_VAULT, 'egress_policy.json'), { force: true });
    });
});

describe('disclosure is recorded without recording the payload', () => {
    test('a permitted egress is ledgered with tags and size, never content', async () => {
        const CANARY = 'ZZZ-canary-string-that-must-not-be-stored-ZZZ';

        await gate.checkEgress({
            payload: `please summarise ${CANARY}`,
            boundary: 'cloud',
            pillar: 'PATH',
            purpose: 'routing',
            ledger: true,
        });

        const { listDecisions } = await import('../src/trust/ledgerStore.js');
        const entries = listDecisions({ limit: 50 }).filter((d) => d.decision === 'DATA_EGRESS');
        expect(entries.length).toBeGreaterThan(0);

        const serialised = JSON.stringify(entries);
        // A ledger that stored what it was protecting would be the leak it exists
        // to prevent.
        expect(serialised).not.toContain(CANARY);
        expect(serialised).toMatch(/conversation/);
        expect(serialised).toMatch(/PERMITTED/);
    });

    test('the disclosure is linked to the session that caused it', async () => {
        // `appendDecision` has always taken a `traceId` and this write never
        // passed one, so every DATA_EGRESS record was an orphan: an auditor with
        // a session in front of them could not ask what left during it. The T4
        // walk found 350 such records in a real vault and not one traceable.
        //
        // The same defect this file's header describes about `egressScope` — a
        // parameter that exists, is threaded to the edge, and dropped there.
        const traceId = `t4-trace-${Date.now()}`;
        await gate.checkEgress({
            payload: 'an ordinary sentence with nothing sensitive in it',
            boundary: 'cloud',
            pillar: 'PATH',
            purpose: 'routing',
            hints: { traceId },
            ledger: true,
        });

        const { listDecisions } = await import('../src/trust/ledgerStore.js');
        const mine = listDecisions({ traceId, limit: 20 }).filter((d) => d.decision === 'DATA_EGRESS');
        expect(mine.length).toBeGreaterThan(0);

        // And a caller with no trace still records: a disclosure without a
        // session is worth less than one with, and far more than none.
        await gate.checkEgress({
            payload: 'another ordinary sentence',
            boundary: 'cloud',
            pillar: 'PATH',
            purpose: 'routing',
            ledger: true,
        });
        const untraced = listDecisions({ limit: 50 }).filter(
            (d) => d.decision === 'DATA_EGRESS' && !d.traceId,
        );
        expect(untraced.length).toBeGreaterThan(0);
    });
});
