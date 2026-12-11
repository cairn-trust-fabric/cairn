/**
 * tests/setup/teardown-vaults.mjs
 * -------------------------------
 * Remove the throwaway vaults created by isolate-vault.mjs.
 *
 * One removal of the shared parent rather than per-file cleanup, because a
 * per-file `afterAll` cannot run for a worker that was force-exited.
 *
 * **That is no longer the normal case.** This comment used to end "and this
 * project runs Jest with `--forceExit` over a known, unresolved handle leak, so
 * that is the normal case rather than the exceptional one". The leak was found
 * and closed on 2026-08-21 — an unclosed SQLite handle, which is also why this
 * teardown reported `EBUSY ... unlink memory.db` on fully green runs — and
 * `--forceExit` is gone from both npm scripts. See tests/setup/close-handles.mjs
 * and docs/NEXT-BUILD-PLAN.md A6.
 *
 * The shared-parent removal stays regardless: it is still the right shape for a
 * worker that dies for any other reason, and it is what makes an interrupted run
 * clean up after itself on the next one.
 *
 * Scoped to this process's own directories. A blanket removal of the parent would
 * delete the vaults of a concurrently running `npm test` in another checkout,
 * which is the kind of cross-run destruction that is invisible until it is
 * confusing.
 *
 * Failure to clean is reported and never thrown: leaving a temp directory behind
 * is untidy, and turning it into a red build would fail the run for something that
 * has no bearing on whether the code is correct.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { TEST_VAULT_ROOT } from './isolate-vault.mjs';

export default async function teardownVaults() {
    let removed = 0;
    try {
        for (const entry of await fs.readdir(TEST_VAULT_ROOT)) {
            // isolate-vault names each directory `<pid>-<random>`. Only this run's
            // workers are ours to delete; another checkout's are not.
            if (!entry.startsWith(`${process.pid}-`) && !isOwnWorker(entry)) continue;
            await fs.rm(path.join(TEST_VAULT_ROOT, entry), { recursive: true, force: true });
            removed++;
        }
    } catch (e) {
        if (e.code !== 'ENOENT') {
            console.warn(`[TEST] Could not clean temp vaults under ${TEST_VAULT_ROOT}: ${e.message}`);
        }
    }
    if (removed) console.log(`[TEST] Removed ${removed} temporary vault(s).`);
}

/**
 * Jest workers are child processes, so their pids differ from globalTeardown's.
 * A directory whose pid is no longer a live process was left by a finished run —
 * ours or an earlier crashed one — and is safe to remove. A pid that IS live and
 * is not us belongs to somebody else's run.
 */
function isOwnWorker(entry) {
    const pid = Number(String(entry).split('-')[0]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        // Signal 0 tests for existence without delivering anything.
        process.kill(pid, 0);
        return false; // still running, and not this process — leave it alone
    } catch (e) {
        // EPERM means the process exists but belongs to another user: not ours.
        return e.code === 'ESRCH';
    }
}
