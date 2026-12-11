#!/usr/bin/env node
/**
 * scripts/build-linux.mjs
 * ------------------------
 * Build the Linux desktop packages (AppImage, deb) in a container, and copy them
 * out to `dist/`.
 *
 *     npm run build:linux:docker
 *
 * ── WHY NOT `npm run build:linux` ───────────────────────────────────────────
 * On Windows that target reaches `dist/linux-unpacked` and then fails:
 *
 *     symlink ...\__appImage-x64\cairn-trust-fabric.png:
 *     A required privilege is not held by the client.
 *
 * AppImage builds a Linux icon theme, which needs symlinks, and Windows refuses
 * to create one without elevation or Developer Mode. Turning either on is a
 * change to the developer's machine, not to this project.
 *
 * `build:linux` is still correct ON a Linux host and is left alone. This is the
 * cross-build path, and it is the same answer R5a arrived at for the headless
 * service: if the target is Linux, build it on Linux.
 *
 * ── WHY IT DOES NOT MOUNT THE REPO ──────────────────────────────────────────
 * A bind mount would run a Linux `npm ci` over the host's `node_modules` and
 * replace win32 native builds with linux-x64 ones, breaking the developer's
 * environment on the way to producing a Linux package. The container copies.
 *
 * ── WHAT IT DOES NOT DO ─────────────────────────────────────────────────────
 * It does not sign anything. There is no CA certificate for this project on any
 * platform, and `docs/CLAIMS.md` says so. A Linux package is not signed by
 * default and this changes nothing about that.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE = 'cairn-linux-build:local';
const CONTAINER = `cairn-linux-extract-${process.pid}`;
const DIST = path.join(ROOT, 'dist');

/** Run a command, streaming its output. Rejects on a non-zero exit. */
function run(cmd, args, { quiet = false } = {}) {
    return new Promise((resolve, reject) => {
        const p = spawn(cmd, args, {
            cwd: ROOT,
            stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
            shell: false,
        });
        let out = '';
        if (quiet) {
            p.stdout.on('data', (d) => (out += d));
            p.stderr.on('data', (d) => (out += d));
        }
        p.on('error', reject);
        p.on('close', (code) =>
            code === 0
                ? resolve(out)
                : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}${out ? `\n${out}` : ''}`)),
        );
    });
}

async function dockerAvailable() {
    try {
        await run('docker', ['info', '--format', '{{.ServerVersion}}'], { quiet: true });
        return true;
    } catch {
        return false;
    }
}

async function main() {
    if (process.platform === 'linux') {
        console.log('[LINUX BUILD] This is already a Linux host — use `npm run build:linux`.');
        console.log('              Building in a container from Linux only adds a copy.');
        process.exitCode = 1;
        return;
    }

    if (!(await dockerAvailable())) {
        // ADR-0006: say what to do, and say it truthfully for this platform.
        console.error('[LINUX BUILD] No Docker daemon is reachable, so nothing can be built.');
        console.error(
            process.platform === 'win32' || process.platform === 'darwin'
                ? '              Start Docker Desktop and retry.'
                : '              Start the Docker daemon (systemctl start docker) and retry.',
        );
        process.exitCode = 1;
        return;
    }

    console.log('[LINUX BUILD] Building the image. First run downloads Electron for linux-x64.');
    await run('docker', ['build', '-f', 'build/Dockerfile.linux', '-t', IMAGE, '.']);

    console.log('[LINUX BUILD] Extracting artefacts...');
    await fs.mkdir(DIST, { recursive: true });

    await run('docker', ['create', '--name', CONTAINER, IMAGE], { quiet: true });
    try {
        // List what the build actually produced rather than assuming the names.
        // The version is in every filename, so hardcoding them here would be a
        // second place that has to be told about a release.
        const listing = await run('docker', ['run', '--rm', IMAGE, 'sh', '-c', 'ls -1 /app/dist'], {
            quiet: true,
        });

        const artefacts = listing
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => /\.(AppImage|deb)$/i.test(l));

        if (artefacts.length === 0) {
            throw new Error('The build produced no .AppImage or .deb. Nothing was copied.');
        }

        for (const name of artefacts) {
            await run('docker', ['cp', `${CONTAINER}:/app/dist/${name}`, path.join(DIST, name)], {
                quiet: true,
            });
            const { size } = await fs.stat(path.join(DIST, name));
            console.log(`             dist/${name}  ${(size / 1024 ** 2).toFixed(1)} MB`);
        }

        // ── PROVENANCE, READ FROM INSIDE THE CONTAINER ──────────────────────
        // `dist/linux-unpacked` is NOT refreshed by this build: electron-builder
        // runs in the container, and only the finished packages are copied out.
        // A `linux-unpacked` on the host is therefore a leftover from some
        // earlier native `npm run build:linux`, and reading it tells you about
        // that build rather than this one.
        //
        // It nearly did. While preparing 2.5.1 the host still held a
        // `linux-unpacked` from 2026-08-22 containing 2.5.0, and the provenance
        // guard in `release-hashes.js` read it as if it described the packages
        // sitting beside it. A stale artefact tree is worse than an absent one,
        // for the same reason a stale manifest is worse than a missing one: it
        // answers the question confidently and wrongly.
        //
        // So the container reports what it actually built, and `clean.js` deletes
        // the unpacked trees so there is nothing to misread.
        const identity = await run(
            'docker',
            [
                'run',
                '--rm',
                IMAGE,
                'node',
                '-e',
                'import("/app/src/version.js").then(v=>console.log(JSON.stringify({version:v.VERSION,gitSha:v.GIT_SHA,dirty:v.BUILT_FROM_DIRTY_TREE})))',
            ],
            { quiet: true },
        );
        const parsed = JSON.parse(identity.trim());
        await fs.writeFile(
            path.join(DIST, 'linux-build-identity.json'),
            JSON.stringify({ ...parsed, artefacts, builtAt: new Date().toISOString() }, null, 2),
            'utf8',
        );
        console.log(`[LINUX BUILD] identity  ${parsed.version} (${parsed.gitSha}${parsed.dirty ? '+' : ''})`);

        console.log(`[LINUX BUILD] ${artefacts.length} artefact(s) in dist/.`);
        console.log('[LINUX BUILD] NOT signed — there is no CA certificate for this project.');
    } finally {
        await run('docker', ['rm', '-f', CONTAINER], { quiet: true }).catch(() => {});
    }
}

main().catch((e) => {
    console.error(`[LINUX BUILD] ${e.message}`);
    process.exitCode = 1;
});
