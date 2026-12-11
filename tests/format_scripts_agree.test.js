/**
 * tests/format_scripts_agree.test.js
 *
 * `npm run format` and `npm run format:check` must cover the same files.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 * They did not. `format` wrote six areas — src, tools, config, scripts, tests and
 * public — and `format:check` verified three of them: src, tools and
 * `public/**\/*.js`. So `config/`, `scripts/`, `tests/`, `public/*.html` and
 * `public/*.css` were formatted by anyone who ran `format` and checked by nothing.
 *
 * That is two copies of one decision, which is the defect this codebase has hit
 * in the fleet table, in `detectLanguage`, in the model advisor, and in the four
 * separate answers to "what version is this". The copies drift, and the wrong one
 * is on the path someone reads — here, the one that would have let 47 test files
 * and 9 scripts sit unformatted while CI reported the tree clean.
 *
 * Found on 2026-08-24 while adding `format:check` to CI: the gate would have been
 * green over most of the files it was supposed to be guarding.
 *
 * Reads package.json rather than restating the globs, so this cannot itself
 * become a third copy.
 *
 * ── AND THE SECOND HALF, ADDED 2026-09-05 ───────────────────────────────────
 *
 * The directories agreeing with each other was never the whole question. **The
 * globs said `*.js`, and eleven `.mjs` files and one `.cjs` were therefore
 * checked by nothing** — `tools/licence-minter`, everything in
 * `scripts/enforcement/`, three files under `tests/setup/`, and the aggregator
 * built the day this was found. Five of them were unformatted while CI reported
 * the tree clean, which is the identical failure this suite was written for,
 * one axis over: the first version guarded *which directories* and never *which
 * files inside them*.
 *
 * So the check below is against the filesystem rather than against a list.
 * Adding a `.ts` file, or a directory nobody thought to name, fails here rather
 * than quietly leaving it unguarded.
 */

import fs from 'fs/promises';
import path from 'path';

const PKG = new URL('../package.json', import.meta.url);
const ROOT = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** Extensions that are code and must therefore be formatted wherever they live. */
const CODE = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'];

/** Directories the globs are responsible for, derived from the globs themselves. */
function rootsOf(globs) {
    return [...new Set(globs.map((g) => g.split('/')[0]))];
}

/**
 * Turn one prettier glob into a matcher. Only the forms this repo uses.
 *
 * Written as a scan rather than a chain of `.replace()` calls, because the chain
 * version was wrong on its first run in exactly the way that matters: it escaped
 * the braces before expanding them, so `{js,mjs,cjs}` never expanded and every
 * `.mjs` file read as unmatched. A matcher that is wrong in the OTHER direction
 * — matching everything — would make the test below pass vacuously, which is
 * why the test after it drives this with strings it must reject.
 */
const quote = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function matcher(glob) {
    let src = '';
    for (let i = 0; i < glob.length;) {
        if (glob.startsWith('**/', i)) {
            src += '(?:[^/]+/)*';
            i += 3;
        } else if (glob[i] === '*') {
            src += '[^/]*';
            i += 1;
        } else if (glob[i] === '{') {
            const close = glob.indexOf('}', i);
            src += `(?:${glob
                .slice(i + 1, close)
                .split(',')
                .map(quote)
                .join('|')})`;
            i = close + 1;
        } else {
            src += quote(glob[i]);
            i += 1;
        }
    }
    return new RegExp(`^${src}$`);
}

async function walk(dir, out = []) {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const e of entries) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full, out);
        else out.push(full);
    }
    return out;
}

/** The quoted glob arguments from a prettier command line. */
function globsOf(script) {
    return (script.match(/"[^"]+"/g) || []).map((s) => s.slice(1, -1)).filter((s) => s.includes('*'));
}

describe('the formatter and its check agree', () => {
    let scripts;
    beforeAll(async () => {
        scripts = JSON.parse(await fs.readFile(PKG, 'utf8')).scripts;
    });

    test('both scripts exist', () => {
        expect(scripts.format).toBeTruthy();
        expect(scripts['format:check']).toBeTruthy();
    });

    test('they name exactly the same globs, in the same order', () => {
        const write = globsOf(scripts.format);
        const check = globsOf(scripts['format:check']);
        expect(write.length).toBeGreaterThan(0);
        // Order too: a set comparison would pass while the two lists were
        // maintained independently, which is the state being prevented.
        expect(check).toEqual(write);
    });

    test('one writes and the other only checks', () => {
        // The obvious way to make the test above pass is to paste one command
        // over the other. That would leave `format:check` REWRITING files in CI.
        expect(scripts.format).toContain('--write');
        expect(scripts.format).not.toContain('--check');
        expect(scripts['format:check']).toContain('--check');
        expect(scripts['format:check']).not.toContain('--write');
    });

    test('THE PROPERTY: every code file under a covered directory is matched', async () => {
        // The failure this was written for, one axis over. The first version of
        // this suite guarded WHICH DIRECTORIES the two scripts named and never
        // WHICH FILES inside them, so `*.js` left eleven `.mjs` files and one
        // `.cjs` guarded by nothing — five of them unformatted while CI called
        // the tree clean.
        const globs = globsOf(scripts.format);
        const matchers = globs.map(matcher);

        const missed = [];
        for (const root of rootsOf(globs)) {
            for (const file of await walk(path.join(ROOT, root))) {
                const rel = path.relative(ROOT, file).split(path.sep).join('/');
                if (!CODE.includes(path.extname(rel))) continue;
                if (!matchers.some((m) => m.test(rel))) missed.push(rel);
            }
        }

        // Named, not counted: a number would say the gate has holes without
        // saying where, which is the whole complaint against the old globs.
        expect(missed).toEqual([]);
    });

    test('the matcher used above actually matches and actually rejects', () => {
        // A matcher that matched everything would make the test above pass
        // vacuously — the failure mode this codebase names most often.
        const m = matcher('scripts/**/*.{js,mjs,cjs}');
        expect(m.test('scripts/evaluate.mjs')).toBe(true);
        expect(m.test('scripts/enforcement/route-parity.mjs')).toBe(true);
        expect(m.test('scripts/verify-release.cjs')).toBe(true);
        expect(m.test('scripts/notes.md')).toBe(false);
        expect(m.test('src/index.js')).toBe(false);
        expect(matcher('src/**/*.js').test('src/trust/nodeIdentity.mjs')).toBe(false);
    });

    test('markdown is not formatted, deliberately', () => {
        // docs/HANDOVER.md is half a megabyte of hand-set prose whose tables and
        // quote blocks carry meaning, and docs/CLAIMS.md is a register read as a
        // document. Reformatting either would be a real change wearing a
        // mechanical one's clothes. If markdown is ever added here, that is a
        // decision to take on purpose rather than by widening a glob.
        for (const s of [scripts.format, scripts['format:check']]) {
            expect(s).not.toMatch(/\*\.md|\.md"/);
        }
    });
});
