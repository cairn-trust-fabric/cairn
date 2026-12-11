/**
 * tests/windows_sandbox_liveness.test.js
 * ---------------------------------------
 * Can CAIRN tell whether a Windows Sandbox is running?
 *
 * THE DEFECT THIS PINS
 * `isSandboxAlreadyRunning()` ran `Get-Process -Name WindowsSandbox`. On a machine
 * with a live sandbox that returns nothing: `WindowsSandbox.exe` is the LAUNCHER,
 * and it exits once the session is up. Measured on the operator's machine with a
 * sandbox genuinely running (Windows 11 Pro, build 26100):
 *
 *     WindowsSandbox               0
 *     WindowsSandboxClient         0     <- orphaned, so nothing on screen
 *     WindowsSandboxRemoteSession  4
 *     vmmemWindowsSandbox          1
 *
 * Consequences, all observed:
 *   - the busy check reported FREE while a VM held the single system-wide slot;
 *   - `waitForSandboxToClear` returned instantly instead of waiting;
 *   - the launch proceeded into Windows' one-instance refusal, and the host polled
 *     180 seconds for a DONE sentinel that could never arrive. 62 such runs are in
 *     the audit log, each disclosed as "environment_unavailable" — true, with a
 *     completely misleading cause;
 *   - and `killSandbox()` stopped a process that was not there, re-checked with the
 *     same wrong name, and returned TRUE. The disclosure therefore told the
 *     operator CAIRN "has closed it" while four sessions accumulated over 30 hours.
 *
 * That last one is §1 exactly: a function reporting success for work it never did,
 * with the report derived from a measurement incapable of seeing the work — inside
 * the component built to stop that happening.
 *
 * WHY THESE TESTS ASSERT LISTS AND NOT BEHAVIOUR
 * §9 lessons 4 and 6: a test whose precondition is "this machine has (or lacks) a
 * capability" is a test of the machine, and it silently changes meaning when the
 * machine does. `toolchain_honesty` began launching real VMs the day the operator
 * upgraded to Pro; `forge_verifier` went from milliseconds to minutes for the same
 * reason. So nothing here starts, stops or looks for a sandbox. The real round trip
 * lives in `tests/live_windows_sandbox.test.js`, excluded from the default run and
 * gated on `RUN_LIVE_SANDBOX=1`.
 *
 * What is checkable hermetically is the DATA: which process names the two
 * predicates use. That is where the defect was.
 */

describe('The liveness predicate names the processes that actually persist', () => {
    test('it includes the session process, which outlives the launcher', async () => {
        const { SANDBOX_LIVENESS_PROCESSES } = await import('../src/utils/windowsSandbox.js');

        // The single name whose absence caused every symptom above.
        expect(SANDBOX_LIVENESS_PROCESSES).toContain('WindowsSandboxRemoteSession');
        // And the VM's memory process, which is evidence a VM is alive even when
        // every user-mode process has gone.
        expect(SANDBOX_LIVENESS_PROCESSES).toContain('vmmemWindowsSandbox');
    });

    test('it still includes the launcher, so a starting sandbox counts as running', async () => {
        const { SANDBOX_LIVENESS_PROCESSES } = await import('../src/utils/windowsSandbox.js');
        // Present only briefly during start-up, but that is precisely the window in
        // which a second launch would collide.
        expect(SANDBOX_LIVENESS_PROCESSES).toContain('WindowsSandbox');
    });

    test('it does NOT match bare vmmem, which WSL2 and Docker also use', async () => {
        const { SANDBOX_LIVENESS_PROCESSES } = await import('../src/utils/windowsSandbox.js');

        // The tempting simplification, and it would be worse than the original bug:
        // `vmmem` is shared with WSL2 and Docker Desktop, both commonly running on
        // this machine. Matching it would report the slot permanently busy whenever
        // Docker was up, disabling Windows-only verification on exactly the
        // machines that need it — and the failure would look like a Windows
        // problem, not like a naming choice made here.
        expect(SANDBOX_LIVENESS_PROCESSES).not.toContain('vmmem');
        for (const name of SANDBOX_LIVENESS_PROCESSES) {
            if (name.startsWith('vmmem')) expect(name).toBe('vmmemWindowsSandbox');
        }
    });

    test('no name is a wildcard, because Get-Process -Name would expand it', async () => {
        const { SANDBOX_LIVENESS_PROCESSES } = await import('../src/utils/windowsSandbox.js');
        // `vmmem*` would match vmmemWSL and vmmem. A wildcard here is the same
        // defect as bare vmmem, reached by a different route.
        for (const name of SANDBOX_LIVENESS_PROCESSES) expect(name).not.toMatch(/[*?]/);
    });
});

describe('The kill list ends the session and does not reach past the mechanism', () => {
    test('it stops the session process, not only the launcher', async () => {
        const { SANDBOX_KILLABLE_PROCESSES } = await import('../src/utils/windowsSandbox.js');
        // Stopping `WindowsSandbox` alone stopped nothing: it had already exited.
        expect(SANDBOX_KILLABLE_PROCESSES).toContain('WindowsSandboxRemoteSession');
        expect(SANDBOX_KILLABLE_PROCESSES).toContain('WindowsSandboxClient');
    });

    test('it does not force-kill the VM memory process', async () => {
        const { SANDBOX_KILLABLE_PROCESSES, SANDBOX_LIVENESS_PROCESSES } =
            await import('../src/utils/windowsSandbox.js');

        // `vmmemWindowsSandbox` is system-managed. The supported way to reclaim it
        // is to end the session, after which it exits by itself. It stays in the
        // LIVENESS list so a lingering VM is reported as "still shutting down"
        // rather than claimed to be gone — the honest version of the claim that was
        // previously always true and never earned.
        expect(SANDBOX_KILLABLE_PROCESSES).not.toContain('vmmemWindowsSandbox');
        expect(SANDBOX_LIVENESS_PROCESSES).toContain('vmmemWindowsSandbox');
    });

    test('everything killable is also counted as liveness evidence', async () => {
        const { SANDBOX_KILLABLE_PROCESSES, SANDBOX_LIVENESS_PROCESSES } =
            await import('../src/utils/windowsSandbox.js');

        // A process worth stopping that the liveness check cannot see is the
        // original bug restated: killSandbox would stop it and then report the
        // sandbox closed without ever having been able to observe it.
        for (const name of SANDBOX_KILLABLE_PROCESSES) {
            expect(SANDBOX_LIVENESS_PROCESSES).toContain(name);
        }
    });
});

describe('This suite launches nothing', () => {
    // MEASURED, NOT ASSERTED ABOUT ITS OWN TEXT.
    //
    // Two earlier drafts tried to prove this by scanning this file for `Get-Process`
    // and then for `child_process`, and both failed — because a negative source
    // assertion written with a literal pattern always matches its own assertion
    // line. That is §9 lesson 11's worst variant, "the rule failed on the sentence
    // promising the rule", reproduced twice while writing a test about it. A file
    // cannot make a negative claim about itself by string match.
    //
    // The wall clock can, and it is the house idiom: `toolchain_honesty` guards the
    // same way, because §9 lesson 6's whole insight was that SPEED is the evidence.
    // A Windows Sandbox VM takes tens of seconds to boot at minimum. If this suite
    // ever starts one, this budget is exceeded by an order of magnitude — and unlike
    // a source scan, it also catches a VM launched indirectly, through a helper this
    // file never mentions by name.
    const startedAt = Date.now();

    test('the whole suite runs far faster than a VM could boot', () => {
        const elapsed = Date.now() - startedAt;
        // Everything above is array inspection and one module import.
        expect(elapsed).toBeLessThan(5000);
    });
});

describe('A timeout says WHICH failure it was', () => {
    // THE GAP THIS CLOSES
    // A timeout had exactly one message — "did not report completion within 180s. The
    // VM may still be booting on this hardware, or the script may be waiting on
    // input" — for three unrelated failures: the VM never started, the VM started and
    // the script never returned, or the script finished and the result never came
    // back. Three minutes of waiting, then a sentence listing possibilities. That is
    // a diagnosis-shaped string with no diagnosis in it, and the operator hit it twice
    // on this machine with no way to tell the cases apart.
    //
    // Asserted on the DATA and the source, not by launching a VM: §9 lessons 4 and 6.

    test('the runner writes BOOTED before it touches the script, and STARTED before invoking it', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/utils/windowsSandbox.js'), 'utf8');

        // Evaluate the template literal rather than eyeballing the source: the paths
        // are backslash-escaped twice over, and a first draft of this change wrote
        // C:\cairn (a literal double backslash) into the PowerShell that runs in the
        // VM. Reading the source would not have caught it; evaluating it did.
        const runner = eval(/const RUNNER_PS1 = (`[\s\S]*?\n`);/.exec(src)[1]);

        // Asserted WITHOUT writing a Windows path in this test's own source. The
        // first version did, the heredoc that created this file consumed one level of
        // backslash, and the assertion looked for 'C:cairnoutBOOTED'. A test that has
        // to escape the thing it is checking will eventually check the escaping.
        expect(runner).toContain('BOOTED');
        expect(runner).toContain('STARTED');
        const sep = String.fromCharCode(92);
        expect(runner).toContain(`C:${sep}cairn${sep}out${sep}BOOTED`);
        expect(runner).not.toContain(`C:${sep}${sep}cairn`);

        // Order is the whole point: BOOTED must precede the target invocation, and
        // STARTED must sit immediately before it, or neither separates a VM that never
        // came up from a script that never finished.
        const booted = runner.indexOf('BOOTED');
        const started = runner.indexOf('STARTED');
        const target = runner.indexOf('_cairn_target.ps1');
        expect(booted).toBeLessThan(started);
        expect(started).toBeLessThan(target);
    });

    // ── THE PHASES, ASKED OF THE FUNCTION ────────────────────────────────────
    // These three tests replace two that read this module's own SOURCE and
    // asserted it contained the strings 'never_booted', 'runner_failed' and
    // 'script_unfinished'. That proves the words are in the file. It passes
    // identically if the ternary picking between them is inverted, if the phase
    // is never attached to the returned object, or if nothing ever calls the
    // branch — all three of which were true of `runner_failed` in some form.
    //
    // §9 lesson 11: assert the property, not how the code is written. The phase
    // selection is now a pure exported function precisely so it can be asked.

    test('each phase is selected from what was observed', async () => {
        const { describeSandboxTimeout } = await import('../src/utils/windowsSandbox.js');

        expect(
            describeSandboxTimeout({
                booted: false,
                scriptStarted: false,
                elapsedSeconds: 180,
                bootSeconds: null,
                timeoutSeconds: 180,
            }).phase,
        ).toBe('never_booted');

        expect(
            describeSandboxTimeout({
                booted: true,
                scriptStarted: false,
                elapsedSeconds: 180,
                bootSeconds: 12,
                timeoutSeconds: 180,
            }).phase,
        ).toBe('runner_failed');

        // The live case, measured 2026-08-12: booted in 12s, gave up at 181s.
        expect(
            describeSandboxTimeout({
                booted: true,
                scriptStarted: true,
                elapsedSeconds: 181,
                bootSeconds: 12,
                timeoutSeconds: 180,
            }).phase,
        ).toBe('script_unfinished');
    });

    test('no phase blames the script, and each states what it observed', async () => {
        const { describeSandboxTimeout } = await import('../src/utils/windowsSandbox.js');

        const cases = [
            { booted: false, scriptStarted: false, bootSeconds: null },
            { booted: true, scriptStarted: false, bootSeconds: 12 },
            { booted: true, scriptStarted: true, bootSeconds: 12 },
        ].map((c) => describeSandboxTimeout({ ...c, elapsedSeconds: 181, timeoutSeconds: 180 }));

        for (const { reason } of cases) {
            // ADR-0006: an unverified script is not a faulty one, and every branch
            // must say so rather than leaving the operator to infer it.
            expect(reason).toMatch(/unverified/i);

            // Asserted as a POSITIVE, deliberately. The first draft of this line
            // was `not.toMatch(/the script (is|was) faulty/i)` and it failed on
            // "this is NOT evidence the script is faulty" — the sentence that
            // keeps the rule tripping the rule. That is §9 lesson 11 row 6
            // (`not.toMatch(/estimate/i)` matching "not estimated"), reproduced
            // from scratch by someone who had just read it. A negative assertion
            // over prose containing its own negation cannot be trusted; requiring
            // the exculpatory clause to be PRESENT cannot fail that way.
            expect(reason).toMatch(
                /neither is a problem with the script|rather than a problem with the script|NOT evidence the script is faulty/i,
            );
            // The elapsed time is evidence and must appear; a duration-free
            // timeout message is the generic sentence this replaced.
            expect(reason).toContain('181');
        }

        // Only the branches that saw a boot may quote a boot time. never_booted
        // has none, and interpolating `null` there would print "after nulls".
        expect(cases[0].reason).not.toMatch(/booted after/);
        expect(cases[1].reason).toContain('booted after 12s');
        expect(cases[2].reason).toContain('booted after 12s');
    });

    test('never_booted does not commit to a cause it cannot distinguish', async () => {
        const { describeSandboxTimeout } = await import('../src/utils/windowsSandbox.js');
        const { reason } = describeSandboxTimeout({
            booted: false,
            scriptStarted: false,
            elapsedSeconds: 180,
            bootSeconds: null,
            timeoutSeconds: 180,
        });

        // It used to read "This is a host or virtualisation problem" and send the
        // operator to firmware. Absent BOOTED equally covers a VM that came up
        // and never ran CAIRN's runner — a mapped-folder or .wsb fault, i.e.
        // ours. Naming one cause as established is a guess wearing a diagnosis.
        expect(reason).toMatch(/virtualisation|firmware|optional feature/i);
        expect(reason).toMatch(/runner|mapped output folder|configuration/i);
        expect(reason).toMatch(/cannot be told apart|two different failures/i);
    });

    test('runner_failed does not name the one cause it cannot possibly observe', async () => {
        const { describeSandboxTimeout } = await import('../src/utils/windowsSandbox.js');
        const { reason } = describeSandboxTimeout({
            booted: true,
            scriptStarted: false,
            elapsedSeconds: 180,
            bootSeconds: 12,
            timeoutSeconds: 180,
        });

        // Measured live on 2026-08-12: BOOTED at ...24.9628782 and STARTED at
        // ...24.9949114 — 32ms apart, against a 2000ms host poll. This branch is
        // therefore very nearly unreachable, and the failure it USED to name (the
        // runner failing before invoking powershell.exe) cannot produce it at
        // all: that invocation happens after STARTED is written and is caught by
        // the runner's own try/catch, arriving back as a COMPLETED run.
        //
        // A phase that names a cause it structurally cannot observe is §1 living
        // inside the fix written to cure §1.
        expect(reason).toMatch(/NOT the runner failing to launch PowerShell/i);
        expect(reason).toMatch(/milliseconds apart|completed run/i);
    });

    test('cleanup failure is reported rather than swallowed', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/utils/windowsSandbox.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // `.catch(() => {})` made a failed removal look identical to a successful one
        // — §9 lesson 7. The orphaned cairn-wsb-* directories were the evidence that
        // located the sandbox defect; evidence that quietly stops appearing is worse
        // than none.
        expect(code).not.toMatch(/fs\.rm\(baseDir[^)]*\)\.catch\(\(\) => \{\}\)/);
        expect(code).toMatch(/Could not remove/);
    });
});

describe('A timeout is not the same thing as an unavailable sandbox', () => {
    // Found by the live run of 2026-08-12 and by nothing else. The whole defect
    // lived in a string composed in a branch only a real VM reaches, which is why
    // it is a pure function now.

    test('a phase means the VM was launched, so it is never called unavailable', async () => {
        const { composeWindowsEscalationReason } = await import('../src/utils/sandbox.js');

        const reason = composeWindowsEscalationReason(2, {
            phase: 'script_unfinished',
            reason: 'Windows Sandbox booted after 12s and the script STARTED but had not finished after 181s. Runtime behaviour is unverified.',
        });

        // The exact sentence the live run produced, and the reason this exists.
        expect(reason).not.toMatch(/is unavailable/);
        expect(reason).toContain('did run, but the run did not complete');
        // The measurement it carries must survive intact.
        expect(reason).toContain('booted after 12s');
    });

    test('never_booted says the VM was launched and did not come up', async () => {
        const { composeWindowsEscalationReason } = await import('../src/utils/sandbox.js');

        const reason = composeWindowsEscalationReason(2, {
            phase: 'never_booted',
            reason: 'Windows Sandbox gave no sign of life within 180s. Runtime behaviour is unverified.',
        });

        expect(reason).not.toMatch(/is unavailable/);
        expect(reason).toContain('never came up');
    });

    test('no phase still means unavailable, because the VM was never launched', async () => {
        const { composeWindowsEscalationReason } = await import('../src/utils/sandbox.js');

        // Availability refused, or another instance holding the one system-wide
        // slot. Here the old word is the right one, and this asserts the fix did
        // not overshoot into calling a genuinely absent sandbox "launched".
        const reason = composeWindowsEscalationReason(2, {
            reason: 'This machine runs Windows Home, which does not include Windows Sandbox.',
        });

        expect(reason).toContain('is unavailable');
        expect(reason).toContain('NOT evidence the script is faulty');
    });

    test('the unverified tail is stated once, not twice', async () => {
        const { composeWindowsEscalationReason } = await import('../src/utils/sandbox.js');

        // Every phase reason already ends by saying runtime behaviour is
        // unverified. The wrapper appended its own copy unconditionally, so the
        // live timeout message closed with the same two sentences twice over.
        const reason = composeWindowsEscalationReason(2, {
            phase: 'script_unfinished',
            reason: 'Windows Sandbox booted after 12s. Runtime behaviour is unverified; this is NOT evidence the script is faulty.',
        });

        expect(reason.match(/runtime behaviour is unverified/gi)).toHaveLength(1);
        expect(reason.match(/NOT evidence the script is faulty/g)).toHaveLength(1);
    });
});

describe('The availability probe reads the feature, not just the exe', () => {
    // `docker --version` -> `docker info`, arriving in the sibling provider that
    // never got the fix. The cost of the gap was never an error: with the feature
    // off, the launcher exits, no marker appears, and the run burns its full
    // timeout to land on never_booted — whose message then sends the operator to
    // check the very feature this probe could have read in half a second.

    test('InstallState is interpreted, and only 1 means enabled', async () => {
        const { interpretFeatureState } = await import('../src/utils/windowsSandbox.js');

        expect(interpretFeatureState('1').state).toBe('enabled');
        expect(interpretFeatureState('2').state).toBe('disabled');
        // 3 is Absent — the payload is not on the machine at all.
        expect(interpretFeatureState('3').state).toBe('disabled');
        // Real output arrives with a trailing newline from PowerShell.
        expect(interpretFeatureState('1\r\n').state).toBe('enabled');
    });

    test('an unreadable answer is unknown, never disabled', async () => {
        const { interpretFeatureState } = await import('../src/utils/windowsSandbox.js');

        // The rule the syntax checkers are built on: a probe that could not run
        // must not assert a negative. Reporting 'disabled' here would ground the
        // sandbox over a WMI hiccup, and it would look exactly like a real answer.
        for (const bad of ['', '   ', '4', 'ObjectNotFound', null, undefined]) {
            expect(interpretFeatureState(bad).state).toBe('unknown');
        }
        // And it must say why, or the caller has nothing to report.
        expect(interpretFeatureState('').detail).toBeTruthy();
        expect(interpretFeatureState('ObjectNotFound').detail).toContain('ObjectNotFound');
    });
});

describe('The timeout phase reaches the operator', () => {
    // For its first day `phase` had one writer and no readers anywhere in src/,
    // tools/ or public/, while a test asserted it was "returned as data" by
    // scanning this module's source for the string. A field nobody renders is
    // prose with extra steps.

    test('the disclosure prints the phase and its timings as fields', async () => {
        const { renderVerificationDisclosure } =
            await import('../src/orchestrator/verificationDisclosure.js');

        const block = renderVerificationDisclosure({
            assuranceGrade: 'static_only',
            crucibleResult: {
                sandboxed: false,
                phase: 'script_unfinished',
                bootSeconds: 12,
                elapsedSeconds: 181,
                reason: 'the script had not finished',
            },
        });

        expect(block).toContain('script_unfinished');
        expect(block).toContain('booted after 12s');
        expect(block).toContain('gave up after 181s');
    });

    test('never_booted prints no boot time rather than a null one', async () => {
        const { renderVerificationDisclosure } =
            await import('../src/orchestrator/verificationDisclosure.js');

        const block = renderVerificationDisclosure({
            assuranceGrade: 'static_only',
            crucibleResult: {
                sandboxed: false,
                phase: 'never_booted',
                bootSeconds: null,
                elapsedSeconds: 180,
                reason: 'no sign of life',
            },
        });

        expect(block).toContain('never_booted');
        expect(block).toContain('gave up after 180s');
        // "booted after nulls" is the kind of thing that ships.
        expect(block).not.toMatch(/booted after/);
        expect(block).not.toContain('null');
    });

    test('a turn with no sandbox phase gains no phase line', async () => {
        const { renderVerificationDisclosure } =
            await import('../src/orchestrator/verificationDisclosure.js');

        // Docker skips, refusals and unavailable-sandbox cases carry no phase.
        // Printing an empty or invented one would suggest a measurement.
        const block = renderVerificationDisclosure({
            assuranceGrade: 'static_only',
            crucibleResult: { sandboxed: false, reason: 'Docker is not available on this host' },
        });

        expect(block).not.toContain('Sandbox phase');
    });
});
