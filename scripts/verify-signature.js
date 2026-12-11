#!/usr/bin/env node
/**
 * scripts/verify-signature.js
 * ----------------------------
 * Ask the operating system whether a built artefact is signed, and refuse to
 * report anything it did not actually check.
 *
 *   node scripts/verify-signature.js                 # every artefact in dist/
 *   node scripts/verify-signature.js path/to/app.exe # named files
 *
 * Exit 0 pass · 1 fail · 2 UNCHECKED (could not look)
 *
 * ── WHY THE STRICTNESS IS NOT A SWITCH ──────────────────────────────────────
 *
 * There is no certificate today, so an unsigned artefact is the declared state and
 * not a defect — `docs/CLAIMS.md` carries it, the README says it, and every release
 * note repeats it. A verifier that hard-failed on that would be turned off within a
 * day, and a check that is routinely skipped is worse than no check.
 *
 * But a flag saying "signing is required" is the same defect one level up: someone
 * buys a certificate, configures the build, and forgets the flag — so the release
 * that was supposed to be the first signed one goes out unsigned and green.
 *
 * So strictness is DERIVED from the configuration that actually drives signing.
 * `resolveSigningMode()` is the same function `scripts/sign-windows.js` uses to
 * decide whether to sign. If it says signing is on, an unsigned artefact is a hard
 * failure here — automatically, on the same build that first turns signing on, with
 * nothing to remember.
 *
 * ── THE TRAP THIS FOUND, WHICH IS NOT OBVIOUS ───────────────────────────────
 *
 * `Get-AuthenticodeSignature` reports `Status: Valid` for a file with NO embedded
 * signature at all, when Windows finds the file's hash in a system CATALOG. Copying
 * `notepad.exe` to a temporary directory and asking about the copy returns
 * Valid / SignatureType: Catalog / CN=Microsoft Windows — verified live on
 * 2026-09-01 while writing this file.
 *
 * A catalog match is a statement about THIS MACHINE's trust database, not a
 * property of the bytes. A verifier that accepted `Status: Valid` could therefore
 * pass an artefact carrying no signature whatsoever, and the user downloading it
 * would see the unsigned-publisher warning the check said was gone.
 *
 * So a pass requires `SignatureType: Authenticode` — a signature that travels with
 * the file — and a catalog-only result is reported as UNSIGNED with that reason
 * spelled out.
 *
 * ── WHAT IT DOES NOT DO ─────────────────────────────────────────────────────
 *
 * It does not judge WHOSE certificate signed the file, beyond printing the subject.
 * Pinning a publisher name is a real control and belongs here once a certificate
 * exists to pin, because until then any pinned value would be a guess that nothing
 * could fail against.
 */

import fs from 'fs/promises';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { resolveSigningMode } from './sign-windows.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');

export const VERDICT = {
    /** An embedded signature that the OS trusts. */
    SIGNED: 'SIGNED',
    /** No signature. Not a defect while signing is off; a failure once it is on. */
    UNSIGNED: 'UNSIGNED',
    /** A signature that is present and does NOT verify. Always a failure. */
    INVALID: 'INVALID',
    /** Could not look. Never reported as a pass. */
    UNCHECKED: 'UNCHECKED',
};

/** Signable on Windows. `.dmg`/`.AppImage`/`.deb` are covered by the Ed25519 manifest instead. */
const WINDOWS_SIGNABLE = new Set(['.exe', '.msi', '.dll']);

/**
 * Turn a raw `Get-AuthenticodeSignature` result into a verdict.
 *
 * Pure and exported: every branch below is a real value observed from PowerShell,
 * and `tests/release_signature.test.js` drives all of them, including the two that
 * cannot be produced on demand (`HashMismatch`, an expired signer).
 *
 * @param {{Status?: string, SignatureType?: string, Subject?: string|null, StatusMessage?: string|null}} raw
 */
export function classifyWindowsSignature(raw) {
    const status = raw?.Status ?? null;
    const type = raw?.SignatureType ?? null;
    const subject = raw?.Subject ?? null;

    if (status === null) {
        return { verdict: VERDICT.UNCHECKED, subject, reason: 'PowerShell returned no Status field.' };
    }

    if (status === 'Valid') {
        // See the header. Catalog trust is this machine's, not the artefact's.
        if (type !== 'Authenticode') {
            return {
                verdict: VERDICT.UNSIGNED,
                subject,
                reason:
                    `Windows reports this file as trusted via ${type ?? 'an unknown mechanism'} rather than an ` +
                    `embedded Authenticode signature. A catalog match is a fact about THIS machine's trust ` +
                    `database and does not travel with the file — a user downloading it would still be warned.`,
            };
        }
        return { verdict: VERDICT.SIGNED, subject, reason: null };
    }

    if (status === 'NotSigned') {
        return { verdict: VERDICT.UNSIGNED, subject, reason: 'The file carries no signature.' };
    }

    // `UnknownError` is what a non-PE file returns — "I could not determine",
    // which is not the same as "unsigned" and must not be rendered as either a
    // pass or a defect.
    if (status === 'UnknownError') {
        return {
            verdict: VERDICT.UNCHECKED,
            subject,
            reason:
                `Windows could not evaluate this file (${raw?.StatusMessage || 'no message'}). This is the ` +
                `answer for a file that is not a Windows executable, and it is NOT evidence that the file ` +
                `is unsigned.`,
        };
    }

    // HashMismatch, NotTrusted, expired signer chains and the rest. A signature is
    // present and does not verify, which is strictly worse than none: it means the
    // bytes changed after signing, or the chain cannot be built.
    return {
        verdict: VERDICT.INVALID,
        subject,
        reason: `Windows reports the signature as ${status}${
            raw?.StatusMessage ? ` (${raw.StatusMessage})` : ''
        }. A signature that does not verify is a stronger signal than no signature at all.`,
    };
}

/** Ask Windows about one file. Returns a raw record, or throws where it cannot look. */
export function probeWindows(filePath) {
    const ps = [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        // Select before ConvertTo-Json: the full object graph includes the whole
        // certificate chain and serialises to megabytes.
        `$ErrorActionPreference='Stop'; $s = Get-AuthenticodeSignature -LiteralPath $env:CAIRN_VERIFY_TARGET; ` +
            `[pscustomobject]@{ Status = [string]$s.Status; SignatureType = [string]$s.SignatureType; ` +
            `Subject = if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { $null }; ` +
            `StatusMessage = [string]$s.StatusMessage; ` +
            `Timestamped = [bool]$s.TimeStamperCertificate } | ConvertTo-Json -Compress`,
    ];
    // ── PSModulePath MUST NOT BE INHERITED (2026-09-19) ─────────────────────
    //
    // Found by the first outside review, on a developer workstation: [W1]-[W3]
    // failed, `npm run check:signature` exited 1, and `npm run build:win` failed
    // on its final verification step -- on a machine where nothing was wrong
    // with the binaries.
    //
    // `powershell` here is Windows PowerShell 5.1. When PowerShell 7, Windows
    // Terminal or VS Code has populated `PSModulePath`, the child inherits it,
    // and autoloading `Microsoft.PowerShell.Security` for
    // `Get-AuthenticodeSignature` then reads PowerShell 7's extended type data:
    //
    //     FormatXmlUpdateException: Error in TypeData
    //     "System.Security.AccessControl.ObjectSecurity":
    //     The member AuditToString is already present.
    //     CouldNotAutoloadMatchingModule: ... could not be loaded.
    //
    // `$ErrorActionPreference='Stop'` is correct and turns that non-fatal
    // autoload conflict into an abort, so `verifyArtefact` marks a perfectly
    // good binary UNCHECKED.
    //
    // UNCHECKED is the honest verdict for what the probe saw, so the reporting
    // was right and the probe was wrong: it asked the question in an
    // environment that could not answer it. Deleting the variable makes
    // Windows PowerShell use its own default module path.
    //
    // Every casing is removed: Windows environment variables are
    // case-insensitive, and a `PsModulePath` left behind would inherit just the
    // same.
    const cleanEnv = { ...process.env, CAIRN_VERIFY_TARGET: filePath };
    for (const key of Object.keys(cleanEnv)) {
        if (key.toLowerCase() === 'psmodulepath') delete cleanEnv[key];
    }

    const out = execFileSync('powershell', ps, {
        encoding: 'utf8',
        env: cleanEnv,
    });
    return JSON.parse(out);
}

/** Ask macOS about one file. */
export function probeMac(filePath) {
    try {
        execFileSync('codesign', ['--verify', '--strict', filePath], { stdio: 'pipe' });
        let subject = null;
        try {
            const info = execFileSync('codesign', ['-dv', '--verbose=2', filePath], {
                encoding: 'utf8',
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            subject = /TeamIdentifier=(\S+)/.exec(info)?.[1] ?? null;
        } catch {
            /* the identity is a nicety; the verify above is the check */
        }
        return { Status: 'Valid', SignatureType: 'Authenticode', Subject: subject, StatusMessage: null };
    } catch (e) {
        const msg = String(e.stderr || e.message || '');
        if (/not signed at all/i.test(msg)) {
            return { Status: 'NotSigned', SignatureType: 'None', Subject: null, StatusMessage: msg.trim() };
        }
        return { Status: 'CodesignRejected', SignatureType: null, Subject: null, StatusMessage: msg.trim() };
    }
}

/**
 * Verify one file.
 * @param {string} filePath
 * @param {{platform?: string}} opts
 */
export async function verifyArtefact(filePath, { platform = process.platform } = {}) {
    const name = path.basename(filePath);
    const ext = path.extname(filePath).toLowerCase();

    try {
        await fs.access(filePath);
    } catch {
        return {
            file: name,
            verdict: VERDICT.UNCHECKED,
            reason: 'The file does not exist, so nothing was examined.',
            subject: null,
        };
    }

    if (WINDOWS_SIGNABLE.has(ext)) {
        if (platform !== 'win32') {
            return {
                file: name,
                verdict: VERDICT.UNCHECKED,
                reason: `An Authenticode signature can only be checked on Windows; this is ${platform}.`,
                subject: null,
            };
        }
        try {
            return { file: name, ...classifyWindowsSignature(probeWindows(filePath)) };
        } catch (e) {
            return {
                file: name,
                verdict: VERDICT.UNCHECKED,
                reason: `The signature probe itself failed: ${e.message}`,
                subject: null,
            };
        }
    }

    if (ext === '.dmg' || ext === '.pkg' || ext === '.app') {
        if (platform !== 'darwin') {
            return {
                file: name,
                verdict: VERDICT.UNCHECKED,
                reason: `A macOS signature can only be checked on macOS; this is ${platform}.`,
                subject: null,
            };
        }
        return { file: name, ...classifyWindowsSignature(probeMac(filePath)) };
    }

    return {
        file: name,
        verdict: VERDICT.UNCHECKED,
        reason:
            `${ext || 'this file type'} carries no OS-level code signature. Linux artefacts are covered by ` +
            `the Ed25519-signed SHA256SUMS.txt, which is a different guarantee and is checked by ` +
            `scripts/verify-release.cjs.`,
        subject: null,
    };
}

/**
 * Decide the run's outcome.
 *
 * `signingRequired` comes from the build configuration rather than a flag — see
 * the header. `INVALID` fails in every mode; `UNSIGNED` fails only once signing is
 * configured; `UNCHECKED` is never a pass but is not a defect either, so it exits 2.
 */
export function summarise(results, { signingRequired }) {
    const invalid = results.filter((r) => r.verdict === VERDICT.INVALID);
    const unsigned = results.filter((r) => r.verdict === VERDICT.UNSIGNED);
    const unchecked = results.filter((r) => r.verdict === VERDICT.UNCHECKED);
    const signed = results.filter((r) => r.verdict === VERDICT.SIGNED);

    const problems = [];
    for (const r of invalid) problems.push(`${r.file}: ${r.reason}`);
    if (signingRequired) {
        for (const r of unsigned) {
            problems.push(
                `${r.file} is UNSIGNED and signing is configured for this build. ${r.reason} ` +
                    `A build that was told to sign and produced an unsigned artefact must not be released.`,
            );
        }
    }

    return {
        ok: problems.length === 0,
        exitCode: problems.length ? 1 : signed.length === 0 && unchecked.length ? 2 : 0,
        problems,
        counts: {
            signed: signed.length,
            unsigned: unsigned.length,
            invalid: invalid.length,
            unchecked: unchecked.length,
        },
    };
}

/**
 * A build that signs must also verify its own updates.
 *
 * `verifyUpdateCodeSignature: false` is correct while there is nothing to verify —
 * `docs/RELEASE-PROCESS.md` explains why an updater with no signature to check is a
 * remote code execution channel. Once signing is on, leaving it false keeps that
 * hole open for no reason, so this refuses the combination.
 */
export function checkConfigCoherence(builderConfig, signingMode) {
    if (signingMode === 'off') return [];
    if (builderConfig?.win?.verifyUpdateCodeSignature === false) {
        return [
            `electron-builder.json sets win.verifyUpdateCodeSignature to false while signing is configured ` +
                `(${signingMode}). That setting exists because there was no certificate; there now is one. ` +
                `Set it to true.`,
        ];
    }
    return [];
}

async function main() {
    const named = process.argv.slice(2).filter((a) => !a.startsWith('--'));
    let files = named;

    if (files.length === 0) {
        try {
            const entries = await fs.readdir(DIST);
            files = entries
                .filter((f) => WINDOWS_SIGNABLE.has(path.extname(f).toLowerCase()) || /\.(dmg|pkg)$/i.test(f))
                .map((f) => path.join(DIST, f));
        } catch {
            console.error(
                '\n  UNCHECKED  There is no dist/ directory, so no artefact was examined.\n' +
                    '             Run a build first, or name files explicitly.\n',
            );
            process.exitCode = 2;
            return;
        }
    }

    if (files.length === 0) {
        console.error('\n  UNCHECKED  dist/ holds no signable artefact.\n');
        process.exitCode = 2;
        return;
    }

    const mode = resolveSigningMode(process.env);
    if (mode.mode === 'error') {
        console.error(
            `\n  FAILED  signing configuration is unusable:\n    - ${mode.problems.join('\n    - ')}\n`,
        );
        process.exitCode = 1;
        return;
    }
    const signingRequired = mode.mode !== 'off';

    const results = [];
    for (const f of files) results.push(await verifyArtefact(f));

    const builderConfig = JSON.parse(await fs.readFile(path.join(ROOT, 'electron-builder.json'), 'utf8'));
    const coherence = checkConfigCoherence(builderConfig, mode.mode);

    console.log('');
    for (const r of results) {
        const label = r.verdict.padEnd(9);
        console.log(`  ${label} ${r.file}${r.subject ? `  ← ${r.subject}` : ''}`);
        if (r.reason) console.log(`            ${r.reason}`);
    }

    const summary = summarise(results, { signingRequired });
    const problems = [...summary.problems, ...coherence];

    if (problems.length) {
        console.error('\n  FAILED\n');
        for (const p of problems) console.error(`    - ${p}`);
        console.error('');
        process.exitCode = 1;
        return;
    }

    if (!signingRequired) {
        console.log(
            `\n  ${summary.counts.unsigned} artefact(s) are unsigned, which is the DECLARED state — no ` +
                `code-signing\n  certificate is configured. docs/CLAIMS.md carries this and Windows will warn ` +
                `on first run.\n  This is reported, not passed.\n`,
        );
        process.exitCode = summary.counts.unsigned > 0 ? 0 : summary.exitCode;
        return;
    }

    console.log(`\n  PASSED  ${summary.counts.signed} artefact(s) carry a valid embedded signature.\n`);
    process.exitCode = summary.exitCode;
}

const invokedDirectly =
    process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
    main().catch((e) => {
        console.error(`verify-signature failed: ${e.message}`);
        process.exitCode = 1;
    });
}
