import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR } from '../../config/index.js';
import {
    EDITION,
    FEATURES,
    SELLABLE_EDITIONS,
    RETIRED_EDITIONS,
    assertMintable,
    signLicence,
    describeLicence,
    machineFingerprint,
    getKeyStatus,
    rotateIssuerKeypair,
    listKeyBackups,
    restoreKeyBackup,
    inspectLicence,
    saveMintedCustomerLicense,
} from '../licensing/licenseManager.js';

export const licensingRouter = express.Router();

const PRIVKEY_PATH = () => path.join(ROOT_DIR, 'ISSUER-PRIVATE-KEY.pem');

/** GET /api/licensing/info */
licensingRouter.get('/info', async (req, res) => {
    try {
        const status = await getKeyStatus();
        const activeLicence = await describeLicence();
        const localFingerprint = await machineFingerprint();

        // Every edition is listed, because the console must be able to DESCRIBE a
        // licence somebody already holds. What changes is that a retired one is
        // labelled as retired rather than presented as a choice -- honoured and
        // sellable are different questions, and conflating them is how Sovereign
        // stayed mintable after the decision to stop selling it.
        const editionsList = Object.keys(EDITION).map((key) => {
            const ed = EDITION[key];
            const set = FEATURES[ed] || new Set();
            const retired = RETIRED_EDITIONS[ed] || null;
            return {
                id: ed,
                name: key.charAt(0) + key.slice(1).toLowerCase(),
                features: set.has('*') ? ['*'] : [...set].sort(),
                sellable: SELLABLE_EDITIONS.includes(ed),
                retired: retired
                    ? { on: retired.retiredOn, equivalentTo: retired.equivalentTo, why: retired.why }
                    : null,
            };
        });

        res.json({
            keyStatus: status,
            activeLicence,
            localFingerprint,
            versions: ['1.0', '2.0'],
            editions: editionsList,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** GET /api/licensing/fingerprint */
licensingRouter.get('/fingerprint', async (req, res) => {
    try {
        const fingerprint = await machineFingerprint();
        res.json({ fingerprint });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** POST /api/licensing/generate */
licensingRouter.post('/generate', async (req, res) => {
    try {
        const {
            edition,
            licensee,
            seats = 1,
            issuedAt = new Date().toISOString(),
            expiresAt = null,
            nodeLock = null,
            overridePrivateKey = null,
        } = req.body;

        // ── NO DEFAULTS ON THE TWO FIELDS THAT IDENTIFY THE LICENCE ─────────
        // `edition` defaulted to COMMUNITY and `licensee` to the literal string
        // 'Acme Corp'. Probed on 2026-08-23: a POST with no licensee produced a
        // signed, saved, valid licence issued to Acme Corp. An unattributable
        // licence cannot be supported or revoked, and a defaulted edition is a
        // silent downgrade -- neither is a sensible thing to guess at.
        let mintEdition;
        try {
            mintEdition = assertMintable(edition);
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }

        if (!licensee || !String(licensee).trim()) {
            return res.status(400).json({
                error: 'licensee is required - an unattributable licence cannot be supported or revoked.',
            });
        }

        let privateKey = overridePrivateKey;
        if (!privateKey) {
            try {
                privateKey = await fs.readFile(PRIVKEY_PATH(), 'utf8');
            } catch {
                return res.status(400).json({
                    error: 'Issuer private key not found. Please rotate or upload an issuer private key first.',
                });
            }
        }

        const numericSeats = Number(seats) > 0 ? Number(seats) : 1;
        const normalizedExpiresAt = expiresAt && String(expiresAt).trim() ? String(expiresAt).trim() : null;
        const normalizedNodeLock = nodeLock && String(nodeLock).trim() ? String(nodeLock).trim() : null;

        const payload = {
            edition: mintEdition,
            licensee: String(licensee).trim(),
            seats: numericSeats,
            issuedAt: String(issuedAt),
            expiresAt: normalizedExpiresAt,
            nodeLock: normalizedNodeLock,
        };

        const signedLicence = signLicence(payload, privateKey);

        // ── VERIFY BEFORE SAVING, NOT AFTER RETURNING ───────────────────────
        // This used to save the licence, inspect it, and return the inspection
        // WITHOUT LOOKING AT IT. A mismatched keypair therefore produced a
        // licence that was written to the customer directory and handed back with
        // `valid: false` sitting in the response body for nobody to read.
        //
        // tools/licence-server.js already got this right and said why: handing
        // back a licence that does not validate is a very expensive thing to
        // discover at a customer site rather than here.
        const inspection = await inspectLicence(signedLicence);
        if (!inspection.valid) {
            return res.status(500).json({
                error:
                    'The minted licence failed its own verification, so it was NOT issued or saved. ' +
                    `Reason: ${inspection.reason}. Check that config/licence-public.pem matches the issuer private key.`,
                inspection,
            });
        }

        const saved = await saveMintedCustomerLicense(signedLicence);

        res.json({
            success: true,
            licence: signedLicence,
            savedTo: saved.path,
            warning: saved.warning || null,
            inspection,
        });
    } catch (err) {
        res.status(500).json({ error: 'License generation failed: ' + err.message });
    }
});

/** POST /api/licensing/rotate-keys */
licensingRouter.post('/rotate-keys', async (req, res) => {
    try {
        const { backupTag } = req.body || {};
        const result = await rotateIssuerKeypair({ backupTag });
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'Key rotation failed: ' + err.message });
    }
});

/** POST /api/licensing/verify */
licensingRouter.post('/verify', async (req, res) => {
    try {
        const { licence, publicKeyPem } = req.body;
        if (!licence) {
            return res.status(400).json({ error: 'Missing licence payload to verify' });
        }
        const result = await inspectLicence(licence, publicKeyPem);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'Verification failed: ' + err.message });
    }
});

/** GET /api/licensing/backups */
licensingRouter.get('/backups', async (req, res) => {
    try {
        const backups = await listKeyBackups();
        res.json({ backups });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** POST /api/licensing/restore-key */
licensingRouter.post('/restore-key', async (req, res) => {
    try {
        const { backupName } = req.body;
        if (!backupName) {
            return res.status(400).json({ error: 'backupName is required' });
        }
        const result = await restoreKeyBackup(backupName);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'Key restore failed: ' + err.message });
    }
});
