#!/usr/bin/env node
/**
 * tools/licence-server.js
 * ------------------------
 * Standalone licence issuing console. Runs WITHOUT CAIRN.
 *
 * WHY SEPARATE
 * Minting is an issuer activity, not a product feature, and coupling it to the
 * CAIRN server was wrong in three ways:
 *
 *   1. OPERATIONAL — you had to boot the whole agent platform (Ollama probes,
 * MCP discovery, daemons, vault sync) to sign a small JSON file.
 *   2. SECURITY — the process that holds the signing key should be the smallest,
 * shortest-lived thing you can make it, not a long-running application with
 * a broad tool surface and third-party extensions loaded.
 *   3. CONCEPTUAL — the issuer console has no business existing inside the
 * artefact you ship to customers. Separating it makes that structural
 * rather than a matter of remembering to gate the routes.
 *
 * This binds to 127.0.0.1 only, on its own port, and serves exactly the licensing
 * console and its API. It touches no vault, starts no daemons, and loads no
 * models. Start it when you need to issue a licence; stop it when you are done.
 *
 * RUN: npm run licence:serve      (default http://127.0.0.1:4400)
 * npm run licence:serve -- --port 5000
 */

import express from 'express';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const portArg = args.indexOf('--port');
const PORT = portArg !== -1 ? Number(args[portArg + 1]) : 4400;

const {
    EDITION,
    SELLABLE_EDITIONS,
    RETIRED_EDITIONS,
    assertMintable,
    FEATURES,
    signLicence,
    generateIssuerKeypair,
    getKeyStatus,
    rotateIssuerKeypair,
    restoreKeyBackup,
    inspectLicence,
    machineFingerprint,
    repairPublicKeyFromPrivate,
    saveMintedCustomerLicense,
} = await import('../src/licensing/licenseManager.js');

const PRIVKEY = path.join(ROOT, 'ISSUER-PRIVATE-KEY.pem');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(ROOT, 'public')));

// ── API (identical contract to the in-app endpoints, so the same console works) ─

app.get('/api/licensing/info', async (req, res) => {
    try {
        const keyStatus = await getKeyStatus();
        // Listed, but labelled. A retired edition must stay describable for a
        // licence somebody already holds, and must not read as a choice.
        const editions = Object.values(EDITION).map((name) => {
            const set = FEATURES[name];
            const retired = RETIRED_EDITIONS[name] || null;
            return {
                name,
                features: set?.has('*') ? ['*'] : [...(set || [])].sort(),
                featureCount: set?.has('*') ? 'all' : (set?.size ?? 0),
                sellable: SELLABLE_EDITIONS.includes(name),
                retired: retired ? { on: retired.retiredOn, equivalentTo: retired.equivalentTo } : null,
            };
        });
        res.json({ keyStatus, editions });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/licensing/fingerprint', async (req, res) => {
    try {
        res.json({ fingerprint: await machineFingerprint() });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/licensing/generate', async (req, res) => {
    try {
        const { edition, licensee, seats, issuedAt, expiresAt, nodeLock } = req.body || {};

        // Refuses an unknown edition (which would sign a licence granting
        // COMMUNITY) and a retired one (Sovereign). See assertMintable.
        let mintEdition;
        try {
            mintEdition = assertMintable(edition);
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
        if (!licensee || !String(licensee).trim()) {
            return res.status(400).json({
                error: 'licensee is required — an unattributable licence cannot be supported or revoked',
            });
        }

        let privateKeyPem;
        try {
            privateKeyPem = await fs.readFile(PRIVKEY, 'utf8');
        } catch {
            return res.status(409).json({
                error: `No issuer private key at ${PRIVKEY}. Generate a keypair first (Key Management tab), or restore one from backup.`,
            });
        }

        const payload = {
            edition: mintEdition,
            licensee: String(licensee).trim(),
            seats: Number.isFinite(Number(seats)) ? Number(seats) : 1,
            issuedAt: issuedAt || new Date().toISOString(),
            expiresAt: expiresAt || null,
            nodeLock: nodeLock || null,
        };

        const licence = signLicence(payload, privateKeyPem);

        // Verify immediately. Handing back a licence that does not validate is a
        // very expensive thing to discover at a customer site rather than here —
        // and it is exactly what a mismatched keypair silently produces.
        const inspection = await inspectLicence(licence);
        if (!inspection.valid) {
            return res.status(500).json({
                error:
                    'Minted licence failed its own verification — refusing to issue it. ' +
                    `Reason: ${inspection.reason}. Check that config/licence-public.pem matches ISSUER-PRIVATE-KEY.pem.`,
                inspection,
            });
        }

        const saved = await saveMintedCustomerLicense(licence);

        console.log(
            `[LICENCE] Issued ${edition} → ${payload.licensee}` +
                `${payload.expiresAt ? ` (expires ${payload.expiresAt.slice(0, 10)})` : ' (perpetual)'}` +
                ` [Saved to: ${saved.path}]`,
        );
        res.json({ licence, inspection, savedTo: saved.path, warning: saved.warning || null });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/licensing/verify', async (req, res) => {
    try {
        const { licence, publicKeyPem = null } = req.body || {};
        if (!licence) return res.status(400).json({ error: 'licence is required' });
        res.json(await inspectLicence(licence, publicKeyPem));
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/licensing/rotate-keys', async (req, res) => {
    try {
        res.json(await rotateIssuerKeypair({ backupTag: req.body?.backupTag || '' }));
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/licensing/restore-key', async (req, res) => {
    try {
        const { backupName } = req.body || {};
        if (!backupName) return res.status(400).json({ error: 'backupName is required' });
        res.json(await restoreKeyBackup(backupName));
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/licensing/repair-public-key', async (req, res) => {
    try {
        res.json(await repairPublicKeyFromPrivate());
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/** Bootstrap a keypair from the console when none exists yet. */
app.post('/api/licensing/generate-keypair', async (req, res) => {
    try {
        try {
            await fs.access(PRIVKEY);
            return res.status(409).json({
                error:
                    'An issuer private key already exists. Use "Rotate keys" instead — generating over it would ' +
                    'invalidate every licence you have issued, with no backup taken.',
            });
        } catch {
            /* absent, proceed */
        }

        const kp = generateIssuerKeypair();
        await fs.writeFile(path.join(ROOT, 'config', 'licence-public.pem'), kp.publicKey, 'utf8');
        await fs.writeFile(PRIVKEY, kp.privateKey, { encoding: 'utf8', mode: 0o600 });
        console.log('[LICENCE] New issuer keypair generated. BACK UP ISSUER-PRIVATE-KEY.pem NOW.');
        res.json({ generated: true, publicKeyPath: 'config/licence-public.pem', privateKeyPath: PRIVKEY });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/', (req, res) => res.redirect('/licensing.html'));

// 127.0.0.1 only — never expose a signing service on a routable interface.
const server = app.listen(PORT, '127.0.0.1', async () => {
    const status = await getKeyStatus().catch(() => null);
    console.log('\n CAIRN Licence Issuing Console');
    console.log(`  ${'-'.repeat(46)}`);
    console.log(` URL http://127.0.0.1:${PORT}/licensing.html`);
    console.log(` Private key   ${status?.hasPrivateKey ? 'present' : 'MISSING — generate or restore one'}`);
    console.log(` Public key    ${status?.publicKeyFingerprint || 'none'}`);
    if (status && status.keypairMatches === false) {
        console.log(`  \x1b[31mWARNING\x1b[0m       ${status.keypairIssue}`);
    }
    console.log(` Bound to      127.0.0.1 only (not reachable from the network)`);
    console.log(`\n This runs independently of CAIRN. Stop it with Ctrl+C when finished.\n`);
});

process.on('SIGINT', () => {
    console.log('\n[LICENCE] Console stopped.');
    server.close(() => process.exit(0));
});
