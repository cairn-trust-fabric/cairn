/**
 * tests/aggregate_staleness.test.js
 * ----------------------------------
 * v3 D2 T3. A node that reported, then stopped.
 *
 * ── WHY THIS IS NOT A HEARTBEAT, AND WHY THAT MATTERS ───────────────────────
 *
 * `generatedAt` is inside the signed manifest, so the age of a node's newest
 * bundle is a sealed fact about when it last recorded anything. With scheduled
 * export (D2 T2) that age IS the liveness signal — and it is a better one than a
 * heartbeat in one specific way: **a heartbeat can be sent by a process that is
 * running while CAIRN is not recording.** This cannot. The only thing that
 * refreshes it is evidence.
 *
 * What it does not buy is sub-day resolution, and it never will. So the wording
 * is load-bearing and is asserted: the output says *the age of the newest
 * evidence*, and never that a node is up, down, alive or running.
 *
 * ── THE DISTINCTION THESE TESTS EXIST TO PROTECT ────────────────────────────
 *
 * **Never exported** and **stopped exporting** are different facts about
 * different problems — a machine nobody set up, versus a machine whose
 * collection has broken. From the far end of a share they look identical, which
 * is the whole reason the aggregate has to tell them apart, and why `stale` and
 * `notReported` are separate lists that are never merged.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `agg-stale-${process.pid}-${randomUUID().slice(0, 8)}`,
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

const DAY = 86_400_000;
const NOW = Date.now();

/**
 * A real signed bundle, relabelled to a node and back-dated, then re-sealed.
 *
 * Back-dating `generatedAt` inside the manifest and re-signing is the point: a
 * date that were not under the seal could be edited by whoever collects the
 * bundles, and "this node has gone quiet" would then be an unverifiable claim.
 */
async function bundleAged(root, { name, fingerprint, ageDays }) {
    appendDecision({
        actor: 'tester',
        decision: `ALLOW ${randomUUID().slice(0, 8)}`,
        outcome: 'EXECUTED',
        reasoning: 'staleness fixture',
        payload: {},
    });
    const { dir } = await exportEvidenceBundle({ reason: name, sign: true, privateKeyPem: keys.privateKey });
    const dest = path.join(root, `${name}-${randomUUID().slice(0, 8)}`);
    await fs.cp(dir, dest, { recursive: true });

    const m = JSON.parse(await fs.readFile(path.join(dest, 'manifest.json'), 'utf8'));
    m.node = { name, fingerprint, state: 'NAMED', nameBasis: 'vault' };
    m.generatedAt = new Date(NOW - ageDays * DAY).toISOString();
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

const FP = { a: 'a'.repeat(32), b: 'b'.repeat(32), c: 'c'.repeat(32) };

beforeAll(async () => {
    await nameNode('local-node');
});

describe('a node whose newest evidence is old is named', () => {
    let root;

    beforeAll(async () => {
        root = await freshRoot();
        await bundleAged(root, { name: 'fresh-01', fingerprint: FP.a, ageDays: 1 });
        await bundleAged(root, { name: 'quiet-01', fingerprint: FP.b, ageDays: 30 });
    });

    test('THE PROPERTY: past the threshold it is stale, under it is not', async () => {
        const out = await aggregate(root, { publicKeyPem: keys.publicKey, staleAfterDays: 14, now: NOW });

        expect(out.stale.map((s) => s.names[0])).toEqual(['quiet-01']);
        expect(out.totals.nodesStale).toBe(1);
        expect(out.nodes.find((n) => n.names.includes('fresh-01')).stale).toBe(false);
        expect(render(out)).toMatch(/STALE: 1 node\(s\) reported, then stopped/);
    });

    test('the newest bundle governs, not the oldest', async () => {
        // A node exporting weekly for a year has plenty of old bundles. Ageing
        // it on the oldest would call every long-running node stale, which is
        // the reading that makes the whole signal useless.
        const r = await freshRoot();
        await bundleAged(r, { name: 'steady-01', fingerprint: FP.c, ageDays: 200 });
        await bundleAged(r, { name: 'steady-01', fingerprint: FP.c, ageDays: 2 });

        const out = await aggregate(r, { publicKeyPem: keys.publicKey, staleAfterDays: 14, now: NOW });
        expect(out.stale).toEqual([]);
        expect(out.nodes[0].newestEvidenceAgeDays).toBeCloseTo(2, 0);
    });

    test('with no threshold, staleness is not a question this run asked', async () => {
        const out = await aggregate(root, { publicKeyPem: keys.publicKey, now: NOW });
        // `null`, not `0`. Zero would read as "no node has gone quiet", which is
        // a claim nobody made.
        expect(out.totals.nodesStale).toBeNull();
        expect(out.stale).toEqual([]);
        expect(render(out)).not.toMatch(/STALE/);
    });
});

describe('stale and not-reported are never merged', () => {
    test('a node that stopped and a node nobody set up are separate lists', async () => {
        const root = await freshRoot();
        await bundleAged(root, { name: 'quiet-01', fingerprint: FP.a, ageDays: 40 });

        const out = await aggregate(root, {
            publicKeyPem: keys.publicKey,
            expectedNodes: ['quiet-01', 'never-seen-01'],
            staleAfterDays: 14,
            now: NOW,
        });

        expect(out.stale.map((s) => s.names[0])).toEqual(['quiet-01']);
        expect(out.notReported).toEqual(['never-seen-01']);
        // A stale node HAS reported, so it is not also absent. Counting it in
        // both would double a problem that is one problem.
        expect(out.notReported).not.toContain('quiet-01');
        expect(out.totals.nodesStale).toBe(1);
        expect(out.totals.nodesNotReporting).toBe(1);
    });

    test('a node whose every bundle was excluded has an UNKNOWN age, not an infinite one', async () => {
        const root = await freshRoot();
        const dir = await bundleAged(root, { name: 'broken-01', fingerprint: FP.a, ageDays: 40 });
        // Tampered, so nothing in it may be counted — including its date.
        const led = path.join(dir, 'ledger.jsonl');
        const lines = (await fs.readFile(led, 'utf8')).split('\n').filter(Boolean);
        await fs.writeFile(led, lines.slice(1).join('\n'), 'utf8');

        const out = await aggregate(root, { publicKeyPem: keys.publicKey, staleAfterDays: 14, now: NOW });
        const node = out.nodes[0];

        expect(node.newestEvidenceAgeDays).toBeNull();
        // NOT stale: "I cannot establish when this node last reported" is not
        // "this node has gone quiet". It is already named as excluded, which is
        // the accurate complaint.
        expect(node.stale).toBe(false);
        expect(node.excluded).toHaveLength(1);
    });
});

// ── THE FOURTH TIME, AND THE FIX THAT ACTUALLY WORKS ────────────────────────
//
// Written first as "the word must not appear", which failed immediately — the
// report's own disclaimer says *"not a statement that a node is down"*, and the
// usage text says *"the age of an artefact, not a heartbeat"*. Both sentences
// are the point; a blunt scan called both of them defects. That is the same trap
// as `SANDBOXED`, `req.query.clientToken` and `compliant`, for the fourth time,
// and dodging it by assembling the needle at runtime does not help when the
// HAYSTACK is the explanation.
//
// **So the rule is not "never say it", it is "only ever deny it".** Every
// sentence containing one of these words must also negate it. That is checkable,
// it does not match its own explanation, and it permits the one phrasing an
// operator most needs to read.
const CLAIMS_ABOUT_A_MACHINE = [
    ['heart', 'beat'].join(''),
    ['is ', 'running'].join(''),
    ['node is ', 'up'].join(''),
    ['node is ', 'down'].join(''),
    ['is ', 'alive'].join(''),
    ['last ', 'seen'].join(''),
];

function affirmativeClaims(text) {
    return text
        .toLowerCase()
        .split(/(?<=[.:\n])/)
        .filter((sentence) => CLAIMS_ABOUT_A_MACHINE.some((w) => sentence.includes(w)))
        .filter((sentence) => !/\bnot\b|\bnever\b|\bcannot\b/.test(sentence))
        .map((s) => s.trim());
}

describe('the wording never becomes a claim about a running machine', () => {
    test('every mention of up, down, alive, running or a heartbeat is a denial', async () => {
        const root = await freshRoot();
        await bundleAged(root, { name: 'quiet-01', fingerprint: FP.a, ageDays: 40 });
        await bundleAged(root, { name: 'fresh-01', fingerprint: FP.b, ageDays: 1 });

        for (const staleAfterDays of [null, 14, 365]) {
            for (const expectedNodes of [null, ['quiet-01', 'missing-01']]) {
                const text = render(
                    await aggregate(root, {
                        publicKeyPem: keys.publicKey,
                        staleAfterDays,
                        expectedNodes,
                        now: NOW,
                    }),
                );
                // Named, not counted, so a failure says which sentence.
                expect(affirmativeClaims(text)).toEqual([]);
            }
        }
    });

    test('the checker catches an affirmative one, so it is not passing vacuously', () => {
        expect(affirmativeClaims('Node edge-01 is running.')).toHaveLength(1);
        expect(affirmativeClaims('The node is up.')).toHaveLength(1);
        expect(affirmativeClaims('This is the age of an artefact, not a heartbeat.')).toEqual([]);
        expect(affirmativeClaims('It never says a node is alive.')).toEqual([]);
    });

    test('what it says instead is what it actually knows', async () => {
        const root = await freshRoot();
        await bundleAged(root, { name: 'quiet-01', fingerprint: FP.a, ageDays: 40 });
        const text = render(
            await aggregate(root, { publicKeyPem: keys.publicKey, staleAfterDays: 14, now: NOW }),
        );

        expect(text).toMatch(/AGE OF THE LAST EVIDENCE, not a statement that a node is down/);
        expect(text).toMatch(/stopped exporting and a node nobody set up are different problems/);
    });

    test("the tool's own strings carry no affirmative claim for a template to reach", async () => {
        // The output above is only what today's code paths produce. A string
        // literal is one refactor away from a customer's report, so the source
        // is held to the same rule — deny it or do not say it.
        const src = (await fs.readFile('tools/cairn-aggregate/cairn-aggregate.mjs', 'utf8'))
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|\s)\/\/[^\n]*/g, '$1');
        const strings = [...src.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => m[2]);
        expect(strings.length).toBeGreaterThan(20);
        expect(strings.flatMap(affirmativeClaims)).toEqual([]);
    });
});
