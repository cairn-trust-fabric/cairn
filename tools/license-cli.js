#!/usr/bin/env node
/**
 * tools/license-cli.js
 * --------------------
 * Interactive CLI & tool for CAIRN license key generation, key rotation,
 * fingerprint calculation, and license file inspection.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { select, input, confirm, number } from '@inquirer/prompts';
import { ROOT_DIR } from '../config/index.js';
import {
    EDITION,
    SELLABLE_EDITIONS,
    assertMintable,
    FEATURES,
    signLicence,
    generateIssuerKeypair,
    rotateIssuerKeypair,
    getKeyStatus,
    machineFingerprint,
    inspectLicence,
    saveMintedCustomerLicense,
    CUSTOMER_LICENSE_OUTPUT_DIR,
} from '../src/licensing/licenseManager.js';

function resolvePrivateKeyPath(args = []) {
    const keyIdx = args.findIndex((a) => a === '--key' || a === '-k');
    if (keyIdx !== -1 && args[keyIdx + 1]) {
        return args[keyIdx + 1];
    }
    if (process.env.CAIRN_ISSUER_KEY_PATH) {
        return process.env.CAIRN_ISSUER_KEY_PATH;
    }
    return path.join(ROOT_DIR, 'ISSUER-PRIVATE-KEY.pem');
}

async function main() {
    const args = process.argv.slice(2);

    if (args.includes('--fingerprint') || args.includes('-f')) {
        const fp = await machineFingerprint();
        console.log(`\nMachine Fingerprint (SHA-256): ${fp}\n`);
        return;
    }

    if (args.includes('--rotate') || args.includes('-r')) {
        const tagIdx = args.findIndex((a) => a === '--tag');
        const backupTag = tagIdx !== -1 ? args[tagIdx + 1] : 'cli_rotation';
        console.log('\nRotating issuer keypair...');
        const res = await rotateIssuerKeypair({ backupTag });
        console.log(`OK Rotation successful!`);
        console.log(` New Public Key Fingerprint: ${res.publicKeyFingerprint}`);
        console.log(` Previous key backed up to: ${res.backupName}\n`);
        return;
    }

    if (args.includes('--inspect') || args.includes('-i')) {
        const fileIdx = args.findIndex((a) => a === '--inspect' || a === '-i');
        const filePath = args[fileIdx + 1];
        if (!filePath) {
            console.error(
                'Error: Please provide a file path to inspect (e.g. node tools/license-cli.js -i acme-licence.json)',
            );
            process.exit(1);
        }
        const content = await fs.readFile(filePath, 'utf8');
        const res = await inspectLicence(content);
        console.log('\n=== License Inspection Result ===');
        console.log(`Status:            ${res.valid ? 'VALID OK' : 'NOT USABLE HERE FAIL'}`);
        console.log(`Signature Match:   ${res.signatureVerified ? 'YES OK' : 'NO FAIL'}`);
        // Node-lock is part of whether a licence will actually work here, so it is
        // reported next to the signature rather than buried in the payload dump.
        if (res.nodeLocked) {
            console.log(
                `Node Lock:         ${res.nodeLockMatches ? 'MATCHES THIS MACHINE OK' : 'DIFFERENT MACHINE FAIL'}`,
            );
            console.log(`This Machine:      ${res.thisMachineFingerprint}`);
        } else {
            console.log('Node Lock:         none (portable)');
        }
        if (res.reason) console.log(`Reason:            ${res.reason}`);
        if (res.reason) console.log(`Reason:            ${res.reason}`);
        console.log(`Payload:           ${JSON.stringify(res.payload, null, 2)}`);
        console.log(`Entitlements (${res.features.length}): ${res.features.join(', ')}\n`);
        return;
    }

    // Interactive Menu Mode
    console.log('\n=============================================');
    console.log(' CAIRN License Key & Key Rotation Tool');
    console.log('=============================================\n');

    const action = await select({
        message: 'What action would you like to perform?',
        choices: [
            { name: ' Mint / Issue a Customer License', value: 'mint' },
            { name: ' Rotate Issuer Keypair (Generate New Keys)', value: 'rotate' },
            { name: ' Inspect & Verify a License File', value: 'inspect' },
            { name: ' Print Machine Fingerprint for Node-Locking', value: 'fingerprint' },
            { name: 'ℹ View Active Key & Subsystem Status', value: 'status' },
            { name: 'FAIL Exit', value: 'exit' },
        ],
    });

    if (action === 'exit') process.exit(0);

    if (action === 'status') {
        const status = await getKeyStatus();
        console.log('\n--- Issuer Key Status ---');
        console.log(`Private Key Present: ${status.hasPrivateKey ? 'YES OK' : 'NO FAIL'}`);
        console.log(`Public Key Present:  ${status.hasPublicKey ? 'YES OK' : 'NO FAIL'}`);
        console.log(`Public Key Fingerprint: ${status.publicKeyFingerprint || 'None'}`);
        console.log(`Total Backups:       ${status.backupCount}\n`);
        return;
    }

    if (action === 'fingerprint') {
        const fp = await machineFingerprint();
        console.log(`\nMachine Fingerprint (SHA-256): ${fp}\n`);
        return;
    }

    if (action === 'rotate') {
        const confirmRotate = await confirm({
            message: 'WARNING: Rotating invalidates ALL previously issued licenses. Continue?',
            default: false,
        });

        if (!confirmRotate) {
            console.log('Rotation cancelled.');
            return;
        }

        const backupTag = await input({
            message: 'Enter an optional backup label/tag:',
            default: 'manual_cli_rotation',
        });

        const res = await rotateIssuerKeypair({ backupTag });
        console.log(`\nOK Rotation complete!`);
        console.log(` New Public Key Fingerprint: ${res.publicKeyFingerprint}`);
        console.log(` Backup saved to: vault/keys_backup/${res.backupName}\n`);
        return;
    }

    if (action === 'inspect') {
        const filePath = await input({
            message: 'Path to licence.json file:',
            default: 'licence.json',
        });

        try {
            const raw = await fs.readFile(filePath, 'utf8');
            const res = await inspectLicence(raw);
            console.log('\n=== Inspection Results ===');
            console.log(`Status:            ${res.valid ? 'VALID OK' : 'NOT USABLE HERE FAIL'}`);
            console.log(`Signature Match:   ${res.signatureVerified ? 'YES OK' : 'NO FAIL'}`);
            // Node-lock is part of whether a licence will actually work here, so it is
            // reported next to the signature rather than buried in the payload dump.
            if (res.nodeLocked) {
                console.log(
                    `Node Lock:         ${res.nodeLockMatches ? 'MATCHES THIS MACHINE OK' : 'DIFFERENT MACHINE FAIL'}`,
                );
                console.log(`This Machine:      ${res.thisMachineFingerprint}`);
            } else {
                console.log('Node Lock:         none (portable)');
            }
            if (res.reason) console.log(`Reason:            ${res.reason}`);
            if (res.reason) console.log(`Reason:            ${res.reason}`);
            console.log(`Edition:           ${res.payload?.edition}`);
            console.log(`Licensee:          ${res.payload?.licensee}`);
            console.log(`Seats:             ${res.payload?.seats}`);
            console.log(`Expires At:        ${res.payload?.expiresAt || 'Perpetual'}`);
            console.log(`Capabilities:      ${res.features.join(', ')}\n`);
        } catch (e) {
            console.error(`\nError reading file: ${e.message}\n`);
        }
        return;
    }

    if (action === 'mint') {
        let privateKey = null;
        const candidates = [
            resolvePrivateKeyPath(args),
            path.join('D:', 'CAIRN_LICENSE', 'ISSUER-PRIVATE-KEY.pem'),
            path.join('D:', 'CAIRN_LICENSE', 'licence-private.pem'),
            path.join('D:', 'CAIRN_LICENSE', 'private.pem'),
            path.join('D:', 'CAIRN_LICENSE', 'key.pem'),
            path.join(ROOT_DIR, 'ISSUER-PRIVATE-KEY.pem'),
        ];

        for (const candidate of candidates) {
            try {
                privateKey = await fs.readFile(candidate, 'utf8');
                console.log(`Loaded issuer private key from: ${candidate}`);
                break;
            } catch {}
        }

        if (!privateKey) {
            console.log('\nPrivate key missing! Generating a new keypair first...');
            const rotated = await rotateIssuerKeypair({ backupTag: 'initial_setup' });
            console.log(`Generated new issuer key (${rotated.publicKeyFingerprint})\n`);
            privateKey = await fs.readFile(path.join(ROOT_DIR, 'ISSUER-PRIVATE-KEY.pem'), 'utf8');
        }

        const edChoice = await select({
            message: 'Select Edition:',
            // SELLABLE, not every edition. A retired one stays honoured for whoever
            // holds it and must not appear in a picker for a new licence.
            choices: SELLABLE_EDITIONS.map((e) => ({ name: e.toUpperCase(), value: e })),
        });

        const licensee = await input({
            message: 'Licensee / Customer Name:',
            default: 'Acme Ltd',
        });

        const seats = await number({
            message: 'Seat Limit:',
            default: 10,
        });

        const expChoice = await select({
            message: 'Expiration Period:',
            choices: [
                { name: '1 Year (Default)', value: '1year' },
                { name: '30 Days (Evaluation)', value: '30days' },
                { name: 'Perpetual (No Expiry)', value: 'perpetual' },
            ],
        });

        let expiresAt = null;
        const now = new Date();
        if (expChoice === '1year') {
            const exp = new Date(now);
            exp.setFullYear(now.getFullYear() + 1);
            expiresAt = exp.toISOString();
        } else if (expChoice === '30days') {
            const exp = new Date(now);
            exp.setDate(now.getDate() + 30);
            expiresAt = exp.toISOString();
        }

        const lockOption = await confirm({
            message: 'Do you want to node-lock this license to a specific machine fingerprint?',
            default: false,
        });

        let nodeLock = null;
        if (lockOption) {
            const localFp = await machineFingerprint();
            nodeLock = await input({
                message: 'Enter SHA-256 machine fingerprint:',
                default: localFp,
            });
        }

        const payload = {
            edition: edChoice,
            licensee,
            seats,
            issuedAt: now.toISOString(),
            expiresAt,
            nodeLock,
        };

        const signedLicence = signLicence(payload, privateKey);
        const saveResult = await saveMintedCustomerLicense(signedLicence);

        console.log(`\nOK License successfully issued and saved to:`);
        console.log(`   ${saveResult.path}`);
        if (saveResult.warning) {
            console.log(`   Note: ${saveResult.warning}`);
        }
        console.log('\nPayload Preview:');
        console.log(JSON.stringify(signedLicence, null, 2));
        console.log('');
    }
}

main().catch((err) => {
    console.error('Fatal CLI Error:', err);
    process.exit(1);
});
