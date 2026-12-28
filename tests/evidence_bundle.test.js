/**
 * tests/evidence_bundle.test.js
 * ------------------------------
 * The signed compliance evidence export, and the one property that makes it
 * evidence rather than a report: it tells the truth when the truth is bad.
 *
 * ── WHY THIS SUITE DID NOT EXIST UNTIL 2026-08-20 ───────────────────────────
 *
 * `src/compliance/evidenceBundle.js` shipped, was wired to two API routes, and
 * was then invisible to every mechanism this project uses to know what it has.
 * No `docs/CLAIMS.md` row, so under the register's own rule it could not be
 * described in a sales conversation. No test, so under the policy stated in
 * `jest.config.mjs` — a coverage gap in a control is an unverified control, not
 * a missing test — nothing established that it worked.
 *
 * It is the second item on the ranked near-term revenue path: the artefact a
 * customer hands to an auditor. Registering and covering it is the cheapest
 * movement toward paid usage available in the tree, and it was blocked on
 * bookkeeping rather than on engineering. See handover §30.2.
 *
 * ── WHAT IS ACTUALLY WORTH ASSERTING HERE ───────────────────────────────────
 *
 * That a bundle exports is nearly worthless as a test. Three properties matter,
 * and each is a way the artefact could quietly become worse than useless:
 *
 *   1. The hashes must catch alteration. A manifest whose hashes are not
 *      recomputed from the bytes on disk is decoration.
 *   2. The signature must fail on the wrong key. A verifier that returns
 *      'valid' generously is the rubber-stamp pattern from handover §1,
 *      arriving through the compliance surface.
 *   3. **A broken ledger chain must still export, and must say so.** Refusing
 *      to export tampered evidence would let anyone suppress an audit trail by
 *      corrupting it. This is the behaviour most likely to be "fixed" by
 *      someone who has not thought it through, so it is asserted explicitly and
 *      in both directions.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';

// Redirect the vault before any product module resolves VAULT_DIR. The shared
// setupFile already does this per suite; this suite additionally needs its own
// database, because it deliberately corrupts one.
const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `evbundle-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { exportEvidenceBundle, verifyEvidenceBundle, listBundles } =
    await import('../src/compliance/evidenceBundle.js');
const { appendDecision, verifyChain, initLedger } = await import('../src/trust/ledgerStore.js');
const { getDb, initDb } = await import('../src/memory/db.js');

let keypair;

beforeAll(async () => {
    await fs.mkdir(SUITE_VAULT, { recursive: true });
    initDb();
    initLedger();

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    keypair = {
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    };
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

/** Put a few real decisions in the ledger, through the real append path. */
function seedLedger(n = 3, traceId = 'trace-evidence') {
    const ids = [];
    for (let i = 0; i < n; i++) {
        const rec = appendDecision({
            traceId,
            actor: 'S-1-TEST',
            decision: `ALLOW tool_${i}`,
            outcome: 'EXECUTED',
            reasoning: `Capability held; static risk NONE. Record ${i}.`,
            policyIds: ['pol-sec-01'],
            payload: { toolName: `tool_${i}`, capability: 'read', risk: 'NONE' },
        });
        ids.push(rec.id);
    }
    return ids;
}

async function readJson(dir, name) {
    return JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
}

describe('an exported bundle is complete and internally consistent', () => {
    let out;

    beforeAll(async () => {
        seedLedger(3);
        out = await exportEvidenceBundle({
            reason: 'Suite: completeness',
            privateKeyPem: keypair.privateKey,
            outDir: path.join(SUITE_VAULT, 'bundle-complete'),
        });
    });

    test('every file the verifier instructions reference is present', async () => {
        // VERIFY.md tells an auditor to run sha256sum over four files and to
        // check a signature. A bundle missing one of them sends them looking
        // for a file that was never written.
        for (const name of [
            'manifest.json',
            'ledger.jsonl',
            'spans.jsonl',
            'audit.jsonl',
            'integrity.json',
            'signature.txt',
            'VERIFY.md',
        ]) {
            await expect(fs.access(path.join(out.dir, name))).resolves.toBeUndefined();
        }
    });

    test('a valid chain states its limit instead of claiming every edit is detected', async () => {
        // It said 'any alteration or deletion of an earlier record would have been
        // detected' until 2026-09-16. A rewrite from the edit forward verifies.
        const integrity = await readJson(out.dir, 'integrity.json');
        expect(integrity.ledgerChainValid).toBe(true);
        expect(integrity.interpretation).not.toMatch(/would have been detected/i);
        expect(integrity.interpretation).toMatch(/unless every record after it was rewritten/i);
        expect(integrity.interpretation).toMatch(/anchors.json/);
        const verify = await fs.readFile(path.join(out.dir, 'VERIFY.md'), 'utf8');
        expect(verify).toMatch(/unless every record after it was rewritten/i);
    });

    test('the manifest hashes match the bytes actually on disk', async () => {
        const result = await verifyEvidenceBundle(out.dir, { publicKeyPem: keypair.publicKey });

        expect(result.allFilesMatch).toBe(true);
        expect(result.signature).toBe('valid');
        expect(result.verdict).toBe('Bundle intact.');
    });

    test('the ledger export carries the chain fields an auditor recomputes from', async () => {
        const lines = (await fs.readFile(path.join(out.dir, 'ledger.jsonl'), 'utf8'))
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l));

        expect(lines.length).toBeGreaterThanOrEqual(3);
        for (const rec of lines) {
            expect(typeof rec.hash).toBe('string');
            expect(typeof rec.prevHash).toBe('string');
            expect(rec.hash).toHaveLength(64);
        }
        // Each record must name its predecessor, or the chain instructions in
        // VERIFY.md describe something the bundle does not contain.
        for (let i = 1; i < lines.length; i++) {
            expect(lines[i].prevHash).toBe(lines[i - 1].hash);
        }
    });

    test('the manifest counts what it actually exported', async () => {
        const manifest = await readJson(out.dir, 'manifest.json');
        const ledgerLines = (await fs.readFile(path.join(out.dir, 'ledger.jsonl'), 'utf8'))
            .split('\n')
            .filter(Boolean);

        expect(manifest.counts.decisions).toBe(ledgerLines.length);
        // A person's answer and a call's ending are ledger records and not decisions.
        const kinds = ledgerLines.map((l) => JSON.parse(l).payload?.kind);
        expect(manifest.counts.humanAnswers).toBe(kinds.filter((k) => k === 'human-decision').length);
        expect(manifest.counts.callOutcomes).toBe(kinds.filter((k) => k === 'call-outcome').length);
        expect(manifest.bundleVersion).toBe(1);
        expect(manifest.reason).toBe('Suite: completeness');
    });
});

describe('the bundle detects alteration after export', () => {
    test('editing a payload file breaks verification', async () => {
        seedLedger(2, 'trace-tamper-file');
        const out = await exportEvidenceBundle({
            reason: 'Suite: tamper',
            privateKeyPem: keypair.privateKey,
            outDir: path.join(SUITE_VAULT, 'bundle-tampered-file'),
        });

        const ledgerPath = path.join(out.dir, 'ledger.jsonl');
        const original = await fs.readFile(ledgerPath, 'utf8');
        await fs.writeFile(ledgerPath, original.replace('EXECUTED', 'REJECTED'), 'utf8');

        const result = await verifyEvidenceBundle(out.dir, { publicKeyPem: keypair.publicKey });

        expect(result.allFilesMatch).toBe(false);
        expect(result.files['ledger.jsonl'].match).toBe(false);
        expect(result.verdict).toMatch(/FAILED/);
    });

    test('a signature made by a different key is reported invalid, not valid', async () => {
        // The generous-verifier failure. A check that says 'valid' when it
        // cannot establish validity is worse than no check, because it is
        // reported to an auditor as proof of origin.
        seedLedger(1, 'trace-wrong-key');
        const out = await exportEvidenceBundle({
            reason: 'Suite: wrong key',
            privateKeyPem: keypair.privateKey,
            outDir: path.join(SUITE_VAULT, 'bundle-wrong-key'),
        });

        const other = crypto.generateKeyPairSync('ed25519');
        const result = await verifyEvidenceBundle(out.dir, {
            publicKeyPem: other.publicKey.export({ type: 'spki', format: 'pem' }),
        });

        expect(result.signature).toBe('invalid');
        expect(result.verdict).toMatch(/FAILED/);
    });

    test('an unsigned bundle says so rather than implying provenance', async () => {
        seedLedger(1, 'trace-unsigned');
        const out = await exportEvidenceBundle({
            reason: 'Suite: unsigned',
            outDir: path.join(SUITE_VAULT, 'bundle-unsigned'),
        });

        expect(out.signed).toBe(false);
        const sig = await fs.readFile(path.join(out.dir, 'signature.txt'), 'utf8');
        expect(sig).toMatch(/UNSIGNED/);

        const verify = await fs.readFile(path.join(out.dir, 'VERIFY.md'), 'utf8');
        expect(verify).toMatch(/UNSIGNED/);
        expect(verify).toMatch(/no proof of origin|provide no proof of origin/i);

        // File hashes still work — the weaker guarantee is still a guarantee.
        const result = await verifyEvidenceBundle(out.dir);
        expect(result.allFilesMatch).toBe(true);
        expect(result.signature).toBe('not-checked');
    });
});

describe('a broken ledger chain is exported and disclosed, never suppressed', () => {
    // This is the property most likely to be "corrected" by someone who has not
    // thought it through. Refusing to export a tampered trail would hand anyone
    // who can write to the database a way to destroy the evidence of having
    // done so. Export always; disclose always.

    let out;

    beforeAll(async () => {
        seedLedger(3, 'trace-broken-chain');

        // Corrupt a row the way an attacker with database write access would:
        // change the content and leave the hash alone.
        const db = getDb();
        const row = db.prepare('SELECT id FROM decision_ledger ORDER BY rowid ASC LIMIT 1').get();
        db.prepare('UPDATE decision_ledger SET reasoning = ? WHERE id = ?').run(
            'Rewritten after the fact.',
            row.id,
        );

        out = await exportEvidenceBundle({
            reason: 'Suite: broken chain',
            privateKeyPem: keypair.privateKey,
            outDir: path.join(SUITE_VAULT, 'bundle-broken-chain'),
        });
    });

    test('the chain genuinely fails verification first, or this suite proves nothing', () => {
        // Guard against a vacuous pass: if the corruption above stopped being
        // detected, every assertion below would still hold for the wrong reason.
        expect(verifyChain().valid).toBe(false);
    });

    test('the export still happens', async () => {
        await expect(fs.access(path.join(out.dir, 'manifest.json'))).resolves.toBeUndefined();
        expect(out.manifest.counts.decisions).toBeGreaterThan(0);
    });

    test('integrity.json states the break rather than reporting a pass', async () => {
        const integrity = await readJson(out.dir, 'integrity.json');

        expect(integrity.ledgerChainValid).toBe(false);
        expect(integrity.firstBrokenRecord).toBeGreaterThan(0);
        expect(integrity.interpretation).toMatch(/WARNING/);
        expect(integrity.interpretation).toMatch(/unreliable/i);
    });

    test('the manifest agrees with integrity.json', async () => {
        // Two files, one fact. A manifest saying the chain is valid beside an
        // integrity report saying it is broken would let a reader pick the
        // answer they preferred.
        const manifest = await readJson(out.dir, 'manifest.json');
        expect(manifest.ledgerChainValid).toBe(false);
    });

    test('VERIFY.md tells the auditor the chain is broken and where', async () => {
        const verify = await fs.readFile(path.join(out.dir, 'VERIFY.md'), 'utf8');

        expect(verify).toMatch(/Chain status at export: BROKEN at record/);
        expect(verify).not.toMatch(/Chain status at export: VALID/);
    });

    test('the bundle still verifies as a bundle — the two questions are separate', async () => {
        // "Were these bytes altered since export" and "was the ledger intact at
        // export" are different questions, and conflating them would make a
        // broken chain look like a corrupted download.
        const result = await verifyEvidenceBundle(out.dir, { publicKeyPem: keypair.publicKey });

        expect(result.allFilesMatch).toBe(true);
        expect(result.signature).toBe('valid');
        expect(result.verdict).toBe('Bundle intact.');
        expect(result.chainReported).toBe(false);
    });
});

describe('the control mapping travels with the bundle and states its own limits', () => {
    // The single most over-claimable artefact this product could ship. A control
    // map read as certification is exactly the failure `docs/CLAIMS.md` exists to
    // prevent, so the disclaimers are asserted as behaviour, not trusted to
    // reviewer discipline.

    let out;
    let controls;

    beforeAll(async () => {
        seedLedger(1, 'trace-controls');
        out = await exportEvidenceBundle({
            reason: 'Suite: control map',
            privateKeyPem: keypair.privateKey,
            outDir: path.join(SUITE_VAULT, 'bundle-controls'),
        });
        controls = await readJson(out.dir, 'controls.json');
    });

    test('controls.json is present and covered by the manifest hashes', async () => {
        const manifest = await readJson(out.dir, 'manifest.json');
        expect(manifest.files['controls.json']).toBeDefined();

        // Hashed in the manifest means transitively covered by the signature. A
        // mapping whose integrity an auditor cannot check is a loose claim
        // travelling next to evidence.
        const result = await verifyEvidenceBundle(out.dir, { publicKeyPem: keypair.publicKey });
        expect(result.files['controls.json'].match).toBe(true);
        expect(result.signature).toBe('valid');
    });

    test('the manifest names which map was used and as of when', async () => {
        const manifest = await readJson(out.dir, 'manifest.json');
        expect(manifest.controlMap.source).toBe('bundled');
        expect(manifest.controlMap.version).toBe(controls.mapVersion);
        expect(manifest.controlMap.asOf).toBe(controls.asOf);
    });

    test('the map denies being a certification, in the file that reaches the auditor', () => {
        const disclaimers = controls.whatThisIsNot.join(' ');
        expect(disclaimers).toMatch(/NOT a certification/i);
        expect(disclaimers).toMatch(/no SOC 2 report and no ISO 27001 certificate/i);
    });

    test('every control states what its evidence does NOT establish', () => {
        // The half that makes the map honest. A control listing evidence with no
        // stated limit is the "SOC2 CC6.1 ✓" failure mode.
        expect(controls.controls.length).toBeGreaterThan(0);
        for (const c of controls.controls) {
            expect(Array.isArray(c.doesNotEvidence)).toBe(true);
            expect(c.doesNotEvidence.length).toBeGreaterThan(0);
        }
    });

    test('controls this product cannot speak to are listed, not omitted', () => {
        // A map showing only the flattering controls is worse than no map. If
        // every entry is `evidenced`, somebody has been generous.
        const notEvidenced = controls.controls.filter((c) => c.status === 'not-evidenced');
        expect(notEvidenced.length).toBeGreaterThan(0);
        for (const c of notEvidenced) {
            expect(c.evidencedBy).toEqual([]);
        }
    });

    test('a status of evidenced or partial must actually name evidence', () => {
        for (const c of controls.controls) {
            expect(['evidenced', 'partial', 'not-evidenced']).toContain(c.status);
            if (c.status !== 'not-evidenced') {
                expect(c.evidencedBy.length).toBeGreaterThan(0);
            }
        }
    });

    test('every artefact a control cites is a file the bundle actually contains', async () => {
        // A map pointing at `decisions.jsonl` when the bundle writes
        // `ledger.jsonl` sends the auditor looking for a file that does not
        // exist, and it would never fail loudly.
        const manifest = await readJson(out.dir, 'manifest.json');
        const present = new Set(Object.keys(manifest.files));

        for (const c of controls.controls) {
            for (const line of c.evidencedBy) {
                const named = line.split('—')[0].trim();
                expect(present.has(named)).toBe(true);
            }
        }
    });

    test('VERIFY.md points at the map and repeats the non-certification statement', async () => {
        const verify = await fs.readFile(path.join(out.dir, 'VERIFY.md'), 'utf8');

        expect(verify).toMatch(/controls\.json/);
        expect(verify).toMatch(/not a certification/i);
        expect(verify).toMatch(/EU AI Act/);
        // No unresolved template expressions left in the rendered file.
        expect(verify).not.toMatch(/\$\{/);
    });

    test('an operator copy in the vault overrides the bundled map, and the manifest says so', async () => {
        const amended = { ...controls, mapVersion: 99, asOf: '2027-01-01' };
        await fs.writeFile(path.join(SUITE_VAULT, 'controlMap.json'), JSON.stringify(amended), 'utf8');

        try {
            const overridden = await exportEvidenceBundle({
                reason: 'Suite: operator map',
                privateKeyPem: keypair.privateKey,
                outDir: path.join(SUITE_VAULT, 'bundle-controls-override'),
            });
            expect(overridden.manifest.controlMap.source).toBe('vault');
            expect(overridden.manifest.controlMap.version).toBe(99);
        } finally {
            await fs.rm(path.join(SUITE_VAULT, 'controlMap.json'), { force: true });
        }
    });
});

describe('window filtering and listing', () => {
    test('a window that excludes everything produces an empty but valid bundle', async () => {
        const out = await exportEvidenceBundle({
            from: '1970-01-01T00:00:00.000Z',
            to: '1970-01-02T00:00:00.000Z',
            reason: 'Suite: empty window',
            privateKeyPem: keypair.privateKey,
            outDir: path.join(SUITE_VAULT, 'bundle-empty-window'),
        });

        expect(out.manifest.counts.decisions).toBe(0);

        const result = await verifyEvidenceBundle(out.dir, { publicKeyPem: keypair.publicKey });
        expect(result.allFilesMatch).toBe(true);
        expect(result.verdict).toBe('Bundle intact.');
    });

    test('listBundles reports the bundles written under the vault', async () => {
        const stamped = await exportEvidenceBundle({
            reason: 'Suite: listing',
            privateKeyPem: keypair.privateKey,
        });

        const listed = await listBundles();
        expect(listed.length).toBeGreaterThan(0);
        expect(listed.some((b) => stamped.dir.endsWith(b.dir))).toBe(true);
        expect(listed[0]).toHaveProperty('generatedAt');
        expect(listed[0]).toHaveProperty('counts');
    });
});

/**
 * THE TEST THAT STANDS WHERE THE AUDITOR STANDS.
 *
 * Every other test in this file uses CAIRN to check CAIRN's own export. That is
 * necessary and it is not sufficient: the bundle's proposition is that a reader
 * who assumes the producer might be lying can verify it WITHOUT the producer.
 *
 * On 2026-08-31 that proposition was false and had been for the life of the
 * feature. `ledger.jsonl` omitted `evidenceIds`, `trustScore` and `confidence` —
 * all three inside the hashed body — so an auditor following VERIFY.md section 3
 * literally reproduced 0 of 3 records. `verifyChain()` passed throughout, because
 * it reads the database, where the fields exist. The defect lived only in the
 * artefact handed outside, which is the one place this product cannot afford one.
 *
 * This test reimplements the auditor's side from scratch — its own canonical-JSON
 * and its own SHA-256, touching no CAIRN code — so it cannot pass by sharing a bug
 * with the implementation.
 */
describe('an auditor can reproduce the chain from the exported files alone', () => {
    /** Deliberately a second implementation. Sharing CAIRN's would prove nothing. */
    function canonical(value) {
        if (value === null || typeof value !== 'object') return JSON.stringify(value);
        if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
        return `{${Object.keys(value)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
            .join(',')}}`;
    }

    test('every record in ledger.jsonl recomputes to its own stored hash', async () => {
        for (let i = 0; i < 4; i++) {
            appendDecision({
                decision: `Tool authorised: auditor_case_${i}`,
                outcome: 'EXECUTED',
                actor: 'SID-S-1-5-21-auditor',
                reasoning: 'a record with every optional field populated',
                // The three fields whose absence caused the defect. Populated
                // with non-default values on purpose: had they been left at their
                // defaults, a projection that dropped them could still have
                // reproduced by coincidence.
                evidenceIds: [`ev-${i}`, `ev-${i}-b`],
                policyIds: [`pol-${i}`],
                trustScore: 0.87,
                confidence: 0.73,
            });
        }

        const out = await exportEvidenceBundle({ reason: 'Suite: auditor reproduction' });
        const raw = await fs.readFile(path.join(out.dir, 'ledger.jsonl'), 'utf8');
        // Scoped to this test's own records, because earlier tests in this file
        // deliberately corrupt rows to prove the disclosure path. An auditor
        // SHOULD fail to reproduce those — that is what the tamper tests assert —
        // so including them here would make this test fail for the right reason
        // about the wrong records.
        const records = raw
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
            .filter((r) => String(r.decision).startsWith('Tool authorised: auditor_case_'));

        expect(records).toHaveLength(4);

        for (const record of records) {
            const { hash, prevHash, ...body } = record;
            const recomputed = crypto
                .createHash('sha256')
                .update(prevHash + canonical(body))
                .digest('hex');
            expect(recomputed).toBe(hash);
        }
    });

    test('the exported record carries every field of the hashed body', async () => {
        // Guards the drift directly rather than only its symptom. If
        // `appendDecision` gains a body field and this projection does not, the
        // reproduction above starts failing for a reason nobody can read; this
        // says which field went missing.
        const out = await exportEvidenceBundle({ reason: 'Suite: body completeness' });
        const raw = await fs.readFile(path.join(out.dir, 'ledger.jsonl'), 'utf8');
        const first = JSON.parse(raw.split('\n').filter(Boolean)[0]);

        for (const field of [
            'id',
            'timestamp',
            'traceId',
            'actor',
            'decision',
            'outcome',
            'reasoning',
            'policyIds',
            'evidenceIds',
            'payload',
            'trustScore',
            'confidence',
        ]) {
            expect(Object.prototype.hasOwnProperty.call(first, field)).toBe(true);
        }
        // The chain links, which are NOT part of the hashed body.
        expect(first).toHaveProperty('prevHash');
        expect(first).toHaveProperty('hash');
    });
});

/**
 * VERIFY.md is an instruction an outsider follows. If it names a different set of
 * fields than the export actually emits, the instruction fails in the auditor's
 * hands and nobody here finds out — which is how the original defect survived.
 */
describe('the verification instructions match the exported records', () => {
    test('every field VERIFY.md names is present, and every field emitted is named', async () => {
        const out = await exportEvidenceBundle({ reason: 'Suite: instruction parity' });
        const verify = await fs.readFile(path.join(out.dir, 'VERIFY.md'), 'utf8');
        const raw = await fs.readFile(path.join(out.dir, 'ledger.jsonl'), 'utf8');
        const first = JSON.parse(raw.split('\n').filter(Boolean)[0]);

        const section = verify.slice(verify.indexOf('## 3.'), verify.indexOf('## 4.'));
        const emitted = Object.keys(first).filter((k) => k !== 'hash' && k !== 'prevHash');

        // Named in the document...
        for (const field of emitted) {
            expect(section.includes(field)).toBe(true);
        }
        // ...and the document names nothing the export does not emit.
        for (const named of [
            'id',
            'timestamp',
            'traceId',
            'actor',
            'decision',
            'outcome',
            'reasoning',
            'policyIds',
            'evidenceIds',
            'payload',
            'trustScore',
            'confidence',
        ]) {
            expect(emitted).toContain(named);
        }
        // The two chain links must be documented as EXCLUDED from the body.
        expect(section).toMatch(/hash.*and.*prevHash.*removed|removed/i);
    });
});
