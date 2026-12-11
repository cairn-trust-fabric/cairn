/**
 * tests/licence_minter_agrees.test.js
 * ------------------------------------
 * The standalone minter and CAIRN must agree, and nobody is trusted to remember.
 *
 * ── WHY A DUPLICATE EXISTS AT ALL ───────────────────────────────────────────
 *
 * `tools/licence-minter/` is deliberately standalone: node built-ins only, no
 * install step, no repository. That is not convenience — the issuer private key
 * is the one secret whose loss cannot be repaired, and it should not have to live
 * on a development checkout to be usable.
 *
 * The price is two copies of two rules: the canonicalisation a signature is
 * computed over, and the list of editions that may be issued. **Two
 * implementations of one rule is the defect this codebase has hit in the fleet
 * table, in `detectLanguage`, in the model advisor, in the version string and in
 * the ledger actor.**
 *
 * ── SO THE AGREEMENT IS MECHANICAL ──────────────────────────────────────────
 *
 * The same shape as `tests/format_scripts_agree.test.js`: where a copy is
 * unavoidable, the copy is checked rather than watched. If the two canonical
 * functions ever produce different bytes, licences minted on the key machine
 * verify there and fail at the customer — and that failure reads as tampering,
 * which is the worst way for this defect to present.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `minter-agrees-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
await fs.mkdir(SUITE_VAULT, { recursive: true });

const minter = await import('../tools/licence-minter/cairn-licence-minter.mjs');
const lm = await import('../src/licensing/licenseManager.js');
lm.__setIssuerKeyPathsForTests(SUITE_VAULT);

const keys = lm.generateIssuerKeypair();

const PAYLOADS = [
    { edition: 'professional', licensee: 'Acme', seats: 1, issuedAt: 'a', expiresAt: 'b', nodeLock: null },
    // Key order deliberately scrambled: the whole point of canonicalisation.
    { nodeLock: null, seats: 9, licensee: 'Zeta', edition: 'enterprise', expiresAt: null, issuedAt: 'x' },
    // Unicode and quoting, because JSON escaping must match too.
    {
        edition: 'oem',
        licensee: 'Unicode & Co. "quoted"',
        seats: 1,
        issuedAt: '',
        expiresAt: null,
        nodeLock: null,
    },
    // The trial fields, which only the trial path adds.
    {
        edition: 'professional',
        licensee: 'T',
        seats: 1,
        issuedAt: 'i',
        expiresAt: 'e',
        nodeLock: null,
        trial: true,
        trialDurationDays: 30,
    },
];

describe('the two canonicalisations produce the same bytes', () => {
    test('a licence CAIRN signed verifies under the minter, and the signatures match', () => {
        // CAIRN's `canonical()` is module-private, so it is exercised through the
        // thing that uses it. Identical signatures over identical input is a
        // stronger check than comparing two functions: it fails if EITHER half
        // changes, including in ways a source comparison would miss.
        for (const payload of PAYLOADS) {
            const byCairn = lm.signLicence(payload, keys.privateKey);
            expect(minter.verify(byCairn, keys.publicKey).ok).toBe(true);

            const byMinter = minter.sign(payload, keys.privateKey);
            expect(byMinter.signature).toBe(byCairn.signature);
        }
    });

    test('and a difference would be caught', () => {
        // The negative. If this passed against tampered content, the test above
        // would be proving nothing.
        const genuine = minter.sign(PAYLOADS[0], keys.privateKey);
        const tampered = { ...genuine, licensee: 'Somebody Else' };
        expect(minter.verify(tampered, keys.publicKey).ok).toBe(false);
    });
});

describe('the two edition lists agree', () => {
    test('sellable editions match', () => {
        expect([...minter.SELLABLE_EDITIONS].sort()).toEqual([...lm.SELLABLE_EDITIONS].sort());
    });

    test('retired editions match, so neither issues what the other retired', () => {
        expect(Object.keys(minter.RETIRED_EDITIONS).sort()).toEqual(Object.keys(lm.RETIRED_EDITIONS).sort());
    });

    test('the minter refuses what CAIRN refuses, for the same reason', () => {
        // The 2026-08-23 incident: `edition: "banana"` was signed, saved, and
        // reported valid, because the inspector checks the signature and not
        // whether the edition means anything.
        expect(() => minter.assertMintable('banana')).toThrow(/not an edition CAIRN sells/i);
        expect(() => lm.assertMintable('banana')).toThrow();

        expect(() => minter.assertMintable('sovereign')).toThrow(/retired/i);
        expect(() => lm.assertMintable('sovereign')).toThrow(/retired/i);

        expect(() => minter.assertMintable('professional')).toThrow(/retired/i);
        expect(() => lm.assertMintable('professional')).toThrow(/retired/i);

        expect(minter.assertMintable('Team ')).toBe('team');
        expect(minter.assertMintable('PARTNER')).toBe('partner');
    });
});

describe('a licence minted standalone loads in CAIRN', () => {
    test('end to end: minted outside, verified and honoured inside', async () => {
        await fs.writeFile(path.join(SUITE_VAULT, 'licence-public.pem'), keys.publicKey, 'utf8');

        const licence = minter.sign(
            minter.buildPayload({ licensee: 'Standalone Ltd', edition: 'enterprise', days: 30 }),
            keys.privateKey,
        );
        await fs.writeFile(path.join(SUITE_VAULT, 'licence.json'), JSON.stringify(licence), 'utf8');

        const loaded = await lm.loadLicence({ force: true });
        expect(loaded.valid).toBe(true);
        expect(loaded.edition).toBe('enterprise');
        expect(loaded.licensee).toBe('Standalone Ltd');
        // The trial fields must survive into CAIRN's view, or a standalone-minted
        // trial would present as a purchase.
        expect(loaded.trial).toBe(true);
        expect(await lm.hasFeature('audit.export')).toBe(true);
    });
});

describe('the minter will not sign what it cannot check', () => {
    const SRC = new URL('../tools/licence-minter/cairn-licence-minter.mjs', import.meta.url);

    test('it derives the public half rather than trusting a file that may have drifted', async () => {
        const src = await fs.readFile(SRC, 'utf8');
        // A public key file that has drifted from the private one produces
        // licences that verify on the minting machine and nowhere else.
        expect(src).toMatch(/createPublicKey\(privateKeyPem\)/);
        // And it verifies before writing, so drift is caught here rather than at
        // the customer, where it reads as tampering.
        expect(src).toMatch(/signed and does not verify/i);
    });

    test('it binds loopback only — a reachable minter is a reachable signing key', async () => {
        const src = await fs.readFile(SRC, 'utf8');
        expect(src).toMatch(/listen\(opts\.port, '127\.0\.0\.1'/);
        expect(src).not.toMatch(/'0\.0\.0\.0'/);
    });

    test('it never accepts the key itself as an argument', async () => {
        const src = await fs.readFile(SRC, 'utf8');
        // A path on a command line lands in a shell history; a key VALUE lands in
        // the process table, where every other user on the machine can read it.
        const code = src.replace(/^[ \t]*(?:\/\/|\*|\/\*).*$/gm, '');
        expect(code).not.toMatch(/--private-key|--key-value|--pem\b/);
    });
});
