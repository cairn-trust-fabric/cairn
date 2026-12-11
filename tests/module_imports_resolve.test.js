/**
 * tests/module_imports_resolve.test.js
 * ------------------------------------
 * A Node builtin used in a file that never imported it.
 *
 * ── THE DEFECT THIS EXISTS FOR, FOUND 2026-09-18 ────────────────────────────
 *
 * `src/api/server.js` used `os.userInfo()` once, at the end of
 * `/api/setup/complete`, and **never imported `os`**. So the first-run wizard
 * ended with:
 *
 *     Setup did not complete
 *     Reported cause: os is not defined
 *
 * on a clean machine, and the operator could not get past it. It shipped in
 * 2.10.2.
 *
 * Three things made it survive, and all three are the point of this file:
 *
 *  1. **It is a branch, not a line.** The expression is
 *     `(operatorName || '').trim() || os.userInfo?.().username`, so `os` is only
 *     evaluated when the operator leaves the name field BLANK — which the wizard
 *     invites in as many words: *"Stored locally only. Leave blank to skip."*
 *     Type a name and the defect is invisible.
 *  2. **Nothing static could see it.** JavaScript does not resolve a free
 *     identifier until the line runs. `format:check` is Prettier, which has no
 *     opinion on undefined names, and there is no lint step in this project.
 *  3. **Nothing dynamic reached it.** No test in the suite touches
 *     `/api/setup/complete` or `onboardingComplete` — the endpoint every new
 *     operator must pass through exactly once had no coverage at all. The
 *     register's *Windows installer* row was already recorded in
 *     `claims-evidence.baseline.json` as naming no test.
 *
 * §72.5 again: the defects worth finding are the ones the suite is not shaped to
 * find. This one was found by walking the wizard in Windows Sandbox, because
 * nobody ever had.
 *
 * ── WHAT IT CHECKS ──────────────────────────────────────────────────────────
 *
 * For every file under `src/`, every Node builtin module name used in member
 * position (`os.`, `path.`, `crypto.` …) must have SOME binding in that file —
 * an import, a declaration, a parameter. It does not care which: the question is
 * only whether the name resolves to anything at all.
 *
 * Comments and string literals are stripped first, because this file's own
 * prose mentions `os.userInfo()` and would otherwise fail itself.
 *
 * It cannot catch a misspelled property, an identifier that is bound but to the
 * wrong thing, or the same defect in `public/` (browser scripts, different
 * globals). Stated rather than implied.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');

/**
 * Node builtins this project actually uses. Deliberately a list rather than
 * `module.builtinModules`: names like `url`, `events`, `buffer` and `process`
 * are also ordinary variable names, and a checker that cried wolf over a local
 * called `url` is a checker somebody deletes.
 */
const BUILTINS = [
    'os',
    'fs',
    'path',
    'crypto',
    'http',
    'https',
    'net',
    'zlib',
    'readline',
    'child_process',
    'worker_threads',
    'perf_hooks',
];

/** Source with comments and string/template literals removed. */
function strip(src) {
    return (
        src
            .replace(/\/\*[\s\S]*?\*\//g, ' ')
            .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
            // Strings last, and non-greedy, so an apostrophe in a comment cannot
            // swallow the rest of the file before the comments are gone.
            .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
            .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
            .replace(/`(?:[^`\\]|\\.)*`/g, '``')
    );
}

/** Is `name` bound anywhere in this file, by any means? */
function isBound(src, name) {
    const n = name.replace(/[^A-Za-z0-9_$]/g, '');
    const patterns = [
        new RegExp(`import\\s+${n}\\s+from`), //  import os from 'os'
        new RegExp(`import\\s*\\*\\s*as\\s+${n}\\b`), //  import * as os from 'os'
        new RegExp(`import\\s*\\{[^}]*\\b${n}\\b[^}]*\\}`), //  import { os } / { x as os }
        new RegExp(`\\b(?:const|let|var)\\s+${n}\\b`), //  const os = ...
        new RegExp(`\\b(?:const|let|var)\\s*\\{[^}]*\\b${n}\\b`), //  const { os } = ...
        new RegExp(`\\brequire\\s*\\(\\s*['"\`]?${n}`), //  require('os')
        new RegExp(`function[^(]*\\([^)]*\\b${n}\\b`), //  function f(os)
        new RegExp(`\\(\\s*[^)]*\\b${n}\\b[^)]*\\)\\s*=>`), //  (os) => ...
        new RegExp(`\\bcatch\\s*\\(\\s*${n}\\b`), //  catch (os)
    ];
    return patterns.some((p) => p.test(src));
}

async function jsFiles(dir) {
    const out = [];
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (e.name === 'node_modules') continue;
            out.push(...(await jsFiles(full)));
        } else if (/\.(js|mjs)$/.test(e.name)) {
            out.push(full);
        }
    }
    return out;
}

describe('every Node builtin used in src/ is bound in the file that uses it', () => {
    let findings;
    let scanned;

    beforeAll(async () => {
        findings = [];
        const files = await jsFiles(SRC);
        scanned = files.length;
        for (const file of files) {
            const src = strip(await fs.readFile(file, 'utf8'));
            for (const name of BUILTINS) {
                const used = new RegExp(`(?<![.\\w$])${name}\\s*\\.\\s*[A-Za-z_$]`).test(src);
                if (!used) continue;
                if (isBound(src, name)) continue;
                findings.push(`${path.relative(ROOT, file)} uses "${name}." and never binds it`);
            }
        }
    });

    test('the corpus is real, so a pass is not an artefact of finding no files', () => {
        // The shape of §56.4: a documented verification printed ALL LIBRARIES
        // RESOLVED over an empty container. A green run here must mean files were
        // read, not that the walker returned nothing.
        expect(scanned).toBeGreaterThan(50);
    });

    test('no file uses a builtin it never imported', () => {
        expect(findings).toEqual([]);
    });

    test('THE REGRESSION: the checker catches the 2.10.2 defect when it is put back', async () => {
        // Removing the import from the real file is how this was verified by hand;
        // doing it to a copy in memory is how it stays verified.
        const real = await fs.readFile(path.join(SRC, 'api', 'server.js'), 'utf8');
        const reverted = strip(real.replace(/^import os from 'os';\n/m, ''));

        expect(new RegExp(`(?<![.\\w$])os\\s*\\.\\s*[A-Za-z_$]`).test(reverted)).toBe(true);
        expect(isBound(reverted, 'os')).toBe(false);

        // And the fixed file passes, so the assertion above is about the import
        // and not about something else that changed.
        expect(isBound(strip(real), 'os')).toBe(true);
    });
});
