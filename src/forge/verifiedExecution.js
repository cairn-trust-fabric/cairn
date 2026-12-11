/**
 * src/forge/verifiedExecution.js
 * -------------------------------
 * Depth behind the assurance tier — the part competitors structurally cannot copy.
 *
 * WHY THIS IS THE MOAT AND NOT JUST A FEATURE
 * Every agent product claims its generated code "works". Almost none can say what
 * that claim rests on, because saying so honestly means admitting how often it
 * rests on nothing — which conflicts with every demo incentive they have. CAIRN
 * already committed to the opposite position (ADR-0006), so it can afford to
 * grade its own output. That willingness, not the technique, is the defensible bit.
 *
 * WHAT "VERIFIED" MEANS HERE, PRECISELY
 * The existing pipeline gives: parses → matches no known-bad pattern → ran once in
 * a sandbox without throwing. That is genuinely more than most, and still weak —
 * a function that returns the wrong answer passes all three.
 *
 * This module adds the checks that distinguish "it ran" from "it does what was asked":
 *
 * BEHAVIOURAL   — acceptance checks derived from the INSTRUCTION, executed
 * against the code, in the sandbox. Wrong output now fails.
 * DETERMINISM   — the same input run repeatedly must produce the same output.
 * Catches hidden clock/random/network dependence.
 * IDEMPOTENCE   — running twice must not compound side effects. This is the
 * check that matters most for the automation scripts CAIRN
 * actually generates, and the one nobody runs.
 * RESOURCE      — terminates within bounds. Catches unbounded loops that a
 * single short sandbox run can miss.
 *
 * ASSURANCE GRADES (strictly ordered, never inflated)
 * Defined in ./assuranceGrades.js — see that file for why this is the only
 * spelling of the ladder and why 'sandbox_verified' no longer exists.
 * unverified        — nothing executed
 * static_only       — parsed and pattern-checked
 * sandbox_executed  — ran once without error          ← previous ceiling
 * behaviour_checked — produced correct output for derived checks
 * deterministic     — repeated runs agree
 * idempotent        — safe to re-run
 *
 * A grade is only awarded when its evidence exists. Every result carries the
 * checks that were SKIPPED and why, because an unrun check reported as absent is
 * honest and an unrun check reported as passed is the whole problem.
 */

import { runInSandbox } from '../utils/sandbox.js';

// The ladder moved to a leaf module so CRUCIBLE (src/utils/sandbox.js) can share
// it without an import cycle — sandbox.js cannot import from here, because this
// file already imports sandbox.js. Two ladders existed for exactly that reason.
// Re-exported so existing importers of GRADE/gradeAtLeast from this module keep
// working; assuranceGrades.js is the definition.
export { GRADE, GRADE_ORDER, gradeAtLeast, isExecuted } from './assuranceGrades.js';
import { GRADE } from './assuranceGrades.js';

/**
 * Derive checkable expectations from a natural-language instruction.
 *
 * Deliberately CONSERVATIVE. It emits a check only where the instruction states
 * something unambiguous. A speculative check that fails sends good code back for
 * repair — worse than not checking, because it converts a correct result into a
 * confident rejection. When nothing can be derived, that is reported plainly
 * rather than papered over with a check that always passes.
 */
export function deriveAcceptanceChecks(instruction, language = 'javascript') {
    const text = String(instruction || '').toLowerCase();
    const checks = [];

    // Explicit output expectations: "should print X" / "output X" / "return X"
    for (const m of String(instruction).matchAll(
        /(?:print|output|log|display|return)s?\s+["'`]([^"'`]{1,80})["'`]/gi,
    )) {
        checks.push({
            id: `outputs:${m[1].slice(0, 24)}`,
            describe: `output should contain "${m[1]}"`,
            kind: 'output-contains',
            expected: m[1],
        });
    }

    // Exit-code expectation for scripts described as succeeding.
    if (/\b(succeed|success|exit\s+(?:code\s+)?0|without error)\b/.test(text)) {
        checks.push({ id: 'exits:clean', describe: 'should complete without error', kind: 'exit-clean' });
    }

    // Anything described as monitoring/watching must not terminate immediately —
    // a "monitor" that exits at once is the single most common defect in the
    // scripts CAIRN generates, and a plain sandbox run scores it as a pass.
    if (/\b(monitor|watch|poll|continuously|keep\s+running|daemon)\b/.test(text)) {
        checks.push({
            id: 'runs:continuously',
            describe: 'should not exit immediately (it is described as continuous)',
            kind: 'long-running',
        });
    }

    // Non-empty output for anything described as reporting.
    if (/\b(report|list|show|summar|display|diagnos)\w*\b/.test(text)) {
        checks.push({
            id: 'produces:output',
            describe: 'should produce some output',
            kind: 'non-empty-output',
        });
    }

    return checks;
}

/**
 * Checks that read the script's OUTPUT, and therefore cannot be satisfied by a
 * run that did not complete cleanly.
 *
 * `exit-clean` and `long-running` are deliberately absent: both are ABOUT the
 * run's disposition, so gating them on a clean run would make them vacuous in
 * the opposite direction.
 */
const OUTPUT_READING_CHECKS = new Set(['output-contains', 'non-empty-output']);

function evaluateCheck(check, run) {
    const output = String(run.output || '');

    // ── A FAILED RUN CANNOT MEET AN OUTPUT EXPECTATION ──────────────────────
    // Applied once here rather than inside each case, because the defect this
    // closes arrived through exactly one of them and would have arrived through
    // the next one added. On 2026-08-21 a PowerShell script whose every
    // statement failed produced ~1,500 characters of error text, satisfied
    // `non-empty-output`, and earned `behaviour_checked` — the rung asserting
    // the code ran AND its output was correct. `output-contains` had the same
    // hole: error text quoting the script can contain the expected substring.
    //
    // `ranSuccessfully === null` means it could not be established, which is not
    // a pass either — the same rule the rest of the ladder follows.
    if (OUTPUT_READING_CHECKS.has(check.kind) && run.ranSuccessfully !== true) {
        return {
            met: false,
            detail:
                `the run did not complete cleanly (${run.reason || 'see output'}), so its output is not ` +
                `evidence about behaviour` +
                (output.trim().length
                    ? ` — the ${output.trim().length} characters it produced are not a result`
                    : ''),
        };
    }

    switch (check.kind) {
        case 'output-contains':
            return output.toLowerCase().includes(String(check.expected).toLowerCase())
                ? { met: true, detail: `found "${check.expected}" in output` }
                : {
                      met: false,
                      detail: `expected "${check.expected}" in output; got ${output ? `"${output.slice(0, 120)}"` : 'no output'}`,
                  };

        case 'exit-clean':
            return run.ranSuccessfully === true
                ? { met: true, detail: 'completed without error' }
                : { met: false, detail: `failed: ${run.reason || 'see output'}` };

        case 'non-empty-output':
            // Reached only when the run completed cleanly — see the guard above.
            // `output` is stdout alone, because the sandbox no longer merges the
            // error stream into it.
            return output.trim().length > 0
                ? { met: true, detail: `produced ${output.trim().length} chars of output` }
                : { met: false, detail: 'produced no output despite being described as reporting' };

        case 'long-running':
            // A timeout is the DESIRED outcome for something meant to run forever.
            return run.timedOut
                ? { met: true, detail: 'still running at timeout, as expected for a continuous task' }
                : {
                      met: false,
                      detail: 'exited immediately, but was described as continuous — it will not keep monitoring',
                  };

        default:
            return { met: false, detail: `unknown check kind '${check.kind}'` };
    }
}

async function runOnce(code, language, timeoutSeconds, traceId) {
    const r = await runInSandbox(code, language, { timeoutSeconds, traceId });
    return { ...r, timedOut: /timed out/i.test(r.reason || '') };
}

/**
 * Grade code against derived expectations.
 *
 * @returns {{grade, checks, determinism, idempotence, skipped, summary, disclosure}}
 */
export async function verifyExecution(
    code,
    {
        instruction = '',
        language = 'javascript',
        traceId = null,
        determinismRuns = 3,
        checkIdempotence = true,
        timeoutSeconds = 10,
        firstRun = null,
    } = {},
) {
    const skipped = [];
    const result = {
        grade: GRADE.UNVERIFIED,
        checks: [],
        determinism: null,
        idempotence: null,
        skipped,
        summary: '',
        disclosure: '',
    };

    // ── Stage 1: execute once ────────────────────────────────────────────────
    // `firstRun` is the sandbox result the caller ALREADY obtained. verifier.js
    // runs the code once to produce crucibleResult and then called this function,
    // which ran it again — so a single verification pass launched the sandbox
    // 1 (verifier) + 1 (here) + 2 (determinism) + 1 (idempotence) = five times.
    //
    // On Docker that is merely slow. On Windows Sandbox it is broken by
    // construction: Windows permits ONE instance system-wide and each launch
    // takes minutes, so run two collided with run one and returned "not
    // sandboxed". The grade then stayed static_only while the caller's own
    // crucibleResult said sandboxed:true — and the disclosure block printed both,
    // reporting a verbatim capture from a VM directly above the sentence
    // "static_only means nothing was executed".
    const first = firstRun
        ? { ...firstRun, timedOut: /timed out/i.test(firstRun.reason || '') }
        : await runOnce(code, language, timeoutSeconds, traceId);

    if (!first.sandboxed) {
        result.grade = GRADE.STATIC_ONLY;
        skipped.push({ check: 'all-runtime', reason: first.reason || 'sandbox unavailable' });
        result.summary = 'Static checks only — no sandbox available, so nothing was executed.';
        result.disclosure = renderDisclosure(result);
        return result;
    }

    const checks = deriveAcceptanceChecks(instruction, language);
    const longRunning = checks.some((c) => c.kind === 'long-running');

    // A timeout is a failure normally, and success for a continuous task.
    if (!first.ranSuccessfully && !(longRunning && first.timedOut)) {
        result.grade = GRADE.STATIC_ONLY;
        result.summary = `Execution failed in the sandbox: ${first.reason || 'see output'}`;
        result.disclosure = renderDisclosure(result);
        return result;
    }
    result.grade = GRADE.SANDBOX_EXECUTED;

    // Windows Sandbox cannot be re-run cheaply: one instance system-wide, minutes
    // per launch. Determinism and idempotence each need additional runs, so on
    // that method they are SKIPPED AND SAID TO BE SKIPPED, rather than attempted
    // and silently failing into a downgrade. An unrun check reported as absent is
    // honest; an unrun check that quietly caps the grade is the same over-claim
    // in reverse — the operator sees a low grade and goes looking for a defect in
    // code that was never the problem.
    const singleInstanceSandbox = first.method === 'windows_sandbox';
    if (singleInstanceSandbox) {
        skipped.push({
            check: 'determinism+idempotence',
            reason: 'Windows Sandbox permits one instance system-wide and takes minutes per launch, so repeat runs were not attempted. This caps the achievable grade; it is not a finding about the code.',
        });
    }

    // ── Stage 2: behavioural checks ──────────────────────────────────────────
    //
    // THE LADDER IS ORDERED, SO A SKIPPED RUNG IS A CEILING.
    // `deterministic` sits ABOVE `behaviour_checked` in GRADE_ORDER, so awarding
    // it asserts everything below it — including that the output was checked and
    // was correct. When no acceptance check could be derived, that assertion has
    // no evidence, and promoting past it inflates the grade by exactly the amount
    // the ladder was built to prevent.
    //
    // Observed on A3: a Python script was mis-detected as PowerShell, run with
    // pwsh, and produced nothing but "The term 'range' is not recognized as a
    // cmdlet". pwsh exits 0 on an unrecognised command, so ranSuccessfully was
    // true; the instruction ("prints the sum of the first 100 integers") has no
    // quoted string, so no behavioural check was derivable; and two runs produced
    // identical error text, so determinism "passed". The operator was shown
    // `deterministic` — the second-highest grade in the system — for a script
    // that never ran a line of its own code.
    //
    // Reproducible errors are still errors. Determinism and idempotence are
    // measured and reported below, but they cannot RAISE the grade past a rung
    // whose evidence is missing.
    const behaviourEvidenceMissing = checks.length === 0;
    if (behaviourEvidenceMissing) {
        skipped.push({
            check: 'behavioural',
            reason: 'no checkable expectation could be derived from the instruction — this is a gap in what we can verify, not evidence of correctness. The grade is therefore capped at sandbox_executed regardless of how the later checks turn out.',
        });
    } else {
        result.checks = checks.map((c) => ({ id: c.id, describe: c.describe, ...evaluateCheck(c, first) }));
        const unmet = result.checks.filter((c) => !c.met);
        if (unmet.length) {
            result.summary = `Ran successfully, but ${unmet.length} of ${checks.length} behavioural check(s) failed.`;
            result.disclosure = renderDisclosure(result);
            return result; // stays at SANDBOX_EXECUTED
        }
        result.grade = GRADE.BEHAVIOUR_CHECKED;
    }

    // ── Stage 3: determinism ─────────────────────────────────────────────────
    // Skipped for continuous tasks: comparing two truncated timeout captures
    // would measure how far each got, not whether behaviour is deterministic.
    if (longRunning) {
        skipped.push({
            check: 'determinism',
            reason: 'task is continuous; repeated runs are not comparable',
        });
    } else if (singleInstanceSandbox) {
        // Already recorded in the skipped list above; not re-run here.
    } else {
        const outputs = [first.output];
        for (let i = 1; i < Math.max(2, determinismRuns); i++) {
            outputs.push((await runOnce(code, language, timeoutSeconds, traceId)).output);
        }
        const identical = outputs.every((o) => o === outputs[0]);
        result.determinism = {
            runs: outputs.length,
            identical,
            detail: identical
                ? `${outputs.length} runs produced identical output`
                : 'runs produced DIFFERENT output — the code depends on time, randomness, network or external state',
        };
        if (!identical) {
            result.summary = 'Behaviour is correct but not reproducible across runs.';
            result.disclosure = renderDisclosure(result);
            return result;
        }
        // Capped: see behaviourEvidenceMissing above.
        if (!behaviourEvidenceMissing) result.grade = GRADE.DETERMINISTIC;
    }

    // ── Stage 4: idempotence ─────────────────────────────────────────────────
    // The check that matters most for automation scripts and that nobody runs:
    // does executing twice compound side effects? Approximated by running the
    // code twice in one sandbox and comparing the halves — a genuine measure
    // inside the container, though it cannot observe host state it never touches.
    if (!checkIdempotence || longRunning || singleInstanceSandbox) {
        if (!singleInstanceSandbox) {
            skipped.push({ check: 'idempotence', reason: longRunning ? 'continuous task' : 'not requested' });
        }
    } else {
        const doubled = buildDoubleRun(code, language);
        if (!doubled) {
            skipped.push({ check: 'idempotence', reason: `no double-run harness for ${language}` });
        } else {
            const twice = await runOnce(doubled, language, timeoutSeconds * 2, traceId);
            if (!twice.sandboxed || !twice.ranSuccessfully) {
                result.idempotence = {
                    safe: false,
                    detail: `second execution failed: ${twice.reason || 'see output'} — the code is not safe to re-run`,
                };
                result.summary = 'Deterministic, but re-running it fails.';
                result.disclosure = renderDisclosure(result);
                return result;
            }
            const halves = String(twice.output).split('---CAIRN-RUN-BOUNDARY---');
            const consistent = halves.length === 2 && halves[0].trim() === halves[1].trim();
            result.idempotence = {
                safe: consistent,
                detail: consistent
                    ? 'running twice produced identical results — safe to re-run'
                    : 'the second run behaved differently — re-running may compound side effects',
            };
            // Capped for the same reason as DETERMINISTIC above.
            if (consistent && !behaviourEvidenceMissing) result.grade = GRADE.IDEMPOTENT;
        }
    }

    result.summary = `Verified to grade '${result.grade}'.`;
    result.disclosure = renderDisclosure(result);
    return result;
}

/** Wrap code so it executes twice with a boundary marker between runs. */
function buildDoubleRun(code, language) {
    const lang = String(language).toLowerCase();
    if (lang === 'javascript' || lang === 'js' || lang === 'node') {
        return `${code}\nconsole.log('---CAIRN-RUN-BOUNDARY---');\n${code}\n`;
    }
    if (lang === 'python' || lang === 'py') {
        return `${code}\nprint('---CAIRN-RUN-BOUNDARY---')\n${code}\n`;
    }
    if (lang === 'powershell' || lang === 'ps1') {
        return `${code}\nWrite-Output '---CAIRN-RUN-BOUNDARY---'\n${code}\n`;
    }
    return null;
}

/**
 * User-facing statement of what was and was NOT established.
 *
 * The skipped list is the important half. "We verified X" invites the reader to
 * assume Y and Z were verified too; naming the gaps is what makes the claim
 * trustworthy rather than merely impressive.
 */
export function renderDisclosure(result) {
    const lines = [`Assurance: ${result.grade.replace(/_/g, ' ').toUpperCase()}`];

    if (result.checks.length) {
        const met = result.checks.filter((c) => c.met).length;
        lines.push(`Behavioural checks: ${met}/${result.checks.length} passed.`);
        for (const c of result.checks.filter((x) => !x.met)) lines.push(` FAIL ${c.describe} — ${c.detail}`);
    }
    if (result.determinism) lines.push(`Determinism: ${result.determinism.detail}.`);
    if (result.idempotence) lines.push(`Idempotence: ${result.idempotence.detail}.`);

    if (result.skipped.length) {
        lines.push('', 'NOT verified:');
        for (const s of result.skipped) lines.push(`  · ${s.check} — ${s.reason}`);
    }

    lines.push('', gradeCaveat(result.grade));
    return lines.join('\n');
}

function gradeCaveat(grade) {
    switch (grade) {
        case GRADE.IDEMPOTENT:
            return 'This code ran in an isolated sandbox, produced the expected output, repeated identically, and was safe to run twice. It has NOT been proven correct for inputs other than those exercised here.';
        case GRADE.DETERMINISTIC:
            return 'Output was correct and reproducible. Re-run safety was not established.';
        case GRADE.BEHAVIOUR_CHECKED:
            return 'Output matched the expectations derivable from your instruction. Reproducibility was not established.';
        case GRADE.SANDBOX_EXECUTED:
            return 'The code ran without error, but nothing checked whether it did the right thing. Running is not the same as working.';
        case GRADE.STATIC_ONLY:
            return 'The code parses and matches no known-bad pattern. It was never executed — treat this as unverified.';
        default:
            return 'No verification was performed.';
    }
}
