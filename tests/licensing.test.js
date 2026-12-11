import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    EDITION,
    FEATURES,
    generateIssuerKeypair,
    signLicence,
    issueTrialLicense,
    inspectLicence,
    rotateIssuerKeypair,
    getKeyStatus,
    listKeyBackups,
    restoreKeyBackup,
    machineFingerprint,
    loadLicence,
    hasFeature,
    requireFeature,
    __setIssuerKeyPathsForTests,
} from '../src/licensing/licenseManager.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * THIS SUITE USED TO ROTATE THE OPERATOR'S REAL SIGNING KEYPAIR.
 *
 * `rotateIssuerKeypair` writes to `ROOT_DIR/ISSUER-PRIVATE-KEY.pem` and
 * `config/licence-public.pem`. Those hang off the repo checkout rather than the
 * vault, so `CAIRN_VAULT_DIR` could not redirect them — every `npm test` run
 * regenerated the real keypair and left a `keys_backup/backup_*_jest_test`
 * directory behind. Seventy-five had piled up by 2026-08-09, and any licence
 * minted before a run stopped verifying against the new public key.
 *
 * It had happened before, too: the keypair-consistency check in `getKeyStatus()`
 * exists because "a test overwrote config/licence-public.pem with a throwaway key
 * and every licence minted afterwards was unverifiable, including the owner's
 * own". A detector was added. The detector was worth adding and was not a fix —
 * it reported the damage rather than preventing it, and the same test went on
 * causing it on every run.
 *
 * The keys now live in a throwaway directory for the duration of this file.
 */
const KEY_SANDBOX = path.join(os.tmpdir(), `cairn-licence-keys-${process.pid}`);

describe('CAIRN License Subsystem & Key Rotation Tests', () => {
    let testKeypair;

    beforeAll(async () => {
        await fs.mkdir(KEY_SANDBOX, { recursive: true });
        __setIssuerKeyPathsForTests(KEY_SANDBOX);
        testKeypair = generateIssuerKeypair();
        // Seed a pair to rotate away from, so the backup assertions have
        // something to find without reaching for the operator's keys.
        await fs.writeFile(path.join(KEY_SANDBOX, 'ISSUER-PRIVATE-KEY.pem'), testKeypair.privateKey, 'utf8');
        await fs.writeFile(path.join(KEY_SANDBOX, 'licence-public.pem'), testKeypair.publicKey, 'utf8');
    });

    afterAll(async () => {
        __setIssuerKeyPathsForTests(null);
        await fs.rm(KEY_SANDBOX, { recursive: true, force: true }).catch(() => {});
    });

    test('generateIssuerKeypair returns valid Ed25519 PEM keys', () => {
        expect(testKeypair).toHaveProperty('publicKey');
        expect(testKeypair).toHaveProperty('privateKey');
        expect(testKeypair.publicKey).toContain('BEGIN PUBLIC KEY');
        expect(testKeypair.privateKey).toContain('BEGIN PRIVATE KEY');
    });

    test('signLicence and inspectLicence work for all editions', async () => {
        const editions = Object.values(EDITION);
        for (const edition of editions) {
            const payload = {
                edition,
                licensee: `Test Corp ${edition}`,
                seats: 5,
                issuedAt: new Date().toISOString(),
                expiresAt: null,
                nodeLock: null,
            };

            const signed = signLicence(payload, testKeypair.privateKey);
            expect(signed).toHaveProperty('signature');

            const inspection = await inspectLicence(signed, testKeypair.publicKey);
            expect(inspection.valid).toBe(true);
            expect(inspection.signatureVerified).toBe(true);
            expect(inspection.payload.edition).toBe(edition);

            const expectedSet = FEATURES[edition];
            if (expectedSet.has('*')) {
                expect(inspection.features).toEqual(['*']);
            } else {
                expect(inspection.features.length).toBe(expectedSet.size);
            }
        }
    });

    test('inspectLicence detects tampered payload', async () => {
        const payload = {
            edition: EDITION.COMMUNITY,
            licensee: 'Original Customer',
            seats: 1,
            issuedAt: new Date().toISOString(),
            expiresAt: null,
            nodeLock: null,
        };

        const signed = signLicence(payload, testKeypair.privateKey);
        // Tamper payload after signing
        signed.edition = EDITION.OEM;
        signed.seats = 9999;

        const inspection = await inspectLicence(signed, testKeypair.publicKey);
        expect(inspection.valid).toBe(false);
        expect(inspection.signatureVerified).toBe(false);
        expect(inspection.reason).toContain('Licence signature is invalid');
    });

    test('inspectLicence detects expired licenses', async () => {
        const pastDate = new Date('2020-01-01T00:00:00.000Z').toISOString();
        const payload = {
            edition: EDITION.PROFESSIONAL,
            licensee: 'Expired Corp',
            seats: 10,
            issuedAt: new Date('2019-01-01T00:00:00.000Z').toISOString(),
            expiresAt: pastDate,
            nodeLock: null,
        };

        const signed = signLicence(payload, testKeypair.privateKey);
        const inspection = await inspectLicence(signed, testKeypair.publicKey);

        expect(inspection.valid).toBe(false);
        expect(inspection.expired).toBe(true);
        expect(inspection.reason).toContain('Licence expired on');
    });

    test('machineFingerprint produces a 32-character hex SHA-256 hash', async () => {
        const fp = await machineFingerprint();
        expect(typeof fp).toBe('string');
        expect(fp.length).toBe(32);
        expect(/^[a-f0-9]{32}$/.test(fp)).toBe(true);
    });

    // ── NODE-LOCK IS PART OF "VALID" ─────────────────────────────────────────
    // inspectLicence previously judged only signature and expiry, while
    // loadLicence — the path that actually grants entitlements — separately
    // rejected a foreign nodeLock. Inspection could therefore report VALID for a
    // licence that would never load on that machine: a green tick, on exactly the
    // question the operator asked, that the system itself disagreed with.
    test('a genuinely signed licence locked to ANOTHER machine is not reported valid', async () => {
        const signed = signLicence(
            {
                edition: EDITION.OEM,
                licensee: 'Personal OEM',
                seats: 1,
                issuedAt: new Date().toISOString(),
                expiresAt: null,
                nodeLock: 'ffffffffffffffffffffffffffffffff',
            },
            testKeypair.privateKey,
        );

        const inspection = await inspectLicence(signed, testKeypair.publicKey);

        // The distinction matters: this is not a forgery, and saying so avoids
        // sending someone hunting for tampering that did not happen.
        expect(inspection.signatureVerified).toBe(true);
        expect(inspection.valid).toBe(false);
        expect(inspection.nodeLocked).toBe(true);
        expect(inspection.nodeLockMatches).toBe(false);
        expect(inspection.reason).toContain('node-locked to a different machine');
        expect(inspection.reason).toContain('signature is genuine');
        // The operator needs this to get a correct licence re-issued.
        expect(inspection.thisMachineFingerprint).toBe(await machineFingerprint());
    });

    test('a licence locked to THIS machine is valid, and an unlocked one is portable', async () => {
        const base = {
            edition: EDITION.OEM,
            licensee: 'Personal OEM',
            seats: 1,
            issuedAt: new Date().toISOString(),
            expiresAt: null,
        };

        const local = await inspectLicence(
            signLicence({ ...base, nodeLock: await machineFingerprint() }, testKeypair.privateKey),
            testKeypair.publicKey,
        );
        expect(local.valid).toBe(true);
        expect(local.nodeLockMatches).toBe(true);

        const portable = await inspectLicence(
            signLicence({ ...base, nodeLock: null }, testKeypair.privateKey),
            testKeypair.publicKey,
        );
        expect(portable.valid).toBe(true);
        expect(portable.nodeLocked).toBe(false);
    });

    test('the real issuer keypair is not touched by this suite', async () => {
        // The assertion that makes the redirection checkable rather than a claim.
        // It reads the operator's actual key paths and confirms this run is not
        // pointing at them — before any rotation happens.
        const { issuerKeyPathsAreOverridden } = await import('../src/licensing/licenseManager.js');
        expect(issuerKeyPathsAreOverridden()).toBe(true);

        const status = await getKeyStatus();
        expect(status.publicKeyPath.startsWith(REPO_ROOT)).toBe(false);
        expect(status.publicKeyPath.startsWith(KEY_SANDBOX)).toBe(true);
    });

    test('rotating leaves the real key files unmodified on disk', async () => {
        // Belt and braces, and the one that would actually have caught the
        // original defect: hash the real files, rotate, hash again. A seam that
        // is wired up wrongly would pass the check above and fail this one.
        const realPriv = path.join(REPO_ROOT, 'ISSUER-PRIVATE-KEY.pem');
        const realPub = path.join(REPO_ROOT, 'config', 'licence-public.pem');
        const read = async (p) => fs.readFile(p, 'utf8').catch(() => null);

        const before = [await read(realPriv), await read(realPub)];
        await rotateIssuerKeypair({ backupTag: 'jest_isolation_check' });
        const after = [await read(realPriv), await read(realPub)];

        expect(after).toEqual(before);
    });

    test('rotateIssuerKeypair creates key backup and updates key status', async () => {
        const initialStatus = await getKeyStatus();
        const rotateRes = await rotateIssuerKeypair({ backupTag: 'jest_test' });

        expect(rotateRes.success).toBe(true);
        expect(rotateRes.backupName).toContain('jest_test');
        expect(rotateRes.publicKeyFingerprint).toBeTruthy();

        const updatedStatus = await getKeyStatus();
        expect(updatedStatus.hasPrivateKey).toBe(true);
        expect(updatedStatus.hasPublicKey).toBe(true);

        const backups = await listKeyBackups();
        expect(backups.length).toBeGreaterThan(0);
        expect(backups.some((b) => b.name === rotateRes.backupName)).toBe(true);
    });

    test('restoreKeyBackup restores a previously saved keypair', async () => {
        const backups = await listKeyBackups();
        expect(backups.length).toBeGreaterThan(0);
        const targetBackup = backups[0].name;

        const restoreRes = await restoreKeyBackup(targetBackup);
        expect(restoreRes.success).toBe(true);
        expect(restoreRes.restoredBackup).toBe(targetBackup);
    });

    // ── TRIAL LICENSING & TIME WINDOW ENFORCEMENT ────────────────────────────
    describe('Time-Limited Trial Licensing & Community Isolation', () => {
        let activePrivKey;
        let activePubKey;

        beforeEach(async () => {
            activePrivKey = await fs.readFile(path.join(KEY_SANDBOX, 'ISSUER-PRIVATE-KEY.pem'), 'utf8');
            activePubKey = await fs.readFile(path.join(KEY_SANDBOX, 'licence-public.pem'), 'utf8');
        });

        test('issueTrialLicense generates a valid time-limited trial license', async () => {
            const trialLic = issueTrialLicense(
                { days: 30, licensee: 'Acme Enterprise Evaluation', edition: EDITION.TEAM },
                activePrivKey,
            );

            expect(trialLic.trial).toBe(true);
            expect(trialLic.trialDurationDays).toBe(30);
            expect(trialLic.expiresAt).toBeTruthy();

            const inspection = await inspectLicence(trialLic, activePubKey);
            expect(inspection.valid).toBe(true);
            expect(inspection.signatureVerified).toBe(true);
            expect(inspection.expired).toBe(false);
            expect(inspection.features).toContain('connectors.github');

            // This asserted `connectors.enterprise` until 2026-08-22, and passed
            // for the whole life of the licensing layer -- against an entitlement
            // that nothing implemented and nothing enforced. The test was not
            // wrong about the map; it was encoding the defect, which is why the
            // map's own audit had to come from outside the suite.
            //
            // A trial now has to carry a paid entitlement that is actually
            // SEPARATED BY THE CODE, so this assertion cannot pass on a string.
            expect(inspection.features).toContain('skills.authoring');
            expect(inspection.features).not.toContain('connectors.enterprise');
        });

        test('an active trial license allows licensed features', async () => {
            const vaultLicPath = path.join(process.env.CAIRN_VAULT_DIR || os.tmpdir(), 'licence.json');
            const activeTrial = issueTrialLicense(
                { days: 30, licensee: 'Acme Active Trial', edition: EDITION.TEAM },
                activePrivKey,
            );

            await fs.writeFile(vaultLicPath, JSON.stringify(activeTrial), 'utf8');
            const loaded = await loadLicence({ force: true });

            expect(loaded.valid).toBe(true);
            expect(loaded.edition).toBe(EDITION.TEAM);
            expect(await hasFeature('audit.export')).toBe(true);
            expect(await requireFeature('audit.export')).toBe(true);
            expect(await requireFeature('core.governance')).toBe(true);
            expect(await requireFeature('core.ledger')).toBe(true);
        });

        test('an expired trial license strictly degrades to Community and blocks gated features', async () => {
            const vaultLicPath = path.join(process.env.CAIRN_VAULT_DIR || os.tmpdir(), 'licence.json');
            const expiredTrial = issueTrialLicense(
                { days: -1, licensee: 'Acme Expired Trial', edition: EDITION.TEAM },
                activePrivKey,
            );

            await fs.writeFile(vaultLicPath, JSON.stringify(expiredTrial), 'utf8');
            const loaded = await loadLicence({ force: true });

            expect(loaded.valid).toBe(false);
            expect(loaded.edition).toBe(EDITION.COMMUNITY);
            expect(loaded.reason).toContain('Licence expired on');

            // Gated feature MUST throw and cannot be accessed
            await expect(requireFeature('audit.export')).rejects.toThrow(
                /'audit.export' is not included in the community edition/,
            );
            await expect(requireFeature('connectors.enterprise')).rejects.toThrow(
                /'connectors.enterprise' is not included in the community edition/,
            );

            // Core safety MUST remain available even on expired trial
            expect(await hasFeature('core.governance')).toBe(true);
            expect(await hasFeature('core.ledger')).toBe(true);
            expect(await hasFeature('core.sandbox')).toBe(true);
            expect(await requireFeature('core.governance')).toBe(true);
        });

        test('Community edition strictly isolates capabilities and cannot access unentitled features', async () => {
            const vaultLicPath = path.join(process.env.CAIRN_VAULT_DIR || os.tmpdir(), 'licence.json');
            // Remove licence file so system operates in pure Community mode
            await fs.rm(vaultLicPath, { force: true }).catch(() => {});

            const loaded = await loadLicence({ force: true });
            expect(loaded.edition).toBe(EDITION.COMMUNITY);

            // Unentitled features are strictly rejected
            // connectors.github, skills.authoring, mcp.unlimited and gateway.inbound
            // moved INTO Community with open core (2026-12-11); see below.
            for (const unentitled of [
                'connectors.enterprise',
                'rbac.local',
                'audit.export',
                'policy.distribution',
            ]) {
                expect(await hasFeature(unentitled)).toBe(false);
                await expect(requireFeature(unentitled)).rejects.toThrow(
                    /is not included in the community edition/,
                );
            }

            // Open core: these are free, and a Community operator must get them.
            for (const included of [
                'connectors.github',
                'skills.authoring',
                'mcp.unlimited',
                'gateway.inbound',
            ]) {
                expect(await hasFeature(included)).toBe(true);
            }

            // Core safety remains 100% active
            for (const coreFeature of [
                'core.chat',
                'core.memory',
                'core.tools',
                'core.governance',
                'core.ledger',
                'core.sandbox',
                'core.audit',
            ]) {
                expect(await hasFeature(coreFeature)).toBe(true);
                expect(await requireFeature(coreFeature)).toBe(true);
            }
        });
    });
});
