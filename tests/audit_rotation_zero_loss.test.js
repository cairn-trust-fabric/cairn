/**
 * tests/audit_rotation_zero_loss.test.js
 * --------------------------------------
 * Assessment finding H-2: the audit log must ROTATE, never delete.
 *
 * ── WHY THIS FILE WAS WRITTEN ON 2026-09-17, LONG AFTER THE FIX ─────────────
 *
 * `docs/CLAIMS.md` carried *Audit records are never silently discarded* at
 * **Works**, and the register defines Works as "implemented, and an automated
 * test demonstrates it". Its evidence column said, in full:
 *
 *     `tests/` H-2 regression: 2,600 records survive rotation
 *
 * — a directory and a sentence, naming no file. `src/utils/audit.js` says the
 * same thing from the other side: the concurrent-rotation defect "was caught by
 * the zero-loss regression test rather than by reading the code."
 *
 * **Neither test exists, and `git log -S` over every branch says it never did.**
 * The measurement was real; it was taken by hand and never became a file. So for
 * the whole life of the fix, the subsystem whose entire purpose is to retain
 * records has been claimed at the register's strongest status on the strength of
 * a manual run nobody could repeat — including the one person who took it.
 *
 * That is the project's characteristic defect, stated but not enforced, sitting
 * underneath an audit-integrity claim. `docs/MOAT-2026-09-17.md` §5.3 asks for
 * exactly the rule that found it: *every capability the register calls Works has
 * a test that fails when it regresses.* This is that test, and
 * `scripts/enforcement/claims-evidence.mjs` is the rule.
 *
 * ── WHAT IT HOLDS ───────────────────────────────────────────────────────────
 *
 * Rotation is invoked fire-and-forget from the write path, and its own history
 * is the reason concurrency is tested rather than reasoned about: the first fix
 * for H-2 let two appends crossing the threshold compute the same archive name
 * in the same millisecond, and the second `fs.rename()` overwrote the first
 * archive — destroying ~2,500 records with the fix for destroying records.
 *
 * So the invariant asserted here is the observable one, not the mechanism:
 * **every record written is still readable afterwards.** A future rotation that
 * is collision-proof by some different means passes; one that loses a record
 * fails however tidy its internals.
 */

import { jest } from '@jest/globals';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/** The module's own threshold. Read, not copied, so a change here cannot drift. */
const PRUNE_THRESHOLD = 2500;

/**
 * A fresh copy of the audit module against an empty vault.
 *
 * `currentLines` is module state initialised on the first write, so a suite that
 * imported once would carry the first test's line count into the second. Reset
 * and re-import gives each test its own counter, and the vault files are removed
 * so the re-import counts from zero.
 */
async function freshAudit() {
    jest.resetModules();
    const { VAULT_DIR } = await import('../config/index.js');
    const auditFile = path.join(VAULT_DIR, 'audit.jsonl');
    const archiveDir = path.join(VAULT_DIR, 'audit');
    await fs.rm(auditFile, { force: true });
    await fs.rm(archiveDir, { recursive: true, force: true });
    await fs.mkdir(VAULT_DIR, { recursive: true });
    const mod = await import('../src/utils/audit.js');
    return { ...mod, VAULT_DIR, auditFile, archiveDir };
}

/** Seed the live log with `n` records that are distinguishable afterwards. */
async function seed(auditFile, n, sessionId) {
    const lines = [];
    for (let i = 0; i < n; i++) {
        lines.push(
            JSON.stringify({
                timestamp: new Date().toISOString(),
                sessionId,
                pillar: 'SYSTEM',
                category: 'test',
                decision: 'SEEDED',
                rationale: 'seeded before rotation',
                metadata: { seq: i },
            }),
        );
    }
    await fs.writeFile(auditFile, lines.join('\n') + '\n', 'utf8');
}

/** Every record on disk, live file and archives together. */
async function readAll(auditFile, archiveDir) {
    const files = [];
    try {
        for (const f of (await fs.readdir(archiveDir)).sort()) {
            if (f.startsWith('audit-') && f.endsWith('.jsonl')) files.push(path.join(archiveDir, f));
        }
    } catch {
        /* no archives yet */
    }
    files.push(auditFile);

    const records = [];
    for (const file of files) {
        let content;
        try {
            content = await fs.readFile(file, 'utf8');
        } catch {
            continue;
        }
        for (const line of content.split('\n')) {
            if (!line.trim()) continue;
            records.push(JSON.parse(line));
        }
    }
    return records;
}

/**
 * Rotation is fire-and-forget, so the write resolves before the rename does.
 * Waits for the live file to shrink rather than sleeping a guessed interval.
 */
async function settle(auditFile, expectBelow, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        let lines = 0;
        try {
            const content = await fs.readFile(auditFile, 'utf8');
            lines = content.split('\n').filter((l) => l.trim()).length;
        } catch {
            lines = 0; // rename has happened and nothing has re-appended yet
        }
        if (lines < expectBelow) return;
        if (Date.now() > deadline) {
            throw new Error(`audit.jsonl still has ${lines} lines after ${timeoutMs}ms; rotation never ran`);
        }
        await new Promise((r) => setTimeout(r, 25));
    }
}

// ─────────────────────────────────────────────────────────────────────────────

describe('crossing the threshold rotates, and nothing is discarded', () => {
    test('every seeded record is still readable after the rotation', async () => {
        const { logAudit, auditFile, archiveDir } = await freshAudit();
        const seeded = PRUNE_THRESHOLD + 100; // 2,600 — the figure the register quoted
        await seed(auditFile, seeded, 'pre-rotation');

        await logAudit('post-rotation', 'test', 'TRIGGER', 'the write that crosses the threshold');
        await settle(auditFile, seeded);

        const all = await readAll(auditFile, archiveDir);
        expect(all).toHaveLength(seeded + 1);

        // Not merely the right COUNT: every individual record, by identity.
        const seqs = new Set(all.filter((r) => r.decision === 'SEEDED').map((r) => r.metadata.seq));
        expect(seqs.size).toBe(seeded);
        for (let i = 0; i < seeded; i++) expect(seqs.has(i)).toBe(true);
    }, 30000);

    test('the rotation actually happened — an archive exists and the live log is short', async () => {
        const { logAudit, getAuditArchives, auditFile } = await freshAudit();
        const seeded = PRUNE_THRESHOLD + 100;
        await seed(auditFile, seeded, 'pre-rotation');

        await logAudit('post-rotation', 'test', 'TRIGGER', 'the write that crosses the threshold');
        await settle(auditFile, seeded);

        const archives = await getAuditArchives();
        expect(archives.length).toBeGreaterThanOrEqual(1);
        expect(archives[0].bytes).toBeGreaterThan(0);

        // Without this the first test would pass on a rotation that never ran.
        const live = await fs.readFile(auditFile, 'utf8').catch(() => '');
        expect(live.split('\n').filter((l) => l.trim()).length).toBeLessThan(seeded);
    }, 30000);

    test('a trace spanning the boundary is still returned whole', async () => {
        const { logAudit, getSessionTrace, auditFile } = await freshAudit();
        const seeded = PRUNE_THRESHOLD + 100;
        await seed(auditFile, seeded, 'spanning');

        await logAudit('spanning', 'test', 'TRIGGER', 'the write that crosses the threshold');
        await settle(auditFile, seeded);

        // Rotation must be invisible to a caller. Moving records to a file nobody
        // reads converts "destroyed" into "unreachable", which is no improvement
        // to anyone actually trying to audit something.
        const trace = await getSessionTrace('spanning');
        expect(trace).toHaveLength(seeded + 1);
        expect(trace.some((e) => e.decision === 'TRIGGER')).toBe(true);
    }, 30000);
});

describe('THE REGRESSION: concurrent writes across the threshold lose nothing', () => {
    test('ten appends crossing the threshold together are all still readable', async () => {
        const { logAudit, auditFile, archiveDir } = await freshAudit();
        const seeded = PRUNE_THRESHOLD;
        await seed(auditFile, seeded, 'pre-rotation');

        // The recorded defect: two of these computed the same archive filename in
        // the same millisecond and the second rename overwrote the first archive.
        const concurrent = 10;
        await Promise.all(
            Array.from({ length: concurrent }, (_, i) =>
                logAudit('concurrent', 'test', `TRIGGER-${i}`, 'racing across the threshold'),
            ),
        );
        await settle(auditFile, seeded);

        const all = await readAll(auditFile, archiveDir);
        expect(all).toHaveLength(seeded + concurrent);

        const triggers = new Set(
            all.filter((r) => String(r.decision).startsWith('TRIGGER-')).map((r) => r.decision),
        );
        expect(triggers.size).toBe(concurrent);
    }, 30000);
});

describe('the mechanism that makes zero loss possible is still the one in place', () => {
    let src;
    beforeAll(async () => {
        src = await fs.readFile(path.join(ROOT, 'src', 'utils', 'audit.js'), 'utf8');
    });

    test('rotation renames; it does not rewrite the file with a subset', () => {
        // H-2 was a read-keep-last-N-write-back. The tests above would still pass
        // against a version that truncated to a window LARGER than the seed, so
        // the shape of the fix is pinned as well as its effect.
        const fn = src.slice(src.indexOf('async function rotateLogIfNeeded'));
        const body = fn.slice(0, fn.indexOf('\n}\n') + 1);
        expect(body).toMatch(/fs\.rename\(/);
        expect(body).not.toMatch(/writeFile\(\s*AUDIT_FILE/);
        expect(body).not.toMatch(/truncate\(/);
    });

    test('the threshold this suite seeds against is the one the module uses', () => {
        const m = /const PRUNE_THRESHOLD = (\d+)/.exec(src);
        expect(m).not.toBeNull();
        expect(Number(m[1])).toBe(PRUNE_THRESHOLD);
    });

    test('retention is off unless configured, so archives are not pruned by default', async () => {
        // `CAIRN_AUDIT_RETENTION_DAYS` unset must mean "keep all of it". A default
        // that quietly pruned would reintroduce H-2 one rotation later.
        expect(process.env.CAIRN_AUDIT_RETENTION_DAYS).toBeUndefined();
        const fn = src.slice(src.indexOf('async function applyRetentionPolicy'));
        expect(fn).toMatch(/if \(!Number\.isFinite\(days\) \|\| days <= 0\) return;/);
    });
});
