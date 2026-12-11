/**
 * tests/aggregate_honesty_rules.test.js
 * --------------------------------------
 * v3 D1 T4. The three rules of `docs/D1-CONTROL-PLANE-PLAN.md` §2, as
 * assertions rather than as intentions.
 *
 * ── WHY THIS IS A SEPARATE SUITE FROM T3'S ──────────────────────────────────
 *
 * T3's tests check that the aggregator does its job. These check that it cannot
 * quietly stop — that a later change which makes the numbers tidier breaks
 * something. The roadmap's own warning about this item is *"without V1–V3 this
 * is a CISO dashboard over a single-user desktop"*, and every way that goes
 * wrong is a number that says more than it knows.
 *
 *   **A number is a claim.** Twenty nodes with three that do not verify is never
 *   seventeen presented as the answer. This suite asserts the arithmetic
 *   identity — every bundle read is either counted or named as excluded, and
 *   nothing is ever both or neither — because a bundle that vanishes takes its
 *   decisions with it and leaves a smaller, cleaner, wrong total.
 *
 *   **Absence is not compliance.** An empty directory must not render as an
 *   all-clear. It is the Empty Register Paradox with machines as its subject,
 *   and the fourth time this codebase has had to state it.
 *
 *   **Nothing may say "compliant".** `docs/CLAIMS.md` carries certification as
 *   **Never**. A cross-machine view is exactly where that line gets crossed by
 *   accident, so the word is asserted absent from every rendering AND from the
 *   tool's own source — a phrase that reaches a customer's report through a
 *   template is no less a claim for having come from a string literal.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `agg-honesty-${process.pid}-${randomUUID().slice(0, 8)}`,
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
const { aggregate, render } = await import('../tools/cairn-aggregate/cairn-aggregate.mjs');

initLedger();

const TOOL = path.join(process.cwd(), 'tools', 'cairn-aggregate', 'cairn-aggregate.mjs');

async function bundle(root, { name, fingerprint }) {
    appendDecision({
        actor: 'tester',
        decision: `ALLOW ${randomUUID().slice(0, 8)}`,
        outcome: 'EXECUTED',
        reasoning: 'honesty fixture',
        payload: {},
    });
    const { dir } = await exportEvidenceBundle({ reason: name, sign: true, privateKeyPem: keys.privateKey });
    const dest = path.join(root, `${name}-${randomUUID().slice(0, 8)}`);
    await fs.cp(dir, dest, { recursive: true });

    const m = JSON.parse(await fs.readFile(path.join(dest, 'manifest.json'), 'utf8'));
    m.node = { name, fingerprint, state: 'NAMED', nameBasis: 'vault' };
    const json = JSON.stringify(m, null, 2);
    await fs.writeFile(path.join(dest, 'manifest.json'), json, 'utf8');
    await fs.writeFile(
        path.join(dest, 'signature.txt'),
        crypto
            .sign(null, Buffer.from(json, 'utf8'), crypto.createPrivateKey(keys.privateKey))
            .toString('base64'),
        'utf8',
    );
    return dest;
}

const freshRoot = async () => {
    const d = path.join(SUITE_VAULT, 'roots', randomUUID().slice(0, 8));
    await fs.mkdir(d, { recursive: true });
    return d;
};

/** Break a bundle the way a collector who wanted a tidier number would. */
async function damage(dir, how) {
    if (how === 'edited') {
        const led = path.join(dir, 'ledger.jsonl');
        const lines = (await fs.readFile(led, 'utf8')).split('\n').filter(Boolean);
        await fs.writeFile(led, lines.slice(1).join('\n'), 'utf8');
    } else if (how === 'relabelled') {
        const m = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
        m.node.name = 'somebody-else';
        await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2), 'utf8');
    } else if (how === 'unreadable') {
        await fs.writeFile(path.join(dir, 'manifest.json'), 'never JSON', 'utf8');
    } else if (how === 'gutted') {
        await fs.rm(path.join(dir, 'ledger.jsonl'), { force: true });
    }
}

beforeAll(async () => {
    await nameNode('local-node');
});

describe('rule 1 — a number is a claim, and nothing vanishes into one', () => {
    // Every combination that has ever produced a wrong total in this codebase:
    // one bundle failing, all of them failing, and a mix.
    const cases = [
        [],
        ['edited'],
        ['relabelled'],
        ['unreadable'],
        ['gutted'],
        ['edited', 'relabelled', 'unreadable'],
    ];

    test.each(cases)('read = counted + excluded, with damage: %s', async (...how) => {
        const damages = how.filter(Boolean);
        const root = await freshRoot();
        const dirs = [];
        for (let i = 0; i < 4; i++) {
            dirs.push(await bundle(root, { name: `node-0${i}`, fingerprint: String(i).repeat(32) }));
        }
        for (let i = 0; i < damages.length; i++) await damage(dirs[i], damages[i]);

        const out = await aggregate(root, { publicKeyPem: keys.publicKey });
        const t = out.totals;

        // THE IDENTITY. A bundle that is neither counted nor named as excluded
        // has been dropped, and its decisions dropped with it — the failure
        // nobody reading the report can see.
        expect(t.bundlesRead).toBe(4);
        expect(t.bundlesCounted + t.bundlesExcluded).toBe(t.bundlesRead);
        expect(t.bundlesExcluded).toBe(damages.length);

        // And every exclusion is attributable to a named directory, not a tally.
        const named = out.nodes.flatMap((n) => n.excluded);
        expect(named).toHaveLength(damages.length);
        for (const x of named) {
            expect(x.dir).toBeTruthy();
            expect(x.reason).toBeTruthy();
            expect(render(out)).toContain(x.dir);
        }
    });

    test('an excluded bundle contributes to NO decision count, verified or not', async () => {
        const root = await freshRoot();
        const keep = await bundle(root, { name: 'keeps', fingerprint: 'a'.repeat(32) });
        const lose = await bundle(root, { name: 'loses', fingerprint: 'b'.repeat(32) });
        await damage(lose, 'edited');

        const out = await aggregate(root, { publicKeyPem: keys.publicKey });
        const loser = out.nodes.find((n) => n.names.includes('loses'));

        // Not moved to the unverified column either. "This bundle was edited"
        // is not a weaker grade of evidence, it is none.
        expect(loser.decisionsVerified).toBe(0);
        expect(loser.decisionsUnverified).toBe(0);
        expect(out.nodes.find((n) => n.names.includes('keeps')).decisionsVerified).toBeGreaterThan(0);
        expect(keep).toBeTruthy();
    });

    test('a figure that cannot be computed is null, never zero', async () => {
        const root = await freshRoot();
        await bundle(root, { name: 'edge-01', fingerprint: 'a'.repeat(32) });

        // No roster was supplied, so how many nodes did not report is UNKNOWN.
        // Zero would be the flattering answer and would mean "all present".
        const out = await aggregate(root, { publicKeyPem: keys.publicKey });
        expect(out.totals.nodesExpected).toBeNull();
        expect(out.totals.nodesNotReporting).toBeNull();
        expect(out.totals.nodesNotReporting).not.toBe(0);

        // With a roster, it becomes computable — and then zero means zero.
        const withRoster = await aggregate(root, {
            publicKeyPem: keys.publicKey,
            expectedNodes: ['edge-01'],
        });
        expect(withRoster.totals.nodesNotReporting).toBe(0);
    });
});

describe('rule 2 — absence is not compliance', () => {
    test('an empty directory does not render as an all-clear', async () => {
        const root = await freshRoot();
        const out = await aggregate(root, { publicKeyPem: keys.publicKey });
        const text = render(out);

        expect(out.totals.nodesReporting).toBe(0);
        // The failure mode: a clean report over nothing, which reads exactly
        // like a clean report over an estate.
        expect(text).toMatch(/absence here is absence of evidence/);
        expect(text).not.toMatch(/all clear|no issues|everything (is )?(ok|fine)/i);
    });

    test('a node that sent nothing is never rendered as a node with zero decisions', async () => {
        const root = await freshRoot();
        await bundle(root, { name: 'edge-01', fingerprint: 'a'.repeat(32) });

        const out = await aggregate(root, {
            publicKeyPem: keys.publicKey,
            expectedNodes: ['edge-01', 'edge-99'],
        });

        // It is in `notReported`, and NOT a row among the reporting nodes. A
        // zero-decision row would read as a quiet machine rather than a machine
        // nobody has heard from.
        expect(out.notReported).toEqual(['edge-99']);
        expect(out.nodes.map((n) => n.names[0])).not.toContain('edge-99');
        expect(render(out)).toMatch(/NOT REPORTED[\s\S]*edge-99/);
    });

    test('every reporting node is one this run actually read a bundle from', async () => {
        const root = await freshRoot();
        await bundle(root, { name: 'edge-01', fingerprint: 'a'.repeat(32) });
        const out = await aggregate(root, {
            publicKeyPem: keys.publicKey,
            expectedNodes: ['edge-01', 'edge-99'],
        });
        for (const n of out.nodes) {
            expect(n.reported).toBe(true);
            expect(n.bundlesRead).toBeGreaterThan(0);
        }
    });
});

describe('rule 3 — nothing here says a node is compliant', () => {
    // Assembled at runtime so this test does not match its own explanation —
    // the mistake this suite's author made twice before, in `SANDBOXED` and in
    // `req.query.clientToken`.
    const WORD = ['comp', 'liant'].join('');
    const CERTIFIED = ['certif', 'ied'].join('');

    test('no rendering contains the word, in any state', async () => {
        const roots = [];

        roots.push(await freshRoot()); // empty

        const clean = await freshRoot();
        await bundle(clean, { name: 'edge-01', fingerprint: 'a'.repeat(32) });
        roots.push(clean);

        const dirty = await freshRoot();
        const d = await bundle(dirty, { name: 'edge-02', fingerprint: 'b'.repeat(32) });
        await damage(d, 'edited');
        roots.push(dirty);

        for (const root of roots) {
            for (const expectedNodes of [null, ['edge-01', 'edge-02', 'missing-01']]) {
                for (const publicKeyPem of [keys.publicKey, null]) {
                    const out = await aggregate(root, { publicKeyPem, expectedNodes });
                    const text = render(out);
                    expect(text.toLowerCase()).not.toContain(WORD);
                    expect(text.toLowerCase()).not.toContain(CERTIFIED);
                    expect(JSON.stringify(out).toLowerCase()).not.toContain(WORD);
                }
            }
        }
    });

    test("the tool's own source contains no such string for a template to reach", async () => {
        // §82's shape inverted: a claim with no caller today is a claim one
        // refactor away from a customer's report.
        //
        // Comments are stripped BEFORE the scan, and not as a convenience: the
        // header explains the rule and therefore quotes the word, and an
        // assertion of absence that matches its own explanation is a defect this
        // codebase has shipped twice already.
        const src = (await fs.readFile(TOOL, 'utf8'))
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|\s)\/\/[^\n]*/g, '$1');
        const strings = [...src.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => m[2].toLowerCase());
        expect(strings.length).toBeGreaterThan(20); // the scan found something to scan
        for (const s of strings) {
            expect(s).not.toContain(WORD);
            expect(s).not.toContain(CERTIFIED);
        }
    });

    test('what it says instead is what it actually knows', async () => {
        const root = await freshRoot();
        await bundle(root, { name: 'edge-01', fingerprint: 'a'.repeat(32) });
        const text = render(await aggregate(root, { publicKeyPem: keys.publicKey }));

        expect(text).toMatch(/what these nodes RECORDED, and whether the records verify/);
        expect(text).toMatch(/not a statement that any node is correctly configured/);
    });
});
