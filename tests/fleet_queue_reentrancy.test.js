/**
 * tests/fleet_queue_reentrancy.test.js
 * --------------------------------------
 * `FleetQueue.enqueue()`'s bypass, and why it fired for the wrong reason.
 *
 * ── THE DEFECT, REPORTED LIVE 2026-08-25 ─────────────────────────────────────
 *
 * `enqueue()` skipped the queue — no VRAM check, no waiting — whenever
 * `this.executing.size > 0`. That condition is true the instant ANYTHING is
 * executing, and cannot tell "this call is a sub-step of the task that is
 * running" from "this is a brand new, unrelated request that happens to have
 * arrived while something else is busy". The one production case that
 * genuinely needs to skip the queue — `agentRunner.js`'s history-summarisation
 * call, made mid-flight from inside an outer task's own `taskFn`, which would
 * otherwise deadlock waiting behind itself — already says so explicitly via
 * `bypassQueue: true`. The ambient condition existed to catch that same case
 * without the caller asking, and instead caught every other one too.
 *
 * The operator hit this running a manual capability benchmark (an 81GB model,
 * minutes long) against a declared accelerator while an ordinary chat turn was
 * also assigned there. Both are `runLocalModel()` calls into the same shared
 * `ollamaQueue`. The chat turn arrived while the benchmark's call was
 * executing, matched `this.executing.size > 0`, and ran immediately — with no
 * VRAM check, and more importantly no coordination with the benchmark for
 * capacity CAIRN cannot even measure on a remote host. A composer failure
 * followed on that turn.
 *
 * ── THE FIX ───────────────────────────────────────────────────────────────
 *
 * An `AsyncLocalStorage`, entered around `taskFn()` in `startTask()`. A call
 * made from inside that context — directly, or through any number of awaited
 * nested functions — is genuinely re-entrant and is recognised without the
 * caller doing anything. A call made from outside it, however many other
 * tasks happen to be executing, is independent and must queue.
 */

import fs from 'fs/promises';
import { FleetQueue } from '../src/fleet/index.js';

function deferred() {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
}

describe('an unrelated concurrent request queues instead of bypassing', () => {
    test('a second, independent call waits while the first is executing', async () => {
        const q = new FleetQueue();
        const first = deferred();
        const order = [];

        const p1 = q.enqueue('big:35b', 'normal', async () => {
            order.push('first-start');
            await first.promise;
            order.push('first-end');
            return 'first';
        });

        // Give the first task's promise executor a turn to register as
        // executing before the second call arrives.
        await Promise.resolve();
        await Promise.resolve();

        const p2 = q.enqueue('small:2b', 'normal', async () => {
            order.push('second-start');
            return 'second';
        });

        // The bug: the second call ran immediately, before the first
        // resolved, because `executing.size > 0` was the entire test. Correct
        // behaviour is that it has not started yet.
        await Promise.resolve();
        await Promise.resolve();
        expect(order).toEqual(['first-start']);

        first.resolve();
        await Promise.all([p1, p2]);
        expect(order).toEqual(['first-start', 'first-end', 'second-start']);
    });

    test('two independent calls are not conflated even when the VRAM budget would allow both', async () => {
        // Not a capacity test — a re-entrancy one. Even where `processQueue()`
        // would legitimately admit both tasks concurrently once queued, the
        // FIRST call must never have skipped the queue in the first place
        // merely because something else was executing.
        const q = new FleetQueue();
        const first = deferred();
        let secondStarted = false;

        q.enqueue('a:1b', 'normal', async () => {
            await first.promise;
            return 'a';
        });
        await Promise.resolve();
        await Promise.resolve();

        q.enqueue('b:1b', 'normal', async () => {
            secondStarted = true;
            return 'b';
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(secondStarted).toBe(false);
        first.resolve();
    });
});

describe('a genuine re-entrant sub-call still bypasses, with no flag needed', () => {
    test('a call made from inside the executing task runs immediately', async () => {
        const q = new FleetQueue();
        const order = [];

        await q.enqueue('outer:8b', 'normal', async () => {
            order.push('outer-start');
            // Exactly agentRunner.js's shape: a nested call to the SAME queue,
            // made mid-flight from inside the task that is already executing.
            // Without re-entrancy detection this would queue behind the outer
            // call and deadlock, since the outer call cannot finish until this
            // one does.
            const inner = await q.enqueue('outer:8b', 'low', async () => {
                order.push('inner-ran');
                return 'inner';
            });
            order.push('outer-end');
            return inner;
        });

        expect(order).toEqual(['outer-start', 'inner-ran', 'outer-end']);
    });

    test('re-entrancy is recognised through an awaited nested function, not only inline', async () => {
        const q = new FleetQueue();
        const order = [];

        async function summarise() {
            // AsyncLocalStorage propagates through this call because it is
            // awaited from inside the outer taskFn's own execution — the
            // property the fix depends on, asserted directly rather than
            // assumed.
            return q.enqueue('outer:8b', 'low', async () => {
                order.push('nested-ran');
                return 'summary';
            });
        }

        await q.enqueue('outer:8b', 'normal', async () => {
            order.push('outer-start');
            await summarise();
            order.push('outer-end');
        });

        expect(order).toEqual(['outer-start', 'nested-ran', 'outer-end']);
    });

    test('the explicit bypassQueue flag still works on its own, outside any context', async () => {
        const q = new FleetQueue();
        // No task is executing at all here — this asserts the explicit flag is
        // an independent path, not merely a fallback the ambient check used to
        // cover.
        const result = await q.enqueue('solo:1b', 'normal', async () => 'ran', null, true);
        expect(result).toBe('ran');
    });
});

describe('the condition itself, pinned rather than inferred from behaviour', () => {
    /*
     * The behavioural tests above already catch reintroducing
     * `this.executing.size > 0` alongside the AsyncLocalStorage check — a
     * mutation run against this exact change confirms it, and confirms this
     * check independently catches it too. Kept as its own assertion because it
     * names the actual failure mode directly (a second, additive `||` clause)
     * rather than leaving it to be inferred from which behavioural test went
     * red, which is a slower diagnosis the next time this file is touched.
     */
    test('the ambient bypass no longer reads executing.size at all', async () => {
        const src = await fs.readFile(new URL('../src/fleet/index.js', import.meta.url), 'utf8');
        const start = src.indexOf('enqueue(modelName, priority, taskFn');
        expect(start).toBeGreaterThan(-1);
        const end = src.indexOf('return new Promise', start);
        expect(end).toBeGreaterThan(start);

        // Comments quote the old condition at length, by design — strip them,
        // or this check fails against its own explanation rather than the code.
        const code = src
            .slice(start, end)
            .split('\n')
            .filter((l) => {
                const t = l.trim();
                return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
            })
            .join('\n');

        expect(code).toMatch(/this\._reentrancy\.getStore\(\)/);
        expect(code).not.toMatch(/this\.executing\.size/);
    });
});
