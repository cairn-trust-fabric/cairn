/**
 * tests/file_lock.test.js
 * -------------------------
 * src/utils/fileLock.js. Built after a real race, not a hypothetical one: two
 * Node processes against the same vault — an operator's live instance and a
 * second one opened to verify a change — with nothing serialising
 * `POST /api/inference/endpoints`'s write → reload → maybe-revert sequence
 * against itself. See that file's own header for the exact interleaving.
 *
 * What this file checks is the primitive alone: mutual exclusion, that a
 * throw inside the locked section still releases the lock, that a caller
 * waiting past its budget gets a named error rather than hanging, and that a
 * lock file left behind by a crashed holder does not wedge every future
 * writer forever.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { withFileLock, FileLockTimeoutError } from '../src/utils/fileLock.js';

const SUITE_DIR = path.join(
    os.tmpdir(),
    'cairn-test-file-lock',
    `${process.pid}-${randomUUID().slice(0, 8)}`,
);

beforeAll(() => fs.mkdirSync(SUITE_DIR, { recursive: true }));
afterAll(() => fs.rmSync(SUITE_DIR, { recursive: true, force: true }));

function targetFor(name) {
    return path.join(SUITE_DIR, name);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('withFileLock() runs the callback and returns its result', () => {
    test('a sync-returning callback', async () => {
        const result = await withFileLock(targetFor('a'), () => 42);
        expect(result).toBe(42);
    });

    test('an async callback', async () => {
        const result = await withFileLock(targetFor('b'), async () => {
            await sleep(5);
            return 'done';
        });
        expect(result).toBe('done');
    });

    test('the lock file is removed after a successful run', async () => {
        const target = targetFor('c');
        await withFileLock(target, () => {});
        expect(fs.existsSync(`${target}.lock`)).toBe(false);
    });
});

describe('two holders of the same target are mutually exclusive', () => {
    test('a second acquirer never runs while the first still holds the lock', async () => {
        const target = targetFor('mutex');
        const events = [];
        const first = withFileLock(target, async () => {
            events.push('first-enter');
            await sleep(60);
            events.push('first-exit');
        });
        // Give the first call time to win the race for the lock file before the
        // second one starts trying.
        await sleep(10);
        const second = withFileLock(target, async () => {
            events.push('second-enter');
        });
        await Promise.all([first, second]);
        // If the lock did nothing, 'second-enter' could land between
        // 'first-enter' and 'first-exit'. It must not.
        expect(events).toEqual(['first-enter', 'first-exit', 'second-enter']);
    });

    test('locks on different targets do not contend with each other', async () => {
        const events = [];
        const a = withFileLock(targetFor('indep-a'), async () => {
            events.push('a-enter');
            await sleep(40);
            events.push('a-exit');
        });
        const b = withFileLock(targetFor('indep-b'), async () => {
            events.push('b-enter');
            await sleep(5);
            events.push('b-exit');
        });
        await Promise.all([a, b]);
        // b, on an unrelated target, finishes entirely inside a's hold — proof
        // the two did not serialise on each other.
        expect(events.indexOf('b-exit')).toBeLessThan(events.indexOf('a-exit'));
    });
});

describe('the lock is released even when the callback throws', () => {
    test('a rejected callback still frees the lock for the next caller', async () => {
        const target = targetFor('throws');
        await expect(
            withFileLock(target, () => {
                throw new Error('boom');
            }),
        ).rejects.toThrow('boom');
        expect(fs.existsSync(`${target}.lock`)).toBe(false);

        // Provable, not just inferred from the file being gone: a fresh
        // acquisition actually succeeds and runs.
        const result = await withFileLock(target, () => 'recovered');
        expect(result).toBe('recovered');
    });
});

describe('a caller that cannot acquire in time fails named, not silently', () => {
    test('FileLockTimeoutError, naming the file, when the holder does not let go in time', async () => {
        const target = targetFor('timeout');
        const holder = withFileLock(target, () => sleep(300));
        await sleep(10);
        await expect(withFileLock(target, () => 'never', { timeoutMs: 80, pollMs: 10 })).rejects.toThrow(
            FileLockTimeoutError,
        );
        await holder;
    });

    test('the error names the file it was waiting on', async () => {
        const target = targetFor('timeout-name');
        const holder = withFileLock(target, () => sleep(200));
        await sleep(10);
        try {
            await withFileLock(target, () => 'never', { timeoutMs: 50, pollMs: 10 });
            throw new Error('expected a timeout, got none');
        } catch (e) {
            expect(e).toBeInstanceOf(FileLockTimeoutError);
            expect(e.message).toMatch(/timeout-name\.lock/);
        }
        await holder;
    });
});

describe('a lock left behind by a crashed holder does not wedge the target forever', () => {
    test('a stale lock file is reaped and the waiting caller proceeds', async () => {
        const target = targetFor('stale');
        const lockPath = `${target}.lock`;
        // Simulate a holder that died without ever reaching the `finally` that
        // removes the lock: the file exists, but nothing is actually running.
        fs.writeFileSync(lockPath, '999999');
        const oldTime = new Date(Date.now() - 10_000);
        fs.utimesSync(lockPath, oldTime, oldTime);

        const result = await withFileLock(target, () => 'reaped-through', {
            timeoutMs: 500,
            pollMs: 10,
            staleMs: 50, // shorter than the fixture's 10s age, so this reaps almost immediately
        });
        expect(result).toBe('reaped-through');
        expect(fs.existsSync(lockPath)).toBe(false);
    });

    test('a fresh lock (younger than staleMs) is NOT reaped — only a genuinely stale one', async () => {
        const target = targetFor('fresh-not-stale');
        const holder = withFileLock(target, () => sleep(120), { staleMs: 30_000 });
        await sleep(10);
        // A short timeout with a long staleMs: this must time out on ITS OWN
        // budget, not have the still-live lock reaped out from under the holder.
        await expect(
            withFileLock(target, () => 'should-not-run', { timeoutMs: 60, pollMs: 10, staleMs: 30_000 }),
        ).rejects.toThrow(FileLockTimeoutError);
        await holder;
    });
});
