/**
 * tests/evidence_bundle_audit_gaps.test.js
 * ----------------------------------------
 * "0 audit event(s)" must never be able to mean "we could not look".
 *
 * ── THE DEFECT, FOUND 2026-09-20 BY PARSING EVERY CATCH UNDER src/ ──────────
 *
 * `exportEvidenceBundle` builds `audit.jsonl` from the live audit file plus any
 * rotated archives. Three failures were swallowed on the way:
 *
 *   1. The OUTER catch around the whole read. Every I/O call inside it has its
 *      own inner catch, so the only thing that could ever reach the outer one is
 *      a BUG in that code -- the `openClawProcess` class, which cost Ctrl-C, and
 *      the `statusReport.js` missing-import class, which under-reported cloud
 *      egress for weeks. It swallowed silently.
 *   2. A file that could not be read was `continue`d. An archive lost to
 *      permissions, corruption or a half-written rotation was omitted from the
 *      bundle and from every count derived from it, with nothing recording that
 *      it had been skipped. **The live `audit.jsonl` is always in that list**,
 *      so on a node that has never rotated, one unreadable file is the entire
 *      audit stream.
 *   3. Malformed lines were skipped. One in a rotated archive is ordinary; a
 *      thousand is a corrupt audit stream, and neither was counted.
 *
 * Any of the three produced a bundle carrying an empty or short `audit.jsonl`, a
 * manifest asserting a count, and a summary reading "N audit event(s)" as a
 * fact. A reader could not distinguish an empty window from an unread one --
 * §56.4, UNCHECKED presented as a pass, **in the artefact whose entire purpose
 * is to be evidence for someone who assumes the producer might be lying.**
 *
 * `anchors`, sixty lines below in the same file, already did this correctly and
 * said why: *"Silence would be indistinguishable from 'there were none'."* The
 * reasoning existed and had not been carried across.
 *
 * The gap facts live in the MANIFEST, so the signature covers them, for the same
 * reason `coverageGaps` does: whether the record is complete is a load-bearing
 * fact about the window and must not be alterable without breaking the seal.
 */

import os from 'os';
import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `evgaps-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { exportEvidenceBundle } = await import('../src/compliance/evidenceBundle.js');
const { initDb } = await import('../src/memory/db.js');

beforeAll(async () => {
    await fs.mkdir(SUITE_VAULT, { recursive: true });
    initDb();
});

async function readManifest(out) {
    return JSON.parse(await fs.readFile(path.join(out.dir, 'manifest.json'), 'utf8'));
}

async function readSummary(out) {
    // VERIFY.md is what a person reads; the manifest is what a machine reads.
    // Both have to carry the gap, so both are asserted.
    return fs.readFile(path.join(out.dir, 'VERIFY.md'), 'utf8');
}

describe('an evidence bundle says when its audit stream is incomplete', () => {
    test('a clean read is reported as clean, so the warning means something', async () => {
        await fs.writeFile(
            path.join(SUITE_VAULT, 'audit.jsonl'),
            JSON.stringify({ timestamp: new Date().toISOString(), event: 'TEST' }) + '\n',
            'utf8',
        );
        const out = await exportEvidenceBundle({ reason: 'clean-read test' });
        const m = await readManifest(out);

        expect(m.counts.auditStreamRead).toBe(true);
        expect(m.counts.auditFilesSkipped).toEqual([]);
        expect(m.counts.auditMalformedLines).toBe(0);
        // A bundle with nothing wrong must not carry a caveat, or the caveat
        // becomes noise and stops being read.
        expect(await readSummary(out)).not.toMatch(/could not be read/i);
    });

    test('THE PROPERTY: an unreadable audit file is named in the signed manifest', async () => {
        // A directory where a file is expected. `readFile` fails with EISDIR,
        // which is a real read failure rather than a simulated one.
        const live = path.join(SUITE_VAULT, 'audit.jsonl');
        await fs.rm(live, { force: true });
        await fs.mkdir(live, { recursive: true });

        const out = await exportEvidenceBundle({ reason: 'skipped-file test' });
        const m = await readManifest(out);

        expect(m.counts.auditFilesSkipped.length).toBeGreaterThan(0);
        expect(m.counts.auditFilesSkipped[0].file).toBe('audit.jsonl');
        expect(m.counts.auditFilesSkipped[0].error).toBeTruthy();

        // And the human-readable half says the count is a floor, not a total.
        const summary = await readSummary(out);
        expect(summary).toMatch(/could not be read/i);
        expect(summary).toMatch(/FLOOR, not a total/i);

        await fs.rm(live, { recursive: true, force: true });
    });

    test('malformed audit lines are counted rather than silently dropped', async () => {
        const good = JSON.stringify({ timestamp: new Date().toISOString(), event: 'KEEP' });
        await fs.writeFile(
            path.join(SUITE_VAULT, 'audit.jsonl'),
            [good, '{ this is not json', good, 'neither is this'].join('\n') + '\n',
            'utf8',
        );

        const out = await exportEvidenceBundle({ reason: 'malformed-line test' });
        const m = await readManifest(out);

        expect(m.counts.auditMalformedLines).toBe(2);
        // The readable events still export: a partial record beats none.
        expect(m.counts.auditEvents).toBe(2);
        expect(await readSummary(out)).toMatch(/malformed audit line\(s\) were skipped/i);
    });

    test('the gap facts are inside the manifest, so the signature covers them', async () => {
        const out = await exportEvidenceBundle({ reason: 'signature coverage test' });
        const m = await readManifest(out);
        // If these ever move out of `counts` into an unsigned side-file, a
        // tampered bundle could drop the caveat and keep the signature valid.
        for (const key of [
            'auditStreamRead',
            'auditStreamError',
            'auditFilesSkipped',
            'auditMalformedLines',
        ]) {
            expect(Object.prototype.hasOwnProperty.call(m.counts, key)).toBe(true);
        }
    });
});
