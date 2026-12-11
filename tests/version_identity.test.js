/**
 * tests/version_identity.test.js
 *
 * CAIRN must have exactly one answer to "what version is this".
 *
 * It had four: package.json, a hardcoded string in server.js that /api/health
 * served, the installer filenames, and nothing at all in the interface. The
 * hardcoded one went on reporting 2.0.0 for every change made after 2.0.0
 * shipped, and nothing noticed because nothing was comparing them.
 *
 * This is the same defect as two implementations of one decision, which this
 * codebase has hit in the fleet panel, in detectLanguage and in the model
 * advisor. The copies drift and the wrong one is on the path someone reads.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { VERSION, GIT_SHA, buildIdentity, displayVersion } from '../src/version.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('one source of version', () => {
    test('src/version.js agrees with package.json', async () => {
        const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
        expect(VERSION).toBe(pkg.version);
    });

    test('the version is a plain semver', () => {
        expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    });

    /**
     * Version literals that are NOT a second answer to "what version is this".
     *
     * Keep this short and make every entry earn its place. The guard exists
     * because four places once answered that question and drifted; an exemption
     * that is really a fourth answer defeats it entirely.
     *
     * A legitimate entry states a HISTORICAL BOUNDARY — the release at which some
     * meaning changed — which is a fact about the past and must NOT track the
     * running version. Deriving one from `VERSION` would silently re-date every
     * past record on the next release, which is the defect these are exempted to
     * avoid rather than a shortcut around the rule.
     */
    const HISTORICAL_BOUNDARIES = {
        'src/trust/actorEra.js':
            'ACTOR_PRINCIPAL_SINCE — the release at which a ledger record actor began naming ' +
            'a principal rather than an OS login (ADR-0021 §5). Pinned deliberately: ' +
            'tests/actor_era.test.js drives a mutation that makes it follow the running version, ' +
            'and six assertions fail.',
    };

    test('no second version literal exists under src/', async () => {
        const offenders = [];
        const escaped = VERSION.replace(/\./g, '\\.');
        const literal = new RegExp(`['"\`]${escaped}['"\`]`);

        async function walk(dir) {
            for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
                if (entry.name === 'node_modules' || entry.name === 'version.js') continue;
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    await walk(full);
                    continue;
                }
                if (!entry.name.endsWith('.js')) continue;
                const text = await fs.readFile(full, 'utf8');
                text.split('\n').forEach((line, i) => {
                    const trimmed = line.trim();
                    // A version named in a comment recording history is legitimate.
                    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
                    if (!literal.test(line)) return;
                    const rel = path.relative(ROOT, full).split(path.sep).join('/');
                    if (rel in HISTORICAL_BOUNDARIES) return;
                    offenders.push(`${rel}:${i + 1}`);
                });
            }
        }
        await walk(path.join(ROOT, 'src'));
        expect(offenders).toEqual([]);
    });

    test('every exempted file exists and really contains a boundary', async () => {
        // An exemption for a file that has moved or lost its constant is an
        // exemption nobody notices has stopped applying — the guard would then be
        // silently narrower than it reads.
        for (const [rel, why] of Object.entries(HISTORICAL_BOUNDARIES)) {
            const text = await fs.readFile(path.join(ROOT, rel), 'utf8');
            expect(typeof why).toBe('string');
            expect(why.length).toBeGreaterThan(40);
            expect(text.includes('_SINCE') || text.includes('_BOUNDARY')).toBe(true);
        }
    });
});

describe('build identity', () => {
    test('buildIdentity carries version, commit, build time and tree state', () => {
        const id = buildIdentity();
        expect(id.version).toBe(VERSION);
        expect(id).toHaveProperty('gitSha');
        expect(id).toHaveProperty('builtAt');
        expect(id).toHaveProperty('dirty');
        expect(() => new Date(id.builtAt).toISOString()).not.toThrow();
    });

    test('an absent commit is null, never a placeholder string', () => {
        // 'unknown' rendered inside a version string is a fabrication with the
        // blank left in — handover §2 forbids exactly this shape.
        expect(GIT_SHA === null || /^[0-9a-f]{7,40}$/.test(GIT_SHA)).toBe(true);
        expect(GIT_SHA).not.toBe('unknown');
    });

    test('displayVersion omits the commit rather than inventing one', () => {
        const shown = displayVersion();
        expect(shown.startsWith(VERSION)).toBe(true);
        if (GIT_SHA === null) expect(shown).toBe(VERSION);
    });
});

describe('the changelog is not optional', () => {
    test('CHANGELOG.md has a non-empty section for the current version', async () => {
        const changelog = await fs.readFile(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
        const escaped = VERSION.replace(/\./g, '\\.');
        const section = new RegExp(
            `^##\\s*\\[${escaped}\\][^\\n]*\\n([\\s\\S]*?)(?=^##\\s*\\[|\\Z)`,
            'm',
        ).exec(changelog);
        expect(section).not.toBeNull();
        const content = section[1]
            .replace(/^###.*$/gm, '')
            .replace(/^-{3,}$/gm, '')
            .trim();
        // An empty heading satisfies a naive grep and tells a user nothing.
        expect(content.length).toBeGreaterThan(0);
    });
});

describe('the build refuses to misstate the commit it came from', () => {
    // ── WHY ─────────────────────────────────────────────────────────────────
    // Everything above compares version NUMBERS. `src/version.js` asserts a
    // second fact — the commit — and nothing regenerated it. `npm run build:win`
    // runs `scripts/check-version.js`, not `scripts/version.js --stamp`, so a
    // rebuild at the same version keeps whatever sha was stamped last. A rebuild
    // at the same version is the ORDINARY case: it is what happens when a build
    // is repeated after a fix.
    //
    // It shipped. On 2026-08-22 an installer was rebuilt three and a half hours
    // after 2.5.0 was published. `dist/RELEASE.md` and the app's own
    // `buildIdentity()` both named commit 57d7686; the tree was several commits
    // later with uncommitted changes on top. The binary's SHA-256 differed from
    // the published one while claiming identical provenance — so the artefact
    // was unidentifiable by the single field that exists to identify it, and
    // every ledger record it wrote inherited that sha.
    //
    // Check 5 in scripts/check-version.js closes it. This asserts check 5 is
    // actually there and actually refuses, because a guard nobody has watched
    // fail is a decoration (HANDOVER standing lesson 5).

    const CHECK = path.join(ROOT, 'scripts', 'check-version.js');

    test('scripts/check-version.js compares the recorded commit against HEAD', async () => {
        const src = await fs.readFile(CHECK, 'utf8');
        // Not a mention — the comparison itself, and the escape hatch for a tree
        // that is not a repository.
        expect(src).toMatch(/rev-parse --short HEAD/);
        expect(src).toMatch(/recordedSha !== headSha/);
        expect(src).toMatch(/BUILT_FROM_DIRTY_TREE/);
        // Absent git must SKIP, never pass by comparing null to null loosely.
        expect(src).toMatch(/headSha !== null/);
    });

    test('it refuses a build whose recorded commit is not HEAD', async () => {
        // Driven, not asserted structurally. The check is run against a real
        // stale value and must exit non-zero naming the field — the shape that
        // §35.5 and §37.4 both got wrong by asserting an arrangement instead.
        const { execFileSync } = await import('child_process');
        const versionPath = path.join(ROOT, 'src', 'version.js');
        const original = await fs.readFile(versionPath, 'utf8');

        const stale = original.replace(
            /export const GIT_SHA = '[0-9a-f]+'/,
            "export const GIT_SHA = 'deadbee'",
        );
        expect(stale).not.toBe(original); // the substitution must have applied

        try {
            await fs.writeFile(versionPath, stale, 'utf8');
            let failed = false;
            let output = '';
            try {
                execFileSync(process.execPath, [CHECK], {
                    encoding: 'utf8',
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
            } catch (e) {
                failed = true;
                output = `${e.stdout || ''}${e.stderr || ''}`;
            }
            expect(failed).toBe(true);
            expect(output).toContain('deadbee');
            expect(output.toLowerCase()).toContain('version:stamp');
        } finally {
            // Restore unconditionally. tests/ratchet.js swept values through the
            // LIVE vault with no `finally` and an interrupted run left MAX_TURNS
            // at 3 for weeks (§15). Not repeating that here.
            await fs.writeFile(versionPath, original, 'utf8');
        }
    });

    test('it does NOT complain when the recorded commit is correct', async () => {
        // The control case, and it has to be a real one. Without it the test
        // above is satisfied by a check that refuses everything — lesson 4 of the
        // standing list, and the exact shape of the install verifier that printed
        // PASSED over a destroyed installation.
        //
        // It cannot simply assert exit 0 on the tree as it stands: a developer
        // mid-edit has a dirty tree, which check 5 legitimately reports, and a
        // suite that goes red for that would be turned off. So version.js is
        // stamped with the TRUE head sha and the TRUE dirty state, and the
        // assertion is that check 5 then says nothing about either.
        const { execFileSync } = await import('child_process');
        const versionPath = path.join(ROOT, 'src', 'version.js');
        const original = await fs.readFile(versionPath, 'utf8');

        const headSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
            cwd: ROOT,
            encoding: 'utf8',
        }).trim();
        // Exclude src/version.js itself from the porcelain output, mirroring
        // check-version.js's own dirty check line for line (its comment there:
        // "its own modification is not evidence that the SOURCE was
        // uncommitted... the two must agree or this check fires on every
        // stamp"). Without this exclusion the two diverge in exactly the state
        // `npm run version:stamp` leaves the tree in — version.js modified,
        // nothing else — and this test fails on a build that is in fact
        // truthful, which is precisely the false alarm it exists to rule out.
        const headDirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' })
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .some((l) => !l.endsWith('src/version.js'));

        const truthful = original
            .replace(/export const GIT_SHA = (?:'[0-9a-f]+'|null)/, `export const GIT_SHA = '${headSha}'`)
            .replace(
                /export const BUILT_FROM_DIRTY_TREE = (?:true|false|null)/,
                `export const BUILT_FROM_DIRTY_TREE = ${headDirty}`,
            );

        try {
            await fs.writeFile(versionPath, truthful, 'utf8');
            let output = '';
            try {
                output = execFileSync(process.execPath, [CHECK], {
                    encoding: 'utf8',
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
            } catch (e) {
                output = `${e.stdout || ''}${e.stderr || ''}`;
            }
            // Check 5's two complaints, by their distinctive wording. Other checks
            // may legitimately fail here (a missing changelog section, say) and
            // that is not this test's business.
            expect(output).not.toMatch(/records commit .* but HEAD is/);
            expect(output).not.toMatch(/records BUILT_FROM_DIRTY_TREE/);
        } finally {
            await fs.writeFile(versionPath, original, 'utf8');
        }
    });
});
