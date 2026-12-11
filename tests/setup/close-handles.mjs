/**
 * tests/setup/close-handles.mjs
 * -----------------------------
 * Release the handles a suite leaves open, so its worker can exit on its own.
 *
 * ── WHY THIS EXISTS, AND WHAT IT IS ACTUALLY PROTECTING ─────────────────────
 * Not tidiness. `npm run test:coverage` reported a FALSE threshold failure at
 * random — observed 2026-08-20 with `ledgerStore.js` at 61.97% against its 85%
 * floor, then 88.02% twice in a row on an unchanged tree with an identical
 * uncovered-line list.
 *
 * The cause is upstream of the npm script's `--forceExit` flag. A worker that
 * still holds a handle when its last test finishes is force-exited BY JEST —
 * "A worker process has failed to exit gracefully" — and a killed worker never
 * writes its coverage fragment. The merged report then silently omits whatever
 * that worker measured, and the file it was measuring reads as under-covered.
 *
 * So the error is not in the threshold and not in the flag: it is that a
 * coverage number taken from one run was never a measurement. Removing
 * `--forceExit` alone would not have fixed it, because Jest force-exits the
 * worker regardless. The handles have to actually close.
 *
 * ── WHY A GLOBAL HOOK RATHER THAN AN afterAll PER SUITE ─────────────────────
 * This is the pattern `setupFiles: isolate-vault.mjs` already uses, and for the
 * same reason. Ninety-four suites open a database between them, most of them
 * incidentally — through a module that calls `getDb()` on import — and a
 * per-suite `afterAll` is opt-in, so suite ninety-five leaks by default. The
 * project has been here before: per-call-site enforcement is the pattern that
 * has failed repeatedly in this codebase, because whoever adds the next one has
 * no reason to know.
 *
 * ── CLOSING IS SAFE TO DO UNCONDITIONALLY ───────────────────────────────────
 * `closeDb()` returns false and does nothing when no handle was opened, and
 * `getDb()` re-opens on demand, so a suite that never touched the database pays
 * nothing and a suite that did cannot be broken by this — there is no test after
 * `afterAll` to be affected.
 *
 * `tests/handle_hygiene.test.js` asserts the property rather than this file, so
 * deleting the line from jest.config.mjs fails the build.
 */

afterAll(async () => {
    // ── THE IN-FLIGHT AUDIT APPEND (added 2026-09-17) ───────────────────────
    //
    // Runs FIRST, and the order is the whole point: a suite's own `afterAll`
    // removes its temp vault, and this hook is registered by
    // `setupFilesAfterEnv` so it runs before the suite's. Draining here means the
    // append lands in a directory that still exists.
    //
    // Left undrained it is not a stray warning, it is a red run: the append fails
    // ENOENT, `console.error` in `logAudit` runs after Jest has torn that file's
    // console down, and the run exits 1 with every test passed. Found in CI on
    // 2026-09-17 (211 suites passed, 3,340 tests passed, job failed) through
    // `tests/db_page_cache.test.js`, which points CAIRN_VAULT_DIR at
    // `os.tmpdir()` and `rmSync`s it. On Windows the same warning appears and the
    // exit code does not flip, so this was green locally and red on the runner —
    // the asymmetry that makes it worth fixing in the harness.
    //
    // This is the contextDemand defect below, one handle over, four days later.
    try {
        const { _drainPendingWrites } = await import('../../src/utils/audit.js');
        await _drainPendingWrites();
    } catch {
        /* a suite that never wrote an audit record has nothing to drain */
    }

    // The memory database and the decision ledger share one handle
    // (`ledgerStore.js` imports `getDb` from `memory/db.js`), so this closes
    // both. Windows will not unlink an open file, which is why the vault
    // teardown was reporting EBUSY on `memory.db` even on a fully green run.
    try {
        const { closeDb } = await import('../../src/memory/db.js');
        closeDb();
    } catch {
        /* a suite that never loaded the database has nothing to close */
    }

    // ── THE DEBOUNCED CONTEXT-DEMAND WRITE (added 2026-09-05) ───────────────
    //
    // `recordPromptTokens()` arms a ten-second background write. `unref()` stops
    // it holding the process open and does nothing about it firing WHILE later
    // suites run — into a vault the suite that armed it has already deleted.
    // The write fails, `console.warn` runs after Jest has torn that file's
    // console down, and the whole run exits 1 with every test passed.
    //
    // Seen in CI on 2026-09-05 (run 33973795097): 201 suites passed, 3,177
    // tests passed, job failed. `_cancelPendingFlush` already existed and its
    // own comment describes this exact failure — **it was called by two suites
    // and not by the harness.** That is the opt-in pattern this file's header
    // rejects, one handle over: whoever adds suite ninety-six has no reason to
    // know.
    try {
        const { _cancelPendingFlush } = await import('../../src/fleet/contextDemand.js');
        _cancelPendingFlush();
    } catch {
        /* a suite that never recorded a prompt has nothing to cancel */
    }
});
