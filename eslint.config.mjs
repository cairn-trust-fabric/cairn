/**
 * eslint.config.mjs
 *
 * ── ONE RULE. `no-undef`, OVER `src/` AND `tools/`. ─────────────────────────
 *
 * Recorded as needed on 2026-09-18, 2026-09-19 (twice) and in the START HERE
 * block, and not done until now. It is the second item on that list, and the
 * reason it is there is measurable rather than stylistic:
 *
 *   - `src/api/server.js` registered a SIGINT handler calling
 *     `openClawProcess`, a name bound NOWHERE in the tree. It threw
 *     ReferenceError, which stopped the listeners after it, so **Ctrl-C never
 *     stopped the headless server** and `closeAllTunnels()`, `killAllDaemons()`
 *     and "Shutdown complete" never ran.
 *   - The `statusReport.js` egress under-report hid the same way, for weeks.
 *
 * Both were free identifiers. `no-undef` names them at the moment of writing,
 * for nothing. The guard that eventually caught the first one checked **twelve
 * Node builtin names** -- written to the instance, which is the defect this
 * repository records more than any other.
 *
 * ── WHY EXACTLY ONE RULE, AND NOT `js.configs.recommended` ──────────────────
 *
 * `ci.yml`'s own header states the standing lesson: *"A check that goes red on
 * ordinary work is a check somebody switches off, taking the honest ones with
 * it."* The recommended set would light up thousands of stylistic findings
 * across 182 source files on its first run, and the predictable end of that is
 * `--no-verify`, a skipped step, or a baseline nobody reads.
 *
 * So this config turns on the rule that catches the class that has actually
 * shipped defects here, and nothing else. Prettier already owns formatting and
 * has no opinion on undefined names; this owns undefined names and has no
 * opinion on formatting. Neither overlaps.
 *
 * Adding a second rule later is a deliberate act with its own justification,
 * not a drift. `tests/lint_enforces_no_undef.test.js` fails if `no-undef` is
 * downgraded or if `src/` stops being covered, because a lint config that has
 * quietly lost its only rule is indistinguishable from one that passes.
 *
 * ── SCOPE, STATED ───────────────────────────────────────────────────────────
 *
 * `src/` and `tools/`. `scripts/`, `config/` and `tests/` are NOT linted yet --
 * measured rather than assumed (§139.3, §140.2) and recorded in
 * docs/HANDOVER.md rather than silently omitted. `tests/` needs `globals.jest`
 * before it would say anything but noise.
 */

import globals from 'globals';

/**
 * The files that drive a real browser, and may therefore name browser globals.
 *
 * ── WHY A LIST OF TWO FILES AND NOT `...globals.browser` ────────────────────
 *
 * `page.evaluate(() => window.scrollTo(0, 0))` hands a function to Puppeteer,
 * which serialises it and runs it INSIDE THE PAGE. `window` and `document` are
 * correct there and undefined in the Node process that wrote them, so a linter
 * reading the file sees eight free identifiers in code that is not wrong.
 *
 * ESLint scopes globals by FILE, not by function, so "only inside an evaluate
 * callback" is not expressible. Given that, the narrowest honest grant wins:
 *
 *   - `...globals.browser` declares **1,204 names, 1,133 of which Node does not
 *     have** -- measured, not estimated. `alert`, `XMLHttpRequest` and every
 *     DOM interface would become legal in a Node process. That trades eight
 *     false positives for 1,133 possible false negatives, which is the worse
 *     side of the trade.
 *   - TWO names, on TWO files, leaves exactly one gap: a stray `window` or
 *     `document` OUTSIDE an evaluate callback, in one of these two files, is
 *     not caught. Stated here rather than discovered later.
 *
 * A correction worth keeping, because it is the reason numbers here are
 * measured: the first draft of this comment offered `localStorage` as something
 * `globals.browser` would wrongly permit. A canary proved otherwise --
 * `localStorage` and `sessionStorage` are in `globals.node` as of Node 22, so
 * they are already legal here and always were. The argument survived; the
 * example was false. Check the claim, not the intuition.
 *
 * `readonly` because nothing in a Node process should be assigning to them.
 *
 * `tests/lint_enforces_no_undef.test.js` asserts this list equals the set of
 * files under `tools/` that actually call `page.evaluate` -- so it cannot
 * silently widen to a file that has no browser in it, and cannot keep a grant
 * for a file that stopped driving one.
 */
export const BROWSER_AUTOMATION_FILES = ['tools/executor.js', 'tools/search.js'];

export default [
    {
        files: ['src/**/*.js', 'tools/**/*.js'],
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: 'module',
            globals: {
                // Server-side code. Browser globals are deliberately absent: a
                // `document` or `window` reference under src/ is a defect, and
                // declaring them here would be the config agreeing with it.
                ...globals.node,
                ...globals.es2024,
            },
        },
        linterOptions: {
            // A disable comment left behind after its defect is fixed is the
            // same shape as a baseline entry that outlives its cause -- the
            // thing check:orphans already refuses.
            reportUnusedDisableDirectives: 'error',
        },
        rules: {
            'no-undef': 'error',
            // ── ADDED 2026-09-21: A NAME READ BEFORE ITS `const` RUNS ─────────
            // no-undef cannot see this: the name IS defined, just later. The
            // 2.10.8 wizard walk found every offline chat turn with no working
            // model failing on "Cannot access 'localModel' before initialization"
            // -- a catch block reading a name its try had declared, which resolved
            // to a method-level const further down. Same class as openClawProcess
            // (section 139): a reference that exists in the text and not at run.
            //
            // variables:false ignores references from INSIDE another function,
            // which usually run after the declaration and are safe; it still
            // reports a read in the same function, which is where the TDZ lives.
            // functions/classes:false because hoisted declarations are fine.
            'no-use-before-define': ['error', { functions: false, classes: false, variables: false }],
        },
    },
    {
        // One exemption, and it is a debt rather than a design. src/api/server.js
        // imports ten names partway down the file (around line 783) and uses
        // them above it. Imports are hoisted, so this is safe at run time, and
        // the rule cannot tell an import from a const. Moving those imports to
        // the top would clear it -- and changes the order modules are evaluated
        // in, which is not a change to make inside a release. HANDOVER §146.
        files: ['src/api/server.js'],
        rules: {
            'no-use-before-define': 'off',
        },
    },
    {
        // The narrow grant. Two names, two files, and no second rule change:
        // `no-undef` stays an error here, it is only better informed.
        files: BROWSER_AUTOMATION_FILES,
        languageOptions: {
            globals: {
                window: 'readonly',
                document: 'readonly',
            },
        },
    },
];
