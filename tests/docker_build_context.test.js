/**
 * tests/docker_build_context.test.js
 *
 * What the desktop packager refuses to ship, the container must refuse too.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * `Dockerfile` does `COPY . .`, so `.dockerignore` decides what ends up inside
 * the image and travels wherever the image travels. Until 2026-08-22 it listed
 * ten entries and **none of them were the secrets**:
 *
 *   ISSUER-PRIVATE-KEY.pem   the key that signs every customer licence
 *   vault/                   the operator's ledger, memory database, audit log,
 *                            secret store and policy
 *
 * Both are excluded by `.gitignore`. Both are excluded by
 * `electron-builder.json`'s `files` array, explicitly, by name. The list existed
 * in two places, was correct in both, and was never carried to the third — which
 * is the same shape as the six entitlements in HANDOVER §46: a rule written down,
 * correct, and merely remembered.
 *
 * ── WHY A TEST AND NOT A LONGER .dockerignore ───────────────────────────────
 * Because the next secret added to the packager's list will not be added here
 * either. This derives its expectations from `electron-builder.json` rather than
 * restating them, so the two cannot drift: exclude something from the desktop
 * build and the container build starts requiring it too.
 *
 * It deliberately does NOT check every packager exclusion — most are size, not
 * secrecy, and a container legitimately ships files a desktop app does not. The
 * SECRETS list below is the part where disagreement is a defect rather than a
 * difference.
 */

import fs from 'fs/promises';

const BUILDER = new URL('../electron-builder.json', import.meta.url);
const DOCKERFILE = new URL('../Dockerfile', import.meta.url);

/**
 * EVERY ignore file, not just the root one.
 *
 * This test originally read `.dockerignore` alone, while
 * `build/Dockerfile.linux.dockerignore` carried a comment saying "checks both
 * files". It did not. Deleting `vault` from the build-image ignore file left the
 * whole suite green while `build/Dockerfile.linux`'s `COPY . .` baked the
 * operator's ledger and the licence-signing private key into that image.
 *
 * A guard with a false claim of coverage is worse than no guard: it tells the
 * next reader the work is already done.
 *
 * BuildKit prefers `<dockerfile>.dockerignore` over the root file, so the Linux
 * build context is governed entirely by its own — which is exactly why it needs
 * its own coverage rather than inheriting the root file's.
 */
const IGNORE_FILES = [
    { label: '.dockerignore', url: new URL('../.dockerignore', import.meta.url) },
    {
        label: 'build/Dockerfile.linux.dockerignore',
        url: new URL('../build/Dockerfile.linux.dockerignore', import.meta.url),
    },
];

/**
 * Paths whose presence in an image is a security defect rather than bloat.
 * Each must be excluded by BOTH build systems.
 */
const SECRETS = [
    { path: 'ISSUER-PRIVATE-KEY.pem', why: 'signs every customer licence' },
    { path: 'vault', why: "the operator's ledger, secrets and audit log" },
    { path: 'config/key_backups', why: 'archived signing keys' },
];

async function ignoreLines(url) {
    const raw = await fs.readFile(url, 'utf8');
    return raw
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));
}

/** Does `.dockerignore` exclude this path, allowing for glob and trailing-slash forms? */
function excludes(lines, target) {
    const t = target.replace(/\/+$/, '');
    return lines.some((l) => {
        const n = l.replace(/^\.\//, '').replace(/\/+$/, '');
        return n === t || n === `${t}/**` || n === `**/${t}` || n === `${t}/*`;
    });
}

describe.each(IGNORE_FILES)('$label cannot carry the secrets', ({ url }) => {
    test.each(SECRETS)('excludes $path ($why)', async ({ path: p }) => {
        expect(excludes(await ignoreLines(url), p)).toBe(true);
    });

    test('everything the desktop packager calls a secret is also excluded here', async () => {
        // Derived, not restated. A new `!something-secret` in electron-builder.json
        // fails this until every ignore file agrees — which is the whole point.
        const builder = JSON.parse(await fs.readFile(BUILDER, 'utf8'));
        const lines = await ignoreLines(url);

        const packagerSecrets = (builder.files || [])
            .filter((f) => typeof f === 'string' && f.startsWith('!'))
            .map((f) => f.slice(1))
            .filter((f) => /key|secret|\.pem|credential|vault/i.test(f))
            .map((f) =>
                f
                    .replace(/^\*\*\//, '')
                    .replace(/\/\*\*\/\*$/, '')
                    .replace(/\/\*\*$/, ''),
            );

        expect(packagerSecrets.length).toBeGreaterThan(0);

        const missing = packagerSecrets.filter((p) => !excludes(lines, p) && !lines.includes(p));
        expect(missing).toEqual([]);
    });
});

describe('every Dockerfile in the repository has an ignore file that is checked', () => {
    test('no build context escapes IGNORE_FILES', async () => {
        // The gap this closes was not a missing rule, it was a missing FILE in the
        // list. A third Dockerfile added later would reopen it silently, so the
        // list is checked against the tree rather than maintained by memory.
        const root = new URL('../', import.meta.url);
        const dockerfiles = [];

        for (const dir of ['', 'build/']) {
            const entries = await fs.readdir(new URL(dir, root));
            for (const e of entries) {
                if (e === 'Dockerfile' || e.startsWith('Dockerfile.')) {
                    if (e.endsWith('.dockerignore')) continue;
                    dockerfiles.push(`${dir}${e}`);
                }
            }
        }

        expect(dockerfiles.length).toBeGreaterThan(0);

        // Each Dockerfile is governed either by its own <name>.dockerignore or by
        // the root one; whichever applies must be in IGNORE_FILES.
        const covered = IGNORE_FILES.map((f) => f.label);
        const uncovered = [];
        for (const df of dockerfiles) {
            const own = `${df}.dockerignore`;
            let hasOwn = true;
            try {
                await fs.access(new URL(`../${own}`, import.meta.url));
            } catch {
                hasOwn = false;
            }
            const governing = hasOwn ? own : '.dockerignore';
            if (!covered.includes(governing)) uncovered.push(`${df} -> ${governing}`);
        }
        expect(uncovered).toEqual([]);
    });
});

describe('the Dockerfile still depends on that list', () => {
    test('it copies the whole context, which is why .dockerignore is a control', async () => {
        // If this ever stops being `COPY . .` the reasoning above changes, and
        // whoever changes it should read this file rather than discover later
        // that the guard was protecting something that had moved.
        const dockerfile = await fs.readFile(DOCKERFILE, 'utf8');
        expect(dockerfile).toMatch(/^COPY \. \.$/m);
    });

    test('the runtime stage never gains a compiler', async () => {
        // The build toolchain belongs to the builder stage only. An image that can
        // build C is an image an attacker can build C in.
        const dockerfile = await fs.readFile(DOCKERFILE, 'utf8');
        const runnerAt = dockerfile.indexOf('AS runner');
        expect(runnerAt).toBeGreaterThan(-1);

        // Scanned over the WHOLE runtime stage rather than over a parsed
        // `apt-get install` argument list. The first version of this test tried to
        // parse the command and its `[^\n]*` ate the line-continuation backslash,
        // so a multi-line install never matched -- it passed happily with `g++`
        // added one line below `curl`. Found by mutation, which is the only reason
        // it is not still passing.
        //
        // A compiler has no business being NAMED anywhere in the runtime stage, so
        // the cruder check is also the correct one.
        const runtimeStage = dockerfile
            .slice(runnerAt)
            .split('\n')
            .filter((l) => !l.trim().startsWith('#'))
            .join('\n');

        for (const tool of ['g++', 'gcc', 'build-essential', 'python3']) {
            expect(runtimeStage).not.toContain(tool);
        }
    });

    test('it runs as a non-root user', async () => {
        const dockerfile = await fs.readFile(DOCKERFILE, 'utf8');
        expect(dockerfile).toMatch(/^USER node$/m);

        // And the writable directories are chowned. Created as root with USER
        // after them is a service that cannot open its own ledger.
        expect(dockerfile).toMatch(/chown -R node:node/);
    });
});
