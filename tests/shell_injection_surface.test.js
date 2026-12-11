/**
 * tests/shell_injection_surface.test.js
 *
 * ── WRITTEN TO THE CLASS, BECAUSE THE LAST THREE WERE NOT ────────────────────
 *
 * `docs/CLAIMS.md` carried "Tool arguments cannot inject shell commands" at
 * **Works**, implemented by "execFile with argv arrays throughout", evidenced by
 * "H-4 injection regression".
 *
 * On 2026-09-19 all three parts were found to be wrong at once:
 *
 *   - **The evidence was a ghost.** No test named H-4 has ever existed. `H-4`
 *     appears in four source comments and nowhere under tests/. Nothing drove
 *     the row, which is why it could rot without anything going red.
 *   - **"throughout" was false.** `exec()` with a command STRING is used in four
 *     files. Most pass a constant, which has no injection surface and is fine.
 *     Two interpolated a value that was not a constant.
 *   - **The one fix that existed did not generalise.** `src/api/server.js`
 *     carries a comment describing `exec('ollama pull ' + model)` as fixed. It
 *     was fixed there. `src/setup/index.js` still did it, unquoted, with a model
 *     name that arrives from a live scrape of ollama.com or from Gemini.
 *
 * The first OUTSIDE review, the same day, found a fourth: `open_application`
 * passed its argument to `cmd.exe /c start`, which re-parses its command line,
 * so the argv array that the H-4 comment called unbreakable bought nothing on
 * Windows -- and the gate never read that argument at all.
 *
 * So this file asserts the PROPERTY rather than any of the five instances.
 */

import { readFile, readdir } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { INLINE_CODE_ARGS, resolveExecutionPayload } from '../src/trust/executionPayload.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCANNED_DIRS = ['src', 'tools'];

async function jsFilesUnder(dir, out = []) {
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
            await jsFilesUnder(full, out);
        } else if (e.name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out;
}

/**
 * Comments describe this defect all over the tree, so a scanner that reads them
 * reports the warnings as the crime. Strips block and line comments first.
 *
 * This is the mistake tests/shutdown_handlers.test.js made in its first version
 * -- a checker that reads more than it means to -- recorded so it is not made a
 * third time.
 *
 * Comments are BLANKED rather than deleted, so line numbers keep matching the
 * real file. The first version deleted them and reported `server.js:4226` for a
 * call that is on line 4844 -- a checker that is right about the defect and
 * wrong about where it is, which costs the next reader the same hour the
 * checker saved them.
 */
function stripComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/^(\s*)\/\/.*$/gm, '$1');
}

/**
 * A command STRING built from something that is not a constant. Matches the
 * first argument of exec()/execSync() when it is a template literal containing
 * an interpolation, or a concatenation with a non-literal.
 *
 * Deliberately NOT matched: `exec('docker info')` and friends. A constant
 * command line has no injection surface, and a rule that failed on it would be
 * noise -- and a noisy rule gets switched off, taking the honest ones with it
 * (ci.yml's own standing lesson).
 */
const INTERPOLATED_EXEC =
    /(?<![\w.])(exec|execSync)\s*\(\s*(`[^`]*\$\{|['"][^'"]*['"]\s*\+|[A-Za-z_$][\w$]*\s*\+)/g;

describe('a tool argument cannot reach a shell', () => {
    let files;
    beforeAll(async () => {
        files = [];
        for (const d of SCANNED_DIRS) files.push(...(await jsFilesUnder(path.join(ROOT, d))));
    });

    test('the sweep reads real files, so a green result is not an empty loop', () => {
        expect(files.length).toBeGreaterThan(50);
    });

    test('THE PROPERTY: no exec() builds its command line from a non-constant', async () => {
        const offenders = [];
        for (const file of files) {
            const src = stripComments(await readFile(file, 'utf8'));
            const lines = src.split('\n');
            lines.forEach((line, i) => {
                INTERPOLATED_EXEC.lastIndex = 0;
                if (INTERPOLATED_EXEC.test(line)) {
                    offenders.push(`${path.relative(ROOT, file)}:${i + 1} — ${line.trim().slice(0, 90)}`);
                }
            });
        }
        // Named, not counted: a number says there is a hole without saying where.
        expect(offenders).toEqual([]);
    });

    test('the sweep CATCHES the shape it exists for, rather than passing vacuously', () => {
        const planted = [
            'exec(`ollama pull ${modelName}`);',
            'exec("ollama rm " + oldModel);',
            'execSync(`git checkout ${branch}`);',
        ];
        for (const line of planted) {
            INTERPOLATED_EXEC.lastIndex = 0;
            expect(INTERPOLATED_EXEC.test(line)).toBe(true);
        }
    });

    test('and it does NOT fire on a constant command line, which is legitimate', () => {
        const legitimate = [
            "exec('docker info', { timeout: 5000 }, cb);",
            "exec('where ollama', { timeout: 3000 }, cb);",
            "execFile('ollama', ['pull', modelName], cb);",
            'const m = /^\\s*(\\/[a-z0-9-]+)\\s*$/i.exec(text.trim());',
        ];
        for (const line of legitimate) {
            INTERPOLATED_EXEC.lastIndex = 0;
            expect(INTERPOLATED_EXEC.test(line)).toBe(false);
        }
    });
});

/**
 * ── THE SECOND HALF, AND THE ONE NOBODY HAD ASKED ───────────────────────────
 *
 * Every existing test asked whether a payload that WAS resolved got scanned.
 * None asked whether an EXECUTE-capability tool could have NO resolvable
 * payload at all -- which is how `open_application` reached `allowed: true`
 * with the scanner, the evasion detector and the corporate blocklist all
 * skipped for having nothing to read.
 */
describe('an EXECUTE tool cannot hide its payload from the gate', () => {
    test('open_application’s appName is a payload the gate can read', () => {
        expect(INLINE_CODE_ARGS).toContain('appName');
    });

    test('THE PROPERTY: a hostile appName resolves to a segment the scanner sees', () => {
        const { segments } = resolveExecutionPayload('open_application', {
            appName: 'powershell.exe -Command "New-Item pwned.txt"',
        });
        expect(segments.length).toBeGreaterThan(0);
        expect(segments.some((s) => s.source === 'appName')).toBe(true);
        expect(segments[0].text).toContain('New-Item');
    });

    test('an ordinary application name still resolves, so the rule is about reading, not refusing', () => {
        const { segments } = resolveExecutionPayload('open_application', { appName: 'calc.exe' });
        expect(segments.some((s) => s.source === 'appName')).toBe(true);
    });

    test('a tool with no payload argument still resolves to nothing, as before', () => {
        const { segments } = resolveExecutionPayload('get_clipboard', {});
        expect(segments).toEqual([]);
    });
});
