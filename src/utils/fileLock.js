/**
 * src/utils/fileLock.js
 * ----------------------
 * A cross-process advisory lock over one file's read-modify-write cycle.
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
 *
 * Found by living with the defect, not by reasoning about it: this same
 * working tree ran two Node processes against the same vault — a live
 * operator instance and a second one opened to verify §60.4/§60.5/§60.6 live —
 * and `POST /api/inference/endpoints` (src/api/server.js) has no protection
 * at all around its write → reload → possibly-revert sequence:
 *
 *     await fsp.writeFile(target, JSON.stringify(next, null, 2), 'utf8');
 *     const reg = loadInferenceEndpoints({ force: true });
 *     if (reg.state === 'INVALID') {
 *         await fsp.writeFile(target, previous, 'utf8');   // the revert
 *     }
 *
 * Two requests close enough together can interleave inside that window: one
 * process's revert can land AFTER a second process's good write, silently
 * discarding a change that never itself failed. Nothing here caused that
 * specific corruption today, but the window is real and was walked through
 * directly.
 *
 * ── WHAT THIS DOES, AND WHAT IT DOES NOT ─────────────────────────────────────
 *
 * It serialises one process's own multi-step read/write sequence against
 * every OTHER process's — the class of corruption above. It does NOT solve a
 * lost update from two operators editing the same settings panel a few
 * seconds apart: the client already fetched a snapshot before either POST
 * fires, and the second POST still overwrites the first's change with a
 * request body that never saw it. Closing that needs optimistic concurrency
 * (an ETag or a version field the server can refuse a stale write against),
 * which this file does not attempt — it would be a real, separate feature.
 *
 * ── THE MECHANISM ────────────────────────────────────────────────────────────
 *
 * The same one `vault_owner.js` already uses for its own one-time create:
 * `flag: 'wx'` — create the file, and fail if it already exists. That failure
 * IS the lock: only one process can win the create, and Windows and POSIX
 * both make it atomic. No new dependency; this codebase already trusts this
 * exact primitive for exactly this kind of race (see its own comment on
 * `§57.6's finding`).
 *
 * A held lock is bounded on both sides: a caller that cannot acquire one
 * within `timeoutMs` gets a named error rather than hanging the request
 * forever, and a lock file older than `staleMs` is presumed abandoned by a
 * process that crashed mid-write and is reclaimed — the alternative is a
 * single crash turning into a permanent outage for every future write to
 * that file, which is a worse failure than the race this exists to close.
 */

import fs from 'fs';
import path from 'path';

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_POLL_MS = 40;
// Comfortably longer than any read-modify-write-reload cycle this guards —
// long enough that a slow but live holder is never mistaken for a dead one,
// short enough that a genuinely crashed holder does not wedge writes for the
// rest of the process's life.
const DEFAULT_STALE_MS = 30_000;

export class FileLockTimeoutError extends Error {
    constructor(lockPath, timeoutMs) {
        super(`Timed out after ${timeoutMs}ms waiting for the lock on ${path.basename(lockPath)}.`);
        this.name = 'FileLockTimeoutError';
        this.lockPath = lockPath;
    }
}

/**
 * Run `fn` with an exclusive advisory lock held on `targetPath`.
 *
 * `targetPath` is the file being protected, not the lock file itself — the
 * lock lives beside it as `<targetPath>.lock`, a plain marker never read for
 * content. `fn` may be sync or async; its return value is this call's return
 * value. The lock is always released, including when `fn` throws.
 */
export async function withFileLock(
    targetPath,
    fn,
    { timeoutMs = DEFAULT_TIMEOUT_MS, pollMs = DEFAULT_POLL_MS, staleMs = DEFAULT_STALE_MS } = {},
) {
    const lockPath = `${targetPath}.lock`;
    const start = Date.now();

    for (;;) {
        try {
            fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
            break;
        } catch (e) {
            if (e.code !== 'EEXIST') throw e;
            reapIfStale(lockPath, staleMs);
            if (Date.now() - start >= timeoutMs) throw new FileLockTimeoutError(lockPath, timeoutMs);
            await sleep(pollMs);
        }
    }

    try {
        return await fn();
    } finally {
        fs.rmSync(lockPath, { force: true });
    }
}

/** Reclaim a lock file whose holder is presumed dead. Silent on any race — a
 * lock that vanished between the stat and the removal was released normally
 * by its actual owner, which is not this function's business to report. */
function reapIfStale(lockPath, staleMs) {
    try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (age > staleMs) fs.rmSync(lockPath, { force: true });
    } catch {
        /* gone already, or never existed — either way, nothing to reap */
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
