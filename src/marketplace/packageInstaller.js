/**
 * src/marketplace/packageInstaller.js
 * ------------------------------------
 * Install, verify, load and remove extension packages.
 *
 * This is the half that makes packageManifest.js mean something. A declaration
 * that nothing checks is documentation; a declaration enforced at install AND at
 * every runtime call is a control.
 *
 * INSTALL SEQUENCE (order is deliberate)
 *   1. Read + validate the manifest        — malformed packages never reach disk
 *   2. Compute content hash                — over the source, before copying
 *   3. Determine trust level               — who, if anyone, vouches for this
 *   4. Obtain explicit consent             — capability-by-capability, informed
 *   5. Copy into the vault                 — only after consent
 *   6. Register with the hash pinned       — enables later drift detection
 *   7. Record the decision in the ledger   — installs are governance events
 *
 * Consent comes BEFORE the copy. Copying first and asking after would leave
 * unapproved third-party code sitting in the vault if the user declined — which
 * is precisely the "a file that reaches this directory gets executed" shape that
 * made C-4 a live vulnerability.
 *
 * GRANTED ⊆ DECLARED
 * A user may grant fewer capabilities than a package requests, never more. The
 * package then runs with the reduced set and is refused anything outside it at
 * runtime. Requesting `exec:host` does not entitle a package to it.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR, ROOT_DIR } from '../../config/index.js';
import {
    validateManifest,
    computeContentHash,
    determineTrustLevel,
    registerPackage,
    getPackage,
    listPackages,
    verifyInstalled,
    describeInstallRequest,
    loadRegistry,
    TRUST_LEVEL,
    HIGH_RISK_CAPABILITIES,
} from './packageManifest.js';
import { appendDecision } from '../trust/ledgerStore.js';
import { logAudit } from '../utils/audit.js';

const PACKAGES_DIR = () => path.join(VAULT_DIR, 'packages');
const installedDir = (name) => path.join(PACKAGES_DIR(), name);

async function officialKey() {
    try {
        return await fs.readFile(path.join(ROOT_DIR, 'config', 'licence-public.pem'), 'utf8');
    } catch {
        return null;
    }
}

/**
 * Inspect a candidate package WITHOUT installing it.
 * Everything the user needs in order to give (or refuse) informed consent.
 */
export async function inspectPackage(sourceDir) {
    let manifest;
    try {
        manifest = JSON.parse(await fs.readFile(path.join(sourceDir, 'manifest.json'), 'utf8'));
    } catch (e) {
        return { ok: false, error: `No readable manifest.json in ${sourceDir}: ${e.message}` };
    }

    const validation = validateManifest(manifest);
    if (!validation.valid) {
        return { ok: false, error: 'Manifest is invalid.', errors: validation.errors };
    }

    const contentHash = await computeContentHash(sourceDir);

    let signature = null;
    try {
        signature = (await fs.readFile(path.join(sourceDir, 'signature.txt'), 'utf8')).trim();
    } catch {
        /* unsigned */
    }

    const trust = await determineTrustLevel(manifest, contentHash, signature, {
        officialKeyPem: await officialKey(),
    });
    const existing = await getPackage(manifest.name);

    return {
        ok: true,
        manifest,
        contentHash,
        trust,
        summary: describeInstallRequest(manifest, trust),
        highRisk: (manifest.capabilities || []).filter((c) => HIGH_RISK_CAPABILITIES.has(c)),
        alreadyInstalled: existing ? { version: existing.version, contentHash: existing.contentHash } : null,
        isUpgrade: Boolean(existing) && existing.version !== manifest.version,
    };
}

/**
 * Install a package.
 *
 * @param {string} sourceDir
 * @param {object} opts
 * @param {string[]} [opts.grantCapabilities] subset of declared; defaults to all declared
 * @param {boolean}  [opts.allowUnsigned] must be true to install an unsigned package
 * @param {string}   [opts.installedBy]
 */
export async function installPackage(
    sourceDir,
    { grantCapabilities = null, allowUnsigned = false, installedBy = 'user', traceId = null } = {},
) {
    const insp = await inspectPackage(sourceDir);
    if (!insp.ok) return { installed: false, ...insp };

    const { manifest, contentHash, trust } = insp;
    const declared = manifest.capabilities || [];

    // Unsigned packages require an explicit override. Defaulting to "allow" would
    // make the signing infrastructure decorative.
    if (trust.level === TRUST_LEVEL.UNSIGNED && !allowUnsigned) {
        return {
            installed: false,
            error:
                `'${manifest.name}' is unsigned. Its origin cannot be verified and later modification would not be attributable. ` +
                `Re-run with allowUnsigned to accept that risk deliberately.`,
            trust,
        };
    }

    // Granted must be a SUBSET of declared. Silently widening the grant to match a
    // request would defeat the point of declaring capabilities at all.
    const granted = grantCapabilities ?? declared;
    const overreach = granted.filter((c) => !declared.includes(c));
    if (overreach.length) {
        return {
            installed: false,
            error:
                `Cannot grant capabilities the package did not declare: ${overreach.join(', ')}. ` +
                `Declared: ${declared.join(', ') || 'none'}.`,
        };
    }

    // Copy only after all checks pass.
    const target = installedDir(manifest.name);
    await fs.rm(target, { recursive: true, force: true }); // clean upgrade
    await fs.mkdir(target, { recursive: true });
    await copyDir(sourceDir, target);

    // Re-hash from the INSTALLED location. Hashing the source and trusting the
    // copy would leave a window where the two could differ.
    const installedHash = await computeContentHash(target);
    if (installedHash !== contentHash) {
        await fs.rm(target, { recursive: true, force: true });
        return {
            installed: false,
            error: 'Content hash changed during installation; the package was not registered.',
        };
    }

    const record = await registerPackage({
        manifest,
        contentHash: installedHash,
        trustLevel: trust.level,
        signedBy: trust.signedBy,
        installedFrom: sourceDir,
        grantedCapabilities: granted,
    });

    // An install is a governance event: third-party code gained the right to run.
    try {
        appendDecision({
            traceId,
            actor: installedBy,
            decision: `Package installed: ${manifest.name}@${manifest.version}`,
            outcome: 'EXECUTED',
            reasoning: `Trust ${trust.level}${trust.signedBy ? ` (signed by ${trust.signedBy})` : ''}; granted [${granted.join(', ') || 'none'}]`,
            policyIds: ['marketplace:install'],
            payload: {
                name: manifest.name,
                version: manifest.version,
                contentHash: installedHash,
                granted,
                declared,
            },
        });
    } catch {
        /* ledger unavailable must not fail the install */
    }

    await logAudit(
        traceId,
        'CAIRN',
        'PACKAGE_INSTALLED',
        `Installed ${manifest.name}@${manifest.version} (${trust.level}) with capabilities [${granted.join(', ') || 'none'}].`,
        { name: manifest.name, version: manifest.version, trust: trust.level, granted },
        'CAIRN',
    );

    return { installed: true, package: record, trust, granted, declared };
}

export async function uninstallPackage(name, { traceId = null, removedBy = 'user' } = {}) {
    const pkg = await getPackage(name);
    if (!pkg) return { removed: false, error: `'${name}' is not installed.` };

    await fs.rm(installedDir(name), { recursive: true, force: true });

    const reg = await loadRegistry();
    delete reg.packages[name];
    await fs.writeFile(path.join(PACKAGES_DIR(), 'registry.json'), JSON.stringify(reg, null, 2), 'utf8');

    try {
        appendDecision({
            traceId,
            actor: removedBy,
            decision: `Package uninstalled: ${name}`,
            outcome: 'EXECUTED',
            reasoning: 'User removed the package.',
            policyIds: ['marketplace:uninstall'],
            payload: { name, version: pkg.version },
        });
    } catch {
        /* non-fatal */
    }

    return { removed: true, name };
}

/**
 * Load an installed package, refusing if its content has drifted.
 *
 * Verification happens on EVERY load, not once at install: a package edited on
 * disk after approval is the same TOCTOU problem that checkScriptApproval() in tools/executor.js solves
 * for autonomous scripts, and it deserves the same answer.
 */
export async function loadPackage(name) {
    const pkg = await getPackage(name);
    if (!pkg) return { loaded: false, error: `'${name}' is not installed.` };
    if (!pkg.enabled) return { loaded: false, error: `'${name}' is disabled.` };

    const check = await verifyInstalled(name, installedDir(name));
    if (!check.ok) {
        return {
            loaded: false,
            error: check.detail || `Integrity check failed for '${name}'.`,
            reason: check.reason,
        };
    }

    return {
        loaded: true,
        package: pkg,
        directory: installedDir(name),
        capabilities: pkg.grantedCapabilities,
    };
}

/** Integrity sweep across every installed package. */
export async function verifyAllPackages() {
    const results = { checked: 0, ok: 0, drifted: [] };
    for (const pkg of await listPackages()) {
        results.checked++;
        const check = await verifyInstalled(pkg.name, installedDir(pkg.name));
        if (check.ok) results.ok++;
        else results.drifted.push({ name: pkg.name, detail: check.detail || check.reason });
    }
    return results;
}

async function copyDir(src, dest) {
    for (const e of await fs.readdir(src, { withFileTypes: true })) {
        if (e.name === '.git' || e.name === 'node_modules') continue;
        const s = path.join(src, e.name);
        const d = path.join(dest, e.name);
        if (e.isDirectory()) {
            await fs.mkdir(d, { recursive: true });
            await copyDir(s, d);
        } else if (e.isFile()) {
            await fs.copyFile(s, d);
        }
        // Symlinks are skipped deliberately: a link could point outside the
        // package and smuggle content past the content hash.
    }
}
