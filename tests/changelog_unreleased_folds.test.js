/**
 * tests/changelog_unreleased_folds.test.js
 * ----------------------------------------
 * Work that lands between releases must reach the release that ships it.
 *
 * ── THE TRAP THIS CLOSES ────────────────────────────────────────────────────
 *
 * `openChangelogSection()` inserts the new version's heading at the FIRST
 * `## [` in the file. Writing interim work under `## [Unreleased]` — the obvious
 * thing to do, and what every Keep-a-Changelog reader expects — therefore put the
 * new version ABOVE those notes and left them attached to nothing. The release
 * would ship with an empty skeleton and the notes would sit below it describing a
 * version that had already gone out.
 *
 * Nothing failed when that happened. Somebody had to notice and move the text,
 * which is a rule enforced by remembering, and this repository's most repeated
 * finding is that those lapse. So the tool does it: the Unreleased body becomes
 * the new version's body and the heading goes.
 *
 * Asserted against the real `scripts/version.js` rather than a copy of the
 * regexes, and on a temporary changelog rather than the repository's own, so a
 * green run cannot depend on what happens to be unreleased today.
 */

import { execFileSync } from 'node:child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VERSION_JS = path.join(ROOT, 'scripts', 'version.js');

/**
 * `openChangelogSection` is not exported and importing the module runs `main()`,
 * which rewrites `src/version.js` — observed doing exactly that on 2026-09-18.
 * So the helper is sliced out and imported on its own.
 */
async function loadTakeUnreleased() {
    const src = await fs.readFile(VERSION_JS, 'utf8');
    const start = src.indexOf('const UNRELEASED_HEADING');
    const end = src.indexOf('async function openChangelogSection');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-unreleased-'));
    const file = path.join(dir, 'probe.mjs');
    await fs.writeFile(file, src.slice(start, end) + '\nexport { takeUnreleased };');
    const mod = await import(`file://${file.replace(/\\/g, '/')}`);
    return { takeUnreleased: mod.takeUnreleased, dir };
}

const WITH_SECTION =
    '# Changelog\n\nintro\n\n## [Unreleased]\n\n### Fixed\n\n- a real thing\n\n---\n\n' +
    '## [2.10.3] - 2026-09-18\n\nold content\n';

describe('an Unreleased section is carried into the version that ships it', () => {
    let takeUnreleased;
    let tmpDir;

    beforeAll(async () => {
        ({ takeUnreleased, dir: tmpDir } = await loadTakeUnreleased());
    });

    afterAll(async () => {
        if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
    });

    test('the body is lifted out, without its trailing rule', () => {
        const { body } = takeUnreleased(WITH_SECTION);
        expect(body).toContain('- a real thing');
        expect(body).not.toContain('---');
    });

    test('the heading is removed, and earlier versions are untouched', () => {
        const { text } = takeUnreleased(WITH_SECTION);
        expect(text).not.toMatch(/Unreleased/);
        expect(text).toContain('## [2.10.3] - 2026-09-18');
        expect(text).toContain('old content');
    });

    test('a changelog without one is returned unchanged', () => {
        // The fallback matters as much as the fold: most releases have no
        // Unreleased section and must still get the empty skeleton.
        const plain = '# Changelog\n\nintro\n\n## [2.10.3] - 2026-09-18\n\nold\n';
        const { text, body } = takeUnreleased(plain);
        expect(body).toBe('');
        expect(text).toBe(plain);
    });

    test('the skeleton is still what an empty run produces', async () => {
        const src = await fs.readFile(VERSION_JS, 'utf8');
        expect(src).toMatch(/### Added\\n\\n### Changed\\n\\n### Fixed/);
    });
});

describe('the real changelog stays parseable', () => {
    test('check-version reads the current version, Unreleased section or not', () => {
        // `changelogVersions` matches `## [X.Y.Z]` only, so an `## [Unreleased]`
        // heading must not become the newest "version" and must not hide the
        // real one. Run the real checker rather than reimplementing its regex.
        const out = execFileSync(
            process.execPath,
            [path.join(ROOT, 'scripts', 'check-version.js'), '--skip-provenance'],
            { encoding: 'utf8', cwd: ROOT },
        );
        expect(out).toMatch(/CHANGELOG\.md has content/);
        expect(out).not.toMatch(/Unreleased/);
    });
});
