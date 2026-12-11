/**
 * tests/decision_chain_unread_sources.test.js
 * -------------------------------------------
 * "Nothing was recorded" and "we could not look" are different answers, and
 * `/api/trace/:traceId` used to give the first one for both.
 *
 * ── THE DEFECT, FOUND 2026-09-20 BY PARSING EVERY CATCH UNDER src/ ──────────
 *
 * `getDecisionChain` merges three sources — telemetry spans, the governance
 * ledger, and the audit log — into one ordered narrative. Each was read inside
 * its own `catch {}` that assigned nothing and said nothing:
 *
 *     } catch { /* telemetry table may not exist on an old vault *\/ }
 *     } catch { /* ledger unavailable *\/ }
 *     } catch { /* audit unavailable *\/ }
 *
 * Each comment names a real benign case, and each catch also absorbed a locked
 * database, a corrupt page, a permissions failure and a plain bug. The result:
 *
 *   ALL THREE FAIL  -> every array empty -> `complete: false` -> the endpoint
 *       returned **404** stating *"No telemetry, decisions or audit events
 *       recorded under this trace id. This is not the same as 'nothing
 *       happened' — it means nothing was recorded."* It was not the same as
 *       that either. The strongest available negative, asserted about a lookup
 *       that never ran, by the endpoint whose stated purpose is explainability,
 *       and a 404 tells an auditor to stop looking.
 *
 *   ONE FAILS       -> the likely case -> `complete: true`, three counts
 *       presented as facts, and an entire source missing from the timeline with
 *       nothing anywhere saying so.
 *
 * Underneath it, `getSessionTrace` had the same shape one layer down: an
 * unreadable archive directory, an unreadable file and a malformed line were all
 * dropped uncounted, so even a "successful" audit read could be arbitrarily
 * short.
 *
 * This is `exportEvidenceBundle`'s defect at a second and third address — fixed
 * there hours earlier, on the same day, by the same method. The INSTANCE closed
 * and the CLASS stayed open, for the tenth recorded time. That is why the survey
 * that found this one parsed every catch block rather than fixing the one in
 * hand.
 */

import { jest } from '@jest/globals';
import fs from 'fs/promises';
import path from 'path';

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

const record = (sessionId, seq) =>
    JSON.stringify({
        timestamp: new Date(Date.UTC(2026, 8, 20, 0, 0, seq)).toISOString(),
        sessionId,
        pillar: 'SYSTEM',
        category: 'test',
        decision: 'SEEDED',
        rationale: 'seeded',
    });

describe('readSessionTrace reports what it could not read', () => {
    test('a clean read carries no gap, so a gap means something', async () => {
        const { readSessionTrace, auditFile } = await freshAudit();
        await fs.writeFile(auditFile, [record('s1', 0), record('s1', 1)].join('\n') + '\n', 'utf8');

        const t = await readSessionTrace('s1');
        expect(t.events).toHaveLength(2);
        expect(t.archivesRead).toBe(true);
        expect(t.filesSkipped).toEqual([]);
        expect(t.malformedLines).toBe(0);
    });

    test('THE PROPERTY: an unreadable audit file is named, not dropped', async () => {
        const { readSessionTrace, auditFile } = await freshAudit();
        // A directory where the file belongs. `readFile` fails with EISDIR --
        // a real read failure rather than a mocked one.
        await fs.mkdir(auditFile, { recursive: true });

        const t = await readSessionTrace('s1');
        expect(t.events).toEqual([]);
        expect(t.filesSkipped).toHaveLength(1);
        expect(t.filesSkipped[0].file).toBe('audit.jsonl');
        expect(t.filesSkipped[0].error).toBeTruthy();

        await fs.rm(auditFile, { recursive: true, force: true });
    });

    test('an archive directory that exists but cannot be listed is a gap; a missing one is not', async () => {
        const { readSessionTrace, auditFile, archiveDir } = await freshAudit();
        await fs.writeFile(auditFile, record('s1', 0) + '\n', 'utf8');

        // ENOENT -- nothing has rotated yet. Ordinary, and NOT a gap: if it
        // were, every fresh install would carry a permanent warning and the
        // warning would stop being read.
        expect((await readSessionTrace('s1')).archivesRead).toBe(true);

        // A FILE where the archive directory belongs. `readdir` fails ENOTDIR,
        // which means archives may exist and could not be listed.
        await fs.writeFile(archiveDir, 'not a directory', 'utf8');
        const blocked = await readSessionTrace('s1');
        expect(blocked.archivesRead).toBe(false);
        expect(blocked.archiveError).toBeTruthy();
        // The live log still came through: a partial trace beats none.
        expect(blocked.events).toHaveLength(1);

        await fs.rm(archiveDir, { force: true });
    });

    test('malformed lines are counted rather than silently skipped', async () => {
        const { readSessionTrace, auditFile } = await freshAudit();
        await fs.writeFile(
            auditFile,
            [record('s1', 0), '{ not json', record('s1', 1), 'nor this'].join('\n') + '\n',
            'utf8',
        );

        const t = await readSessionTrace('s1');
        expect(t.malformedLines).toBe(2);
        expect(t.events).toHaveLength(2); // the readable ones still come back
    });

    test('getSessionTrace still returns the plain array its callers expect', async () => {
        const { getSessionTrace, auditFile } = await freshAudit();
        await fs.writeFile(auditFile, record('s1', 0) + '\n', 'utf8');

        const events = await getSessionTrace('s1');
        expect(Array.isArray(events)).toBe(true);
        expect(events).toHaveLength(1);
    });
});

describe('getDecisionChain says whether its counts are totals or floors', () => {
    test('a chain whose sources all read is marked as such', async () => {
        const { auditFile } = await freshAudit();
        await fs.writeFile(auditFile, record('trace-clean', 0) + '\n', 'utf8');

        const { getDecisionChain } = await import('../src/observability/telemetry.js');
        const chain = await getDecisionChain('trace-clean');

        expect(chain.allSourcesRead).toBe(true);
        expect(chain.auditCount).toBe(1);
        expect(chain.complete).toBe(true);
    });

    test('THE PROPERTY: a partial audit read makes every count a floor', async () => {
        const { auditFile } = await freshAudit();
        // Readable events AND a hole in the same read: the case that used to
        // report `complete: true` with three counts stated as facts.
        await fs.writeFile(auditFile, [record('trace-partial', 0), '{ corrupt'].join('\n') + '\n', 'utf8');

        const { getDecisionChain } = await import('../src/observability/telemetry.js');
        const chain = await getDecisionChain('trace-partial');

        expect(chain.complete).toBe(true); // something WAS found
        expect(chain.allSourcesRead).toBe(false); // but not everything could be read
        expect(chain.sources.audit.partial).toBe(true);
        expect(chain.sources.audit.malformedLines).toBe(1);
    });

    test('a source that failed outright is recorded with its error', async () => {
        const { auditFile } = await freshAudit();
        await fs.mkdir(auditFile, { recursive: true }); // EISDIR on every read

        const { getDecisionChain } = await import('../src/observability/telemetry.js');
        const chain = await getDecisionChain('trace-unread');

        // The read did not throw -- it reported the file as skipped -- so this
        // is the partial shape, and the point stands either way: an empty
        // `auditCount` here must never read as "there were none".
        expect(chain.allSourcesRead).toBe(false);
        expect(chain.auditCount).toBe(0);
        expect(chain.sources.audit.filesSkipped.length).toBeGreaterThan(0);

        await fs.rm(auditFile, { recursive: true, force: true });
    });

    test('`sources` names all three, so a future fourth cannot be forgotten', async () => {
        const { auditFile } = await freshAudit();
        await fs.writeFile(auditFile, record('trace-shape', 0) + '\n', 'utf8');

        const { getDecisionChain } = await import('../src/observability/telemetry.js');
        const chain = await getDecisionChain('trace-shape');

        expect(Object.keys(chain.sources).sort()).toEqual(['audit', 'decisions', 'spans']);
        // `allSourcesRead` is derived from the object rather than from three
        // named booleans, so a source added later is covered by construction.
        expect(chain.allSourcesRead).toBe(Object.values(chain.sources).every((v) => v.read && !v.partial));
    });
});

describe('the endpoint cannot assert absence without having looked', () => {
    /**
     * `server.js` has no HTTP-level harness in this suite, and booting the whole
     * server to assert one branch is not this project's idiom. The property is a
     * source-level one, so it is read from source -- as `shell_injection_surface`
     * and `lint_enforces_no_undef` do.
     *
     * COMMENTS ARE BLANKED FIRST. The block above the endpoint explains the
     * defect and therefore contains both "404" and "allSourcesRead"; a scan that
     * read it would pass on the explanation of the bug rather than on the fix.
     * That is the third time in two days a guard here has nearly graded its own
     * prose -- "a checker must not read more than it means to".
     */
    const stripComments = (src) =>
        src
            // Blanked, not deleted: line numbers in a failure must still point
            // at the right line of the real file.
            .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
            .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));

    test('THE PROPERTY: the 404 is guarded by allSourcesRead', async () => {
        const src = stripComments(await fs.readFile(path.join(process.cwd(), 'src/api/server.js'), 'utf8'));
        const route = src.indexOf("app.get('/api/trace/:traceId'");
        expect(route).toBeGreaterThan(-1);
        const handler = src.slice(route, route + 2500);

        // A 404 here tells an auditor to stop looking, so it must be reachable
        // only once every source is known to have been read.
        const notFound = handler.indexOf('404');
        const guardIdx = handler.indexOf('allSourcesRead');
        expect(guardIdx).toBeGreaterThan(-1);
        expect(guardIdx).toBeLessThan(notFound);

        // And the unread case must NOT be a 404. 503 says "the reader is
        // unavailable", which is the true statement.
        expect(handler).toMatch(/503/);
    });
});
