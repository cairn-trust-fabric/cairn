import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

import { execSync } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distDir = path.resolve(__dirname, '..', 'dist');

/**
 * Refuse to clean while CAIRN is running, rather than closing it.
 *
 * This used to `taskkill /f` every "CAIRN Trust Fabric.exe" without a word. The
 * login entry of a build started from dist/ points into dist/, so the process it
 * closed on 2026-12-29 was the operator's own CAIRN, in use, during a release.
 */
function refuseIfRunning() {
    if (process.platform !== 'win32') return;
    const list = execSync('tasklist /fi "imagename eq CAIRN Trust Fabric.exe" /fo csv /nh').toString();
    if (!list.includes('CAIRN Trust Fabric.exe')) return;
    console.error(
        '[CLEAN] REFUSED: CAIRN is running on this machine, and cleaning dist/ could break it.\n' +
            '        Quit it from its tray icon, then build again. Nothing was removed.',
    );
    process.exit(1);
}

async function cleanDist() {
    refuseIfRunning();
    try {
        if (process.platform === 'win32') {
            try {
                execSync('taskkill /f /im "CAIRN Trust Fabric Setup 2.0.0.exe"', { stdio: 'ignore' });
            } catch {}
            try {
                execSync('taskkill /f /im app-builder.exe', { stdio: 'ignore' });
            } catch {}
        }
        // ── THE MANIFEST MUST NOT OUTLIVE THE BINARIES IT DESCRIBES ──────────
        // This removed the installers and left `SHA256SUMS.txt`, its signature
        // and `RELEASE.md` behind. After the 2.2.3 build, dist/ held two 2.2.3
        // installers beside a SIGNED manifest naming
        // `CAIRN Trust Fabric Setup 2.2.2.exe` — a correctly signed statement
        // about files that were no longer there, sitting next to files it did
        // not describe.
        //
        // Nothing would have caught it downstream: `release-hashes` overwrites
        // the manifest, so the stale one is only dangerous in the window between
        // a build and a hash run — which is exactly the window in which someone
        // uploads "everything in dist/", the sentence §18 records as the cause of
        // all three assets that should never have shipped.
        //
        // A missing manifest is a visible absence. A stale one is a §1 defect
        // with a valid signature on it.
        const STALE_RELEASE_METADATA = new Set([
            'SHA256SUMS.txt',
            'SHA256SUMS.txt.sig',
            'RELEASE.md',
            'latest.yml',
        ]);

        // The unpacked application trees. `build:win` rewrites win-unpacked, but
        // NOTHING rewrites linux-unpacked -- build:linux:docker runs
        // electron-builder inside a container and copies only the finished
        // packages out. A linux-unpacked left on the host from an earlier native
        // build sits there indefinitely describing a version that is no longer
        // here, and release-hashes.js read exactly that while preparing 2.5.1.
        //
        // Also removed: linux-build-identity.json, which build-linux.mjs writes
        // to say what the container actually built. Keeping a stale one would
        // reintroduce the same defect in the file added to fix it.
        const STALE_TREES = ['win-unpacked', 'linux-unpacked', '__appImage-x64'];
        for (const tree of STALE_TREES) {
            await fs.rm(path.join(distDir, tree), { recursive: true, force: true }).catch(() => {});
        }
        await fs.rm(path.join(distDir, 'linux-build-identity.json'), { force: true }).catch(() => {});

        const files = await fs.readdir(distDir);
        for (const file of files) {
            // Remove legacy branded installers, stale blockmaps, temp folders, and existing exe/msi target files
            //
            // ── .AppImage AND .deb ADDED 2026-08-23 ─────────────────────────
            // They were not in this list, and `npm run build:linux:docker` does
            // not clean `dist/` either — so a Linux package from an EARLIER
            // version sits beside the current one indefinitely. Observed while
            // preparing 2.5.1: `clean.js` removed `CAIRN-Trust-Fabric-Setup-2.5.0.exe`
            // and left `cairn-trust-fabric_2.5.0_amd64.deb` and the 2.5.0
            // AppImage in place, so `dist/` held two versions of two Linux
            // artefacts under different names.
            //
            // That matters now in a way it did not before: until this release the
            // Linux packages were never uploaded, so a stale one was clutter.
            // They are on the upload list from 2.5.1, and "upload everything in
            // dist/" is the sentence §18 records as the cause of all three assets
            // that should never have shipped. `release-hashes.js` would also have
            // hashed and SIGNED the stale one into the manifest.
            if (
                file.includes('CAIRN Enterprise AI') ||
                file.startsWith('__msi') ||
                file.endsWith('.blockmap') ||
                file.endsWith('.exe') ||
                file.endsWith('.msi') ||
                file.endsWith('.AppImage') ||
                file.endsWith('.deb') ||
                STALE_RELEASE_METADATA.has(file)
            ) {
                const fullPath = path.join(distDir, file);
                let removed = false;
                for (let attempt = 1; attempt <= 10; attempt++) {
                    try {
                        await fs.rm(fullPath, { recursive: true, force: true });
                        removed = true;
                        console.log(`[CLEAN] Removed previous build artifact: ${file}`);
                        break;
                    } catch (e) {
                        await new Promise((r) => setTimeout(r, 300));
                    }
                }
                if (!removed) {
                    console.warn(
                        `[CLEAN] Warning: ${file} locked by background process, proceeding with build.`,
                    );
                }
            }
        }
    } catch (err) {
        if (err.code !== 'ENOENT') {
            console.warn('[CLEAN] Warning during dist cleanup:', err.message);
        }
    }
}

cleanDist();
