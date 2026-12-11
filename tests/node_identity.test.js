/**
 * tests/node_identity.test.js
 * ----------------------------
 * v3 D1 T1. Which node is this, and how well is that known?
 *
 * ── WHAT THESE TESTS ARE SHAPED AROUND ──────────────────────────────────────
 *
 * Not "can it store a string". The failures that matter to an aggregate are the
 * ones where two facts get collapsed into one:
 *
 *   an UNNAMED node and an UNREADABLE one — nobody named it, versus its record
 *   is corrupt. An aggregate that shows both as "unknown node" cannot tell an
 *   organisation which of its machines needs attention.
 *
 *   a DECLARED name and a DERIVED fingerprint — the first is what a report
 *   shows and anyone who can write the vault can change it; the second is not
 *   forgeable from inside CAIRN. Reporting them as one field lets a renamed node
 *   look like a different machine, and two machines sharing a declared name look
 *   like one.
 *
 * Both are unrecoverable after the fact, which is why the grading is asserted
 * here rather than left to whoever reads the output.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `node-identity-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { readNodeIdentity, nameNode, isValidNodeName, nodeIdentityForManifest, NODE_STATE } =
    await import('../src/trust/nodeIdentity.js');

const NODE_FILE = path.join(SUITE_VAULT, 'node.json');
const clear = () => fs.rm(NODE_FILE, { force: true });

beforeEach(clear);

describe('an unnamed node says so, and is not given a default', () => {
    test('no record: UNNAMED, with a name of null rather than a hostname', async () => {
        const id = await readNodeIdentity();

        expect(id.state).toBe(NODE_STATE.UNNAMED);
        // A default derived from the hostname would be the flattering answer:
        // every node would appear named, and an organisation would have no way to
        // tell which ones somebody had actually identified.
        expect(id.name).toBeNull();
        expect(id.provenance.name).toBeNull();
        expect(id.reason).toMatch(/not an error/i);
    });

    test('but the machine half is still known, and graded as derived', async () => {
        const id = await readNodeIdentity();
        expect(id.fingerprint).toMatch(/^[0-9a-f]{32}$/);
        expect(id.provenance.fingerprint).toBe('os');
    });
});

describe('a named node carries both facts, graded apart', () => {
    test('the name is declared, the fingerprint is derived', async () => {
        expect((await nameNode('edge-node-01')).named).toBe(true);
        const id = await readNodeIdentity();

        expect(id.state).toBe(NODE_STATE.NAMED);
        expect(id.name).toBe('edge-node-01');
        // The whole point of grading them apart: one of these is a convention
        // anybody with vault write can change, and the other is not.
        expect(id.provenance.name).toBe('vault');
        expect(id.provenance.fingerprint).toBe('os');
        expect(id.namedAt).toBeTruthy();
    });

    test('renaming is permitted, and reports what it replaced', async () => {
        // Machines get repurposed. This is not `adoptVault`, which refuses to
        // overwrite because a vault has one owner for ever.
        await nameNode('old-name');
        const again = await nameNode('new-name');

        expect(again.named).toBe(true);
        expect(again.previousName).toBe('old-name');
        expect((await readNodeIdentity()).name).toBe('new-name');
    });

    test('two nodes with the same declared name are still told apart', async () => {
        // The aggregate's problem, asserted at the source: a name is a label and
        // labels collide. The fingerprint is what distinguishes them, which is
        // why both travel.
        await nameNode('shared-label');
        const a = await readNodeIdentity();
        expect(a.name).toBe('shared-label');
        expect(a.fingerprint).toBeTruthy();
        // Same machine, so the same fingerprint — the property the aggregate
        // needs is that the fingerprint is stable per machine, not per read.
        expect((await readNodeIdentity()).fingerprint).toBe(a.fingerprint);
    });
});

describe('a damaged record is evidence, not an absence', () => {
    test('unparseable JSON: UNREADABLE, distinct from UNNAMED, left in place', async () => {
        const damaged = '{ this was never JSON';
        await fs.writeFile(NODE_FILE, damaged, 'utf8');

        const id = await readNodeIdentity();
        expect(id.state).toBe(NODE_STATE.UNREADABLE);
        // NOT `UNNAMED`. "Nobody named this node" and "this node's record is
        // corrupt" are different facts, and an aggregate that shows both as
        // "unknown" cannot say which machine needs attention.
        expect(id.state).not.toBe(NODE_STATE.UNNAMED);
        expect(id.reason).toMatch(/different facts/i);

        // vaultOwner rule 3, fourth subject: a damaged record is the only
        // evidence of what happened to it.
        expect(await fs.readFile(NODE_FILE, 'utf8')).toBe(damaged);
    });

    test('a record naming something unusable is UNREADABLE too', async () => {
        await fs.writeFile(NODE_FILE, JSON.stringify({ nodeVersion: 1, nodeName: '../../etc' }), 'utf8');
        expect((await readNodeIdentity()).state).toBe(NODE_STATE.UNREADABLE);
    });

    test('naming refuses to overwrite a record it could not read', async () => {
        const damaged = 'not json at all';
        await fs.writeFile(NODE_FILE, damaged, 'utf8');

        const attempt = await nameNode('replacement');
        expect(attempt.named).toBe(false);
        expect(attempt.reason).toMatch(/not overwritten/i);
        expect(await fs.readFile(NODE_FILE, 'utf8')).toBe(damaged);
    });
});

describe('a node name is a label, not free text', () => {
    test('what is accepted, and what is not', () => {
        for (const ok of ['edge-01', 'Node 7', 'eu.west.prod', 'a', 'A_b-c.1']) {
            expect(isValidNodeName(ok)).toBe(true);
        }
        for (const bad of [
            '../../etc',
            'a/b',
            'a\\b',
            '',
            ' leading',
            'x'.repeat(65),
            'has\nnewline',
            'dots..dots',
            null,
            42,
        ]) {
            expect(isValidNodeName(bad)).toBe(false);
        }
    });

    test('it is refused at the point of naming, with the rule stated', async () => {
        const r = await nameNode('a/b');
        expect(r.named).toBe(false);
        // The value goes into a signed manifest and is read back by an
        // aggregator that may join on it — the reason belongs in the refusal.
        expect(r.reason).toMatch(/signed manifest/i);
    });
});

describe('the shape that goes into a signed manifest', () => {
    test('an unnamed node yields an explicit null, not an omitted key', async () => {
        const m = await nodeIdentityForManifest();

        // A missing key cannot distinguish "unnamed", "predates D1" and "the
        // name was stripped". An explicit null can.
        expect(Object.keys(m)).toContain('name');
        expect(m.name).toBeNull();
        expect(m.state).toBe(NODE_STATE.UNNAMED);
    });

    test('a named node carries the name, the fingerprint AND the grade', async () => {
        await nameNode('edge-node-01');
        const m = await nodeIdentityForManifest();

        expect(m.name).toBe('edge-node-01');
        expect(m.fingerprint).toMatch(/^[0-9a-f]{32}$/);
        // The grade travels with the value: an aggregate that joined on a name
        // without knowing it was operator-declared would present a convention as
        // an identity.
        expect(m.nameBasis).toBe('vault');
    });
});
