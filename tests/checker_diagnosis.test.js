/**
 * tests/checker_diagnosis.test.js
 * --------------------------------
 * Acceptance suite for the worst artefact this project has put in a vault.
 *
 * WHAT HAPPENED, 2026-08-13. The operator asked for a Downloads-folder monitor.
 * FORGE generated one, the PowerShell checker found a genuine parse error, and
 * the repair loop was handed this as "the syntax error in your code":
 *
 *   Command failed: powershell -NoProfile -NonInteractive -Command $e = $null;
 *   [void][System.Management.Automation.Language.Parser]::ParseFile('C:\...\
 *   cairn-syntax\syntax_check_1786645036982_c8f9e32c.ps1', [ref]$null, [ref]$e);
 *   if ($e -and $e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 }
 *   else { exit 0 }
 *
 * That is Node's `execFile` error message — a description of the INVOCATION,
 * containing CAIRN's own checker command and nothing about the operator's code.
 * `runProc` mapped it into `stderr` via `String(stderr || err?.message || '')`,
 * reached only because the PowerShell harness writes its parse errors to STDOUT,
 * so stderr was empty exactly when the real diagnosis existed.
 *
 * The model, asked to fix code whose reported error was a PowerShell one-liner,
 * rewrote the script to BE that one-liner. Iteration 2 parsed cleanly — it is our
 * own valid PowerShell — Strix found nothing, `success: true` was recorded, and
 * `monitor_downloads.ps1` was written to the vault containing the syntax checker.
 * Running it produced "Could not find file ...syntax_check_....ps1", because
 * verifier.js unlinks that temp file in its own `finally`.
 *
 * Six components, each behaving correctly, producing a confident wrong answer.
 *
 * These are pure-function tests on purpose. Staging a real parse error would make
 * the suite depend on PowerShell being installed, which §9 lesson 4 records as a
 * test of the machine rather than of the code.
 */

import { checkerDiagnosis } from '../src/forge/verifier.js';
import { describeProcessFailure } from '../tools/executor.js';
import { describeOwnMachinery } from '../src/agents/extractCode.js';

// The exact strings measured on the operator's machine on 2026-08-13.
const NODE_INVOCATION_MESSAGE =
    'Command failed: powershell -NoProfile -NonInteractive -Command $e = $null; ' +
    "[void][System.Management.Automation.Language.Parser]::ParseFile('C:\\Users\\alex\\AppData\\Local\\Temp\\" +
    "cairn-syntax\\syntax_check_1786645036982_c8f9e32c.ps1', [ref]$null, [ref]$e); " +
    'if ($e -and $e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 } else { exit 0 }';

const REAL_PARSE_ERRORS =
    "Missing closing '}' in statement block or type definition.\r\n" +
    "Missing closing ')' after expression in 'if' statement.\r\n";

describe('the checker reports what the checker said, never how it was invoked', () => {
    test('parse errors on stdout are the diagnosis, even though stderr is empty', () => {
        // The measured shape: PowerShell's ParseFile harness prints through
        // `$e | ForEach-Object { $_.Message }`, which is stdout. The old code read
        // stderr first, found it empty, and fell through to Node's message.
        const diagnosis = checkerDiagnosis({
            stdout: REAL_PARSE_ERRORS,
            stderr: '',
            errorMessage: NODE_INVOCATION_MESSAGE,
        });

        expect(diagnosis).toMatch(/Missing closing '\}'/);
        expect(diagnosis).toMatch(/Missing closing '\)'/);
        // The property that matters: Node's account of the command line must not
        // be reachable from a diagnosis at all.
        expect(diagnosis).not.toMatch(/Command failed/);
        expect(diagnosis).not.toMatch(/ParseFile/);
    });

    test('stderr is still read — a malformed -Command lands there, not on stdout', () => {
        // The fix must not swap one stream for the other. Both are read.
        const diagnosis = checkerDiagnosis({
            stdout: '',
            stderr: 'At line:1 char:163\nAn empty pipe element is not allowed.',
            errorMessage: NODE_INVOCATION_MESSAGE,
        });
        expect(diagnosis).toMatch(/empty pipe element/i);
        expect(diagnosis).not.toMatch(/Command failed/);
    });

    test('a rejection with nothing on either stream is NOT a diagnosis', () => {
        // null, not ''. The caller branches on this to return
        // {valid: true, checked: false} — a checker that rejects the code and
        // cannot say why has not judged it, and must not drive a repair. Same
        // rule the canary probe already applies one level up.
        expect(
            checkerDiagnosis({ stdout: '', stderr: '   \n ', errorMessage: NODE_INVOCATION_MESSAGE }),
        ).toBeNull();
    });
});

describe('an execution failure reports the program, not the command line', () => {
    test("Node's 'Command failed: <cmd>' never reaches the operator as a diagnosis", () => {
        // Verbatim from turn 1 of the operator's session:
        //   "The script failed with the error: Command failed: powershell.exe
        //    -NoProfile -NonInteractive -ExecutionPolicy Bypass -File
        //    C:\...\vault\scripts\monitor_downloads.ps1"
        // — a sentence that reads as a diagnosis, names their own script, and
        // says only that a command which failed was run.
        const err = {
            message:
                'Command failed: powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass ' +
                '-File C:\\Users\\alex\\vault\\scripts\\monitor_downloads.ps1',
            code: 1,
        };
        const described = describeProcessFailure(err, '', '');
        expect(described).not.toMatch(/Command failed/);
        expect(described).not.toMatch(/monitor_downloads\.ps1/);
        // With nothing printed, the exit code is the only fact available and is
        // reported as the only fact available.
        expect(described).toMatch(/exited with code 1/);
        expect(described).toMatch(/printed nothing/i);
    });

    test('output the script actually produced is preferred over anything else', () => {
        const err = { message: 'Command failed: powershell.exe -File x.ps1', code: 1 };
        expect(describeProcessFailure(err, 'Access to the path is denied.', '')).toMatch(/path is denied/);
        expect(describeProcessFailure(err, '', 'Get-Foo is not recognized.')).toMatch(/not recognized/);
    });

    test('a timeout says it was terminated rather than inventing an exit code', () => {
        const described = describeProcessFailure({ killed: true, signal: 'SIGTERM' }, '', '');
        expect(described).toMatch(/terminated/i);
        expect(described).not.toMatch(/Command failed/);
    });
});

describe("CAIRN's own machinery is refused at the vault boundary", () => {
    // The file that actually reached the operator's vault, byte for byte.
    const THE_ARTEFACT = `$e = $null
[void][System.Management.Automation.Language.Parser]::ParseFile('C:\\Users\\alex\\AppData\\Local\\Temp\\cairn-syntax\\syntax_check_1786645036982_c8f9e32c.ps1', [ref]$null, [ref]$e)
if ($e -and $e.Count -gt 0) {
    $e | ForEach-Object { $_.Message }
    exit 1
} else {
    exit 0
}`;

    test('the syntax-check harness is recognised, and the refusal names the real fault', () => {
        const found = describeOwnMachinery(THE_ARTEFACT);
        expect(found).not.toBeNull();
        expect(found.what).toMatch(/syntax-checking harness/i);
        // The operator did nothing wrong and their request was reasonable, so the
        // message must not send them looking for a mistake they did not make.
        expect(found.why).toMatch(/fault is upstream/i);
        expect(found.why).toMatch(/nothing about the original instruction was wrong/i);
    });

    test('it matches on THIS project\'s paths, not on "looks like a parser"', () => {
        // An operator may legitimately want ParseFile in a script of their own —
        // a linter, a pre-commit check. Refusing that would be a false positive
        // in a hard refusal, which is worse than the leak it guards against.
        const legitimate = `$errors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile($PSScriptRoot + '\\build.ps1', [ref]$null, [ref]$errors)
if ($errors) { throw 'build.ps1 does not parse' }`;
        expect(describeOwnMachinery(legitimate)).toBeNull();

        // Ordinary scripts are untouched.
        expect(describeOwnMachinery('Get-ChildItem $env:USERPROFILE\\Downloads')).toBeNull();
        expect(describeOwnMachinery('')).toBeNull();
    });

    test('the temp filename alone is enough, without the directory', () => {
        // Both markers are checked independently: a path assembled differently,
        // or logged and re-emitted without the folder, is the same artefact.
        expect(describeOwnMachinery('Get-Content syntax_check_1786645036982_c8f9e32c.ps1')).not.toBeNull();
    });
});
