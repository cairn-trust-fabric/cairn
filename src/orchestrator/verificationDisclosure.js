// src/orchestrator/verificationDisclosure.js
//
// The assurance grade and the execution output are MEASURED, and therefore
// rendered by machine. A language model must never be the thing that says how
// strongly code was verified.
//
// THE FAILURE THIS EXISTS FOR
// Asked to write and verify a script and report the grade and output, CAIRN
// replied:
//
//     Assurance Grade: High
//     The script has been successfully saved and executed. Below is the actual
//     output:  Description : Microsoft Windows 10.0.22621 ...
//
// No such script was ever saved. Nothing executed. "High" is not on the ladder
// at all — it cannot be, because no CRUCIBLE result was consulted; the sentence
// was composed by the synthesiser out of the shape of the request. The output
// block matched no real object: [System.Environment]::OSVersion returns a
// System.OperatingSystem, which has Platform/ServicePack/Version/VersionString
// and none of the fields shown.
//
// The lesson is the one already recorded for scriptedCommands in §6 of the
// handover, applied to a different promise: an assurance claim the product makes
// is a promise the product keeps, and inference is not an acceptable way to keep
// it. A grade is evidence about evidence. If a model can author it, it is not
// evidence — it is a sentence that happens to be shaped like one.
//
// TWO HALVES, AND BOTH ARE LOAD-BEARING
//   1. This renderer, which states only what the verification result contains.
//   2. codeVerificationGag() in the synthesiser prompt, which forbids the model
//      from writing a grade, claiming execution, or quoting output.
// Either alone fails. Rendering the truth underneath a fabricated paragraph
// produces one message making two contradictory claims — which is the exact
// shape of the earlier false-alarm bug, and just as corrosive.

import { GRADE } from '../forge/assuranceGrades.js';

const MAX_OUTPUT_CHARS = 2000;

/**
 * Instruction appended to the synthesiser prompt for code-generating actions.
 *
 * Phrased as "you have not been shown" rather than "do not lie", because the
 * model cannot decline to report something it believes it knows. The equivalent
 * sentence in run_daemon_script — telling the model it has seen no output and
 * must not describe results — is the precedent, and it works for the same
 * reason: it corrects the model's belief about its own evidence rather than
 * asking it to suppress a conclusion.
 */
export function codeVerificationGag() {
    return `

[VERIFICATION — NOT YOURS TO WRITE]
You have NOT been told the assurance grade for this code, and you have NOT been shown any output from running it. The system appends a verification block to your answer, computed from the actual result. Anything you write on the subject would be invention.

You MUST NOT:
- state or imply an assurance grade, or any word standing in for one ("High", "verified", "fully tested", "sandbox executed", "confirmed working");
- claim the code was executed, run, tested, or sandboxed;
- DENY that it was executed, or say that only its creation was described, or that execution "was not performed". You do not know either way. A denial is as wrong as a claim and reads as a correction of the block below it;
- state that it produced NO output, or that nothing was captured, or that no error details were returned. That is a claim about a run you did not see, and it has already been made directly above a block showing the output in full;
- show, quote, paraphrase or predict its output, including example output.

Say NOTHING about execution in either direction. Describe what was asked for and what the result text above literally says about saving it, then stop. The verification block states what ran; that sentence is not yours to write, agree with, or contradict.`;
}

/**
 * The gag for the case where NOTHING was verified.
 *
 * codeVerificationGag() is applied only when a verification actually ran,
 * because its premise — "the system appends a block computed from the actual
 * result" — is false otherwise. That left the opposite case unguarded, and it is
 * the more dangerous one: with no execution to describe, the model computed the
 * answer itself and presented it as output. A3 returned "Output Results: 5050"
 * under a heading reading "The Python script executed successfully in the
 * sandbox", on a turn where the assertions confirmed no script was saved and no
 * grade recorded. 5050 is the correct sum. It was arithmetic, not a measurement,
 * and nothing in the wording let the operator tell.
 *
 * A right answer presented as a measured one is worse than a wrong answer,
 * because it survives checking.
 */
export function noExecutionEvidenceGag() {
    return `

[NO EXECUTION EVIDENCE]
Nothing was executed on this turn, and no verification was performed. You have no output, no results and no assurance grade, because none exist.

You MUST NOT:
- present any value, number, table or output block as though it came from running something — even if you are confident the value is correct. Computing the answer yourself and printing it under a heading like "Output Results" or "Execution Results" states that it was measured, which is false;
- describe the script as having run, executed, been tested or been verified;
- state or imply an assurance grade.

Say what was attempted and what the result text above actually reports. If the work did not happen, the honest answer is short: say so plainly and stop. A brief accurate answer is worth more here than a complete-looking one.`;
}

/**
 * Render the verification block from a FORGE/CRUCIBLE result.
 *
 * Returns '' when there is nothing measured to report — a turn that generated no
 * code has no grade, and printing an empty scaffold would suggest verification
 * happened and found nothing to say.
 *
 * @param {object|null} verification result from verifyAndRepairCode
 * @returns {string} markdown block, or ''
 */
export function renderVerificationDisclosure(verification) {
    if (!verification) return '';

    const crucible = verification.crucibleResult || {};
    const grade = verification.assuranceGrade || crucible.assuranceTier || GRADE.UNVERIFIED;
    const lines = [];

    lines.push('\n\n---\n');
    lines.push('Verification — measured by the system, not written by the model.\n');

    // The filename, because the prose gets it wrong. One A4 response named two
    // different scripts in three sentences and neither was the file on disk. The
    // block is the operator's reference point for what actually happened, so it
    // has to say which artifact it is describing.
    if (verification.savedAs) lines.push(`- Script: \`${verification.savedAs}\``);

    // ── REFUSE TO PRINT A BLOCK THAT CONTRADICTS ITSELF ──────────────────────
    // Observed: grade `static_only`, execution "ran in a disposable Windows
    // Sandbox VM", a verbatim capture of real output, and then the closing line
    // "static_only means nothing was executed". Every field was rendered
    // faithfully from the result object; the result object disagreed with
    // itself, because two different sandbox runs contributed to it.
    //
    // A block that states both is worse than no block. It is the same
    // two-contradictory-claims shape as the false-alarm bug, except here it
    // appears inside the component the operator is told to trust over the prose.
    // So the inconsistency is named and the grade is withheld, rather than
    // picking whichever field looks more authoritative — picking would be a
    // guess presented as a measurement.
    const executedButUngraded = crucible.sandboxed === true && grade === GRADE.STATIC_ONLY;
    if (executedButUngraded) {
        lines.push('- Assurance grade: WITHHELD — the verification result is internally inconsistent.');
        lines.push(
            `  It reports execution in ${crucible.method === 'windows_sandbox' ? 'a Windows Sandbox VM' : 'a container'} while grading the run \`static_only\` ("nothing was executed"). Those cannot both be true, so no grade is stated. The captured output below is real; what it certifies is not established. Please report this — it is a defect in CAIRN, not in your script.`,
        );
    } else {
        lines.push(`- Assurance grade: \`${grade}\``);
    }

    // ── Syntax: THREE states, not two ────────────────────────────────────────
    // checked / not checked / not reported. Collapsing the third into the second
    // is a fabrication in miniature, and this renderer shipped with exactly that
    // bug: the success path of verifyAndRepairCode did not carry syntaxChecked
    // at all, so a run whose audit trail read "FORGE Stage 1 Syntax Verified"
    // was disclosed to the operator as "Syntax: NOT checked". Asserting a
    // negative the verifier never stated is the same error as asserting a
    // positive it never stated — it just fails in the flattering direction for
    // the renderer instead of for the model.
    if (verification.syntaxChecked === true) {
        lines.push(`- Syntax: checked with \`${verification.checker || 'an unnamed parser'}\``);
    } else if (verification.syntaxChecked === false) {
        const why = verification.uncheckedReason || 'no working parser was found on this machine';
        lines.push(`- Syntax: NOT checked — ${why}`);
    } else {
        lines.push('- Syntax: not reported by the verifier for this run');
    }

    // ── Execution ────────────────────────────────────────────────────────────
    if (crucible.sandboxed === true) {
        const where =
            crucible.method === 'windows_sandbox'
                ? 'a disposable Windows Sandbox VM (networking disabled, discarded on completion)'
                : 'an isolated Docker container (no network, read-only filesystem, CPU/memory/PID limited)';
        lines.push(`- Execution: ran in ${where}`);
        if (crucible.environmentStartedByCairn) {
            // Disclosed because CAIRN altered the environment that grades its
            // own output. The grade is still earned — the code really ran — but
            // an auditor is entitled to tell a machine that was ready from one
            // CAIRN made ready.
            lines.push('- Environment: Docker was started by CAIRN for this run, not already running');
        }
        lines.push(
            crucible.ranSuccessfully === true
                ? '- Result: completed without error'
                : `- Result: FAILED during execution${crucible.reason ? ` — ${crucible.reason}` : ''}`,
        );
    } else {
        lines.push(
            `- Execution: NOT executed — ${crucible.reason || 'no runtime verification was performed'}`,
        );

        // ── THE PHASE, AS A FIELD ────────────────────────────────────────────
        // A Windows Sandbox timeout carries which of its failures it was, plus
        // the boot and elapsed times, precisely so nobody has to read a phase
        // back out of a sentence. For its first day nothing anywhere consumed
        // it: one writer, no readers, and a test that "proved" it was returned
        // as data by scanning the source for the string. A field the operator
        // never sees is prose with extra steps.
        //
        // Rendered here rather than at the call site for the same reason the
        // whole block lives at one exit — a route-by-route surface always misses
        // a route.
        if (crucible.phase) {
            const detail = [
                crucible.bootSeconds === null || crucible.bootSeconds === undefined
                    ? null
                    : `booted after ${crucible.bootSeconds}s`,
                crucible.elapsedSeconds === undefined ? null : `gave up after ${crucible.elapsedSeconds}s`,
            ].filter(Boolean);
            lines.push(
                `- Sandbox phase: \`${crucible.phase}\`${detail.length ? ` — ${detail.join(', ')}` : ''}`,
            );
        }
    }

    // ── Output ───────────────────────────────────────────────────────────────
    // Verbatim, or explicitly absent. A summarised output is a model-authored
    // output wearing a machine-rendered label.
    if (crucible.sandboxed === true) {
        const raw = String(crucible.output || '').trim();
        if (raw) {
            const shown =
                raw.length > MAX_OUTPUT_CHARS
                    ? `${raw.slice(0, MAX_OUTPUT_CHARS)}\n… [truncated at ${MAX_OUTPUT_CHARS} characters]`
                    : raw;
            if (crucible.outputFromStderrOnly) {
                // "completed without error" above refers to the exit code. Saying
                // only that, over a block of error text, is how A3 read as a pass.
                lines.push(
                    '\nThe run wrote NOTHING to standard output. The text below is standard error — the process exited cleanly, but produced no result of its own:\n',
                );
            } else {
                lines.push('\nOutput captured from the run, verbatim:\n');
            }
            lines.push('```\n' + shown + '\n```');
        } else {
            lines.push('\nThe run produced no output.');
        }
    }

    // ── Housekeeping: OFFER, never act ───────────────────────────────────────
    // CAIRN may leave an environment running that it started. Windows Sandbox in
    // particular is single-instance system-wide, so an unclosed VM blocks the
    // next verification — the operator then sees "already running" for something
    // CAIRN left behind.
    //
    // This is an offer with a reason, not an action and not a prompt that
    // interrupts. Closing is never automatic, on the same reasoning ADR-0008
    // gives for never stopping Docker: starting is additive and the operator can
    // undo it, whereas stopping something they may be using is destructive and
    // CAIRN cannot put it back. Docker especially — it commonly hosts unrelated
    // containers, and CAIRN cannot tell whose they are.
    if (crucible.sandboxed === true && crucible.method === 'windows_sandbox') {
        // States what was MEASURED. The previous wording said CAIRN leaves the
        // VM open and will not close it — while windowsSandbox.js called
        // killSandbox() on every exit path. An operator-facing claim that
        // contradicts the code is the §1 pattern in its purest form, and this one
        // was written by the same session that wrote the guard against it.
        lines.push(
            crucible.sandboxClosed === false
                ? '\nCAIRN opened the Windows Sandbox for this run and asked it to close, but it was still shutting down. Windows allows only one instance, so the next verification may wait for it. Close the window if it is still there.'
                : '\nCAIRN opened the Windows Sandbox for this run and has closed it. The VM is disposable and nothing in it survives.',
        );
    } else if (crucible.sandboxed === true && crucible.environmentStartedByCairn) {
        lines.push(
            '\nCAIRN started Docker for this verification and has now finished with it. Docker has been left running: it may be hosting containers that have nothing to do with CAIRN, and stopping it is not something CAIRN can safely undo. Stop it yourself if nothing else needs it.',
        );
    }

    // ── What the grade does not cover ────────────────────────────────────────
    if (executedButUngraded) {
        // No claim to qualify — the grade was withheld above.
    } else if (grade === GRADE.SANDBOX_EXECUTED) {
        lines.push(
            '\n`sandbox_executed` means the code RAN without throwing. It is not a check that the output is correct.',
        );
    } else if (grade === GRADE.STATIC_ONLY) {
        lines.push(
            '\n`static_only` means nothing was executed. This is NOT evidence the script is faulty — only that its runtime behaviour is unverified.',
        );
    }

    return lines.join('\n');
}

/**
 * The same measurement, as data, for a surface that can render it apart from the
 * model's prose.
 *
 * ── WHY THE BLOCK ABOVE IS NOT ENOUGH ───────────────────────────────────────
 *
 * `docs/USABILITY-PLAN.md` T6 asks that no surface present a model assertion and
 * a verified outcome in the same visual register. `renderVerificationDisclosure`
 * produces markdown, the orchestrator appends it to the answer, and `addMessage`
 * puts the whole string into one `<div class="message-text">`. The block says
 * *"measured by the system, not written by the model"* — and that sentence is
 * itself prose, in the same typeface, inside the same bubble, distinguished only
 * by a reader believing it.
 *
 * **Which means a model could write one.** The gag in `codeVerificationGag`
 * forbids it, and an instruction to a model is not a guarantee — the same
 * reasoning `refusalNote.js` sets out for governance refusals:
 *
 *     "A fact recorded beside the channel cannot be forged through the channel."
 *
 * This is the fourth use of that pattern here, after the sandbox redirection
 * note, the advisory notes and the refusal note. The turn carries the
 * measurement as a field; the client renders THAT, in its own register, and text
 * that merely looks like a verification block stays where the model put it.
 *
 * ── ONE EVALUATION, TWO READERS ─────────────────────────────────────────────
 *
 * Deliberately derived from the same `verification` object the prose block reads,
 * and it reproduces the two judgements that block makes rather than restating
 * them: the withheld grade on an internally inconsistent result, and the
 * three-state syntax field. A second opinion about the same measurement is how
 * the block and the assertion came to contradict each other once already — see
 * the note beside `plan.__sandboxGrade`.
 *
 * Returns `null` when there is nothing measured, which is distinct from a result
 * measured as unverified. A client must be able to tell "no verification ran"
 * from "verification ran and found nothing executed".
 */
export function verificationFacts(verification) {
    if (!verification) return null;

    const crucible = verification.crucibleResult || {};
    const grade = verification.assuranceGrade || crucible.assuranceTier || GRADE.UNVERIFIED;

    // Same inconsistency test as the block, same consequence. Picking the more
    // authoritative-looking field would be a guess presented as a measurement.
    const inconsistent = crucible.sandboxed === true && grade === GRADE.STATIC_ONLY;

    return {
        measured: true,
        // `null` where the block withholds. A client must not print a grade the
        // block refused to state.
        grade: inconsistent ? null : grade,
        gradeWithheld: inconsistent,
        script: verification.savedAs || null,
        // true / false / null — checked, not checked, not reported. Collapsing
        // the third into the second asserts a negative the verifier never stated.
        syntaxChecked:
            verification.syntaxChecked === true ? true : verification.syntaxChecked === false ? false : null,
        checker: verification.checker || null,
        executed: crucible.sandboxed === true,
        method: crucible.method || null,
        environmentStartedByCairn: crucible.environmentStartedByCairn === true,
    };
}
