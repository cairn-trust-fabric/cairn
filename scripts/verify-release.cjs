#!/usr/bin/env node
/**
 * verify-release.js
 * ------------------
 * Check a CAIRN download before you install it.
 *
 * This file is shipped BESIDE the installers so it can be run without installing
 * anything and without trusting the application. It has no dependencies: Node
 * and the four files in this directory are all it needs.
 *
 *   node verify-release.cjs
 *
 * ── WHAT A PASS MEANS, EXACTLY ─────────────────────────────────────────────
 *
 *   - Every installer matches the hash recorded when it was built, so nothing
 *     has been altered since.
 *   - The list of hashes was signed by the key that signed previous CAIRN
 *     releases, so this build came from the same source as the last one you
 *     verified.
 *
 * ── WHAT A PASS DOES NOT MEAN ──────────────────────────────────────────────
 *
 *   - It does not prove who holds that key. This is a self-published key, not a
 *     certificate from a certificate authority. Anyone can generate one.
 *   - It does not stop Windows SmartScreen warning you, or macOS Gatekeeper
 *     refusing the first launch. Those check for a CA certificate, which CAIRN
 *     does not yet have.
 *
 * The honest way to use it: compare the fingerprint this prints against the one
 * published somewhere independent of where you got the download. If they match
 * and they matched last time, you have continuity. That is the real guarantee on
 * offer, and it is worth having.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = __dirname;
const MANIFEST = path.join(DIR, 'SHA256SUMS.txt');
const SIGNATURE = path.join(DIR, 'SHA256SUMS.txt.sig');
const PUBKEY = path.join(DIR, 'release-pubkey.pem');

function fail(msg) {
    console.error(`\n  FAILED  ${msg}\n`);
    process.exit(1);
}

/**
 * Find the file a manifest row names, allowing for the download host renaming it.
 *
 * ── WHY THIS EXISTS (found 2026-08-16, on a published release) ───────────────
 * The manifest records the name the build produced: `CAIRN Trust Fabric Setup
 * 2.1.1.exe`. GitHub does not serve that name — it replaces spaces with dots in
 * release asset filenames, so the user downloads `CAIRN.Trust.Fabric.Setup.
 * 2.1.1.exe`. Nothing was wrong with either name. They simply were not the same
 * string, and this verifier resolved rows by exact filename.
 *
 * The result for a user who did everything correctly: both installers reported
 * "not downloaded", and then — because the `checked === 0` guard below is doing
 * its job — a hard failure saying none of the listed files were present. A
 * correct download, a correct manifest, a correct signature, and an error
 * message telling the user their download was incomplete.
 *
 * Renaming a file cannot change its hash, so matching a renamed candidate is
 * sound. But it is **disclosed**, never silent: the caller prints which name it
 * actually read. A verifier that quietly accepts a file the manifest did not
 * name is the same defect pointing the other way.
 *
 * ── DORMANT FROM 2.2.3, AND KEPT ANYWAY ─────────────────────────────────────
 * `electron-builder.json` now sets an explicit `artifactName` with hyphens, so
 * the build writes `CAIRN-Trust-Fabric-Setup-2.2.3.exe`, GitHub serves that
 * string unchanged, and one name is correct in the manifest, on disk and on the
 * download page. This branch will not fire for 2.2.3 or later.
 *
 * It is NOT deleted. Five published releases — 2.1.0 through 2.2.2 — carry
 * manifests written with spaces, and this script is the tool their download
 * pages tell users to run. Removing the tolerance would break verification of
 * every release already in the world in order to tidy a path that costs nothing.
 * Delete it when those releases are gone, not before.
 */
function resolveManifestRow(dir, name) {
    const exact = path.join(dir, name);
    if (fs.existsSync(exact)) return { file: exact, actualName: name, renamed: false };

    // GitHub's normalisation: whitespace runs become single dots.
    const hostNormalised = name.replace(/\s+/g, '.');
    if (hostNormalised !== name) {
        const candidate = path.join(dir, hostNormalised);
        if (fs.existsSync(candidate)) {
            return { file: candidate, actualName: hostNormalised, renamed: true };
        }
    }
    return null;
}

function main() {
    for (const [p, what] of [
        [MANIFEST, 'SHA256SUMS.txt'],
        [SIGNATURE, 'SHA256SUMS.txt.sig'],
        [PUBKEY, 'release-pubkey.pem'],
    ]) {
        if (!fs.existsSync(p)) {
            fail(`${what} is missing from this directory. Download it from the same place as the installer.`);
        }
    }

    const manifest = fs.readFileSync(MANIFEST);
    const signature = fs.readFileSync(SIGNATURE);
    const publicKey = crypto.createPublicKey(fs.readFileSync(PUBKEY, 'utf8'));

    const fingerprint = crypto
        .createHash('sha256')
        .update(publicKey.export({ type: 'spki', format: 'der' }))
        .digest('hex');

    console.log('\nCAIRN release verification\n');
    console.log(`  Signing key fingerprint\n    ${fingerprint}\n`);

    // 1 — the signature over the manifest.
    if (!crypto.verify(null, manifest, publicKey, signature)) {
        fail(
            'The signature over SHA256SUMS.txt is not valid for this public key.\n' +
                '          Either the file list was altered after signing, or this public key is not the one\n' +
                '          that signed it. Do not install these files.',
        );
    }
    console.log('  Signature over the file list           OK');

    // 2 — every file the manifest names.
    const rows = manifest
        .toString('utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
            const m = /^([0-9a-f]{64})\s+(.+)$/.exec(l);
            if (!m) fail(`SHA256SUMS.txt has a line this verifier cannot read: "${l.slice(0, 60)}"`);
            return { hash: m[1], name: m[2] };
        });

    if (rows.length === 0) fail('SHA256SUMS.txt lists no files, so there is nothing to verify.');

    let checked = 0;
    let missing = 0;
    let renamed = 0;
    for (const row of rows) {
        const found = resolveManifestRow(DIR, row.name);
        if (!found) {
            // Not a failure: a user may have downloaded only the installer they
            // need. Reported so the count is honest rather than looking complete.
            console.log(`  ${row.name.padEnd(38)} not downloaded`);
            missing++;
            continue;
        }
        const actual = crypto.createHash('sha256').update(fs.readFileSync(found.file)).digest('hex');
        if (actual !== row.hash) {
            fail(
                `${found.actualName} does not match its recorded hash.\n` +
                    `          expected  ${row.hash}\n` +
                    `          actual    ${actual}\n` +
                    `          This file has changed since it was built. Do not install it.`,
            );
        }
        // The name read is stated whenever it differs from the name recorded, so
        // the user can see exactly which file was checked.
        console.log(`  ${row.name.padEnd(38)} OK${found.renamed ? `  (read as ${found.actualName})` : ''}`);
        if (found.renamed) renamed++;
        checked++;
    }

    if (checked === 0) {
        fail(
            'None of the files listed in SHA256SUMS.txt are present here, so nothing was actually checked.\n' +
                '          Put this script in the same folder as the installer you downloaded and run it again.',
        );
    }

    console.log(`\n  PASSED  ${checked} file(s) verified${missing ? `, ${missing} not present` : ''}.\n`);
    if (renamed) {
        console.log('  Some files were read under the name the download host serves them as, which differs');
        console.log('  from the name recorded at build time. Renaming cannot change a hash, so the check');
        console.log('  above is unaffected — the name actually read is shown beside each file.\n');
    }
    console.log('  This proves the files have not changed since they were built, and that the same key');
    console.log('  signed them as signed previous releases. It does not prove who holds that key, and it');
    console.log('  will not stop Windows SmartScreen warning you — CAIRN is not yet code-signed by a');
    console.log('  certificate authority. Compare the fingerprint above against the one published in the');
    console.log('  CAIRN repository before trusting a first download.\n');
}

main();
