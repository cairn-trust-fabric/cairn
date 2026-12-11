/**
 * tests/toolchain_honesty.test.js
 * --------------------------------
 * One rule, pinned down from every direction it can be broken:
 *
 *   CAIRN may refuse to judge the operator's code. It may never blame the
 *   operator's code for CAIRN's own missing tools.
 *
 * WHY THIS SUITE EXISTS
 * The syntax stage used to run an external checker and treat any non-zero exit as
 * "this code is broken". A non-zero exit has two unrelated causes:
 *
 *   (a) the code genuinely has a syntax error   → repair is the right response
 *   (b) the checker could not run at all        → repair is futile and dishonest
 *
 * On a stock Windows 11 machine `python` resolves to the Microsoft Store app
 * execution alias: it exists, it runs, it prints "Python was not found" and exits
 * 9009. Indistinguishable from a failed compile. FORGE ran three repair cycles on
 * valid Python, each failing identically, and told the operator "unable to generate
 * functional code" — a missing PATH entry reported as a model-quality failure, which
 * sends the diagnosis in exactly the wrong direction.
 *
 * The two cases cannot be separated by reading stderr without guessing at message
 * strings across interpreter versions and locales. So the checker is probed with two
 * canaries whose verdicts are already known, and is only believed if it accepts the
 * valid one and rejects the invalid one.
 *
 * THE SECOND FAILURE MODE IS WORSE THAN THE FIRST
 * A checker that accepts everything looks like success. It produces confident
 * approval of code that nothing ever parsed. The probe has to catch that too, which
 * is why the bad canary is not optional.
 *
 * HOW THE UNUSABLE-CHECKER CASES ARE STAGED
 * By substituting the candidate binary list, not by emptying PATH. The first draft
 * of this suite emptied PATH and passed on Linux while proving nothing on Windows:
 * CreateProcess searches the application directory, the current directory, System32
 * and the Windows directory before consulting PATH at all, and `py.exe` installs
 * into C:\Windows — so Python was still found with PATH set to an empty folder, and
 * the checker correctly reported itself as usable. The test was wrong, not the code.
 *
 * The stand-in interpreters are real programs — small Node scripts launched as
 * separate processes — so what runs is the genuine spawn-and-read-exit-code path.
 * A mocked exec would have happily reproduced the original bug. Running them under
 * `process.execPath` avoids .cmd shims, which Node has refused to spawn without a
 * shell since the fix for CVE-2024-27980, and a shell is exactly what the
 * production code must not use.
 */

import fs from 'fs';
import { execFileSync } from 'child_process';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import {
    validateSyntax,
    resetToolchainProbe,
    describeVerificationCapability,
    verifyAndRepairCode,
} from '../src/forge/verifier.js';
import { classifyEnvironmentFailure } from '../tools/executor.js';
import {
    __setSandboxAvailabilityForTests,
    __getSandboxLaunchCount,
    __resetSandboxLaunchCount,
} from '../src/utils/windowsSandbox.js';

/**
 * Sandbox absence is STAGED, never assumed.
 *
 * The end-to-end case below is named "no host parser and no sandbox". It staged
 * the parser and relied on the machine not having a sandbox — which was true on
 * Windows Home and stopped being true the day the operator upgraded to Pro. From
 * that moment the test launched a real disposable VM, took over 60 seconds, timed
 * out, and had quietly stopped testing what its name claims.
 *
 * A precondition that depends on the host's capabilities is not a precondition.
 */
const STAGED_NO_SANDBOX = {
    available: false,
    canBeEnabled: false,
    edition: 'staged-for-test',
    reason: 'Windows Sandbox is staged as unavailable for this test, so no VM is launched and the result does not depend on the host edition.',
};

const ORIGINAL_PATH = process.env.PATH;
const ORIGINAL_CWD = process.cwd();
let shimRoot;

/**
 * Write a stand-in interpreter and return it as a candidate entry. It is launched
 * as `node <script> <whatever args the checker passes>` and ignores those args, so
 * its verdict is fixed by construction.
 */
function fakeInterpreter(name, body) {
    const file = path.join(shimRoot, `${name}.cjs`);
    fs.writeFileSync(file, body, 'utf8');
    return { bin: process.execPath, pre: [file] };
}

/** Exists, runs, rejects everything — the Microsoft Store app-execution alias. */
const STORE_STUB =
    'process.stderr.write("Python was not found; run without arguments to install from the Microsoft Store.\\n");\nprocess.exit(9009);\n';

/** Exits 0 no matter what it is given — approves code nothing ever parsed. */
const RUBBER_STAMP = 'process.exit(0);\n';

/** A name that cannot resolve on any platform. */
const ABSENT = { bin: 'cairn-definitely-not-installed-9d3f', pre: [] };

beforeAll(() => {
    shimRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-toolchain-'));
});

afterEach(() => {
    process.env.PATH = ORIGINAL_PATH;
    process.chdir(ORIGINAL_CWD);
    resetToolchainProbe();
});

afterAll(async () => {
    await fsp.rm(shimRoot, { recursive: true, force: true }).catch(() => {});
});

describe('JavaScript checking has no external dependency', () => {
    // The JS checker parses in process (V8 for scripts, acorn for modules), so it
    // cannot be absent: it is part of the thing running this test. Proven by
    // emptying PATH entirely.
    test('valid JavaScript passes with an empty PATH and a foreign cwd', async () => {
        process.env.PATH = '';
        process.chdir(os.tmpdir()); // packaged apps do not run from the app directory
        const r = await validateSyntax('const a = 1;\nfunction f() { return a; }\n', 'javascript');
        expect(r).toMatchObject({ valid: true, checked: true });
    });

    test('broken JavaScript is still genuinely rejected', async () => {
        process.env.PATH = '';
        const r = await validateSyntax('const = ;\nfunction (\n', 'javascript');
        expect(r.valid).toBe(false);
        expect(r.checked).toBe(true);
    });

    test('ESM syntax is not misread as a syntax error', async () => {
        // A CommonJS parse of `import`/`export` throws. Reading that as a defect
        // would have made every ES-module artefact "broken" and unrepairable.
        const r = await validateSyntax("import fs from 'fs';\nexport const x = 1;\n", 'javascript');
        expect(r).toMatchObject({ valid: true, checked: true });
    });
});

describe('an unusable checker produces no opinion, never a verdict', () => {
    test('interpreter genuinely absent', async () => {
        resetToolchainProbe({ python: [ABSENT] });
        const r = await validateSyntax('import os\nprint(os.getcwd())\n', 'python');

        expect(r.valid).toBe(true); // not a defect
        expect(r.checked).toBe(false); // and not a pass either
        expect(r.reason).toMatch(/not installed or not on PATH/i);
        // The disclaimer is the point of the whole exercise.
        expect(r.reason).toMatch(/says nothing about whether the code is correct/i);
    });

    test('Microsoft Store stub: exists, runs, rejects everything', async () => {
        resetToolchainProbe({ python: [fakeInterpreter('store', STORE_STUB)] });
        const r = await validateSyntax('a = 1\nprint(a)\n', 'python');

        // This is the exact Windows 11 case that produced three futile repairs.
        expect(r.valid).toBe(true);
        expect(r.checked).toBe(false);
        expect(r.reason).toMatch(/rejected known-valid python/i);
        expect(r.reason).toMatch(/cannot be trusted/i);
    });

    test('a checker that accepts everything is rejected, not believed', async () => {
        resetToolchainProbe({ python: [fakeInterpreter('yes', RUBBER_STAMP)] });
        // Deliberately invalid Python. A naive implementation reports "valid,
        // checked" here — confident approval of something nothing parsed.
        const r = await validateSyntax('def (:\n  pass\n', 'python');

        expect(r.checked).toBe(false);
        expect(r.reason).toMatch(/not actually parsing/i);
    });

    test('an unrecognised language is unchecked, not silently approved', async () => {
        const r = await validateSyntax('some rust code', 'rust');
        expect(r).toMatchObject({ valid: true, checked: false });
        expect(r.reason).toMatch(/no syntax checker/i);
    });

    test('a fault inside the checker degrades to no opinion rather than throwing', async () => {
        // A caller bug must not surface as a verdict against the operator's code,
        // and must not crash the pipeline.
        const r = await validateSyntax(undefined, 'python');
        expect(r).toMatchObject({ valid: true, checked: false });
    });
});

describe('a working checker is still fully trusted', () => {
    // Guards the opposite regression: making everything "unchecked" would also
    // satisfy every test above while destroying the feature.
    const hasPython = (() => {
        try {
            execFileSync('python3', ['-c', 'pass'], { stdio: 'ignore' });
            return true;
        } catch {
            return false;
        }
    })();
    const maybe = hasPython ? test : test.skip;

    maybe('valid Python is confirmed, and marked as actually checked', async () => {
        const r = await validateSyntax('import os\na = 1\nprint(a)\n', 'python');
        expect(r).toMatchObject({ valid: true, checked: true });
        expect(r.checker).toBeTruthy();
    });

    maybe('broken Python is caught and reported as a real defect', async () => {
        const r = await validateSyntax('def (:\n  pass\n', 'python');
        expect(r.valid).toBe(false);
        expect(r.checked).toBe(true);
    });
});

describe('the operator can see what this machine can verify', () => {
    test('capability report names the checker or explains its absence', async () => {
        const cap = await describeVerificationCapability();
        for (const lang of ['javascript', 'python', 'powershell']) {
            expect(cap[lang]).toBeDefined();
            // Never "unavailable" with no explanation — an unexplained limit is
            // indistinguishable from a bug to the person reading it.
            if (!cap[lang].usable) expect(cap[lang].reason).toBeTruthy();
            else expect(cap[lang].checker).toBeTruthy();
        }
        expect(cap.javascript.usable).toBe(true);
    });
});

describe('end to end: a missing toolchain never blocks delivery', () => {
    test('PowerShell with no host parser and no sandbox still returns the code', async () => {
        // Both gaps staged explicitly. Neither is inferred from what this machine
        // happens to have installed.
        resetToolchainProbe({ powershell: [ABSENT] });
        __setSandboxAvailabilityForTests(STAGED_NO_SANDBOX);
        const code = [
            "$cpu = Get-Counter '\\Processor(_Total)\\% Processor Time'",
            '$mem = Get-CimInstance Win32_OperatingSystem',
            'Write-Output "CPU: $($cpu.CounterSamples.CookedValue)"',
        ].join('\n');

        const r = await verifyAndRepairCode({
            instruction: 'monitor cpu and memory',
            initialCode: code,
            language: 'powershell',
            traceId: 'test_toolchain',
        });

        expect(r.success).toBe(true); // delivered, not blocked
        expect(r.defectHistory || []).toHaveLength(0); // no futile repair cycles
        expect(r.syntaxChecked).toBe(false); // and honest about why
        expect(r.runtimeVerified).toBe(false);
        expect(r.code).toContain('Get-Counter'); // returned intact, not mangled
        // Both gaps disclosed together. Naming only the runtime gap would imply the
        // syntax stage had vouched for it.
        expect(r.verificationCaveat).toMatch(/No working powershell parser/i);
        expect(r.verificationCaveat).toMatch(/NOT evidence the script is faulty/i);

        __setSandboxAvailabilityForTests(null); // restore real detection
    }, 60_000);

    test('no test in this suite launches a real Windows Sandbox', async () => {
        // The guard that keeps the suite hermetic. Before sandbox absence was
        // staged, this suite took 65 seconds on a Pro machine and 5 on a Home
        // one, while claiming to test the same thing on both.
        //
        // ── THIS WAS A WALL-CLOCK ASSERTION, AND IT WAS THE SAME MISTAKE ─────
        // It used to time the run and require under five seconds, reasoning that
        // a VM cannot boot that fast. The forward direction is sound; the
        // assertion is the CONVERSE, and it does not hold. A slow run does not
        // imply a VM. It failed once at 10.0s with the Electron app pre-warming
        // models on the same machine, then passed twice unchanged.
        //
        // So the guard against "a test whose precondition is the machine's
        // state" was itself a test of the machine — §9 lesson 4, one level up,
        // inside the code written to enforce lesson 4. No threshold fixes it:
        // raise it and a real launch on a fast host stops being caught, lower it
        // and a busy host fails.
        //
        // Hermeticity is MEASURED, not inferred — §9 lesson 10, the same
        // conclusion `installNetworkGuard()` reached about outbound requests.
        // The counter is exact, unaffected by load, and names how many launches
        // happened rather than reporting that something was slow.
        resetToolchainProbe({ powershell: [ABSENT] });
        __setSandboxAvailabilityForTests(STAGED_NO_SANDBOX);
        __resetSandboxLaunchCount();

        await verifyAndRepairCode({
            instruction: 'read the event log',
            initialCode: 'Get-WinEvent -LogName Application -MaxEvents 1',
            language: 'powershell',
            traceId: 'test_no_vm',
        });

        expect(__getSandboxLaunchCount()).toBe(0);

        __setSandboxAvailabilityForTests(null);
    }, 20_000);

    test('the launch counter would actually catch a launch', async () => {
        // A guard that can only ever report zero is not a guard. The previous
        // wall-clock version could at least fail; this one must be shown to
        // count, or it is `rpchk.mjs` — a harness that validates the code
        // against itself and reports all-green on a broken build (§9 lesson 1).
        //
        // Asserted WITHOUT launching anything: staging availability as false
        // makes runInWindowsSandbox return before the spawn, so a count of zero
        // here proves the counter sits after the availability gate rather than
        // being incremented on entry. The positive case — that it increments on
        // a real launch — is covered by tests/live_windows_sandbox.test.js,
        // which is the only place a VM may legitimately start.
        const { runInWindowsSandbox } = await import('../src/utils/windowsSandbox.js');
        __setSandboxAvailabilityForTests(STAGED_NO_SANDBOX);
        __resetSandboxLaunchCount();

        const r = await runInWindowsSandbox('Get-Date', { timeoutSeconds: 1 });
        expect(r.sandboxed).toBe(false);
        expect(__getSandboxLaunchCount()).toBe(0);

        // And the counter is real state, not a constant.
        expect(typeof __getSandboxLaunchCount()).toBe('number');
        __setSandboxAvailabilityForTests(null);
    }, 20_000);
});

describe('execution failures are attributed to the right thing', () => {
    /**
     * `run_saved_script` spawned powershell WITHOUT -ExecutionPolicy, on the stated
     * reasoning that an approved script "does not need the machine's execution
     * policy disabled". The flag does not disable the machine's policy — it is
     * process-scoped — so the reasoning was wrong, and the effect was that on any
     * stock Windows 11 client (default policy: Restricted) every saved script failed
     * with "running scripts is disabled", reported to the operator as
     * `Script failed:`. The daemon path kept the flag, so the same script ran one
     * way and failed the other.
     */
    const envCases = [
        ['binary missing', { code: 'ENOENT' }, '', /not installed or not on PATH/i],
        [
            'execution policy',
            { code: 1 },
            'File x.ps1 cannot be loaded because running scripts is disabled on this system.',
            /execution policy refused/i,
        ],
        ['timeout', { killed: true, signal: 'SIGTERM' }, '', /TIMED OUT/],
        ['permissions', { code: 1 }, 'Access is denied.', /BLOCKED BY PERMISSIONS/],
    ];

    test.each(envCases)('%s is reported as an environment condition', (_n, err, stderr, rx) => {
        const out = classifyEnvironmentFailure(err, stderr, 'powershell.exe');
        expect(out).toMatch(rx);
        // Every environmental message must decline to convict the script, because
        // the script was never actually evaluated.
        expect(out).toMatch(
            /not evidence that it is faulty|was not evaluated|not the same as failing|not shown to be wrong/i,
        );
    });

    test('a genuine script error is NOT excused as environmental', () => {
        // The opposite failure: blanket-classifying everything as "environment"
        // would hide real defects behind a reassuring message.
        const out = classifyEnvironmentFailure(
            { code: 1 },
            "Get-Foo : The term 'Get-Foo' is not recognized as a cmdlet.",
            'powershell.exe',
        );
        expect(out).toBeNull();
    });
});
