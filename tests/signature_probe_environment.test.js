/**
 * tests/signature_probe_environment.test.js
 * -----------------------------------------
 * The signature probe must ask its question in an environment that can answer it.
 *
 * ── THE DEFECT, FOUND BY THE FIRST OUTSIDE REVIEW (2026-09-19) ──────────────
 *
 * On a developer workstation, `[W1]`, `[W2]` and `[W3]` in
 * tests/release_signature.test.js failed, `npm run check:signature` exited 1,
 * and `npm run build:win` failed on its final verification step -- with nothing
 * wrong with any of the binaries.
 *
 * `probeWindows` spawns `powershell` (Windows PowerShell 5.1) with
 * `{ ...process.env }`. Where PowerShell 7, Windows Terminal or VS Code has
 * populated `PSModulePath`, the child inherits it, and autoloading
 * `Microsoft.PowerShell.Security` for `Get-AuthenticodeSignature` reads
 * PowerShell 7's extended type data:
 *
 *     FormatXmlUpdateException: ... The member AuditToString is already present.
 *     CouldNotAutoloadMatchingModule: ... could not be loaded.
 *
 * `$ErrorActionPreference='Stop'` turns that non-fatal conflict into an abort,
 * and `verifyArtefact` marks a good binary UNCHECKED.
 *
 * ── WHY IT SURVIVED, AND WHY THIS FILE IS NOT WINDOWS-ONLY ──────────────────
 *
 * The tests that exercise the probe are gated behind
 * `process.platform === 'win32' ? describe : describe.skip`, and CI runs on
 * ubuntu-latest, where there is no Authenticode to ask. The release_signature
 * suite says so about itself -- *"That is a real gap"* -- and the gap is what
 * let a build-breaking defect sit on a developer's machine while CI stayed
 * green.
 *
 * So this file asserts the property WITHOUT Windows: what the probe puts in the
 * child environment is a fact about this code, readable on any platform. It
 * does not replace running the probe on Windows; it stops this particular
 * regression from being invisible to CI again.
 */

import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';

const SOURCE = fileURLToPath(new URL('../scripts/verify-signature.js', import.meta.url));

describe('the Windows signature probe does not inherit a hostile module path', () => {
    let src;
    beforeAll(async () => {
        src = await readFile(SOURCE, 'utf8');
    });

    test('the file really was read, so the assertions below are not vacuous', () => {
        expect(src).toContain('export function probeWindows');
        expect(src).toContain('Get-AuthenticodeSignature');
    });

    test('THE PROPERTY: PSModulePath is stripped from the child environment', () => {
        // Case-insensitively, because Windows environment variables are, and a
        // `PsModulePath` left behind would be inherited just the same.
        expect(src).toMatch(/toLowerCase\(\)\s*===\s*'psmodulepath'/);
        expect(src).toMatch(/delete\s+cleanEnv\[key\]/);
    });

    test('and the probe spawns with the SANITISED environment, not process.env', () => {
        const probe = src.slice(src.indexOf('export function probeWindows'));
        const spawn = probe.slice(probe.indexOf('execFileSync('), probe.indexOf('return JSON.parse'));
        expect(spawn).toContain('env: cleanEnv');
        // The defect in one line: the spawn used to read `{ ...process.env, ... }`
        // directly, which is what carried PSModulePath in.
        expect(spawn).not.toMatch(/env:\s*\{\s*\.\.\.process\.env/);
    });

    test('the target is still delivered by environment variable, not interpolated', () => {
        // Unchanged by the fix and asserted so it stays that way: the file path
        // reaches PowerShell as $env:CAIRN_VERIFY_TARGET rather than inside the
        // -Command string. Same rule as tests/shell_injection_surface.test.js.
        expect(src).toContain('$env:CAIRN_VERIFY_TARGET');
        expect(src).toMatch(/CAIRN_VERIFY_TARGET:\s*filePath/);
    });
});
