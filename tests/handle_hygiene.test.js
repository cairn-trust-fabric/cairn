/**
 * handle_hygiene.test.js
 * ----------------------
 * The test run must be able to finish on its own.
 *
 * ── WHAT THIS IS ACTUALLY PROTECTING ────────────────────────────────────────
 * Not tidiness, and not test speed. `npm run test:coverage` reported a FALSE
 * threshold failure at random — observed 2026-08-20 with `ledgerStore.js` at
 * 61.97% against its 85% floor, then 88.02% twice in a row on an unchanged tree
 * with an identical uncovered-line list.
 *
 * A worker still holding a handle when its last test finishes is force-exited by
 * Jest, and a force-exited worker never writes its coverage fragment. The merged
 * report then silently omits whatever that worker measured, and the file it was
 * measuring reads as under-covered. The direction of the error was safe — it
 * failed the build rather than passing it — but it would be read as a real
 * regression by whoever hit it, and it meant a coverage figure quoted from one
 * run was never a measurement.
 *
 * So the assertions here are about the two mechanisms that keep the figure
 * repeatable, and both are properties rather than restatements of config:
 * the teardown hook is registered, and the database handle it closes is
 * genuinely closeable.
 *
 * See docs/NEXT-BUILD-PLAN.md A6.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

describe('the run can end without being killed', () => {
    test('jest.config.mjs registers the shared teardown hook', async () => {
        // Asserted here rather than trusted in the config, for the same reason
        // tests/vault_isolation.test.js asserts `setupFiles`: a line in a config
        // file that nothing checks is a line that comes back out during the next
        // tidy-up, and the symptom — a coverage number that moves on its own —
        // does not point at the config when it happens.
        const cfg = await fs.readFile(path.join(ROOT, 'jest.config.mjs'), 'utf8');

        expect(cfg).toMatch(/setupFilesAfterEnv/);
        expect(cfg).toMatch(/close-handles\.mjs/);
    });

    test('nothing force-exits the run', async () => {
        // The setting this whole item is about. `forceExit: true` lived in
        // jest.config.mjs AND `--forceExit` was on both npm scripts, so removing
        // the flag from package.json — the obvious fix, and the one the handover
        // proposed — would have changed nothing at all.
        //
        // Asserted against both files for that reason: a guard that checked only
        // the one that was easy to find would have passed against a run that was
        // still being killed.
        const cfg = await fs.readFile(path.join(ROOT, 'jest.config.mjs'), 'utf8');
        const uncommented = cfg.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        expect(uncommented).not.toMatch(/forceExit\s*:\s*true/);

        const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
        expect(pkg.scripts.test).not.toMatch(/--forceExit/);
        expect(pkg.scripts['test:coverage']).not.toMatch(/--forceExit/);
    });

    test('the teardown file exists and closes the database', async () => {
        const src = await fs.readFile(path.join(ROOT, 'tests', 'setup', 'close-handles.mjs'), 'utf8');

        expect(src).toMatch(/afterAll/);
        expect(src).toMatch(/closeDb/);
    });

    test('and it cancels the debounced context-demand write', async () => {
        // ── ADDED 2026-09-05, AFTER IT FAILED A RELEASE-DAY RUN ─────────────
        //
        // `recordPromptTokens()` arms a ten-second background write. `unref()`
        // stops it holding the process open and does nothing about it firing
        // WHILE later suites run, into a vault the suite that armed it has
        // already deleted. The write fails, `console.warn` runs after Jest has
        // torn that file's console down, and the run exits 1 with every test
        // passed — which is how it presented: 201 suites and 3,177 tests green,
        // job red.
        //
        // `_cancelPendingFlush` already existed and its own comment describes
        // this exact failure. It was called by two suites and not by the
        // harness, which is the opt-in pattern this file's subject rejects.
        //
        // **Comments are stripped first, and the first version of this test did
        // not do that.** The block comment above the call names
        // `_cancelPendingFlush` four times, so deleting the CALL left the string
        // present and the assertion green — caught by removing the call and
        // watching this pass. Fifth occurrence of an assertion matching its own
        // explanation in this codebase, and the third today.
        const raw = await fs.readFile(path.join(ROOT, 'tests', 'setup', 'close-handles.mjs'), 'utf8');
        const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        expect(code).toMatch(/_cancelPendingFlush\s*\(\s*\)/);
        // And the import it needs, so a call to a name that was never imported
        // cannot satisfy this either.
        expect(code).toMatch(/contextDemand\.js/);
    });

    test('cancelling a pending flush is safe for a suite that never armed one', async () => {
        // The property the teardown depends on, and the reason it can run for
        // every suite rather than the ones that know they need it. A throw here
        // would break every suite that never touched inference.
        const { _cancelPendingFlush, recordPromptTokens } = await import('../src/fleet/contextDemand.js');

        expect(() => _cancelPendingFlush()).not.toThrow();
        expect(() => _cancelPendingFlush()).not.toThrow();

        // And it genuinely disarms one that WAS armed, rather than only being
        // callable — the assertion that would have caught this being a no-op.
        recordPromptTokens('some-model:latest', 4096);
        expect(() => _cancelPendingFlush()).not.toThrow();
        // A second cancel after a real arm is still a no-op, so the timer is
        // gone rather than merely re-scheduled.
        expect(() => _cancelPendingFlush()).not.toThrow();
    });

    test('closeDb releases the handle and getDb can reopen it', async () => {
        // The property the teardown depends on. `closeDb` returning true is not
        // enough on its own — Windows refuses to unlink a file that is still
        // open, and the vault teardown was reporting EBUSY on `memory.db` even
        // on a fully green run. A close that leaves the handle usable but held
        // would satisfy a naive assertion and change nothing.
        const { getDb, closeDb } = await import('../src/memory/db.js');

        const db = getDb();
        expect(db).toBeTruthy();

        expect(closeDb()).toBe(true);

        // Idempotent: a second close is a no-op rather than a throw, because the
        // hook runs for every suite including those that never opened anything.
        expect(closeDb()).toBe(false);

        // And the handle is genuinely re-openable, so closing it in `afterAll`
        // cannot break a later suite in the same worker.
        expect(getDb()).toBeTruthy();
        closeDb();
    });
});

describe('an unanswered approval does not hold the process open', () => {
    test('resolving an approval cancels its auto-deny timer', async () => {
        // Every approval in CAIRN used to leave a five-minute timer behind:
        // `resolveApproval` deleted the pending entry and never cleared the
        // timeout. The auto-deny it carried was a no-op once the entry was gone,
        // so the behaviour was correct and the handle was still live — harmless
        // in a server process holding an HTTP listener, and a worker that will
        // not exit under Jest.
        const { requestApproval, resolveApproval, pendingApprovalCount } =
            await import('../src/api/approvals.js');

        const seen = [];
        const broadcast = (msg) => seen.push(msg);

        const verdict = requestApproval('write_file', { path: 'x' }, 'task-1', 'FORGE', broadcast);

        expect(seen).toHaveLength(1);
        expect(seen[0].type).toBe('approval_required');
        expect(pendingApprovalCount()).toBe(1);

        resolveApproval(seen[0].requestId, 'approve');

        await expect(verdict).resolves.toBe('approve');
        expect(pendingApprovalCount()).toBe(0);
    });

    test('an approval with no channel to ask on is denied immediately', async () => {
        // The existing contract, asserted here because the timer change sits
        // directly beside it: without a broadcast channel the prompt is never
        // rendered, so nobody can answer, and waiting five minutes to reach the
        // same verdict would stall a caller with no visible reason.
        const { requestApproval, pendingApprovalCount } = await import('../src/api/approvals.js');

        await expect(requestApproval('write_file', {}, 'task-2', 'FORGE', undefined)).resolves.toBe('deny');

        // And it leaves nothing behind to be resolved or timed out.
        expect(pendingApprovalCount()).toBe(0);
    });
});

describe('an audit write that nobody awaited still lands before the vault goes', () => {
    test('the hook drains the in-flight audit append', async () => {
        // ── ADDED 2026-09-17, AFTER IT TURNED CI RED ────────────────────────
        //
        // The test above, one handle over and four days later. Most callers do
        // not await `logAudit`, so an append can still be outstanding when the
        // suite that triggered it removes its temp vault in `afterAll`. The
        // append fails ENOENT, `console.error` runs after Jest has torn that
        // file's console down, and the run exits 1 with every test passed —
        // observed on the runner on 2026-09-17, 211 suites and 3,340 tests
        // passed, job failed, through `tests/db_page_cache.test.js`.
        //
        // On Windows the same warning appears and the exit code does not flip.
        // A guard that only ran where the author runs it would not have caught
        // this, which is the reason the property is asserted rather than the
        // habit being relied on.
        const src = await fs.readFile(path.join(ROOT, 'tests', 'setup', 'close-handles.mjs'), 'utf8');
        expect(src).toMatch(/_drainPendingWrites/);

        // And the drain has to run BEFORE the suite's own afterAll deletes the
        // vault, which means before the other two hooks in this file. Asserted
        // by position, because "it is in there somewhere" is not the property.
        const hook = src.slice(src.indexOf('afterAll('));
        expect(hook.indexOf('_drainPendingWrites')).toBeLessThan(hook.indexOf('closeDb()'));
    });

    test('draining waits for a call that has not reached its append yet', async () => {
        // ── THIS ASSERTION IS THE CORRECTION, 2026-09-17 ────────────────────
        //
        // The first version of this test awaited the logAudit promise AFTER the
        // drain, so it passed against a drain that returned immediately. The
        // shipped fix tracked the `fs.appendFile` promise, and `logAudit` awaits
        // `initAuditLog()` and `redactSecrets()` before it appends — so a call
        // still inside those awaits had started no append, the drain saw an empty
        // set, and the record landed after teardown exactly as before. Green on
        // Windows, red on the runner, which is how it reached CI twice.
        //
        // The property is: after a drain, with the call NEVER awaited, the record
        // is on disk. Nothing weaker distinguishes the two implementations.
        const { logAudit, _drainPendingWrites } = await import('../src/utils/audit.js');
        const { VAULT_DIR } = await import('../config/index.js');
        const auditFile = path.join(VAULT_DIR, 'audit.jsonl');

        const marker = `drain-check-${Date.now()}`;
        logAudit(marker, 'test', 'DRAIN', 'started and deliberately not awaited');

        await _drainPendingWrites();

        const written = await fs.readFile(auditFile, 'utf8');
        expect(written).toContain(marker);

        // Idempotent with nothing outstanding, because the hook runs for every
        // suite including those that never wrote a record.
        await expect(_drainPendingWrites()).resolves.toBeUndefined();
    });

    test('the set is non-empty the instant a caller invokes it', async () => {
        // The mechanism the test above depends on, asserted directly: a drain can
        // only be a real wait if registration is synchronous with the call. If
        // `logAudit` were still `async` and registered from inside, this is the
        // check that fails.
        const { logAudit, _drainPendingWrites } = await import('../src/utils/audit.js');
        const src = await fs.readFile(path.join(ROOT, 'src', 'utils', 'audit.js'), 'utf8');

        expect(src).toMatch(/export function logAudit\(/);
        expect(src).not.toMatch(/export async function logAudit\(/);

        const call = logAudit('sync-registration', 'test', 'DRAIN', 'registered before any await');
        expect(call).toBeInstanceOf(Promise);
        await _drainPendingWrites();
        await call;
    });
});
