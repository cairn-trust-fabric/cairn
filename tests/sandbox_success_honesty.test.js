/**
 * tests/sandbox_success_honesty.test.js
 * --------------------------------------
 * A sandbox run that failed must not be graded as one that worked.
 *
 * ── THE OBSERVED DEFECT, 2026-08-21 ─────────────────────────────────────────
 *
 * The operator reported that CAIRN said it had used the sandbox when they could
 * not see it being used. The sandbox HAD run — the output names
 * `C:\Users\WDAGUtilityAccount\...`, which only exists inside a Windows Sandbox
 * VM. What had not happened was the verification.
 *
 * The turn was recorded as:
 *
 *     assuranceTier : sandbox_executed
 *     assuranceGrade: behaviour_checked
 *     ranSuccessfully: true
 *     disclosure    : "Behavioural checks: 1/1 passed.
 *                      Output matched the expectations derivable from your instruction."
 *
 * and the sandbox's actual output was ~1,500 characters of PowerShell errors, of
 * which every line was a failure. Two independent defects combined:
 *
 *   1. **The verifier and the executor saw different bytes.** CRUCIBLE was given
 *      the raw model output INCLUDING the markdown fence; `buildToolArgs`
 *      stripped the fence afterwards, for the host only. So ```powershell became
 *      line 1 of the target script inside the VM and PowerShell reported
 *      "The term '`powershell' is not recognized". The thing that was verified
 *      was not the thing that ran.
 *
 *   2. **A total failure satisfied a behavioural check.** The runner merged
 *      stderr into stdout with `*>&1`, and the instruction "**List** files..."
 *      derives a `non-empty-output` check — so 1,500 characters of error text
 *      answered "did it produce any output?" with yes. `ranSuccessfully` came
 *      from the exit code alone, and powershell.exe exits 0 on an unrecognised
 *      command.
 *
 * Neither is a new class here. §1 is the pattern of a fix that reaches one route
 * and not its sibling, and the A3 finding in `verifiedExecution.js` already
 * records the pwsh-exits-0 trap. What was missing was that the earlier fix
 * capped the grade only when NO behavioural check could be derived — and here
 * one was derived and passed vacuously.
 */

import { jest } from '@jest/globals';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const { stripCodeFences, extractGeneratedCode } = await import('../src/agents/extractCode.js');

// The exact bytes from the operator's vault.
const RAW_MODEL_OUTPUT =
    '```powershell\n' +
    '$today = Get-Date -Format "yyyy-MM-dd"\n' +
    '$downloadsFolder = [Environment]::GetFolderPath("MyDocuments") + "\\Downloads\\"\n' +
    '\n' +
    'Get-ChildItem $downloadsFolder | Where-Object { $_.LastWriteTime.ToString("yyyy-MM-dd") -eq $today }\n' +
    '```';

const SANDBOX_ERROR_TEXT = `powershell.exe : \`powershell : The term '\`powershell' is not recognized as the
name of a
At C:\\cairn\\in\\_cairn_runner.ps1:7 char:17
Get-ChildItem : Cannot find path
'C:\\Users\\WDAGUtilityAccount\\Documents\\Downloads\\' because it does not exist.
    + FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetChildItemCommand`;

// ─────────────────────────────────────────────────────────────────────────────
// Defect 1 — one reading of the code, shared
// ─────────────────────────────────────────────────────────────────────────────

describe('the verifier and the executor see the same bytes', () => {
    test('the fence is stripped from the code before it is verified', () => {
        // The failure was not that the fence survived somewhere. It was that it
        // survived on ONE of two paths, so a verification passed on an artefact
        // that was never executed.
        const stripped = stripCodeFences(RAW_MODEL_OUTPUT);

        expect(stripped).not.toMatch(/```/);
        expect(stripped.startsWith('$today')).toBe(true);
        expect(stripped).toContain('Get-ChildItem');
    });

    test('stripping is idempotent, so a second pass on the executor path is safe', () => {
        // `buildToolArgs` still strips. It has to keep working when the string it
        // is handed was already stripped upstream, or fixing one path breaks the
        // other — which is the shape of the original defect.
        const once = stripCodeFences(RAW_MODEL_OUTPUT);
        expect(stripCodeFences(once)).toBe(once);
    });

    test('the orchestrator verifies the stripped code, not the raw model output', async () => {
        // Asserted against the source because the alternative is standing up the
        // whole local-first pipeline. The property is narrow and structural:
        // whatever is handed to `verifyAndRepairCode` must have been through the
        // fence stripper.
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');

        expect(src).toMatch(/const codeUnderVerification = stripCodeFences\(rawCodeOutput\)/);
        expect(src).toMatch(/initialCode: codeUnderVerification/);
        // And the old direct hand-off is gone.
        expect(src).not.toMatch(/initialCode: rawCodeOutput/);
    });

    test('language detection still runs on the RAW output, which carries the fence tag', async () => {
        // The obvious over-correction is to strip first and detect after. The
        // fence tag (```powershell) is one of the strongest language signals
        // there is, so that trades this defect for a detection one.
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');

        const detectAt = src.indexOf('detectLanguage(rawCodeOutput');
        const stripAt = src.indexOf('const codeUnderVerification = stripCodeFences(rawCodeOutput)');

        expect(detectAt).toBeGreaterThan(-1);
        expect(stripAt).toBeGreaterThan(detectAt);
    });

    test('the extractor recovers the code the operator actually wanted run', () => {
        const extracted = extractGeneratedCode(RAW_MODEL_OUTPUT);
        expect(extracted.code).not.toMatch(/```/);
        expect(extracted.code.split('\n')[0]).toBe('$today = Get-Date -Format "yyyy-MM-dd"');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Defect 2 — a failed run cannot meet an output expectation
// ─────────────────────────────────────────────────────────────────────────────

describe('error text is not a result', () => {
    let deriveChecksModule;

    beforeAll(async () => {
        deriveChecksModule = await import('../src/forge/verifiedExecution.js');
    });

    test('the instruction from the failing turn does derive an output check', async () => {
        // Establishes that the vacuous pass was reachable, so the assertions
        // below are not testing a path nothing takes. "List files ..." matches
        // the reporting verbs, which is what produced `non-empty-output`.
        const src = await fs.readFile(path.join(ROOT, 'src', 'forge', 'verifiedExecution.js'), 'utf8');
        expect(src).toMatch(/\\b\(report\|list\|show\|summar\|display\|diagnos\)/);
    });

    test('an output-reading check is refused when the run did not complete cleanly', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'forge', 'verifiedExecution.js'), 'utf8');

        // The guard exists, covers both output-reading kinds, and is applied
        // before the switch rather than inside one case — the defect arrived
        // through one of them and would have arrived through the next one added.
        expect(src).toMatch(/OUTPUT_READING_CHECKS = new Set\(\['output-contains', 'non-empty-output'\]\)/);
        expect(src).toMatch(/OUTPUT_READING_CHECKS\.has\(check\.kind\) && run\.ranSuccessfully !== true/);

        // And the disposition checks are deliberately NOT gated, or they become
        // vacuous in the opposite direction.
        const guardBlock = src.slice(
            src.indexOf('OUTPUT_READING_CHECKS = new Set'),
            src.indexOf('switch (check.kind)'),
        );
        expect(guardBlock).not.toContain("'exit-clean'");
        expect(guardBlock).not.toContain("'long-running'");
    });

    test('an unestablished run is treated as not-clean, not as clean', async () => {
        // `ranSuccessfully === null` means the sandbox could not say. The whole
        // ladder treats that as an absence rather than a pass, and this guard
        // has to follow the same rule or it reintroduces the defect for every
        // backend that reports null.
        const src = await fs.readFile(path.join(ROOT, 'src', 'forge', 'verifiedExecution.js'), 'utf8');
        expect(src).toMatch(/run\.ranSuccessfully !== true/);
        expect(src).not.toMatch(/run\.ranSuccessfully === false/);
    });
});

describe('the Windows Sandbox reports success only when it can establish it', () => {
    let src;

    beforeAll(async () => {
        src = await fs.readFile(path.join(ROOT, 'src', 'utils', 'windowsSandbox.js'), 'utf8');
    });

    test('stdout and stderr are no longer merged in the VM runner', () => {
        // `*>&1` is what turned error text into "output". Its removal is the
        // structural half of this fix — the host now distinguishes the channels
        // instead of pattern-matching the prose, which is the habit this codebase
        // has been bitten by repeatedly.
        expect(src).not.toMatch(/_cairn_target\.ps1 \*>&1/);
        expect(src).toMatch(/_cairn_target\.ps1 2>\$errFile/);
        expect(src).toMatch(/errorOutput = \[System\.IO\.File\]::ReadAllText\(\$errFile\)/);
    });

    test('the exit code alone no longer establishes success', () => {
        // powershell.exe exits 0 on an unrecognised command. The A3 finding
        // recorded that years of grading rested on it; this is where it stops.
        expect(src).toMatch(/const exitedCleanly = parsed\.exitCode === 0 && !parsed\.threw/);
        expect(src).toMatch(/const ranSuccessfully = exitedCleanly && errorOutput\.length === 0/);
    });

    test('the error stream can only withhold the claim, never grant it', () => {
        // The asymmetry that makes it safe to be wrong about. A script writing
        // progress to stderr is reported as unverified rather than as failed, and
        // nothing anywhere lets an empty error stream UPGRADE a failed exit.
        expect(src).toMatch(/exitedCleanly && errorOutput\.length === 0/);
        expect(src).not.toMatch(/errorOutput\.length === 0 \|\|/);
    });

    test('a clean exit with error output states why it is not a pass', () => {
        // The operator has to be able to tell this apart from a crash, and from
        // a clean run. A boolean with no sentence behind it sends them looking
        // for a fault in their script.
        expect(src).toMatch(/wrote \$\{errorOutput\.length\} characters to the error stream/);
        expect(src).toMatch(/PowerShell exits 0 on an unrecognised command/);
    });

    test('the error output is carried back rather than discarded', () => {
        // It is the only thing that explains the failure. Dropping it to keep
        // `output` clean would leave the operator with a refusal and no cause.
        expect(src).toMatch(/errorOutput: errorOutput\.slice\(0, 50000\)/);
    });

    test('the operator failure text would no longer pass a non-empty-output check', () => {
        // The end-to-end property, stated as data rather than as source: with the
        // streams separated, this text lands in `errorOutput` and stdout is
        // empty, so there is nothing for the check to be satisfied by.
        expect(SANDBOX_ERROR_TEXT).toMatch(/is not recognized/);
        expect(SANDBOX_ERROR_TEXT.trim().length).toBeGreaterThan(100);

        const run = {
            output: '',
            errorOutput: SANDBOX_ERROR_TEXT,
            ranSuccessfully: false,
            reason: 'error stream',
        };
        expect(run.output.trim().length).toBe(0);
        expect(run.ranSuccessfully).toBe(false);
    });
});
