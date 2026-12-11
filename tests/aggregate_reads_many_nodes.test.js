/**
 * tests/aggregate_reads_many_nodes.test.js
 * -----------------------------------------
 * v3 D1 T3. Many nodes' evidence, read across, without pooling it.
 *
 * ── WHAT THESE TESTS ARE SHAPED AROUND ──────────────────────────────────────
 *
 * Not "can it add up". The failures that matter to an organisation reading a
 * cross-machine report are the ones where a number quietly says more than it
 * knows:
 *
 *   **a bundle that does not verify, silently dropped.** Twenty bundles with
 *   three tampered is not seventeen bundles — it is seventeen counted and three
 *   an organisation believes it has and does not. Dropping them produces a
 *   smaller, cleaner, wrong number, and nobody reading it can tell.
 *
 *   **overlapping windows, counted twice.** Weekly exports share decisions.
 *   Summing `manifest.counts.decisions` inflates an estate's activity, and the
 *   inflation grows with how carefully the operator exports.
 *
 *   **two machines sharing a declared name, merged into one.** The name is
 *   operator-declared (T1 grades it `vault`); the fingerprint is derived.
 *   Joining on the name would present a convention as an identity.
 *
 * Each is unrecoverable by whoever reads the output, which is why they are
 * asserted here rather than left to the reader.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `aggregate-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const lm = await import('../src/licensing/licenseManager.js');
lm.__setIssuerKeyPathsForTests(SUITE_VAULT);
const keys = lm.generateIssuerKeypair();

const { nameNode } = await import('../src/trust/nodeIdentity.js');
const { initLedger, appendDecision } = await import('../src/trust/ledgerStore.js');
const { exportEvidenceBundle } = await import('../src/compliance/evidenceBundle.js');
const { aggregate, readBundle, parseExpectedNodes, render, BUNDLE_STATE } =
    await import('../tools/cairn-aggregate/cairn-aggregate.mjs');

initLedger();

const readManifest = async (dir) => JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));

/** Sign a manifest the way `exportEvidenceBundle` does: over its exact bytes. */
async function reseal(dir, manifest) {
    const json = JSON.stringify(manifest, null, 2);
    await fs.writeFile(path.join(dir, 'manifest.json'), json, 'utf8');
    const sig = crypto.sign(null, Buffer.from(json, 'utf8'), crypto.createPrivateKey(keys.privateKey));
    await fs.writeFile(path.join(dir, 'signature.txt'), sig.toString('base64'), 'utf8');
}

/**
 * Export a real bundle, then place it under `root` as though it came from
 * another machine.
 *
 * The relabelling is re-SEALED, so what lands in the aggregate root is a
 * genuinely valid bundle for that node — not a fixture that happens to be
 * shaped right. One machine cannot produce two fingerprints (T1 makes sure of
 * that, deliberately), so this is how a three-node estate gets built on one.
 *
 * `decisions` is how many NEW records to append first. An export with no window
 * carries the whole ledger, so a bundle holds every decision this suite has made
 * to that point — which is why nothing below asserts a hard-coded count. Each
 * assertion is against the bundle's own signed `counts.decisions`, which is the
 * stronger property anyway: the aggregate agrees with what the node sealed.
 */
async function bundleFrom(root, { name, fingerprint, decisions = 1 }) {
    for (let i = 0; i < decisions; i++) {
        appendDecision({
            actor: 'tester',
            decision: `ALLOW probe ${randomUUID().slice(0, 8)}`,
            outcome: 'EXECUTED',
            reasoning: 'aggregate fixture',
            payload: {},
        });
    }
    const { dir } = await exportEvidenceBundle({
        reason: `export for ${name}`,
        sign: true,
        privateKeyPem: keys.privateKey,
    });

    const dest = path.join(root, `${name}-${randomUUID().slice(0, 8)}`);
    await fs.cp(dir, dest, { recursive: true });

    const m = await readManifest(dest);
    m.node = { name, fingerprint, state: 'NAMED', nameBasis: 'vault' };
    await reseal(dest, m);
    return dest;
}

/** What the node itself sealed as its decision count. */
const sealedCount = async (dir) => (await readManifest(dir)).counts.decisions;

const freshRoot = async () => {
    const d = path.join(SUITE_VAULT, 'aggregates', randomUUID().slice(0, 8));
    await fs.mkdir(d, { recursive: true });
    return d;
};

const FP = {
    a: 'a'.repeat(32),
    b: 'b'.repeat(32),
    c: 'c'.repeat(32),
};

beforeAll(async () => {
    await nameNode('local-node');
});

describe('three nodes produce a per-node report', () => {
    let root;
    let result;

    beforeAll(async () => {
        root = await freshRoot();
        await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a, decisions: 2 });
        await bundleFrom(root, { name: 'edge-02', fingerprint: FP.b, decisions: 2 });
        await bundleFrom(root, { name: 'edge-03', fingerprint: FP.c, decisions: 2 });
        result = await aggregate(root, { publicKeyPem: keys.publicKey });
    });

    test('each node appears once, named, with its own decisions', () => {
        expect(result.totals.nodesReporting).toBe(3);
        expect(result.nodes.map((n) => n.names[0]).sort()).toEqual(['edge-01', 'edge-02', 'edge-03']);
        for (const n of result.nodes) {
            expect(n.bundlesCounted).toBe(1);
            expect(n.decisionsVerified).toBeGreaterThan(0);
            expect(n.excluded).toEqual([]);
        }
    });

    test('a checked seal is reported as verified, not as unverified', () => {
        expect(result.signatureKeySupplied).toBe(true);
        expect(result.totals.decisionsUnverified).toBe(0);
        expect(result.totals.decisionsVerified).toBeGreaterThan(0);
    });

    test('two machines sharing a declared name are NOT merged', async () => {
        // The name is operator-declared and labels collide; the fingerprint is
        // what identifies a machine. Grouping on the name would silently report
        // two machines as one — and the count would look tidier for it.
        const r2 = await freshRoot();
        await bundleFrom(r2, { name: 'shared-label', fingerprint: FP.a });
        await bundleFrom(r2, { name: 'shared-label', fingerprint: FP.b });

        const out = await aggregate(r2, { publicKeyPem: keys.publicKey });
        expect(out.totals.nodesReporting).toBe(2);
        expect(new Set(out.nodes.map((n) => n.fingerprint)).size).toBe(2);
    });
});

describe('a bundle that fails verification is named and excluded', () => {
    test('THE PROPERTY: edited contents are excluded from the totals, not dropped', async () => {
        const root = await freshRoot();
        const good = await bundleFrom(root, { name: 'good-node', fingerprint: FP.a, decisions: 3 });
        const bad = await bundleFrom(root, { name: 'bad-node', fingerprint: FP.b, decisions: 3 });

        const clean = await aggregate(root, { publicKeyPem: keys.publicKey });
        const before = clean.totals.decisionsVerified;

        // Exactly what somebody removing an inconvenient decision would do.
        const ledger = path.join(bad, 'ledger.jsonl');
        const lines = (await fs.readFile(ledger, 'utf8')).split('\n').filter(Boolean);
        await fs.writeFile(ledger, lines.slice(1).join('\n'), 'utf8');

        const after = await aggregate(root, { publicKeyPem: keys.publicKey });

        // Named.
        const badNode = after.nodes.find((n) => n.names.includes('bad-node'));
        expect(badNode.excluded).toHaveLength(1);
        expect(badNode.excluded[0].state).toBe(BUNDLE_STATE.TAMPERED);
        expect(badNode.excluded[0].reason).toMatch(/ledger\.jsonl/);
        expect(badNode.excluded[0].dir).toBe(path.basename(bad));

        // And excluded — its decisions are in NO count, not in a smaller one.
        expect(after.totals.bundlesExcluded).toBe(1);
        expect(after.totals.decisionsVerified).toBeLessThan(before);
        expect(badNode.decisionsVerified).toBe(0);
        expect(badNode.decisionsUnverified).toBe(0);

        // The node itself is still reported. An organisation needs to know the
        // machine exists and its evidence is unusable — silence would look like
        // a machine that simply had nothing to say.
        expect(badNode.reported).toBe(true);
        expect(after.nodes.find((n) => n.names.includes('good-node')).decisionsVerified).toBeGreaterThan(0);
        expect(good).toBeTruthy();
    });

    test('a relabelled node breaks the seal and is excluded', async () => {
        const root = await freshRoot();
        const dir = await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a });

        // Rewriting the manifest WITHOUT re-signing: the collector's attack.
        const m = await readManifest(dir);
        m.node.name = 'somebody-elses-node';
        await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2), 'utf8');

        const out = await aggregate(root, { publicKeyPem: keys.publicKey });
        expect(out.totals.bundlesExcluded).toBe(1);
        expect(out.totals.decisionsVerified).toBe(0);
        expect(out.nodes[0].excluded[0].reason).toMatch(/signature does not verify/i);
    });

    test('a directory that is not a bundle is skipped, not counted as a failure', async () => {
        const root = await freshRoot();
        await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a });
        await fs.mkdir(path.join(root, 'notes'), { recursive: true });
        await fs.writeFile(path.join(root, 'notes', 'readme.txt'), 'not a bundle', 'utf8');

        const out = await aggregate(root, { publicKeyPem: keys.publicKey });
        expect(out.totals.bundlesRead).toBe(1);
        expect(out.totals.bundlesExcluded).toBe(0);
    });

    test('a bundle with no manifest at all is UNREADABLE, distinct from TAMPERED', async () => {
        const root = await freshRoot();
        const dir = await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a });
        await fs.writeFile(path.join(dir, 'manifest.json'), 'this was never JSON', 'utf8');

        const b = await readBundle(dir, { publicKeyPem: keys.publicKey });
        // "I cannot read this" and "this was edited" are different facts, and
        // only one of them is an accusation.
        expect(b.state).toBe(BUNDLE_STATE.UNREADABLE);
        expect(b.state).not.toBe(BUNDLE_STATE.TAMPERED);
    });
});

describe('overlapping windows do not double-count', () => {
    test('THE PROPERTY: distinct decision ids, not summed manifest counts', async () => {
        const root = await freshRoot();

        // Two exports from one node over overlapping windows: the second
        // contains everything the first did, plus more. This is what a weekly
        // export against a growing ledger actually produces.
        const first = await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a, decisions: 3 });
        const second = await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a, decisions: 2 });

        const m1 = await readManifest(first);
        const m2 = await readManifest(second);
        const summed = m1.counts.decisions + m2.counts.decisions;

        const out = await aggregate(root, { publicKeyPem: keys.publicKey });
        const node = out.nodes[0];

        expect(node.bundlesCounted).toBe(2);
        // The number a naive aggregate would print. It is bigger, it looks like
        // more activity, and it is wrong.
        expect(node.decisionsVerified).toBeLessThan(summed);
        // The truth: the wider window's total, counted once.
        expect(node.decisionsVerified).toBe(m2.counts.decisions);
    });

    test('re-reading the same bundle twice changes nothing', async () => {
        const root = await freshRoot();
        const dir = await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a, decisions: 2 });
        await fs.cp(dir, path.join(root, 'a-duplicate-copy'), { recursive: true });

        const out = await aggregate(root, { publicKeyPem: keys.publicKey });
        expect(out.totals.bundlesRead).toBe(2);
        // A collector who copied a directory has not doubled the estate's
        // activity, and an aggregate that said so would be trivially inflatable.
        expect(out.nodes[0].decisionsVerified).toBe(await sealedCount(dir));
    });
});

describe('an unchecked seal is its own number, never folded into the verified one', () => {
    test('no public key: decisions are counted as UNVERIFIED', async () => {
        const root = await freshRoot();
        const dir = await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a, decisions: 2 });

        const out = await aggregate(root, { publicKeyPem: null });
        // Not zero — the operator would read that as "nothing happened". Not
        // verified either — nothing here proved where these records came from.
        expect(out.totals.decisionsVerified).toBe(0);
        expect(out.totals.decisionsUnverified).toBe(await sealedCount(dir));
        expect(out.nodes[0].bundlesCounted).toBe(1);
        expect(render(out)).toMatch(/UNVERIFIED/);
    });

    test('a decision seen in a verified bundle is verified, whatever else carried it', async () => {
        // Overlapping windows should raise confidence, never lower it: the same
        // record in a sealed and an unsealed export is a sealed record.
        const root = await freshRoot();
        const sealed = await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a, decisions: 2 });
        const copy = path.join(root, 'unsealed-copy');
        await fs.cp(sealed, copy, { recursive: true });
        await fs.writeFile(
            path.join(copy, 'signature.txt'),
            'UNSIGNED — no signing key was supplied.\n',
            'utf8',
        );

        const out = await aggregate(root, { publicKeyPem: keys.publicKey });
        expect(out.nodes[0].decisionsUnverified).toBe(0);
        expect(out.nodes[0].decisionsVerified).toBe(await sealedCount(sealed));
    });
});

describe('a node that sent nothing is not a node with nothing to report', () => {
    test('an expected node that did not report is named', async () => {
        const root = await freshRoot();
        await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a });

        const out = await aggregate(root, {
            publicKeyPem: keys.publicKey,
            expectedNodes: ['edge-01', 'edge-02', 'accounts-01'],
        });

        expect(out.notReported.sort()).toEqual(['accounts-01', 'edge-02']);
        expect(out.totals.nodesNotReporting).toBe(2);
        // NOT rendered as node rows with zero decisions, which would read as two
        // quiet machines rather than two machines nobody has heard from.
        expect(out.nodes.map((n) => n.names[0])).toEqual(['edge-01']);
        expect(render(out)).toMatch(/NOT REPORTED/);
    });

    test('with no roster, the report says it cannot see absent nodes', async () => {
        const root = await freshRoot();
        await bundleFrom(root, { name: 'edge-01', fingerprint: FP.a });

        const out = await aggregate(root, { publicKeyPem: keys.publicKey });
        expect(out.totals.nodesExpected).toBeNull();
        expect(out.totals.nodesNotReporting).toBeNull();
        expect(render(out)).toMatch(/absence here is absence of evidence/);
    });

    test('the roster format tolerates comments and blank lines', () => {
        expect(parseExpectedNodes('# estate\nedge-01\n\n  edge-02  # west\nedge-01\n')).toEqual([
            'edge-01',
            'edge-02',
        ]);
    });
});
