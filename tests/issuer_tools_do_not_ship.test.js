/**
 * tests/issuer_tools_do_not_ship.test.js
 * ---------------------------------------
 * The tools that run on the mint machine must not be inside the product.
 *
 * ── WHAT WAS FOUND, AND HOW ─────────────────────────────────────────────────
 *
 * On 2026-09-28, checking whether some metrics fixes needed to go into a
 * release, the shipped 2.10.8 installer was unpacked and asked directly. It
 * contained:
 *
 *     \tools\licence-minter\cairn-licence-minter.mjs
 *     \tools\licence-minter\README.md
 *     \tools\cairn-metrics\fetch-metrics.js
 *     \tools\cairn-metrics\server.js
 *     \tools\cairn-metrics\public\index.html
 *     \tools\licence-server.js
 *     \tools\license-cli.js
 *
 * `electron-builder.json` says `tools/**\/*`, and nobody had noticed that the
 * directory holds two different kinds of thing: the product's own tools, and
 * the publisher's.
 *
 * `src/licensing/licenseManager.js` states the intent plainly — *"The
 * issuer-side tools (`tools/license-cli.js`, `tools/licence-server.js`) keep
 * their own paths deliberately: they run on the mint machine, not the
 * product."* The build had been contradicting that sentence for as long as both
 * have existed.
 *
 * ── WHAT IT IS AND IS NOT ───────────────────────────────────────────────────
 *
 * It is **not** a licence forgery risk. Signing needs the Ed25519 private key,
 * `electron-builder.json` excludes it by two separate rules, and unpacking the
 * installer confirms only `config/licence-public.pem` is present — which is the
 * public half, and has to be there for verification to work at all.
 *
 * It is unnecessary surface and a broken promise. A customer who runs
 * `npx @electron/asar extract` — which the licence invites, the source is
 * readable by design — gets the canonicalisation the signature is computed
 * over, the sellable edition list, the payload shape, and a working mint
 * console waiting for a key. None of that helps them, and all of it is a map
 * for anyone who wants to attack the licensing.
 *
 * The metrics dashboard is worse in a quieter way: it is the publisher's own
 * GitHub analytics page, and it carries a modal asking for a personal access
 * token. Shipping a bought product that invites its user to paste a GitHub
 * credential into a page they did not ask for is not a security hole, but it is
 * not something to leave in either.
 *
 * ── WHY A TEST AND NOT A CAREFUL EDIT ───────────────────────────────────────
 *
 * The exclusion is four lines in a JSON file and the next person to add a tool
 * under `tools/` will not read them. This asserts the intent instead of trusting
 * it, and it checks the REAL installer when one has been built — a config that
 * says the right thing while the artefact contains the file is precisely the
 * gap that produced this.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { minimatch } from 'minimatch';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/**
 * Publisher-side only. Each of these runs where the issuer private key lives,
 * and none is imported by anything under `src/` or `public/`.
 */
const ISSUER_ONLY = [
    'tools/licence-minter/',
    'tools/cairn-metrics/',
    'tools/licence-server.js',
    'tools/license-cli.js',
];

describe('the packaging configuration', () => {
    test('excludes every issuer-side tool', async () => {
        const cfg = JSON.parse(await fs.readFile(path.join(ROOT, 'electron-builder.json'), 'utf8'));
        const files = cfg.files.map(String);

        for (const t of ISSUER_ONLY) {
            const base = t.replace(/\/$/, '');
            const excluded = files.some(
                (f) => f.startsWith('!') && (f.includes(base) || f.includes(`${base}/`)),
            );
            expect(`${t} excluded: ${excluded}`).toBe(`${t} excluded: true`);
        }
    });

    test('still excludes the issuer private key, by name and by any path', async () => {
        // The thing that would turn the above from untidy into serious. Asserted
        // here so the two can never drift apart in review.
        const cfg = JSON.parse(await fs.readFile(path.join(ROOT, 'electron-builder.json'), 'utf8'));
        expect(cfg.files).toContain('!ISSUER-PRIVATE-KEY.pem');
        expect(cfg.files).toContain('!**/ISSUER-PRIVATE-KEY.pem');
        expect(cfg.files).toContain('!**/*.private.pem');
    });
});

describe('the product source', () => {
    test('does not reach for an issuer-side tool at runtime', async () => {
        // If something under src/ ever imports one of these, excluding it from
        // the build breaks the product — so the exclusion and this are one fact.
        const offenders = [];
        for (const dir of ['src', 'public']) {
            const root = path.join(ROOT, dir);
            const walk = async (d) => {
                let entries;
                try {
                    entries = await fs.readdir(d, { withFileTypes: true });
                } catch {
                    return;
                }
                for (const e of entries) {
                    const full = path.join(d, e.name);
                    if (e.isDirectory()) {
                        await walk(full);
                    } else if (/\.(js|mjs|cjs|html)$/.test(e.name)) {
                        const src = await fs.readFile(full, 'utf8');
                        for (const t of ISSUER_ONLY) {
                            const base = t.replace(/\/$/, '');
                            // An import or require, not a mention in prose — the
                            // codebase discusses these tools in comments on
                            // purpose and that must stay allowed.
                            const re = new RegExp(
                                `(?:from\\s+|require\\()['"\`][^'"\`]*${base.replace(/[./]/g, '\\$&')}`,
                            );
                            if (re.test(src)) offenders.push(`${path.relative(ROOT, full)} -> ${t}`);
                        }
                    }
                }
            };
            await walk(root);
        }
        expect(offenders).toEqual([]);
    });
});

/**
 * Would electron-builder put this repository path in the installer? Its `files`
 * patterns apply in order: a positive pattern includes, a `!` pattern excludes.
 * Matched with minimatch, which is what electron-builder uses.
 */
function ships(file, patterns) {
    let included = false;
    for (const pat of patterns) {
        if (pat.startsWith('!')) {
            if (minimatch(file, pat.slice(1), { dot: true })) included = false;
        } else if (minimatch(file, pat, { dot: true })) {
            included = true;
        }
    }
    return included;
}

describe('deciding whether a change ships', () => {
    test('source ships, and tests, docs, scripts and issuer tools do not', async () => {
        const cfg = JSON.parse(await fs.readFile(path.join(ROOT, 'electron-builder.json'), 'utf8'));
        expect(ships('src/api/server.js', cfg.files)).toBe(true);
        expect(ships('tools/executor.js', cfg.files)).toBe(true);
        expect(ships('public/index.html', cfg.files)).toBe(true);
        expect(ships('tests/issuer_tools_do_not_ship.test.js', cfg.files)).toBe(false);
        expect(ships('docs/HANDOVER.md', cfg.files)).toBe(false);
        expect(ships('scripts/version.js', cfg.files)).toBe(false);
        expect(ships('tools/licence-minter/cairn-licence-minter.mjs', cfg.files)).toBe(false);
        expect(ships('ISSUER-PRIVATE-KEY.pem', cfg.files)).toBe(false);
    });
});

describe('the built installer, when one is present', () => {
    test('contains no issuer-side tool', async () => {
        const asar = path.join(ROOT, 'dist', 'win-unpacked', 'resources', 'app.asar');
        try {
            await fs.access(asar);
        } catch {
            // Nothing built in this checkout. The config assertions above still
            // ran; this one has nothing to say and must not pretend otherwise.
            return;
        }

        // ── THE ARTEFACT MUST BE OF THIS SOURCE, OR IT ANSWERS A DIFFERENT
        //    QUESTION ────────────────────────────────────────────────────────
        //
        // The first version of this test asserted the current config against
        // whatever installer happened to be in dist/, and went red on a build
        // of 2.10.8 — which does contain the issuer tools, because it predates
        // the exclusion. That is a true fact about that release and says
        // nothing about the configuration now.
        //
        // So the artefact's stamped commit is compared with this checkout's. A
        // mismatch means the build is stale, and a stale build cannot confirm
        // or refute the rule. Same distinction the metrics harvest had to
        // learn: a check that reports on something it did not examine is worse
        // than one that says it did not examine it.
        // The comparison is against HEAD AND A CLEAN TREE, not against this
        // checkout's own src/version.js. The first attempt compared the two
        // stamp files and they agreed -- because both were stale. A stamp
        // matching a stamp proves only that nobody has re-stamped; it says
        // nothing about whether the artefact was built from the source the
        // rule is being asserted over.
        const { default: asarStamp } = await import('@electron/asar');
        let builtSha = null;
        try {
            builtSha = /GIT_SHA\s*=\s*'([^']+)'/.exec(
                asarStamp.extractFile(asar, 'src/version.js').toString('utf8'),
            )?.[1];
        } catch {
            builtSha = null;
        }
        if (!builtSha) return;

        const git = async (args) => {
            try {
                const { stdout } = await execFileAsync('git', args, { cwd: ROOT });
                return stdout.trim();
            } catch {
                return null;
            }
        };

        // ── "OF THIS SOURCE" MEANS NO SHIPPED FILE HAS CHANGED (2.10.9) ──────
        //
        // The second version required the asar's stamped commit to BE HEAD.
        // The release procedure never produces that: `version.js --stamp`
        // records the release commit, and the stamp is then committed on top,
        // so HEAD is always one commit past what the asar names. On the 2.10.9
        // cut this test would have stood down on the very build it was written
        // to check -- while the handover told the next session it would not.
        //
        // The question is whether any file that SHIPS differs between the
        // stamped commit and the working tree. Tests, docs and scripts do not
        // ship; src/version.js is excluded because the stamp commit changes it
        // by design and the asar's own copy is what this read.
        const changed = await git(['diff', '--name-only', builtSha]);
        const untracked = await git(['ls-files', '--others', '--exclude-standard']);
        if (changed === null || untracked === null) return;
        const touched = [...changed.split('\n'), ...untracked.split('\n')].filter(Boolean);
        const cfg = JSON.parse(await fs.readFile(path.join(ROOT, 'electron-builder.json'), 'utf8'));
        const shippedDrift = touched.filter((f) => f !== 'src/version.js' && ships(f, cfg.files));
        if (shippedDrift.length > 0) return; // the artefact predates this source

        // Imported, not spawned. The first version shelled out to `npx asar
        // list` and died with EINVAL on Windows, where Node refuses to spawn a
        // .cmd without a shell — a test that cannot run on the platform the
        // installer is built for is not a test.
        const { default: asarLib } = await import('@electron/asar');
        const listed = asarLib.listPackage(asar).map((l) => l.replace(/\\/g, '/'));

        const found = listed.filter((l) => ISSUER_ONLY.some((t) => l.startsWith(`/${t.replace(/\/$/, '')}`)));
        expect(found).toEqual([]);

        // And the key itself, checked against the artefact rather than the rule.
        expect(listed.filter((l) => /ISSUER-PRIVATE-KEY|\.private\.pem$/.test(l))).toEqual([]);
    }, 120000);
});
