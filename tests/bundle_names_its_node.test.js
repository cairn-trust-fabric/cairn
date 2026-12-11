/**
 * tests/bundle_names_its_node.test.js
 * ------------------------------------
 * v3 D1 T2. An evidence bundle says which node produced it, under the same seal.
 *
 * ── THE GAP THIS CLOSES ─────────────────────────────────────────────────────
 *
 * `manifest.json` recorded the product, the window, the reason, decision and
 * span and audit counts, coverage gaps and identity-era counts — every one
 * inside the signature, deliberately, because a gap count *"must not be
 * alterable without breaking the same seal the decisions sit behind."*
 *
 * **It did not record which node produced it.** So an organisation collecting
 * bundles from twenty machines held twenty independently verifiable artefacts
 * and no signed statement of whose each one was. The filename might say. The
 * filename is not signed, and whoever collects the bundles can rename it.
 *
 * **Aggregation without attribution is not evidence, it is a total** — which is
 * why this is the foundation of D1 rather than a field somebody added.
 *
 * ── WHAT IS ACTUALLY ASSERTED ───────────────────────────────────────────────
 *
 * Not that the field exists. That it is *sealed*: the test relabels the node in
 * an exported bundle and requires the signature to go from `valid` to `invalid`.
 * A field outside the signature would pass a presence check and fail the only
 * question that matters.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `bundle-node-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const lm = await import('../src/licensing/licenseManager.js');
lm.__setIssuerKeyPathsForTests(SUITE_VAULT);
const keys = lm.generateIssuerKeypair();

const { nameNode } = await import('../src/trust/nodeIdentity.js');
const { initLedger, appendDecision } = await import('../src/trust/ledgerStore.js');
const { exportEvidenceBundle, verifyEvidenceBundle } = await import('../src/compliance/evidenceBundle.js');

initLedger();

async function exportOne(reason) {
    appendDecision({
        actor: 'tester',
        decision: 'ALLOW probe',
        outcome: 'EXECUTED',
        reasoning: reason,
        payload: {},
    });
    const r = await exportEvidenceBundle({ reason, sign: true, privateKeyPem: keys.privateKey });
    return r.dir;
}

const readManifest = async (dir) => JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));

describe('the bundle says whose it is', () => {
    test('a named node appears in the manifest, with its fingerprint and its grade', async () => {
        await nameNode('edge-node-01');
        const dir = await exportOne('named export');
        const m = await readManifest(dir);

        expect(m.node.name).toBe('edge-node-01');
        expect(m.node.fingerprint).toMatch(/^[0-9a-f]{32}$/);
        expect(m.node.state).toBe('NAMED');
        // The grade travels with the value. An aggregate that joined on a name
        // without knowing it was operator-declared would present a convention as
        // an identity.
        expect(m.node.nameBasis).toBe('vault');
    });

    test('THE PROPERTY: relabelling the node breaks the seal', async () => {
        await nameNode('edge-node-01');
        const dir = await exportOne('seal test');

        const before = await verifyEvidenceBundle(dir, { publicKeyPem: keys.publicKey });
        expect(before.signature).toBe('valid');

        // Exactly what a collector could do to twenty bundles, if the name were
        // not covered by the signature.
        const m = await readManifest(dir);
        m.node.name = 'somebody-elses-node';
        await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2), 'utf8');

        const after = await verifyEvidenceBundle(dir, { publicKeyPem: keys.publicKey });
        expect(after.signature).toBe('invalid');
    });

    test('and so does relabelling the fingerprint', async () => {
        // The half an attacker would reach for second: leave the name, change the
        // machine it claims to be.
        await nameNode('edge-node-01');
        const dir = await exportOne('fingerprint seal test');

        const m = await readManifest(dir);
        m.node.fingerprint = '0'.repeat(32);
        await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2), 'utf8');

        expect((await verifyEvidenceBundle(dir, { publicKeyPem: keys.publicKey })).signature).toBe('invalid');
    });
});

describe('an unnamed node is distinguishable from a stripped one', () => {
    test('the field is present and null rather than omitted', async () => {
        await fs.rm(path.join(SUITE_VAULT, 'node.json'), { force: true });
        const dir = await exportOne('unnamed export');
        const m = await readManifest(dir);

        // A missing key cannot tell "unnamed", "predates D1" and "the name was
        // removed" apart. An explicit null can, and an aggregate has to.
        expect(Object.keys(m.node)).toContain('name');
        expect(m.node.name).toBeNull();
        expect(m.node.state).toBe('UNNAMED');
        // Still sealed, so the absence itself cannot be quietly filled in later.
        expect((await verifyEvidenceBundle(dir, { publicKeyPem: keys.publicKey })).signature).toBe('valid');
    });

    test('THE FENCE: an unnamed export still succeeds', async () => {
        // A node with no name must still be able to produce evidence. Refusing
        // would make naming a precondition of the audit trail, which would be a
        // governance control demanding a label first.
        await fs.rm(path.join(SUITE_VAULT, 'node.json'), { force: true });
        const dir = await exportOne('unnamed still exports');
        expect(dir).toBeTruthy();
        expect((await readManifest(dir)).counts.decisions).toBeGreaterThan(0);
    });
});
