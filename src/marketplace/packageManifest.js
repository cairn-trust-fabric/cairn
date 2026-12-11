/**
 * src/marketplace/packageManifest.js
 * -----------------------------------
 * Manifest, signing and capability declaration for installable extensions.
 *
 * THE PROBLEM THIS HAS TO SOLVE FIRST
 * A skills/plugins marketplace is, structurally, a supply-chain attack surface:
 * it is a mechanism for executing third-party code on a user's machine. CAIRN
 * already learned this lesson the expensive way — finding C-4 was exactly "any
 * file that reaches this directory executes with user privileges" — and shipping
 * a marketplace without the equivalent controls would reintroduce that hole with
 * a friendlier name.
 *
 * So the primitives come before the store, not after it:
 *
 *   1. MANIFEST     — a package declares its identity, version and author.
 *   2. SIGNING      — Ed25519 over the content hash (same primitive as licensing).
 *   3. CAPABILITIES — a package declares UP FRONT what it needs. The governance
 * gate then holds it to that declaration at runtime.
 *   4. INTEGRITY    — content hash pinned at install; drift is detected on load.
 *
 * (3) is the load-bearing one and the part most marketplaces get wrong. A
 * declared capability set converts "trust this author" into "this package may do
 * exactly these things, and the runtime enforces it". A skill that declared
 * `read` cannot later invoke `execute`, whoever wrote it and however it is
 * obfuscated — because enforcement happens at the choke point in
 * ToolRegistry.executeTool, not by inspecting the package.
 *
 * TRUST LEVELS ARE DESCRIPTIVE, NOT PERMISSIVE
 * `official` does not mean "skip the checks". It records who vouched for a
 * package. Capability enforcement is identical at every trust level; the level
 * informs the human decision to install, nothing more. Any design where a trust
 * label relaxes a runtime control eventually gets a forged label.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import { VAULT_DIR } from '../../config/index.js';

export const PACKAGE_KIND = { SKILL: 'skill', CONNECTOR: 'connector', TOOLPACK: 'toolpack' };

export const TRUST_LEVEL = {
    OFFICIAL: 'official', // signed by the CAIRN issuer key
    VERIFIED: 'verified', // signed by a publisher in the trusted-publishers list
    COMMUNITY: 'community', // signed, but by an unknown publisher
    UNSIGNED: 'unsigned', // no signature at all
};

/**
 * Capabilities a package may request. Intentionally coarse and closed: a
 * free-text permission field would be unenforceable, and an over-fine one would
 * be waved through unread. These map onto the governance gate's capability model
 * so declaration and enforcement speak the same language.
 */
export const CAPABILITY = {
    READ_MEMORY: 'read:memory',
    WRITE_MEMORY: 'write:memory',
    READ_FILES: 'read:files',
    WRITE_FILES: 'write:files',
    NETWORK: 'net:outbound',
    EXECUTE: 'exec:host',
    EXECUTE_SANDBOX: 'exec:sandbox',
    USE_TOOLS: 'tools:invoke',
    USE_MCP: 'mcp:invoke',
};

const ALL_CAPABILITIES = new Set(Object.values(CAPABILITY));

/** Capabilities that materially raise risk and warrant an explicit prompt. */
export const HIGH_RISK_CAPABILITIES = new Set([
    CAPABILITY.EXECUTE,
    CAPABILITY.WRITE_FILES,
    CAPABILITY.NETWORK,
]);

const REGISTRY_DIR = () => path.join(VAULT_DIR, 'packages');
const REGISTRY_FILE = () => path.join(REGISTRY_DIR(), 'registry.json');
const PUBLISHERS_FILE = () => path.join(REGISTRY_DIR(), 'trusted-publishers.json');

// ── Manifest validation ──────────────────────────────────────────────────────

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const NAME = /^[a-z0-9][a-z0-9-]{1,63}$/;

/**
 * Validate a manifest. Returns { valid, errors } — never throws, because callers
 * need to show a user every problem at once rather than the first one.
 */
export function validateManifest(manifest) {
    const errors = [];
    const m = manifest || {};

    if (!m.name || !NAME.test(String(m.name))) {
        errors.push("'name' must be lowercase alphanumeric with hyphens, 2-64 characters.");
    }
    if (!m.version || !SEMVER.test(String(m.version))) {
        errors.push("'version' must be valid semver (e.g. 1.0.0).");
    }
    if (!m.kind || !Object.values(PACKAGE_KIND).includes(m.kind)) {
        errors.push(`'kind' must be one of: ${Object.values(PACKAGE_KIND).join(', ')}.`);
    }
    if (!m.description || String(m.description).trim().length < 10) {
        errors.push("'description' is required and must be meaningful (10+ characters).");
    }
    if (!m.author || !String(m.author).trim()) {
        errors.push("'author' is required — an unattributable package cannot be assessed.");
    }

    // Capabilities must be declared explicitly, including "none".
    if (!Array.isArray(m.capabilities)) {
        errors.push("'capabilities' must be an array (use [] to declare that none are needed).");
    } else {
        for (const c of m.capabilities) {
            if (!ALL_CAPABILITIES.has(c)) {
                errors.push(`Unknown capability '${c}'. Permitted: ${[...ALL_CAPABILITIES].join(', ')}.`);
            }
        }
    }

    if (m.dependencies && typeof m.dependencies !== 'object') {
        errors.push("'dependencies' must be an object mapping package name to a semver range.");
    }

    if (m.entry && typeof m.entry !== 'string') {
        errors.push("'entry' must be a relative path string.");
    }
    if (typeof m.entry === 'string' && (path.isAbsolute(m.entry) || m.entry.includes('..'))) {
        errors.push("'entry' must be a relative path inside the package (no absolute paths, no '..').");
    }

    return { valid: errors.length === 0, errors };
}

/** Canonical bytes for hashing/signing — key order must not change the result. */
export function canonicalManifest(manifest) {
    const clean = { ...manifest };
    delete clean.signature;
    delete clean.publisherKey;
    const ordered = {};
    for (const k of Object.keys(clean).sort()) ordered[k] = clean[k];
    return JSON.stringify(ordered);
}

/** SHA-256 over every file in the package, order-independent and path-aware. */
export async function computeContentHash(packageDir) {
    const entries = [];

    async function walk(dir) {
        for (const e of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
            a.name.localeCompare(b.name),
        )) {
            if (e.name === 'signature.txt' || e.name === '.git') continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
                await walk(full);
                continue;
            }
            const rel = path.relative(packageDir, full).replace(/\\/g, '/');
            entries.push(
                `${rel}:${crypto
                    .createHash('sha256')
                    .update(await fs.readFile(full))
                    .digest('hex')}`,
            );
        }
    }

    await walk(packageDir);
    entries.sort();
    return crypto.createHash('sha256').update(entries.join('\n')).digest('hex');
}

// ── Signing ──────────────────────────────────────────────────────────────────

/**
 * Sign a package. The signature covers manifest AND content hash together, so
 * swapping the payload while keeping a valid-looking manifest is detected.
 */
export function signPackage(manifest, contentHash, privateKeyPem) {
    const payload = `${canonicalManifest(manifest)}\n${contentHash}`;
    const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), crypto.createPrivateKey(privateKeyPem));
    return sig.toString('base64');
}

export function verifyPackageSignature(manifest, contentHash, signature, publicKeyPem) {
    try {
        const payload = `${canonicalManifest(manifest)}\n${contentHash}`;
        return crypto.verify(
            null,
            Buffer.from(payload, 'utf8'),
            crypto.createPublicKey(publicKeyPem),
            Buffer.from(signature, 'base64'),
        );
    } catch {
        return false;
    }
}

async function loadTrustedPublishers() {
    try {
        return JSON.parse(await fs.readFile(PUBLISHERS_FILE(), 'utf8'));
    } catch {
        return { publishers: [] };
    }
}

/**
 * Establish a package's trust level by trying each known key.
 * Returns the level plus who signed it — the level alone is not actionable.
 */
export async function determineTrustLevel(manifest, contentHash, signature, { officialKeyPem = null } = {}) {
    if (!signature) return { level: TRUST_LEVEL.UNSIGNED, signedBy: null };

    if (officialKeyPem && verifyPackageSignature(manifest, contentHash, signature, officialKeyPem)) {
        return { level: TRUST_LEVEL.OFFICIAL, signedBy: 'CAIRN' };
    }

    const { publishers } = await loadTrustedPublishers();
    for (const p of publishers) {
        if (p.publicKey && verifyPackageSignature(manifest, contentHash, signature, p.publicKey)) {
            return { level: TRUST_LEVEL.VERIFIED, signedBy: p.name || 'unknown publisher' };
        }
    }

    // A signature we cannot attribute is NOT the same as no signature: it still
    // binds this content to some key, so a later change is detectable even
    // though the publisher is unknown.
    return { level: TRUST_LEVEL.COMMUNITY, signedBy: manifest.author || 'unattributed' };
}

// ── Registry ─────────────────────────────────────────────────────────────────

export async function loadRegistry() {
    try {
        return JSON.parse(await fs.readFile(REGISTRY_FILE(), 'utf8'));
    } catch {
        return { version: 1, packages: {} };
    }
}

async function saveRegistry(reg) {
    await fs.mkdir(REGISTRY_DIR(), { recursive: true });
    await fs.writeFile(REGISTRY_FILE(), JSON.stringify(reg, null, 2), 'utf8');
}

/**
 * Record an installed package, pinning the content hash observed at install.
 * The pin is what makes later drift detectable — the same mechanism as the
 * autonomous-script manifest that closed C-4.
 */
export async function registerPackage({
    manifest,
    contentHash,
    trustLevel,
    signedBy,
    installedFrom,
    grantedCapabilities,
}) {
    const reg = await loadRegistry();
    reg.packages[manifest.name] = {
        name: manifest.name,
        version: manifest.version,
        kind: manifest.kind,
        author: manifest.author,
        description: manifest.description,
        declaredCapabilities: manifest.capabilities || [],
        grantedCapabilities: grantedCapabilities || [],
        contentHash,
        trustLevel,
        signedBy,
        installedFrom,
        installedAt: new Date().toISOString(),
        enabled: true,
    };
    await saveRegistry(reg);
    return reg.packages[manifest.name];
}

export async function getPackage(name) {
    return (await loadRegistry()).packages[name] || null;
}

export async function listPackages() {
    return Object.values((await loadRegistry()).packages);
}

export async function setPackageEnabled(name, enabled) {
    const reg = await loadRegistry();
    if (!reg.packages[name]) return false;
    reg.packages[name].enabled = Boolean(enabled);
    await saveRegistry(reg);
    return true;
}

/**
 * Runtime authorisation for a package action.
 *
 * This is what makes a declared capability meaningful rather than documentation:
 * a package that did not declare a capability cannot use it, regardless of trust
 * level, author, or what its code attempts.
 */
export async function packageMayUse(packageName, capability) {
    const pkg = await getPackage(packageName);
    if (!pkg) return { allowed: false, reason: `Package '${packageName}' is not installed.` };
    if (!pkg.enabled) return { allowed: false, reason: `Package '${packageName}' is disabled.` };

    if (!pkg.grantedCapabilities.includes(capability)) {
        return {
            allowed: false,
            reason:
                `Package '${packageName}' requested '${capability}', which it did not declare at install time. ` +
                `Declared: ${pkg.declaredCapabilities.join(', ') || 'none'}. Reinstall to change its capability set.`,
        };
    }
    return { allowed: true, reason: null };
}

/** Verify an installed package still matches the content pinned at install. */
export async function verifyInstalled(packageName, packageDir) {
    const pkg = await getPackage(packageName);
    if (!pkg) return { ok: false, reason: 'not installed' };

    const actual = await computeContentHash(packageDir);
    if (actual !== pkg.contentHash) {
        return {
            ok: false,
            reason: 'content-drift',
            detail: `'${packageName}' has changed since installation (pinned ${pkg.contentHash.slice(0, 12)}…, found ${actual.slice(0, 12)}…). It will not be loaded until reinstalled.`,
        };
    }
    return { ok: true, reason: null };
}

/** Human-readable install summary — the basis for an informed consent prompt. */
export function describeInstallRequest(manifest, trust) {
    const caps = manifest.capabilities || [];
    const high = caps.filter((c) => HIGH_RISK_CAPABILITIES.has(c));
    const lines = [
        `${manifest.name} v${manifest.version} (${manifest.kind}) by ${manifest.author}`,
        manifest.description,
        '',
        `Trust: ${trust.level}${trust.signedBy ? ` — signed by ${trust.signedBy}` : ''}`,
        `Capabilities requested: ${caps.length ? caps.join(', ') : 'none'}`,
    ];
    if (high.length) {
        lines.push(
            '',
            `WARNING HIGH RISK: this package is asking for ${high.join(', ')}. ` +
                `Only continue if you trust the author — these permit action outside CAIRN's sandbox.`,
        );
    }
    if (trust.level === TRUST_LEVEL.UNSIGNED) {
        lines.push(
            '',
            'This package is UNSIGNED. Its author cannot be verified and any later modification will not be attributable.',
        );
    }
    return lines.join('\n');
}
