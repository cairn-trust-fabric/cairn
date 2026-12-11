/**
 * tests/lint_enforces_no_undef.test.js
 * ------------------------------------
 * The lint step still lints, and still lints `src/`.
 *
 * ── WHY A TEST GUARDS A LINT CONFIG ─────────────────────────────────────────
 *
 * A lint config that has quietly lost its only rule is indistinguishable, from
 * CI's point of view, from one that passes: the step runs, exits 0 and prints
 * nothing. That is §56.4 — a check that reads nothing and says nothing — in the
 * one place nobody thinks to look, because a green lint step is the most boring
 * thing on a pipeline.
 *
 * This project has shipped that exact shape before. `check:dist` resolved to the
 * SOURCE repo on a case-insensitive filesystem and had therefore never read the
 * distribution repo at all, while reporting `ok` for weeks.
 *
 * ── WHY `no-undef` SPECIFICALLY IS WORTH GUARDING ───────────────────────────
 *
 * It is not a style preference. On its first run over `src/` it found three
 * things, two of them live `ReferenceError`s on error paths:
 *
 *   - `src/utils/sandbox.js` — `startedByCairn` was a `const` inside a `try`,
 *     read by the `catch`. A daemon that ran correctly in a real container was
 *     reported as a failure of the check.
 *   - `src/desktop/main.js` — `appIcon` was local to `createWindow` and read by
 *     `createTray`, so the tray's "Open log" error notifications threw instead
 *     of showing. The branch that reports a problem had a problem of its own.
 *   - `src/fleet/harness.js` — an `eslint-disable-next-line no-undef` for a name
 *     that is bound two lines below. A suppression that never had a defect.
 *
 * And before any of those, `openClawProcess`: one occurrence, bound nowhere,
 * inside a SIGINT handler — so Ctrl-C never stopped the headless server.
 */

import { readFile, readdir } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { BROWSER_AUTOMATION_FILES } from '../eslint.config.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CONFIG = fileURLToPath(new URL('../eslint.config.mjs', import.meta.url));
const PKG = fileURLToPath(new URL('../package.json', import.meta.url));
const CI = fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url));

/**
 * Comments BLANKED, never deleted — line numbers stay true, and the prose in
 * eslint.config.mjs explains at length why `globals.browser` is NOT used.
 *
 * The first version of the assertion below read the raw file and failed on that
 * explanation: a check for the absence of a thing, matching the sentence that
 * says the thing is absent. Third instance of that shape in one day — the
 * others were a claims-register note that named a test by filename, and a
 * source sweep that reported the warning comments as the crime.
 */
function stripComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/^(\s*)\/\/.*$/gm, '$1');
}

/** Every .js file under tools/, at any depth. */
async function toolsFiles(dir = path.join(ROOT, 'tools'), out = []) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await toolsFiles(full, out);
        else if (e.name.endsWith('.js')) out.push(full);
    }
    return out;
}

describe('the lint step still has teeth', () => {
    let config;
    let pkg;
    let ci;

    beforeAll(async () => {
        config = await readFile(CONFIG, 'utf8');
        pkg = JSON.parse(await readFile(PKG, 'utf8'));
        ci = await readFile(CI, 'utf8');
    });

    test('THE PROPERTY: no-undef is an error, not a warning and not off', () => {
        // `warn` exits 0. A rule downgraded to a warning is a rule that has been
        // switched off while still appearing in the config, which is the more
        // expensive of the two failures because it looks enforced.
        expect(config).toMatch(/'no-undef':\s*'error'/);
        expect(config).not.toMatch(/'no-undef':\s*'(warn|off)'/);
    });

    test('and it is pointed at src/, which is where the defects were', () => {
        // Asserts src/ is IN the list rather than pinning the whole array
        // literal: `tools/` joined it later, and a guard that breaks when the
        // scope legitimately widens is a guard that argues against its own
        // purpose. The property is coverage, not the punctuation around it.
        expect(config).toMatch(/files:\s*\[[^\]]*'src\/\*\*\/\*\.js'/);
    });

    test('the runnable script exists and names eslint', () => {
        expect(pkg.scripts.lint).toBeDefined();
        expect(pkg.scripts.lint).toMatch(/eslint/);
        expect(pkg.scripts.lint).toMatch(/\bsrc\b/);
    });

    test('CI actually runs it, so the config is not decoration', () => {
        // The gap this closes is a real one in this repository's history: a
        // guard that existed and never fired on the change that mattered.
        expect(ci).toMatch(/run:\s*npm run lint/);
    });

    test('eslint is a declared dependency, so a clean install still lints', () => {
        const dev = pkg.devDependencies || {};
        expect(dev.eslint).toBeDefined();
        // `globals` is what makes `process`, `console` and friends known. Without
        // it every Node builtin reads as undefined and the rule becomes noise —
        // which is how a useful rule gets switched off.
        expect(dev.globals).toBeDefined();
    });

    test('unused disable directives are an error, so a suppression cannot outlive its defect', () => {
        // The same rule check:orphans applies to a baseline entry whose defect is
        // resolved. It is what found the stale directive in harness.js, and the
        // dead `no-new-func` directive in tools/executor.js.
        expect(config).toMatch(/reportUnusedDisableDirectives:\s*'error'/);
    });

    test('tools/ is linted too, not just src/', () => {
        expect(config).toMatch(/'tools\/\*\*\/\*\.js'/);
        expect(pkg.scripts.lint).toMatch(/\btools\b/);
    });
});

/**
 * ── THE BROWSER GRANT CANNOT DRIFT IN EITHER DIRECTION ──────────────────────
 *
 * `tools/executor.js` and `tools/search.js` hand callbacks to Puppeteer's
 * `page.evaluate`, which serialises them and runs them INSIDE THE PAGE. `window`
 * and `document` are correct there and undefined in the Node process that wrote
 * them, so those two names are declared for those two files.
 *
 * ESLint scopes globals by FILE, not by function, so the grant is necessarily
 * wider than the callbacks it exists for. That makes the FILE LIST the control,
 * and an uncontrolled list is how a narrow exception becomes a blanket one:
 * somebody adds a file, nobody notices, and `document` is legal in a Node module
 * forever.
 *
 * So the list is asserted to be exactly the set of files that really drive a
 * browser — failing if it widens to a file with no browser in it, AND if it
 * keeps a grant for a file that stopped driving one.
 */
describe('browser globals are granted only to files that drive a browser', () => {
    let driving;
    let all;
    let configSource;

    beforeAll(async () => {
        configSource = await readFile(CONFIG, 'utf8');
        all = await toolsFiles();
        const hits = [];
        for (const f of all) {
            const src = await readFile(f, 'utf8');
            if (/\.evaluate\s*\(/.test(src)) {
                hits.push(path.relative(ROOT, f).split(path.sep).join('/'));
            }
        }
        driving = hits.sort();
    });

    test('the sweep read real files, so the comparison is not vacuous', () => {
        expect(all.length).toBeGreaterThan(2);
        expect(driving.length).toBeGreaterThan(0);
    });

    test('THE PROPERTY: the grant list is exactly the files calling page.evaluate', () => {
        expect([...BROWSER_AUTOMATION_FILES].sort()).toEqual(driving);
    });

    test('the grant is two names, not the whole browser', () => {
        // `...globals.browser` is 1,204 names, 1,133 of them absent from Node.
        // Declaring it here would make `alert` and every DOM interface legal in
        // a Node process — 1,133 possible false negatives to silence eight
        // false positives.
        expect(stripComments(configSource)).not.toMatch(/globals\.browser/);
        expect(configSource).toMatch(/window:\s*'readonly'/);
        expect(configSource).toMatch(/document:\s*'readonly'/);
    });
});
