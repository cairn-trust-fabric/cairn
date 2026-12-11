#!/usr/bin/env node
/**
 * scripts/release-hashes.js
 * --------------------------
 * Publish SHA-256 hashes for every installer in dist/.
 *
 * WHY THIS EXISTS
 * `electron-builder.json` carries `"sign": null` and `notarize: false`, so the
 * installers are unsigned. Windows SmartScreen will warn on every download of a
 * product whose entire proposition is that it does not overstate what it
 * verified.
 *
 * Signing is the real fix and is an operator decision — it needs a certificate,
 * which is a purchase. Until that lands, the honest position is the one ADR-0006
 * describes everywhere else in this codebase: state the limitation plainly and
 * give the user what verification IS available, rather than staying quiet and
 * hoping they do not notice the warning.
 *
 * A hash the user can check does not stop a determined attacker who also controls
 * the download page. It does let someone confirm the file they received is the
 * file that was built, and it is strictly more than nothing. `RELEASE.md` says
 * exactly that rather than implying it is equivalent to a signature.
 *
 * Run after `npm run build:win`. Writes dist/SHA256SUMS.txt and dist/RELEASE.md.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { VERSION, GIT_SHA, BUILT_FROM_DIRTY_TREE } from '../src/version.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const INSTALLER = /\.(exe|msi|dmg|pkg|AppImage|deb)$/i;

async function sha256(file) {
    const buf = await fs.readFile(file);
    return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * The build identity baked INTO a packaged app, read out of its asar.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 * This file writes `Built from commit X` into `dist/RELEASE.md`, and it takes X
 * from `src/version.js` **as it stands right now** — not from the artefacts it is
 * hashing. Those are different things the moment anything is committed between
 * the build and the hash run, which is exactly what happened while preparing
 * 2.5.1: two defects were fixed after building, `version:stamp` moved the
 * recorded sha forward, and `RELEASE.md` would have announced a commit that no
 * shipped binary contained.
 *
 * That is the same defect `check-version.js` check 5 exists to stop, displaced
 * one layer outward — the guard was on the build and not on the publish. A
 * provenance field nothing verifies is a provenance field that will be wrong.
 *
 * Returns null when there is no unpacked build to read, which is reported as a
 * refusal rather than passed over: hashing artefacts whose identity cannot be
 * confirmed is the thing being prevented.
 */
async function packagedIdentity(unpackedDir) {
    const asarPath = path.join(DIST, unpackedDir, 'resources', 'app.asar');
    let buf;
    try {
        buf = await fs.readFile(asarPath);
    } catch {
        return null;
    }
    // asar: 16-byte pickle preamble, then a JSON header of the declared length.
    const headerSize = buf.readUInt32LE(12);
    const header = JSON.parse(buf.subarray(16, 16 + headerSize).toString('utf8'));
    const entry = header.files?.src?.files?.['version.js'];
    if (!entry) return null;

    const base = 16 + headerSize;
    const body = buf
        .subarray(base + Number(entry.offset), base + Number(entry.offset) + entry.size)
        .toString('utf8');
    return {
        version: (/export const VERSION = '([^']+)'/.exec(body) || [])[1] ?? null,
        gitSha: (/export const GIT_SHA = (?:'([^']+)'|null)/.exec(body) || [])[1] ?? null,
    };
}

/**
 * Refuse to publish a manifest whose stated provenance the artefacts contradict.
 */
async function assertArtefactsMatchTree(names) {
    const problems = [];
    const confirmed = [];

    /** Windows: `dist/win-unpacked` IS produced by `build:win` on this machine. */
    const win = await packagedIdentity('win-unpacked');
    if (win) confirmed.push(['Windows', win]);

    // Linux: NOT `linux-unpacked`. The containerised build runs electron-builder
    // inside Docker and copies only the finished packages out, so a
    // `linux-unpacked` on the host is a leftover from an earlier native build.
    // Reading it describes that build, not this one — and it did, while preparing
    // 2.5.1, where a 2.5.0 tree sat beside 2.5.1 packages. `build-linux.mjs`
    // writes what the container actually built instead.
    try {
        const raw = await fs.readFile(path.join(DIST, 'linux-build-identity.json'), 'utf8');
        confirmed.push(['Linux', JSON.parse(raw)]);
    } catch {
        /* Linux was not built this run — handled below, by name, not by silence */
    }

    for (const [platform, id] of confirmed) {
        if (id.version !== VERSION) {
            problems.push(
                `The ${platform} build contains version ${id.version}, but this tree is ${VERSION}.`,
            );
        }
        if (id.gitSha !== GIT_SHA) {
            problems.push(
                `The ${platform} build came from commit ${id.gitSha ?? 'null'}, but src/version.js now ` +
                    `records ${GIT_SHA ?? 'null'}. RELEASE.md would announce a commit no shipped binary ` +
                    `contains. Rebuild — do not hash these.`,
            );
        }
    }

    // Every installer about to be hashed must belong to a platform whose identity
    // was actually read. Hashing an artefact whose provenance is unknown, and then
    // SIGNING the manifest, is the failure this whole function exists to prevent.
    const linuxPresent = names.some((n) => /\.(AppImage|deb)$/i.test(n));
    const winPresent = names.some((n) => /\.exe$/i.test(n));
    const have = new Set(confirmed.map(([p]) => p));
    if (winPresent && !have.has('Windows')) {
        problems.push(
            'A Windows installer is present but dist/win-unpacked is not, so its build identity could not be read.',
        );
    }
    if (linuxPresent && !have.has('Linux')) {
        problems.push(
            'Linux packages are present but dist/linux-build-identity.json is not, so their build identity ' +
                'could not be read. Re-run `npm run build:linux:docker`.',
        );
    }

    if (problems.length) {
        console.error('Refusing to hash: the artefacts do not demonstrably come from this tree.\n');
        for (const p of problems) console.error(`  - ${p}`);
        console.error('');
        return false;
    }

    for (const [platform, id] of confirmed) {
        console.log(`  provenance  ${platform}: ${id.version} (${id.gitSha}) — matches the tree`);
    }
    return true;
}

async function main() {
    let names;
    try {
        names = (await fs.readdir(DIST)).filter((n) => INSTALLER.test(n));
    } catch {
        console.error('dist/ does not exist. Run a build first.');
        process.exitCode = 1;
        return;
    }

    if (names.length === 0) {
        // Not an empty list rendered as success. Nothing to hash means nothing was
        // built, and reporting that as "done" is the failure-shaped-as-success
        // pattern this codebase is organised against.
        console.error('No installers found in dist/. Nothing was hashed.');
        process.exitCode = 1;
        return;
    }

    // Before anything is hashed or signed: do these artefacts actually come from
    // the tree this manifest is about to claim they come from?
    if (!(await assertArtefactsMatchTree(names))) {
        process.exitCode = 1;
        return;
    }

    const rows = [];
    for (const name of names.sort()) {
        const full = path.join(DIST, name);
        const { size } = await fs.stat(full);
        rows.push({ name, hash: await sha256(full), sizeMB: (size / 1_000_000).toFixed(1) });
    }

    await fs.writeFile(
        path.join(DIST, 'SHA256SUMS.txt'),
        rows.map((r) => `${r.hash}  ${r.name}`).join('\n') + '\n',
        'utf8',
    );

    const dirtyNote = BUILT_FROM_DIRTY_TREE
        ? '\n> This build was produced from a working tree with uncommitted changes, so it cannot be tied to a single commit.\n'
        : '';

    const md = `# CAIRN Trust Fabric ${VERSION}

${GIT_SHA ? `Built from commit \`${GIT_SHA}\`.` : 'No commit was recorded for this build.'}
${dirtyNote}
## Windows will warn you about this download

It will say **"Windows protected your PC"**. macOS will refuse the first launch.

That is expected, and you should know why before you decide what to do about it.
Those checks look for a code-signing certificate issued by a certificate
authority. CAIRN does not have one yet — it is a recurring cost that has not been
taken on. The warning means "this publisher has not paid for an identity check",
not "this file is dangerous", and the two are easy to confuse because the wording
does not distinguish them.

We are not asking you to take that on trust. Verify the download instead.

## Verify the download

Everything you need is in this directory. You do not need to install CAIRN, or
trust it, to run the check — the verifier is a single dependency-free script.

    node verify-release.cjs

It checks two things:

1. **Every file matches the hash recorded when it was built.** Nothing has been
   altered since — not by a bad download, not by a mirror, not by disk rot.
2. **The list of hashes carries a valid signature** from the key that signed
   previous CAIRN releases.

**What that proves:** the files are unchanged, and this build came from the same
source as the last release you verified. That is trust-on-first-use, the same
model as an SSH host key.

**What it does not prove:** who holds the signing key. This is a self-published
Ed25519 key, not a CA certificate — anyone can generate one. Before trusting a
*first* download, compare the fingerprint the verifier prints against the one
published in the CAIRN repository, which is somewhere the download page cannot
change.

If you would rather check by hand:

| File | Size | SHA-256 |
| --- | --- | --- |
${rows.map((r) => `| \`${r.name}\` | ${r.sizeMB} MB | \`${r.hash}\` |`).join('\n')}

Windows (PowerShell):

    Get-FileHash -Algorithm SHA256 '<file>'

macOS or Linux:

    shasum -a 256 '<file>'

## Updating

There is no automatic update in this release, deliberately. An updater that
installs unsigned code without a certificate to check is a worse problem than not
having an updater, so it is sequenced behind code signing. To update, download
again and re-run the verifier.

## What changed

See the release notes on the download page:
https://github.com/cairn-trust-fabric/cairn/releases/tag/${VERSION}

(This pointed at \`CHANGELOG.md\` until 2.1.1. That file is in the source
repository — it is not in this download and not in the public repository, so the
instruction named something the reader could not reach.)
`;

    await fs.writeFile(path.join(DIST, 'RELEASE.md'), md, 'utf8');

    console.log(`Hashed ${rows.length} installer(s) for ${VERSION}:`);
    for (const r of rows) console.log(`  ${r.name}  ${r.hash.slice(0, 16)}…  ${r.sizeMB} MB`);
    console.log('\nWrote dist/SHA256SUMS.txt and dist/RELEASE.md');
    if (BUILT_FROM_DIRTY_TREE) {
        console.log(
            '\nNote: built from a dirty tree. Commit before publishing if the hashes are to mean anything.',
        );
    }
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
