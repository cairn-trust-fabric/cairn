/**
 * tests/shutdown_handlers.test.js
 * -------------------------------
 * Ctrl-C must actually stop CAIRN.
 *
 * ── THE DEFECT THIS EXISTS FOR ──────────────────────────────────────────────
 *
 * `src/api/server.js` registered a second SIGINT handler containing
 * `if (openClawProcess) openClawProcess.kill('SIGKILL')`, and `openClawProcess`
 * was declared **nowhere in the tree** — one occurrence, on that line. It threw
 * `ReferenceError`, and because a listener that throws stops the listeners after
 * it, `gracefulShutdown` — the handler that calls `process.exit(0)` — never ran.
 * `server-entry.js` also installs an `uncaughtException` handler that logs and
 * does not exit.
 *
 * **So the headless server survived its own shutdown signal**, and
 * `closeAllTunnels()`, `killAllDaemons()` and "Shutdown complete" never ran.
 * SIGTERM was unaffected, so `docker stop` was always fine; the blast radius was
 * `npm run server` and anyone running the hub in a terminal.
 *
 * ── THE TWO HALVES, BECAUSE EITHER ALONE WOULD HAVE MISSED IT ───────────────
 *
 * 1. **The mechanism.** A throwing listener really does prevent later ones. That
 *    is the reason a one-line bug in handler 2 disabled handler 3, and it is
 *    asserted here rather than assumed, because the whole finding rests on it.
 *
 * 2. **The shape of the real files.** No SIGINT or SIGTERM handler may reference
 *    a free identifier, and exactly one place may own the exit.
 *
 * Note what does NOT cover this: `check:orphans` finds exported functions with no
 * callers — this was the mirror image, a caller with no declaration. And
 * `tests/module_imports_resolve.test.js`, written a day earlier for this exact
 * class, checks twelve Node builtin names and would never have looked at
 * `openClawProcess`. That guard was written to the instance rather than to the
 * class, which is the transferable lesson.
 */

import { EventEmitter } from 'node:events';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let server;
let entry;
beforeAll(async () => {
    server = await fs.readFile(path.join(ROOT, 'src', 'api', 'server.js'), 'utf8');
    entry = await fs.readFile(path.join(ROOT, 'src', 'server-entry.js'), 'utf8');
});

describe('the mechanism the defect depended on', () => {
    test('a listener that throws prevents the listeners after it', () => {
        const e = new EventEmitter();
        const ran = [];
        e.on('x', () => ran.push(1));
        e.on('x', () => {
            ran.push(2);
            throw new Error('boom');
        });
        e.on('x', () => ran.push(3));

        expect(() => e.emit('x')).toThrow('boom');
        expect(ran).toEqual([1, 2]);
        // The one that would have exited.
        expect(ran).not.toContain(3);
    });
});

describe('no shutdown handler can throw on a name that does not exist', () => {
    /**
     * The body of every INLINE `process.on('SIG…', () => { … })` handler.
     *
     * Brace-matched rather than sliced to the next `});`, because the first
     * version of this test scanned past the handler into an unrelated
     * `verifyClient: (info, done) =>` and reported `info` as unbound. A checker
     * that reads more than it means to is the failure this file is about.
     *
     * `process.on('SIGTERM', closeServer)` has no inline body and is skipped: a
     * named function is an ordinary declaration and resolves normally.
     */
    const handlerBodies = (src) => {
        const out = [];
        const re = /process\.on\(\s*['"]SIG\w+['"]\s*,\s*(?:\([^)]*\)|\w+)\s*=>\s*\{/g;
        let m;
        while ((m = re.exec(src))) {
            let depth = 1;
            let i = m.index + m[0].length;
            for (; i < src.length && depth > 0; i++) {
                if (src[i] === '{') depth++;
                else if (src[i] === '}') depth--;
            }
            out.push(src.slice(m.index, i));
        }
        return out;
    };

    test('THE REGRESSION: openClawProcess is gone from the tree', () => {
        // One occurrence, on the line that threw. If it comes back as a real
        // declaration that is fine; as a bare reference it is the same bug.
        const referenced = /(?<![.\w$])openClawProcess\s*[.)]/.test(
            server.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 '),
        );
        expect(referenced).toBe(false);
    });

    test('every SIGINT/SIGTERM handler references only names its file binds', () => {
        for (const [name, src] of [
            ['server.js', server],
            ['server-entry.js', entry],
        ]) {
            const clean = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
            for (const body of handlerBodies(clean)) {
                for (const m of body.matchAll(/(?<![.\w$'"`])([a-zA-Z_$][\w$]*)\s*\.\s*[a-zA-Z_$]/g)) {
                    const id = m[1];
                    if (['process', 'console', 'Math', 'JSON', 'Object'].includes(id)) continue;
                    const bound = new RegExp(
                        `\\b(?:const|let|var|function|class)\\s+${id}\\b|import\\s+(?:\\w+\\s*,\\s*)?\\{[^}]*\\b${id}\\b|import\\s+${id}\\s+from`,
                    ).test(clean);
                    expect(`${name}: ${id} bound=${bound}`).toBe(`${name}: ${id} bound=true`);
                }
            }
        }
    });
});

describe('exactly one place owns the exit', () => {
    test('gracefulShutdown is the handler that exits, and it still does', () => {
        expect(entry).toMatch(/process\.on\(\s*'SIGINT'\s*,\s*\(\)\s*=>\s*gracefulShutdown\(/);
        expect(entry).toMatch(/process\.exit\(0\)/);
    });

    test('server.js no longer races it to process.exit on a signal', () => {
        // The cleanup handler at server.js:4636 is fine and stays — it does not
        // exit. What must not come back is a SECOND handler that tries to.
        const clean = server.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
        const sigintHandlers = [...clean.matchAll(/process\.on\(\s*['"]SIGINT['"]/g)];
        expect(sigintHandlers).toHaveLength(1);

        const idx = clean.indexOf("process.on('SIGINT'");
        expect(clean.slice(idx, idx + 200)).not.toMatch(/process\.exit\(/);
    });

    test('the uncaughtException handler still does not exit, which is why this mattered', () => {
        // Kept as a statement of the surrounding condition rather than a demand:
        // if this ever DOES exit, the failure mode above changes shape and this
        // test should be re-read rather than silently still passing.
        const m = entry.match(/process\.on\('uncaughtException'[\s\S]{0,200}/);
        expect(m).not.toBeNull();
        expect(m[0]).not.toMatch(/process\.exit\(/);
    });
});
