/**
 * scripts/enforcement/orphan-exports.mjs
 * --------------------------------------
 * E1b — an exported function that nothing calls.
 *
 * ── THE DEFECT THIS EXISTS FOR ──────────────────────────────────────────────
 *
 * `resolveBacking` had no caller for weeks while the settings panel, the privacy
 * card and the pillar validator all behaved as though it dispatched cloud-backed
 * pillars. Selecting a frontier model changed what the UI said and not which model
 * answered. The codebase even said so, twice, in comments — and nothing checked.
 *
 * That is the *stated but not enforced* pattern in its purest form: a capability
 * that exists as a function, is described as working, and is wired to nothing.
 *
 * `scratch/find_unused.js` already looked for unused FILES. This is a different
 * question — `resolveBacking` lived in a file that was imported and used. The
 * orphan was the symbol, not the module.
 *
 * ── WHY THIS IS GREP AND NOT A REAL PARSER ──────────────────────────────────
 *
 * A resolver that understood the module graph would be more precise and would
 * also be wrong here, because this codebase overwhelmingly imports dynamically:
 *
 *     const { resolveInboundClient } = await import('../gateway/mcp/inboundClients.js');
 *
 * A static import graph sees an unanalysable `import()` and gives up. Searching
 * for the identifier finds the destructured name, which is the thing that actually
 * indicates use. The trade is deliberate: this errs toward calling something USED,
 * so it under-reports rather than crying wolf. A checker with false alarms gets
 * ignored, and an ignored checker enforces nothing — which is the failure mode
 * this whole track exists to fix.
 *
 * ── THE DISTINCTION THAT MAKES THIS USEFUL RATHER THAN NOISY ────────────────
 *
 * The first version of this checker failed on 94 findings and would have been
 * switched off within a day. It was conflating two different things:
 *
 *   over-export   used inside its own module, exported for a consumer that does
 *                 not exist. Untidy. Not a lie about a capability.
 *   DEAD          not called from anywhere at all, including its own file. The
 *                 function runs in no execution of this program.
 *
 * `resolveBacking` was the second kind, and the second kind is the one that can
 * sit underneath a UI claiming the feature works. Only DEAD fails the build.
 *
 * A checker that reports everything reports nothing, because the signal is
 * indistinguishable from the backlog. Narrowing it to the class that produced an
 * actual defect is what makes the failure worth reading.
 *
 * ── WHAT IT REPORTS ─────────────────────────────────────────────────────────
 *
 *   DEAD          never referenced, anywhere, including internally — FAILS
 *   test-only     referenced only by tests/ — real for a seam, a smell for a
 *                 feature; reported, does not fail
 *   over-export   referenced only inside its own file; reported with --verbose
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Where exports are defined and therefore checked. */
const SOURCE_DIRS = ['src'];

/**
 * Everything that could legitimately reference an export: the WHOLE tracked tree.
 *
 * ── WHY NOT A DIRECTORY LIST ────────────────────────────────────────────────
 *
 * It was one — `['src', 'tests', 'bin', 'tools', 'scripts', 'public', 'config',
 * 'scratch']` — and it reported `runSetupWizard` dead. It is called from
 * `bootstrap.js`, which sits at the repository ROOT and was therefore in none of
 * those directories. The setup wizard is about as far from dead as code gets.
 *
 * A false positive here is worse than a miss: it sends someone to delete working
 * code, and once the output is known to be wrong the check gets ignored — the
 * failure mode this whole track exists to prevent. Any tracked file can hold a
 * reference, so every tracked file is searched.
 */
const CONSUMER_DIRS = ['.'];

const SKIP_DIRS = new Set(['node_modules', '.git', 'vault', 'logs', 'dist', 'piper', 'assets', '.claude']);

/**
 * The known backlog, and why this is a RATCHET rather than an allowlist.
 *
 * The first run found 28 dead exports. Failing the build on all of them would
 * have meant either 28 unrelated deletions in one commit or — far more likely —
 * the checker being switched off. Both outcomes leave the codebase exactly where
 * it was, which is how enforcement tooling usually dies.
 *
 * So the baseline is recorded and may only SHRINK. A new dead export fails
 * immediately; an existing one is a debt with a name. `scripts/enforcement/`
 * refuses to pass if an entry here has been fixed and not removed, because a
 * stale suppression is the same defect wearing a helpful expression.
 *
 * This is the pattern `tests/ratchet.js` already uses in this repo.
 */
const BASELINE_PATH = path.join(ROOT, 'scripts/enforcement/orphan-exports.baseline.json');

/**
 * Every JavaScript file GIT TRACKS, under any of `dirs`.
 *
 * ── WHY THIS IS `git ls-files` AND NOT A DIRECTORY WALK ─────────────────────
 *
 * The first version walked the filesystem, and its answer therefore depended on
 * files that are not in the repository. `scratch/` is gitignored with a handful
 * of scripts force-added; an untracked `scratch/test_memory_fabric.mjs` on the
 * author's machine imported `setWorking`, so the checker saw that export as alive
 * locally and CI — a clean checkout with no untracked files — reported it dead.
 *
 * **The baseline had been recorded against a state CI could never reproduce.**
 * A checker whose verdict differs between two machines is worse than no checker:
 * it fails on someone else's commit for a reason they cannot see locally, and the
 * fix is invariably to disable it.
 *
 * Tracked files are the only basis that is the same everywhere.
 */
function trackedFiles(dirs) {
    let out = '';
    try {
        out = execFileSync('git', ['ls-files', '-z', '--', ...dirs], {
            cwd: ROOT,
            encoding: 'utf8',
            maxBuffer: 32 * 1024 * 1024,
        });
    } catch (e) {
        // COULD-NOT-CHECK IS NOT A PASS. Falling back to a directory walk would
        // silently restore the non-determinism this function exists to remove,
        // and the run would look like a pass. Exit 2, distinct from the 1 that
        // means a real finding — the project's own convention, from
        // scripts/check-examples-parity.js.
        console.error(
            `\nCannot enumerate tracked files (${e.message}).\n` +
                `This check reads what git tracks, because a filesystem walk gives a different ` +
                `answer on a machine with untracked scratch files. Run it inside a git checkout.\n`,
        );
        process.exit(2);
    }
    // NUL-separated: `-z` exists so a path containing a space or a newline cannot
    // be split into two filenames, which is the classic way a file-list check
    // quietly stops seeing part of the tree.
    return out
        .split('\0')
        .filter((f) => f && /\.(m?js|cjs)$/.test(f) && !f.split('/').some((seg) => SKIP_DIRS.has(seg)))
        .map((f) => path.join(ROOT, f));
}

/**
 * Every name this file exports.
 *
 * Deliberately ignores `export default` — a default has no name to search for,
 * so this check cannot say anything true about it.
 */
function exportedNames(source) {
    const names = new Set();
    const add = (n) => n && names.add(n);

    // export function f / export async function f / export class C
    for (const m of source.matchAll(
        /^\s*export\s+(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][\w$]*)/gm,
    )) {
        add(m[1]);
    }
    // export const x / let / var
    for (const m of source.matchAll(/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) {
        add(m[1]);
    }
    // export { a, b as c }
    for (const block of source.matchAll(/^\s*export\s*\{([^}]*)\}/gm)) {
        for (const part of block[1].split(',')) {
            const bits = part.trim().split(/\s+as\s+/);
            add((bits[1] || bits[0] || '').trim());
        }
    }
    return names;
}

/**
 * Strip comments, because a mention in prose is not a call.
 *
 * ── THE DEFECT THIS CLOSES, WHICH THIS FILE CAUSED ──────────────────────────
 *
 * CI reported `setWorking` dead and this checker reported it alive. The reference
 * keeping it alive was **in this file's own header comment**, where the previous
 * defect was being explained. Writing prose about a dead export resurrected it.
 *
 * Left unfixed, the checker would have been permanently unable to report any
 * export whose name appeared in its own documentation — including every example
 * used to explain what the checker is for.
 *
 * Line-bounded, and strings are NOT stripped: E1c's regex spanned newlines and
 * deleted four real guard calls (handover §89.2). A name inside a string literal
 * is rare and counting it errs toward "used", which is this checker's stated
 * direction of error.
 */
function stripComments(text) {
    return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1 ');
}

/** Does `name` appear as an identifier anywhere in this text? */
function references(text, name) {
    // Word-boundary match. `\b` is right here: these are JS identifiers, and a
    // substring match would call `resolveBacking` used because `resolveBackingX`
    // exists somewhere.
    return new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\b`).test(text);
}

async function main() {
    const sourceFiles = trackedFiles(SOURCE_DIRS);
    const consumerFiles = trackedFiles(CONSUMER_DIRS);

    // Read once. The naive version re-read every consumer for every export and
    // took minutes; a checker slow enough to skip is a checker nobody runs.
    const contents = new Map();
    for (const f of consumerFiles) {
        try {
            // Comments stripped once, here, rather than per-lookup: this text is
            // searched once per exported name, and re-stripping it thousands of
            // times made the check slow enough to skip.
            contents.set(f, stripComments(await fs.readFile(f, 'utf8')));
        } catch {
            /* unreadable; skip */
        }
    }

    const verbose = process.argv.includes('--verbose');
    const dead = [];
    const testOnly = [];
    const overExport = [];

    for (const file of sourceFiles) {
        // Already comment-stripped when it came from `contents`. The fallback
        // strips too, so `exportedNames` and the internal-use count below never
        // see a commented-out export or a name mentioned in a docblock.
        const src = contents.get(file) ?? stripComments(await fs.readFile(file, 'utf8').catch(() => ''));
        if (!src) continue;
        const rel = path.relative(ROOT, file).replace(/\\/g, '/');

        for (const name of exportedNames(src)) {
            let usedInSrc = false;
            let usedInTests = false;

            for (const [other, text] of contents) {
                if (other === file) continue;
                if (!references(text, name)) continue;
                const orel = path.relative(ROOT, other).replace(/\\/g, '/');
                if (orel.startsWith('tests/')) usedInTests = true;
                else usedInSrc = true;
                if (usedInSrc) break;
            }

            if (usedInSrc) continue;
            if (usedInTests) {
                testOnly.push({ rel, name });
                continue;
            }

            // Nothing outside references it. Is it used INSIDE its own file? More
            // than one occurrence means the definition plus at least one use.
            const occurrences = (src.match(new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\b`, 'g')) || [])
                .length;
            if (occurrences > 1) overExport.push({ rel, name });
            else dead.push({ rel, name });
        }
    }

    // ── RATCHET ──────────────────────────────────────────────────────────────
    const found = new Set(dead.map((d) => `${d.rel}:${d.name}`));

    if (process.argv.includes('--write-baseline')) {
        await fs.writeFile(BASELINE_PATH, JSON.stringify([...found].sort(), null, 2) + '\n', 'utf8');
        console.log(`\nBaseline written: ${found.size} known dead export(s).\n`);
        return;
    }

    let baseline = new Set();
    try {
        baseline = new Set(JSON.parse(await fs.readFile(BASELINE_PATH, 'utf8')));
    } catch {
        console.log('\nNo baseline file. Run with --write-baseline to record the current state.\n');
    }

    const isNew = [...found].filter((k) => !baseline.has(k)).sort();
    const fixed = [...baseline].filter((k) => !found.has(k)).sort();

    if (verbose && overExport.length) {
        console.log(
            `\nExported but used only inside their own file (${overExport.length}) — untidy, not a defect:`,
        );
        for (const o of overExport) console.log(`  ${o.rel}  ${o.name}`);
    }
    if (verbose && testOnly.length) {
        console.log(
            `\nReferenced only by tests (${testOnly.length}) — fine for a seam, a smell for a feature:`,
        );
        for (const o of testOnly) console.log(`  ${o.rel}  ${o.name}`);
    }

    if (fixed.length) {
        console.log(`\nSTALE BASELINE ENTRIES (${fixed.length}) — these are fixed; remove them:`);
        for (const k of fixed) console.log(`  ${k}`);
        console.log(
            '\nA suppression that outlives its defect is the same pattern this checker\n' +
                'exists to catch. Re-record with --write-baseline.\n',
        );
    }

    if (isNew.length) {
        console.log(
            `\nNEW DEAD EXPORTS (${isNew.length}) — never referenced anywhere, including their own file:`,
        );
        for (const k of isNew) console.log(`  ${k}`);
        console.log(
            '\nThis code runs in no execution of this program. `resolveBacking` was exactly\n' +
                'this, while three UI surfaces behaved as though it dispatched cloud-backed\n' +
                'pillars. Wire it up or delete it.\n',
        );
    }

    if (isNew.length || fixed.length) process.exit(1);

    console.log(
        `\nNo new dead exports. ${sourceFiles.length} source files · ` +
            `${found.size} known (baseline) · ${overExport.length} over-exported · ${testOnly.length} test-only.\n`,
    );
}

main().catch((e) => {
    console.error(e);
    process.exit(2);
});
