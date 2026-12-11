#!/usr/bin/env node
/**
 * scripts/release-sign.js
 * ------------------------
 * Sign the release manifest with CAIRN's own Ed25519 release key.
 *
 * ─── WHAT THIS IS, AND WHAT IT IS NOT ───────────────────────────────────────
 *
 * It is NOT a substitute for code signing. A certificate from a CA binds a
 * binary to a legally identified publisher, and Windows and macOS check it
 * before the user sees anything. This does none of that: SmartScreen will still
 * warn, Gatekeeper will still refuse the first launch, and nothing here changes
 * that. Saying otherwise would be the exact over-claim this product exists to
 * refuse.
 *
 * What it does provide, and it is not nothing:
 *
 *   1. **Tamper evidence.** A modified installer fails hash verification. That
 *      covers a corrupted download, a mirror that altered the file, and storage
 *      that rotted.
 *   2. **Continuity of publisher.** Every release is signed by the same key, and
 *      the public key is committed to the repository. Someone who verified
 *      release N can tell that release N+1 came from whoever published N. That
 *      is trust-on-first-use — the same model as SSH host keys — and it is the
 *      strongest claim available without paying a CA.
 *   3. **Independent verification.** `scripts/verify-release.cjs` needs only
 *      Node and the public key. A user does not have to run CAIRN, or trust it,
 *      to check what they downloaded.
 *
 * The honest summary, which is what `dist/RELEASE.md` prints: this proves the
 * file has not changed since it was built, and that the same key built it as
 * last time. It does not prove who holds the key.
 *
 * ─── KEY HANDLING ──────────────────────────────────────────────────────────
 *
 * The private key is generated OUTSIDE the repository and this script refuses to
 * write it anywhere inside one. It is never printed, never logged, and never
 * passed as an argument — handover §2 denies `secret_like` at every boundary
 * including local, and a key in an argv is readable by any user on the box
 * through Win32_Process.
 *
 * It is a SEPARATE key from the licence issuer key. Reusing that one would mean
 * a single compromise forges both licences and releases, and it would tie the
 * ability to publish to the ability to license.
 *
 * Usage:
 *   node scripts/release-sign.js --init     generate the key (once, ever)
 *   node scripts/release-sign.js            sign dist/SHA256SUMS.txt
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import os from 'os';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const PUBKEY_PATH = path.join(ROOT, 'build', 'release-pubkey.pem');

/**
 * Where the private key lives.
 *
 * Default is outside the repository and outside the vault, because the vault is
 * shipped with the app in development and an operator's backup script should not
 * be able to carry the publishing key off the machine by accident.
 */
function privateKeyPath() {
    if (process.env.CAIRN_RELEASE_KEY) return process.env.CAIRN_RELEASE_KEY;
    return path.join(os.homedir(), '.cairn', 'release-signing-key.pem');
}

/** Refuse to put a private key anywhere a commit could pick it up. */
function assertOutsideRepo(p) {
    const resolved = path.resolve(p);
    if (resolved.startsWith(path.resolve(ROOT) + path.sep)) {
        throw new Error(
            `Refusing to write the release private key to ${resolved}: it is inside the repository. ` +
                `Set CAIRN_RELEASE_KEY to a path outside it. A signing key that can be committed will be.`,
        );
    }
}

async function init() {
    const keyPath = privateKeyPath();
    assertOutsideRepo(keyPath);

    try {
        await fs.access(keyPath);
        console.error(
            `A release key already exists at ${keyPath}.\n` +
                `Refusing to overwrite it — every previously published release was signed with it, and ` +
                `replacing it silently would break continuity for everyone who has already verified a download.\n` +
                `If you genuinely intend to rotate, move the old key aside deliberately and publish the change.`,
        );
        process.exitCode = 1;
        return;
    } catch {
        /* absent, which is what we want */
    }

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

    await fs.mkdir(path.dirname(keyPath), { recursive: true });
    await fs.writeFile(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
        encoding: 'utf8',
        mode: 0o600,
    });

    await fs.mkdir(path.dirname(PUBKEY_PATH), { recursive: true });
    await fs.writeFile(PUBKEY_PATH, publicKey.export({ type: 'spki', format: 'pem' }), 'utf8');

    const fingerprint = crypto
        .createHash('sha256')
        .update(publicKey.export({ type: 'spki', format: 'der' }))
        .digest('hex');

    console.log(`Release key generated.\n`);
    console.log(`  private  ${keyPath}   (mode 600, never commit this)`);
    console.log(`  public   ${path.relative(ROOT, PUBKEY_PATH)}   (commit this)`);
    console.log(`\n  fingerprint  ${fingerprint}`);
    console.log(
        `\nPublish the fingerprint somewhere durable and separate from the download — a repository\n` +
            `README, a pinned post, a DNS TXT record. A public key served from the same page as the\n` +
            `installer is only as trustworthy as that page, and saying so is the point of it.`,
    );
    console.log(`\nBack the private key up now. Losing it ends continuity; leaking it ends the guarantee.`);
}

async function sign() {
    const keyPath = privateKeyPath();
    let pem;
    try {
        pem = await fs.readFile(keyPath, 'utf8');
    } catch {
        console.error(
            `No release key at ${keyPath}.\n` +
                `Run \`node scripts/release-sign.js --init\` once, or set CAIRN_RELEASE_KEY to an existing key.`,
        );
        process.exitCode = 1;
        return;
    }

    const manifestPath = path.join(DIST, 'SHA256SUMS.txt');
    let manifest;
    try {
        manifest = await fs.readFile(manifestPath);
    } catch {
        console.error(`No dist/SHA256SUMS.txt. Run \`npm run release:hashes\` first.`);
        process.exitCode = 1;
        return;
    }

    const privateKey = crypto.createPrivateKey(pem);
    // Ed25519 signs the message directly — no separate digest step, and passing
    // an algorithm name here is an error rather than an option.
    const signature = crypto.sign(null, manifest, privateKey);

    await fs.writeFile(path.join(DIST, 'SHA256SUMS.txt.sig'), signature);

    // The public key travels with the release as well as living in the repo, so
    // a user who downloaded a zip has everything the verifier needs. It is not
    // the trust anchor — the committed copy and the published fingerprint are.
    await fs.copyFile(PUBKEY_PATH, path.join(DIST, 'release-pubkey.pem'));
    // `.cjs`, not `.js`. The verifier is CommonJS, and a `.js` file inherits its
    // module system from the nearest package.json — which is this repo's, where
    // `"type": "module"` makes `require` a ReferenceError. A user who unzipped
    // the release somewhere without a package.json would have been fine, so this
    // would have failed only for us and only sometimes. The extension removes the
    // question.
    await fs.copyFile(
        path.join(ROOT, 'scripts', 'verify-release.cjs'),
        path.join(DIST, 'verify-release.cjs'),
    );

    // ── THE EVALUATION PROBE, FROM 2.10.5 ───────────────────────────────────
    // `docs/EVALUATE.md` describes a two-minute evaluation and, until
    // 2026-09-18, opened with `docker compose up` / `npm ci` — both of which need
    // a source checkout NOBODY OUTSIDE THIS PROJECT HAS. The register says so
    // itself in the "source can be read by anyone who downloads CAIRN" row. So
    // the page could not be followed by the reader it was written for.
    //
    // The script imports nothing and is 238 lines, so the fix is to ship it.
    // `.mjs` for the same reason the verifier is `.cjs`: the extension decides
    // the module system rather than inheriting it from whatever package.json
    // happens to be above wherever the user unzipped the release.
    await fs.copyFile(path.join(ROOT, 'scripts', 'evaluate.mjs'), path.join(DIST, 'evaluate.mjs'));

    const pub = crypto.createPublicKey(pem);
    const fingerprint = crypto
        .createHash('sha256')
        .update(pub.export({ type: 'spki', format: 'der' }))
        .digest('hex');

    console.log('Signed dist/SHA256SUMS.txt');
    console.log(`  signature    dist/SHA256SUMS.txt.sig  (${signature.length} bytes)`);
    console.log(`  public key   dist/release-pubkey.pem`);
    console.log(`  verifier     dist/verify-release.cjs`);
    console.log(`  probe        dist/evaluate.mjs`);
    console.log(`  fingerprint  ${fingerprint}`);
}

const arg = process.argv[2];
const run = arg === '--init' ? init : sign;
run().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
});
