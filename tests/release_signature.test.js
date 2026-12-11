/**
 * tests/release_signature.test.js
 * --------------------------------
 * v3 A1, the half that can be built without a certificate.
 *
 * There is no code-signing certificate, so nothing here signs anything. What is
 * tested is everything that decides:
 *
 *   - whether this environment is asking for signing at all, and what happens when
 *     it asks for it INCOMPLETELY, which is the dangerous case
 *   - whether a raw OS answer means signed, unsigned, broken, or unknown
 *   - whether an unsigned artefact is a defect, which depends on the first
 *
 * ── THE TEST THAT CARRIES THE CLAIM ─────────────────────────────────────────
 *
 * `[W1]` verifies a REAL signed binary — the Node executable running this suite,
 * signed by the OpenJS Foundation — through the shipped code path and the real
 * Windows trust provider. Without it every other assertion here is satisfied by a
 * verifier that returns UNSIGNED unconditionally, which is the shape this project
 * keeps finding in its own guards.
 *
 * `[W2]` is its opposite and is the reason the file exists. A COPY of a
 * catalog-signed system binary reports `Status: Valid` with no embedded signature
 * anywhere in the file, because Windows found its hash in a system catalog. That
 * is a fact about this machine, not about the bytes, and a verifier that accepted
 * `Status: Valid` would pass an artefact that warns every user who downloads it.
 *
 * ── WHY THE WINDOWS BLOCK IS SKIPPED IN CI ──────────────────────────────────
 *
 * CI runs on ubuntu-latest and there is no Authenticode there to ask. The pure
 * decision functions run everywhere; the live probes run on Windows, which is
 * where the installer is built and therefore where it matters. That is a real gap
 * and is recorded rather than papered over: on Linux this suite proves the
 * classification, not that the probe returns what the classification expects.
 */

import os from 'os';
import path from 'path';
import fs from 'fs/promises';

const { resolveSigningMode, signToolArgs } = await import('../scripts/sign-windows.js');
const { classifyWindowsSignature, verifyArtefact, summarise, checkConfigCoherence, VERDICT } =
    await import('../scripts/verify-signature.js');

const AZURE = {
    AZURE_CODE_SIGNING_ENDPOINT: 'https://eus.codesigning.azure.net',
    AZURE_CODE_SIGNING_ACCOUNT: 'cairn',
    AZURE_CODE_SIGNING_PROFILE: 'cairn-public',
};

describe('A1 — the hook is actually wired to the build', () => {
    // A signing hook electron-builder never calls is worse than no hook: the day a
    // certificate arrives, the build would report success and sign nothing. The
    // 2.9.0 build put `sign` at `win.sign`, which WORKS and which electron-builder
    // 25.1.8 prints a deprecation for on every file — "please move to
    // win.signtoolOptions.<field_name>". Moving a key on the strength of a warning
    // is how a hook silently stops being called, so this pins where it lives and
    // the build log is the evidence it is honoured there.
    test('[18] electron-builder.json names the hook where electron-builder reads it', async () => {
        const cfg = JSON.parse(await fs.readFile(path.join(process.cwd(), 'electron-builder.json'), 'utf8'));
        expect(cfg.win.signtoolOptions.sign).toBe('./scripts/sign-windows.js');
        // The deprecated location must be empty, or electron-builder warns on every
        // signable file and the two could disagree.
        expect(cfg.win.sign).toBeUndefined();
        await expect(
            fs.access(path.join(process.cwd(), 'scripts', 'sign-windows.js')),
        ).resolves.toBeUndefined();
    });

    test('[19] the updater is still told not to verify, because nothing is signed yet', async () => {
        // Paired with [17]: this is the CURRENT correct value, and check:signature
        // fails the build that turns signing on without changing it.
        const cfg = JSON.parse(await fs.readFile(path.join(process.cwd(), 'electron-builder.json'), 'utf8'));
        expect(cfg.win.verifyUpdateCodeSignature).toBe(false);
        expect(checkConfigCoherence(cfg, 'off')).toEqual([]);
        expect(checkConfigCoherence(cfg, 'signtool')).toHaveLength(1);
    });
});

describe('A1 — what signing this environment asks for', () => {
    test('[1] an empty environment asks for nothing, and that is not an error', () => {
        // Today's state, and the one that must keep working: an ordinary build on a
        // machine with no certificate produces an unsigned artefact and succeeds.
        const r = resolveSigningMode({});
        expect(r.mode).toBe('off');
        expect(r.problems).toEqual([]);
    });

    test('[2] a thumbprint alone is a complete signtool configuration', () => {
        const r = resolveSigningMode({ CAIRN_SIGN_CERT_SHA1: 'AABBCC' });
        expect(r.mode).toBe('signtool');
        expect(r.sha1).toBe('AABBCC');
        expect(r.timestampUrl).toMatch(/^http/);
    });

    test('[3] a thumbprint WINS over a subject, because a subject can match two certificates', () => {
        const r = resolveSigningMode({
            CAIRN_SIGN_CERT_SHA1: 'AABBCC',
            CAIRN_SIGN_CERT_SUBJECT: 'CAIRN Ltd',
        });
        expect(r.mode).toBe('signtool');
        expect(signToolArgs(r, 'x.exe')).toContain('/sha1');
        expect(signToolArgs(r, 'x.exe')).not.toContain('/n');
    });

    test('[4] a PARTLY configured Trusted Signing setup refuses, it does not fall back to unsigned', () => {
        // The whole reason this module exists. An operator who sets two of three
        // variables must not get a successful build of unsigned installers while
        // believing they configured signing.
        const r = resolveSigningMode({
            AZURE_CODE_SIGNING_ENDPOINT: AZURE.AZURE_CODE_SIGNING_ENDPOINT,
            AZURE_CODE_SIGNING_ACCOUNT: AZURE.AZURE_CODE_SIGNING_ACCOUNT,
        });
        expect(r.mode).toBe('error');
        expect(r.problems.join(' ')).toMatch(/AZURE_CODE_SIGNING_PROFILE/);
    });

    test('[5] an intent variable with no certificate named refuses', () => {
        // Setting only the timestamp URL is a plausible half-step, and it must not
        // read as "no signing was requested".
        const r = resolveSigningMode({ CAIRN_SIGN_TIMESTAMP_URL: 'http://ts.example' });
        expect(r.mode).toBe('error');
        expect(r.problems.join(' ')).toMatch(/CAIRN_SIGN_CERT_SHA1/);
    });

    test('[6] two mechanisms at once refuses rather than picking one', () => {
        const r = resolveSigningMode({ ...AZURE, CAIRN_SIGN_CERT_SHA1: 'AABBCC' });
        expect(r.mode).toBe('error');
        expect(r.problems.join(' ')).toMatch(/one mechanism, not two/i);
    });

    test('[7] a full Trusted Signing configuration resolves, and timestamps', () => {
        const r = resolveSigningMode({ ...AZURE });
        expect(r.mode).toBe('azure');
        const args = signToolArgs(r, 'x.exe');
        // An untimestamped signature stops verifying when the certificate expires,
        // and Trusted Signing certificates last 72 hours.
        expect(args).toContain('/tr');
        expect(args[args.indexOf('/tr') + 1]).toMatch(/^http/);
    });

    test('[8] every signing mode timestamps', () => {
        for (const env of [{ CAIRN_SIGN_CERT_SHA1: 'AABBCC' }, { ...AZURE }]) {
            const args = signToolArgs(resolveSigningMode(env), 'x.exe');
            expect(args).toContain('/tr');
            expect(args).toContain('/td');
        }
    });
});

describe('A1 — what an OS answer means', () => {
    test('[9] Valid + Authenticode is signed', () => {
        const r = classifyWindowsSignature({
            Status: 'Valid',
            SignatureType: 'Authenticode',
            Subject: 'CN=X',
        });
        expect(r.verdict).toBe(VERDICT.SIGNED);
    });

    test('[10] Valid + Catalog is UNSIGNED, and says why', () => {
        // Observed live: a copy of notepad.exe returns exactly this. See [W2].
        const r = classifyWindowsSignature({
            Status: 'Valid',
            SignatureType: 'Catalog',
            Subject: 'CN=Microsoft Windows',
        });
        expect(r.verdict).toBe(VERDICT.UNSIGNED);
        expect(r.reason).toMatch(/does not travel with the file/i);
    });

    test('[11] NotSigned is unsigned', () => {
        expect(classifyWindowsSignature({ Status: 'NotSigned', SignatureType: 'None' }).verdict).toBe(
            VERDICT.UNSIGNED,
        );
    });

    test('[12] UnknownError is UNCHECKED, never unsigned', () => {
        // The answer for a file that is not a PE. Reporting it as unsigned would
        // make the verifier claim knowledge it does not have.
        const r = classifyWindowsSignature({
            Status: 'UnknownError',
            SignatureType: 'None',
            StatusMessage: 'The form specified for the subject is not one supported',
        });
        expect(r.verdict).toBe(VERDICT.UNCHECKED);
        expect(r.reason).toMatch(/NOT evidence/);
    });

    test('[13] a broken signature is INVALID, which is worse than absent', () => {
        for (const status of ['HashMismatch', 'NotTrusted', 'UnknownIdentity']) {
            expect(classifyWindowsSignature({ Status: status, SignatureType: 'Authenticode' }).verdict).toBe(
                VERDICT.INVALID,
            );
        }
    });
});

describe('A1 — whether unsigned is a defect', () => {
    const unsigned = [{ file: 'a.exe', verdict: VERDICT.UNSIGNED, reason: 'no signature' }];
    const invalid = [{ file: 'a.exe', verdict: VERDICT.INVALID, reason: 'HashMismatch' }];

    test('[14] unsigned is NOT a failure while signing is off', () => {
        expect(summarise(unsigned, { signingRequired: false }).ok).toBe(true);
    });

    test('[15] unsigned IS a failure once signing is configured — no flag to forget', () => {
        const s = summarise(unsigned, { signingRequired: true });
        expect(s.ok).toBe(false);
        expect(s.problems.join(' ')).toMatch(/must not be released/);
    });

    test('[16] a broken signature fails in BOTH modes', () => {
        expect(summarise(invalid, { signingRequired: false }).ok).toBe(false);
        expect(summarise(invalid, { signingRequired: true }).ok).toBe(false);
    });

    test('[17] signing on with verifyUpdateCodeSignature still false is refused', () => {
        const cfg = { win: { verifyUpdateCodeSignature: false } };
        expect(checkConfigCoherence(cfg, 'off')).toEqual([]);
        expect(checkConfigCoherence(cfg, 'signtool')[0]).toMatch(/Set it to true/);
        expect(checkConfigCoherence({ win: { verifyUpdateCodeSignature: true } }, 'signtool')).toEqual([]);
    });
});

const describeWin = process.platform === 'win32' ? describe : describe.skip;

describeWin('A1 — against real binaries on this machine', () => {
    let scratch;

    beforeAll(async () => {
        scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-sig-'));
    });
    afterAll(async () => {
        await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
    });

    test('[W1] a genuinely signed binary verifies — the positive control', async () => {
        // process.execPath is the Node runtime executing this test, signed by the
        // OpenJS Foundation. Without this assertion the whole suite passes against
        // a verifier that says UNSIGNED to everything.
        const r = await verifyArtefact(process.execPath);
        expect(r.verdict).toBe(VERDICT.SIGNED);
        expect(r.subject).toMatch(/OpenJS|Node/i);
    });

    test('[W2] a copy of a catalog-signed system binary does NOT count as signed', async () => {
        // The trap. Windows reports Status: Valid for this file because its hash is
        // in a system catalog — while the file itself carries no signature. Anyone
        // downloading it would be warned.
        const copy = path.join(scratch, 'copied-system-binary.exe');
        await fs.copyFile(
            path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe'),
            copy,
        );

        const r = await verifyArtefact(copy);
        expect(r.verdict).toBe(VERDICT.UNSIGNED);
        expect(r.reason).toMatch(/catalog/i);
    });

    test('[W3] a real unsigned executable is reported unsigned', async () => {
        // electron.exe as shipped by npm carries no signature — which is also what
        // CAIRN's own installer looks like today.
        const r = await verifyArtefact(
            path.join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe'),
        );
        expect(r.verdict).toBe(VERDICT.UNSIGNED);
    });

    test('[W4] a file that is not an executable is UNCHECKED, not unsigned', async () => {
        const notPe = path.join(scratch, 'not-really.exe');
        await fs.writeFile(notPe, 'this is text');
        const r = await verifyArtefact(notPe);
        expect(r.verdict).toBe(VERDICT.UNCHECKED);
    });

    test('[W5] a missing file is UNCHECKED — a verifier must not pass what it did not read', async () => {
        const r = await verifyArtefact(path.join(scratch, 'nothing-here.exe'));
        expect(r.verdict).toBe(VERDICT.UNCHECKED);
        expect(r.reason).toMatch(/does not exist/);
    });
});
