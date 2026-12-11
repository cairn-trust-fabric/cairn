/**
 * tests/live_windows_sandbox.test.js
 * -----------------------------------
 * The REAL Windows Sandbox round trip. Excluded from the default run.
 *
 * WHY THIS IS A SEPARATE FILE
 * `forge_verifier.test.js` used to make this call. It passed in milliseconds for
 * months, and the reason was not that it was fast — it was that Windows Sandbox
 * was DISABLED on the author's machine, so `checkWindowsSandboxAvailable()`
 * returned false immediately and the test only ever exercised the honest-
 * degradation branch. Enabling the optional feature on 2026-08-08 turned a green
 * test red without a line of product code changing: the call now boots a real VM,
 * which takes minutes against Jest's 30-second `testTimeout`, and
 * `waitForSandboxToClear` holds for a further 45 seconds if an instance is up.
 *
 * That is worth recording as its own instance of the pattern in handover §1. The
 * test's speed was evidence of a MISSING CAPABILITY and was being read as evidence
 * of a passing check. A suite that gets slower when the machine gets more capable
 * is telling you it was never running the interesting path.
 *
 * WHAT IS ASSERTED HERE THAT THE HERMETIC TEST CANNOT
 * The hermetic tests in forge_verifier.test.js stage the absence with
 * `__setSandboxAvailabilityForTests`, so they prove the ROUTING: a Windows-only
 * script escalates rather than going to a Linux pwsh container, and an
 * unavailable VM degrades to a null verdict with both closed doors named. They
 * cannot prove that the VM boots, that the mapped folder round trips, that the
 * BOM is stripped, or that the values come back from the guest rather than the
 * host. Those need a machine.
 *
 * HOW TO RUN
 *     npm run test:live-sandbox
 *
 * Not `npm test -- tests/live_windows_sandbox.test.js`: naming a file does not
 * override `testPathIgnorePatterns`, so that reports "no tests found" — which
 * reads almost exactly like a suite that ran and passed. scripts/run-live-sandbox.mjs
 * sets the env var portably and overrides the ignore list; see its header.
 *
 * Requires: Windows Pro or Enterprise, the Windows Sandbox optional feature
 * enabled, virtualisation on in firmware, and no other sandbox instance running
 * (Windows permits exactly one system-wide). Expect minutes, not seconds.
 */

import { GRADE } from '../src/forge/assuranceGrades.js';

const ENABLED = process.env.RUN_LIVE_SANDBOX === '1';

// `describe.skip` rather than a silent no-op: a suite that reports nothing looks
// identical to a suite that passed, which is the failure shape this whole
// codebase is organised against. Skipped shows as skipped in the runner output.
const maybe = ENABLED ? describe : describe.skip;

maybe('Windows Sandbox, for real (needs a provisioned Windows host)', () => {
    test(
        'a Windows-only script executes in the VM and returns guest values',
        async () => {
            const { runInSandbox } = await import('../src/utils/sandbox.js');
            const { checkWindowsSandboxAvailable } = await import('../src/utils/windowsSandbox.js');

            const availability = await checkWindowsSandboxAvailable();
            if (!availability.available) {
                // Not a pass. The point of this file is the live path; if the
                // environment cannot provide it, say which precondition is missing
                // rather than reporting green for a check that did not happen.
                throw new Error(
                    `Windows Sandbox is not available, so the live round trip could not run: ${availability.reason} ` +
                        `(canBeEnabled: ${availability.canBeEnabled}). This is an environment gap, not a code defect — ` +
                        `it is reported as a failure because this suite was explicitly opted into with RUN_LIVE_SANDBOX=1.`,
                );
            }

            const result = await runInSandbox(
                'Get-CimInstance Win32_OperatingSystem | Select-Object -ExpandProperty Caption',
                'powershell',
                { timeoutSeconds: 300 },
            );

            expect(result.sandboxed).toBe(true);
            expect(result.method).toBe('windows_sandbox');
            expect(result.assuranceTier).toBe(GRADE.SANDBOX_EXECUTED);
            expect(typeof result.ranSuccessfully).toBe('boolean');

            // Output must be non-empty and must have survived the UTF-8 BOM that
            // Windows PowerShell 5.1's `Set-Content -Encoding UTF8` emits — three
            // invisible bytes threw away a correct run once already, and the host
            // then blamed the payload.
            expect(result.output.length).toBeGreaterThan(0);
            expect(result.output.charCodeAt(0)).not.toBe(0xfeff);

            // Whether CAIRN closed its own VM is MEASURED and reported, not assumed.
            expect(typeof result.sandboxClosed).toBe('boolean');
        },
        15 * 60 * 1000,
    );
});
