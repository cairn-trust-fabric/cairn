/**
 * src/updates/releaseCheck.js
 * ---------------------------
 * Is a newer CAIRN published, and did the same key sign it?
 *
 * ── WHAT THIS IS, AND EMPHATICALLY WHAT IT IS NOT ───────────────────────────
 * A NOTIFIER. It reads a signed manifest, compares a version, and returns a
 * result for something else to render. It does not download an installer, it
 * does not execute anything, and it must never learn how.
 *
 * That is a decision, not a missing feature. `docs/RELEASE-CHECKLIST.md` records
 * the reason and it still holds: an updater running with
 * `verifyUpdateCodeSignature: false` — which is CAIRN's setting, because there is
 * no code-signing certificate — is a mechanism for silently installing unsigned
 * code. Building one would create the most attractive attack surface in the
 * product. Revisit if a certificate is ever bought; not before, and not because
 * it would be convenient.
 *
 * ── WHY THIS IS CHEAP, WHICH IS THE ONLY REASON IT EXISTS ───────────────────
 * The hard part was already built. Every release publishes `SHA256SUMS.txt` and
 * `SHA256SUMS.txt.sig`, signed with CAIRN's Ed25519 release key, and
 * `docs/RELEASE-CHECKLIST.md` calls them "not optional attachments". So the
 * notice itself can be signature-verified even though the installer is not
 * CA-signed — which makes it MORE trustworthy than a typical updater's, not less.
 *
 * ── THE PUBLIC KEY IS COMPILED IN, NOT FETCHED ──────────────────────────────
 * A key fetched alongside the manifest verifies nothing: whoever served the
 * manifest served the key that matches it. The key below is the same bytes as
 * `build/release-pubkey.pem`, embedded because `build/` is `buildResources` and
 * is NOT in electron-builder's `files` list — so the PEM does not ship inside the
 * application at all. Embedding also means it cannot be replaced by dropping a
 * file next to the installed app.
 *
 * The duplication is real and is prevented by `tests/release_check.test.js`,
 * which reads the PEM off disk and asserts the two are identical.
 */

import crypto from 'node:crypto';
import { VERSION } from '../version.js';

/**
 * The release key. Public by definition — this is the verifying half, and the
 * private half has never been inside this repository (see scripts/release-sign.js).
 */
export const RELEASE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAf5o3xvmAQnJ+k6WYFKzZ7d3BzJ/OqPzHJoXtlO9F2sM=
-----END PUBLIC KEY-----
`;

/** The one host this module will ever contact. */
export const RELEASE_API = 'https://api.github.com/repos/cairn-trust-fabric/cairn/releases/latest';
export const RELEASE_HOST = 'api.github.com';

/** Named so a caller can render each without matching on prose. */
export const UPDATE_STATE = {
    /** The check is switched off. The DEFAULT — see `isEnabled`. */
    DISABLED: 'disabled',
    /** Running the newest published release. */
    CURRENT: 'current',
    /** Newer release, signature verified. The only state that is an invitation. */
    AVAILABLE: 'available',
    /** Could not reach the feed. Offline is a supported configuration, not a fault. */
    UNREACHABLE: 'unreachable',
    /** Reached it, and the manifest is not signed by CAIRN's key. A WARNING. */
    UNVERIFIED: 'unverified',
};

/**
 * Compare two semantic versions.
 *
 * Returns >0 when `a` is newer, <0 when older, 0 when equal. Deliberately not a
 * string comparison: '2.10.0' < '2.9.0' lexically, and that is the bug every
 * hand-rolled version check ships with once.
 *
 * A pre-release suffix ('2.5.0-rc1') sorts BELOW its release, which is the
 * conventional reading and the safe direction — it can only ever suppress a
 * notification, never invent one.
 */
export function compareVersions(a, b) {
    const parse = (v) => {
        const [core, pre] = String(v || '')
            .trim()
            .replace(/^v/i, '')
            .split('-', 2);
        const nums = core.split('.').map((n) => parseInt(n, 10));
        return {
            parts: [nums[0] || 0, nums[1] || 0, nums[2] || 0],
            pre: pre || null,
        };
    };

    const x = parse(a);
    const y = parse(b);
    for (let i = 0; i < 3; i++) {
        if (x.parts[i] !== y.parts[i]) return x.parts[i] - y.parts[i];
    }
    if (x.pre === y.pre) return 0;
    if (x.pre === null) return 1; // a release outranks its own pre-release
    if (y.pre === null) return -1;
    return x.pre < y.pre ? -1 : 1;
}

/** SHA-256 over the SPKI DER, the same fingerprint verify-release.cjs prints. */
export function keyFingerprint(pem = RELEASE_PUBLIC_KEY_PEM) {
    const key = crypto.createPublicKey(pem);
    return crypto
        .createHash('sha256')
        .update(key.export({ type: 'spki', format: 'der' }))
        .digest('hex');
}

/**
 * Verify a signed manifest against the compiled-in key.
 *
 * Ed25519, `crypto.verify(null, ...)` — identical to verify-release.cjs, because
 * two verifiers that disagree about what a valid signature is would be worse than
 * one.
 */
/**
 * ── WHY THE KEY IS A PARAMETER, AND WHY THAT IS NOT A HOLE ──────────────────
 * The real private key has never been inside this repository (scripts/release-sign.js
 * refuses to write it anywhere in one), so no test can produce a genuinely-signed
 * fixture. Without an injection point the ONLY reachable outcome in a test is
 * "signature invalid" — leaving the `available` branch, the one that tells a
 * person to go and download something, completely unexercised.
 *
 * The parameter defaults to the compiled-in key and `tests/release_check.test.js`
 * asserts that **no file under src/ ever passes it**. So production has exactly
 * one trust root, and the branch that matters is testable. An injectable trust
 * root that any caller could set would be a hole; one that is structurally proven
 * unused outside tests is a seam.
 *
 * It is `releasePublicKeyPem` and not `publicKeyPem` because the latter is already
 * taken: the licensing routes and `verifyEvidenceBundle` both use that name for an
 * unrelated key. A guard written against the shorter name passed only by an
 * accident of syntax — those call sites use shorthand and destructuring defaults,
 * neither of which matches `name:` — and would have fired on an innocent licensing
 * edit later. A security test with a false positive is a security test that gets
 * deleted.
 */
export function verifyManifest(manifestBytes, signatureBytes, releasePublicKeyPem = RELEASE_PUBLIC_KEY_PEM) {
    try {
        const key = crypto.createPublicKey(releasePublicKeyPem);
        return crypto.verify(null, manifestBytes, key, signatureBytes) === true;
    } catch {
        // A malformed signature is an unverified manifest, not a crash.
        return false;
    }
}

/**
 * Is the check switched on?
 *
 * ── OFF BY DEFAULT, AND THAT IS THE POINT ───────────────────────────────────
 * This is a new outbound request in a product sold on being local-first. An
 * unannounced phone-home would be a worse defect than the missing updater it
 * replaces, and `docs/CLAIMS.md` carries "Local-first / privacy preserving" as a
 * claim already amended once for a sentence that was false whenever a key was
 * configured. So: opt-in, disclosed, and recorded.
 */
export function isEnabled(settings = {}) {
    return settings.updateCheckEnabled === true;
}

/**
 * Check for a newer release.
 *
 * `fetchImpl` is injected so this module is testable without a network and
 * without mocking a global — the same reason `recommendFleet` takes one.
 *
 * NOTHING here writes to disk, and nothing follows a URL that did not come from
 * the GitHub API response for the repository named above.
 *
 * @returns {{state:string, currentVersion:string, latestVersion:string|null,
 *            releaseUrl:string|null, fingerprint:string|null, checkedAt:string,
 *            reason:string|null}}
 */
export async function checkForUpdate({
    fetchImpl = globalThis.fetch,
    settings = {},
    currentVersion = VERSION,
    timeoutMs = 10000,
    // See verifyManifest. Defaulted, and proven unused outside tests.
    releasePublicKeyPem = RELEASE_PUBLIC_KEY_PEM,
} = {}) {
    const checkedAt = new Date().toISOString();
    const base = {
        currentVersion,
        latestVersion: null,
        releaseUrl: null,
        fingerprint: null,
        checkedAt,
        reason: null,
    };

    if (!isEnabled(settings)) {
        return {
            ...base,
            state: UPDATE_STATE.DISABLED,
            reason: 'Update checking is off. CAIRN makes no outbound request for this until you turn it on.',
        };
    }

    let release;
    try {
        release = await fetchJson(fetchImpl, RELEASE_API, timeoutMs);
    } catch (e) {
        // ── OFFLINE DEGRADES TO SILENCE, NOT TO AN ERROR ────────────────────
        // A machine with no route to the internet is a supported configuration
        // for this product, not a fault. The caller renders this as "not
        // checked", never as a failure the operator should act on.
        return {
            ...base,
            state: UPDATE_STATE.UNREACHABLE,
            reason: `Could not reach the release feed (${e.message}).`,
        };
    }

    const latestVersion = String(release?.tag_name || '')
        .trim()
        .replace(/^v/i, '');
    if (!latestVersion) {
        return { ...base, state: UPDATE_STATE.UNREACHABLE, reason: 'The release feed named no version.' };
    }

    const assets = Array.isArray(release.assets) ? release.assets : [];
    const manifestUrl = assets.find((a) => a?.name === 'SHA256SUMS.txt')?.browser_download_url;
    const signatureUrl = assets.find((a) => a?.name === 'SHA256SUMS.txt.sig')?.browser_download_url;

    if (!manifestUrl || !signatureUrl) {
        // The checklist calls these mandatory attachments. Their absence means
        // this release cannot be verified — which is not the same as it being
        // forged, and is reported as unverified rather than as an update.
        return {
            ...base,
            latestVersion,
            state: UPDATE_STATE.UNVERIFIED,
            reason: 'That release does not publish a signed checksum manifest, so it could not be verified.',
        };
    }

    let manifest;
    let signature;
    try {
        manifest = await fetchBytes(fetchImpl, manifestUrl, timeoutMs);
        signature = await fetchBytes(fetchImpl, signatureUrl, timeoutMs);
    } catch (e) {
        return {
            ...base,
            latestVersion,
            state: UPDATE_STATE.UNREACHABLE,
            reason: `Could not fetch the signed manifest (${e.message}).`,
        };
    }

    if (!verifyManifest(manifest, signature, releasePublicKeyPem)) {
        // ── AN INVALID SIGNATURE IS A WARNING, NEVER AN INVITATION ──────────
        // The tempting shape is "an update is available, but we could not verify
        // it". That sentence sends people to the download page, which is exactly
        // where they should not go. The state is distinct so no caller can render
        // the two the same way by accident.
        return {
            ...base,
            latestVersion,
            state: UPDATE_STATE.UNVERIFIED,
            fingerprint: keyFingerprint(releasePublicKeyPem),
            reason: 'The checksum manifest for that release is NOT signed by the key that signed previous CAIRN releases. Do not download it. Report this.',
        };
    }

    const newer = compareVersions(latestVersion, currentVersion) > 0;
    return {
        ...base,
        latestVersion,
        state: newer ? UPDATE_STATE.AVAILABLE : UPDATE_STATE.CURRENT,
        // `html_url` comes from the API response for the repository this module
        // names. It is not taken from anywhere the release author controls freely,
        // and nothing follows it automatically — it is rendered for a person.
        releaseUrl: newer ? release.html_url || null : null,
        fingerprint: keyFingerprint(releasePublicKeyPem),
        // Stated for BOTH outcomes. A `current` result with a null reason is the
        // blank §1 forbids: it cannot be told apart, by anything reading the API,
        // from a result that never got as far as forming one.
        reason: newer
            ? `Signed by the same key as previous releases. Verify your download with verify-release.cjs before installing — CAIRN will not download or install anything for you.`
            : `Version ${latestVersion} is the newest published release, and its checksum manifest is signed by the key that signed previous releases.`,
    };
}

// ── Transport ────────────────────────────────────────────────────────────────

function withTimeout(timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return { signal: controller.signal, done: () => clearTimeout(timer) };
}

async function fetchJson(fetchImpl, url, timeoutMs) {
    const { signal, done } = withTimeout(timeoutMs);
    try {
        const res = await fetchImpl(url, {
            signal,
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'CAIRN-update-check' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } finally {
        done();
    }
}

async function fetchBytes(fetchImpl, url, timeoutMs) {
    const { signal, done } = withTimeout(timeoutMs);
    try {
        const res = await fetchImpl(url, { signal, headers: { 'User-Agent': 'CAIRN-update-check' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return Buffer.from(await res.arrayBuffer());
    } finally {
        done();
    }
}
