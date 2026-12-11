/**
 * tests/ollama_startup.test.js
 * -----------------------------
 * Acceptance suite for: CAIRN starting Ollama, and telling the truth when it can't.
 *
 * WHAT HAPPENED. `ensureOllamaService()` walked a list of candidate paths and
 * spawned the first one that "worked":
 *
 *     try {
 *         const child = spawn(binPath, ['serve'], { detached: true, stdio: 'ignore', shell: true });
 *         child.unref();
 *         spawned = true;
 *         break;
 *     } catch (e) { ... }
 *
 * `child_process.spawn` does not throw for a missing binary — it emits `'error'`
 * asynchronously, after the synchronous try/catch has finished. With
 * `shell: true` it does not even do that: the shell always exists and starts
 * cleanly, then fails to find `ollama` and exits, with the message discarded by
 * `stdio: 'ignore'`.
 *
 * So the catch was dead code, `spawned` was always true, and the loop always
 * broke on the FIRST candidate. Three consequences, and the third is the
 * expensive one:
 *
 *   1. The Windows fallback paths were decorative. On the ordinary setup they
 *      exist for — Ollama under %LOCALAPPDATA%, not on PATH — the loop tried
 *      bare `ollama`, "succeeded", and never reached the path that would have
 *      worked.
 *   2. `if (!spawned)` was unreachable, so the one actionable message — naming
 *      CAIRN_OLLAMA_PATH as the remedy — could never print.
 *   3. The operator instead saw "Ollama did not respond within startup timeout.
 *      Ensure Ollama is installed and running." Ollama WAS installed. CAIRN had
 *      the correct path in its own list and never used it. A failure wearing the
 *      costume of a different failure, which sent the reader to check a service
 *      that was fine.
 *
 * These tests spawn only real, harmless binaries (`process.execPath`) and
 * nonexistent paths. No Ollama, no network, no service is started.
 */

import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('the spawn failure mode that made the catch dead code', () => {
    test('spawn does not throw for a missing binary — it reports asynchronously', async () => {
        // The premise, demonstrated rather than asserted in a comment. If this
        // ever stops being true, the fix below is unnecessary and this test says
        // so instead of leaving the reasoning to be re-derived.
        const { spawn } = await import('child_process');
        let threw = false;
        let child;
        try {
            child = spawn('cairn-definitely-not-a-real-binary', ['serve'], { stdio: 'ignore' });
        } catch {
            threw = true;
        }
        expect(threw).toBe(false);

        const code = await new Promise((resolve) => {
            child.once('error', (e) => resolve(e.code));
            child.once('exit', () => resolve('exited'));
        });
        expect(code).toBe('ENOENT');
    });
});

describe('the launcher no longer hides a failed launch', () => {
    let src;
    beforeAll(async () => {
        const fs = await import('fs/promises');
        const raw = await fs.readFile(path.join(ROOT, 'src/fleet/index.js'), 'utf8');
        // Stripped: the comment explaining this defect quotes the old code.
        src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    });

    test('shell: true is gone from the Ollama spawn', () => {
        // It bought nothing and interpolated CAIRN_OLLAMA_PATH into a shell
        // command line. It also converted a detectable ENOENT into a silent
        // non-zero exit, which is what made the failure invisible.
        expect(src).not.toMatch(/spawn\([^)]*shell:\s*true[^)]*\)/);
    });

    test('the launch result is observed, not assumed from spawn returning', () => {
        // The tell of the old shape: a bare assignment immediately after spawn.
        expect(src).not.toMatch(/spawned\s*=\s*true;\s*\n\s*break;/);
        // The new shape listens for both ways a launch can fail.
        expect(src).toMatch(/child\.once\('error'/);
        expect(src).toMatch(/child\.once\('exit'/);
    });

    test('the CAIRN_OLLAMA_PATH remedy is reachable', () => {
        // It was behind `if (!spawned)`, which could never be true.
        expect(src).toMatch(/CAIRN_OLLAMA_PATH/);
        expect(src).not.toMatch(/if \(!spawned\)/);
    });
});

describe('every candidate path is tried', () => {
    test('the list is ordered most-specific first and includes the Windows locations', async () => {
        const { ollamaCandidatePaths } = await import('../src/fleet/index.js');
        const list = ollamaCandidatePaths(
            {
                CAIRN_OLLAMA_PATH: 'C:\\explicit\\ollama.exe',
                OLLAMA_PATH: 'C:\\other\\ollama.exe',
                LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
                ProgramFiles: 'C:\\Program Files',
            },
            'win32',
        );
        expect(list[0]).toBe('C:\\explicit\\ollama.exe');
        expect(list[1]).toBe('C:\\other\\ollama.exe');
        expect(list).toContain('ollama');
        // The case the fallback list exists for: installed under LOCALAPPDATA and
        // absent from PATH. Before the fix this entry was never reached.
        expect(list.some((p) => p.includes('AppData') && p.endsWith('ollama.exe'))).toBe(true);
        expect(list.some((p) => p.includes('Program Files') && p.endsWith('ollama.exe'))).toBe(true);
    });

    test('non-Windows hosts get PATH lookup and no Windows paths', async () => {
        const { ollamaCandidatePaths } = await import('../src/fleet/index.js');
        const list = ollamaCandidatePaths({ LOCALAPPDATA: '/x', ProgramFiles: '/y' }, 'linux');
        expect(list).toEqual(['ollama']);
    });

    test('an absent env var contributes no candidate', async () => {
        const { ollamaCandidatePaths } = await import('../src/fleet/index.js');
        expect(ollamaCandidatePaths({}, 'linux')).toEqual(['ollama']);
    });
});

describe('the caller reads .ok, not the object', () => {
    test('refreshModels branches on the field, not on truthiness', async () => {
        // The second-order trap in handover §1: `const ok = await f()` where f now
        // returns an object. Every object is truthy, so `if (!ok)` would be false
        // forever and a dead Ollama would look like a live one.
        const fs = await import('fs/promises');
        const raw = await fs.readFile(path.join(ROOT, 'src/fleet/index.js'), 'utf8');
        const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(src).not.toMatch(/const isOnline = await ensureOllamaService\(\);/);
        expect(src).toMatch(/await ensureOllamaService\(opts\)/);
        expect(src).toMatch(/if \(!status\.ok\)/);
    });

    test('ensureOllamaService returns a shape a caller cannot mistake for a boolean', async () => {
        const { ensureOllamaService } = await import('../src/fleet/index.js');
        // No Ollama in this environment and no launchable binary: the failure
        // path, exercised end to end with a zero wait so nothing polls.
        const prev = process.env.CAIRN_OLLAMA_PATH;
        process.env.CAIRN_OLLAMA_PATH = path.join(ROOT, 'no-such-ollama-binary');
        try {
            const r = await ensureOllamaService({ waitMs: 0 });
            expect(typeof r).toBe('object');
            expect(typeof r.ok).toBe('boolean');
            expect(Array.isArray(r.attempts)).toBe(true);
            if (!r.ok) {
                // A reason, always, and one that names what to do about it.
                expect(r.reason).toBeTruthy();
                expect(r.attempts.length).toBeGreaterThan(0);
                // Every attempt records WHY it failed, so the disclosure can list
                // them rather than saying "could not start Ollama".
                for (const a of r.attempts) {
                    expect({ path: a.path, hasReason: Boolean(a.started || a.reason) }).toEqual({
                        path: a.path,
                        hasReason: true,
                    });
                }
            }
        } finally {
            if (prev === undefined) delete process.env.CAIRN_OLLAMA_PATH;
            else process.env.CAIRN_OLLAMA_PATH = prev;
        }
    }, 30000);
});

describe('the operator is told what actually happened', () => {
    test('health reports the launch reason rather than guessing at Ollama', async () => {
        const fs = await import('fs/promises');
        const src = await fs.readFile(path.join(ROOT, 'src/api/server.js'), 'utf8');
        const i = src.indexOf("app.get('/api/system/health'");
        const route = src.slice(i, src.indexOf('\napp.', i + 10));
        // The old text sent the operator to check a service that was installed
        // and running fine, because CAIRN had never managed to launch it.
        expect(route).toContain('getLastOllamaFailure()');
        expect(route).toContain('health.ollamaFailure');
    });

    test('the stale reason is cleared once a refresh succeeds', async () => {
        // A reason outliving the condition it described is the same defect
        // pointing the other way — see the 30-second TTL on the Docker probe.
        const fs = await import('fs/promises');
        const raw = await fs.readFile(path.join(ROOT, 'src/fleet/index.js'), 'utf8');
        const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(src).toMatch(/lastOllamaFailure = null;/);
    });

    test('an explicit refresh waits longer than boot, and reports the outcome', async () => {
        const fs = await import('fs/promises');
        const src = await fs.readFile(path.join(ROOT, 'src/api/server.js'), 'utf8');
        const i = src.indexOf("app.post('/api/fleet/refresh'");
        const route = src.slice(i, src.indexOf('\napp.', i + 10));
        expect(route).toMatch(/refreshModels\(\{ waitMs: 90_000 \}\)/);
        // `{status: 'refreshed'}` was true of a refresh that found nine models and
        // of one that found none.
        expect(route).toContain('ollamaFailure');
        expect(route).toMatch(/status: failure \? 'unavailable' : 'refreshed'/);
    });
});
